package com.antun.app

/**
 * mihomo 内核（libclash.so）的 JNI 面。
 *
 * 与桌面端的根本差异：
 *  - 桌面是 exec 一个 mihomo.exe 子进程，配置走文件、控制走 REST；
 *  - Android 上 .so 打进 APK，同进程加载，TUN 由 VpnService 建好后把 fd 交给内核
 *    （对应配置里的 tun.file-descriptor）。
 *
 * 符号名与 core-go/shim.c 一一对应（Java_com_antun_app_NativeCore_*）。
 * 库不存在时 [available] 为 false，服务层据此直接退出，绝不建立 TUN ——
 * 否则会建出一条没有协议栈的黑洞路由，把整机流量吞掉。
 */
object NativeCore {

    val available: Boolean by lazy {
        runCatching { System.loadLibrary("clash") }.isSuccess
    }

    /**
     * 设置 socket 保护器（VpnService 实例）。
     * 内核自己发起的出站连接必须 protect，否则会再次落回本机 TUN 形成环路。
     */
    external fun setProtector(vpn: Any?)

    /** 设置内核工作目录（geo/cache 相对路径基准），启动前调一次 */
    external fun init(home: String): Int

    /**
     * 把内核日志重定向到文件。
     * Android 里进程 stdout 是 /dev/null，不重定向就看不到内核的任何输出，
     * 出问题只能靠猜。日志路径放在应用私有目录，随连接覆盖，不会无限增长。
     */
    external fun setLog(path: String): Int

    /** 读取配置并启动；返回 0 成功，-1 失败（原因见 [lastError]） */
    external fun start(configPath: String): Int

    /**
     * 登记已经交给内核的 TUN fd（[start] 成功之后调用）。
     * 内核关闭时若没释放这个 fd，`stop()` 会按设备标识兜底关闭，
     * 避免 VPN 网卡挂在那里关不掉。
     */
    external fun setTunFd(fd: Int): Int

    /**
     * 为**本机**匿名注册一把独享 WARP 密钥，写成 credential.json。
     * 返回空字符串表示成功，否则是可直接展示的错误原因。
     * 走 HTTPS（TCP），不依赖 UDP。
     */
    external fun registerWarp(path: String): String

    external fun stop(): Int

    external fun version(): String

    external fun lastError(): String
}
