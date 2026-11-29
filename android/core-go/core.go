package main

/*
#include <stdlib.h>

// 由 shim.c 实现：对内核出站 socket 调 VpnService.protect(fd)。
// 不做这一步，内核自己发起的连接会再次落回本机 TUN，形成环路。
// 返回 1 表示 protect 成功。
int antun_protect(int fd);
*/
import "C"

import (
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub"
	"github.com/metacubex/mihomo/hub/executor"
	"github.com/metacubex/mihomo/hub/route"
	"github.com/metacubex/mihomo/listener"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/sirupsen/logrus"
	"golang.org/x/sys/unix"
)

var logFile *os.File

// antunSetLog 把内核日志写到文件。
// Android 里进程的 stdout 是 /dev/null，不重定向就完全看不到内核在说什么。
//
//export antunSetLog
func antunSetLog(path *C.char) C.int {
	p := C.GoString(path)
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return -1
	}
	logFile = f
	logrus.SetOutput(f)
	// Go 运行时自己的 panic / fatal error 走 fd 2，而 App 进程的 stderr 是 /dev/null。
	// 不 dup 过来，进程被 SIGABRT 打死时日志里一个字都没有，只能靠猜。
	// 用 x/sys/unix：arm64 上没有 dup2 系统调用，由它内部转成 dup3。
	fd := int(f.Fd())
	_ = unix.Dup2(fd, 1)
	_ = unix.Dup2(fd, 2)
	return 0
}

// c-shared 模式下 main 只作占位
func main() {}

var (
	mu        sync.Mutex
	lastErr   string
	running   bool
	protCount atomic.Int64 // hook 内计数：hook 可能在 antunStart 持锁期间触发，不能复用 mu

	// TUN 的 fd 与它启动时的设备标识。
	// 用于 antunStop 时判断「内核到底有没有把这个 fd 关掉」——没关就由这里兜底关，
	// 否则 VPN 网卡会一直挂着（系统状态栏 VPN 图标不消失、整机流量进黑洞），
	// 也就是用户看到的「已连接状态无法断开」。
	tunFd   int32 = -1
	tunRdev uint64
	tunIno  uint64
)

// antunInit 设置内核工作目录（geo、cache 等相对路径的基准）。
// 必须在 antunStart 之前调用一次。
//
//export antunInit
func antunInit(home *C.char) C.int {
	constant.SetHomeDir(C.GoString(home))
	return 0
}

// antunStart 读取配置并启动内核。返回 0 成功，-1 失败（原因见 antunLastError）。
// TUN 由 Java 侧 VpnService.establish() 建好，fd 写在配置的 tun.file-descriptor 里。
//
//export antunStart
func antunStart(configPath *C.char) C.int {
	mu.Lock()
	defer mu.Unlock()

	if running {
		executor.Shutdown()
		running = false
	}
	// 上一轮如果留下了没关的 TUN，先收干净再建新的
	closeLeakedTun()

	dialer.DefaultSocketHook = func(network, address string, conn syscall.RawConn) error {
		return conn.Control(func(fd uintptr) {
			ok := int(C.antun_protect(C.int(fd)))
			n := protCount.Add(1)
			// 前 12 个 socket 记明细：这是"隧道通不通"最关键的一条证据链，
			// 出站 socket 没被保护就会绕回 TUN，表现为 WG 握手永远超时。
			if n <= 12 {
				logrus.Infof("[protect] #%d fd=%d %s -> %s ok=%d", n, fd, network, address, ok)
			}
		})
	}
	logrus.Infof("[protect] socket hook installed")

	cfg, err := executor.ParseWithPath(C.GoString(configPath))
	if err != nil {
		lastErr = err.Error()
		return -1
	}

	// 注意：必须用 hub.ApplyConfig 而不是 executor.ApplyConfig。
	// REST 控制口（external-controller）由 hub 层的 applyRoute 创建，
	// 只调 executor 会漏掉 route 那一半——内核在跑、端口永不监听。
	hub.ApplyConfig(cfg)
	running = true
	lastErr = ""
	return 0
}

// antunSetTunFd 记下 VpnService 交给内核的 TUN fd（在内核启动成功之后调用）。
// 只做登记，不接管所有权：日常由 mihomo 的 sing-tun 负责关闭，
// 万一它没关（Shutdown 早退 / 栈初始化失败），antunStop 里按设备标识兜底关闭。
//
//export antunSetTunFd
func antunSetTunFd(fd C.int) C.int {
	mu.Lock()
	defer mu.Unlock()
	tunFd = int32(fd)
	tunRdev, tunIno = 0, 0
	var st unix.Stat_t
	if err := unix.Fstat(int(fd), &st); err == nil {
		tunRdev, tunIno = uint64(st.Rdev), st.Ino
	}
	logrus.Infof("[tun] fd=%d registered (rdev=%d ino=%d)", int(fd), tunRdev, tunIno)
	return 0
}

// closeLeakedTun 在 mihomo 关闭之后确认 TUN fd 是否还被持有。
// 只在「fd 号仍指向启动时那个字符设备」时才 close：fd 号可能已被别的文件复用，
// 盲目关闭会误伤无关句柄（这正是之前 fdsan abort 的同类风险）。
func closeLeakedTun() {
	if tunFd < 0 {
		return
	}
	fd := int(tunFd)
	tunFd = -1
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return // 已经关掉了，正常路径
	}
	if tunRdev == 0 || uint64(st.Rdev) != tunRdev || st.Ino != tunIno {
		return // fd 号已被复用，不能碰
	}
	if err := unix.Close(fd); err == nil {
		logrus.Warnf("[tun] fd=%d still open after shutdown, closed by shim", fd)
	}
}

//export antunStop
func antunStop() C.int {
	mu.Lock()
	defer mu.Unlock()
	if running {
		executor.Shutdown()
		running = false
	}
	// executor.Shutdown 只收 TUN / tproxy，REST 控制口是 hub 层起的，不会自己退出。
	// 桌面端靠杀进程解决，同进程内必须显式关掉：否则断开后 9090 还在监听，
	// 前端 coreStatus 会一直报「还在运行」，下次连接也会撞端口。
	route.ReCreateServer(&route.Config{})
	// 配置里的 listeners（mixed-port、测速用的多端口 http 入口）走的是
	// PatchInboundListeners，executor.Shutdown 里的 listener.Cleanup 只关 TUN，
	// 不清空的话这些端口会一直挂着 —— 表现为「断开后 7890 仍被占用」、
	// 测速结束后 76 个端口全在，下次启动撞端口。
	listener.PatchInboundListeners(nil, tunnel.Tunnel, true)
	closeLeakedTun()
	return 0
}

//export antunVersion
func antunVersion() *C.char {
	return C.CString(constant.Version)
}

//export antunLastError
func antunLastError() *C.char {
	mu.Lock()
	defer mu.Unlock()
	return C.CString(lastErr)
}

//export antunFree
func antunFree(p *C.char) {
	C.free(unsafe.Pointer(p))
}
