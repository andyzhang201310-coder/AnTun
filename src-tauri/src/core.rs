//! AnTun 真实连接核心管理
//!
//! 设计原则：
//! 1. 安装包不含 mihomo 二进制（保持轻量），首次连接时按需从镜像下载到用户数据目录
//! 2. 所有"已连接"状态必须基于真实出口探测（HTTP 请求经本地代理拿到公网 IP）
//! 3. 任何失败都如实返回错误，绝不返回伪造的出口 IP / 延迟

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use windows_sys::Win32::Networking::WinInet::{
    InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
};
#[cfg(windows)]
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
#[cfg(windows)]
use winreg::RegKey;

const MIHOMO_VERSION: &str = "v1.19.34";
const GH_PROXY: &str = "https://ghfast.top/";
const GH_ORIGIN: &str = "https://github.com/MetaCubeX/mihomo/releases/download/";

/// TUN 虚拟网卡名。固定成 ASCII 名字，才能在 `netsh interface show interface`
/// 的输出里稳定找到它（系统自带的其它网卡名都是本地化的，不可靠）。
const TUN_DEVICE: &str = "AnTun";

#[derive(Default)]
pub struct CoreState {
    child: Mutex<Option<Child>>,
    /// Windows Job 对象句柄：句柄随进程退出自动关闭，内核子进程被系统一起结束，
    /// 避免主程序被强杀后残留 mihomo 占着 7890/9090，导致下次连接起不来。
    job: Mutex<Option<isize>>,
    /// 取消标志：点「取消连接」时置真。连接链路的每个阻塞点在下一轮轮询里
    /// 看到它就以「已取消」退出，而不是硬等 Psiphon 重试与出口探测跑完。
    cancel: AtomicBool,
    /// 内核 REST 控制口令（每次连接重新生成，停止后清空）。
    ///
    /// 此前 `external-controller` 是裸端口：本机任意进程都能读全部连接元数据、
    /// 切节点、改配置。加上 secret 后，未带口令的请求由内核直接回 401。
    /// 口令只在本进程与内核之间流转，不写前端 localStorage、不进日志。
    api_secret: Mutex<String>,
}

/// 生成 16 字节随机控制口令（hex）。
///
/// 用系统 CSPRNG（getrandom），不用时间戳/进程号拼凑：后者可被同机进程猜中，
/// 等于没加口令。失败时退化为一个尽量随机的值，仍比空口令强。
pub(crate) fn gen_api_secret() -> String {
    let mut buf = [0u8; 16];
    if getrandom::getrandom(&mut buf).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seed = format!("{}-{}-{}", nanos, std::process::id(), buf[0]);
        return seed.bytes().map(|b| format!("{:02x}", b)).collect();
    }
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

/// 取消信号：连接链路（含 Psiphon 子模块）统一读这一个标志。
pub(crate) fn cancel_flag(state: &CoreState) -> &AtomicBool {
    &state.cancel
}

/// 是否已被取消。拿不到 State 时按未取消处理，避免误伤正常连接。
fn is_cancelled(app: &AppHandle) -> bool {
    app.state::<CoreState>().cancel.load(Ordering::SeqCst)
}

/// 用户主动取消连接时统一使用的错误文本：前端据此判定「不是失败，是被取消」。
pub(crate) const CANCELLED: &str = "已取消连接";

#[derive(Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct WarpCredential {
    /// WireGuard 私钥（base64）
    pub private_key: String,
    /// WARP 服务端公钥（base64）
    pub peer_public_key: String,
    /// 分配的客户端 IPv4 地址
    pub address_v4: String,
    /// 分配的客户端 IPv6 地址（可选）
    pub address_v6: String,
    /// 服务端地址
    pub endpoint_host: String,
    /// 服务端 UDP 端口（通常 2408）
    pub endpoint_port: u16,
    /// GOOL（两层 WARP）所需的内层私钥
    pub inner_private_key: String,
    /// 内层 WARP 端点主机
    pub inner_endpoint_host: String,
    /// 内层 WARP 端点端口
    pub inner_endpoint_port: u16,
    /// MASQUE 协议所需 ECDSA 私钥（base64 DER）
    pub masque_private_key: String,
    /// MASQUE 协议所需服务端公钥（base64 DER，已去掉 PEM 头尾）
    pub masque_public_key: String,
    /// 凭证来源：user（用户导入）/ auto（本机自动注册）/ 空（内置共享）
    pub source: String,
}

const MASQUE_SERVER: &str = "162.159.198.1";
const MASQUE_SNI: &str = "consumer-masque.cloudflareclient.com";
const MASQUE_PORT: u16 = 500;

/// 「国内直连」模式给国内域名用的解析器，首选 **IP 形式的 DoH**：
/// 阿里 223.5.5.5 / DNSPod 1.12.12.12。写成 IP 就不需要本地引导解析，
/// 不会出现「解析器域名本身要解析」的循环。
///
/// 为什么不用裸 UDP 53：部分网络（企业网、部分家宽）对 53/udp 做丢弃或限速，
/// mihomo 拿到的是 `dns resolve failed: context deadline exceeded`，而且**必须
/// 等满超时才会回落**——每次国内域名解析白等约 5s。实测同一份配置只换传输方式：
/// UDP 版阿里云盘/百度网盘/登录接口全是 000@5.0s，DoH 版 404/200/200@0.36–0.56s。
const CN_DNS_DOH: [&str; 2] = ["https://223.5.5.5/dns-query", "https://1.12.12.12/dns-query"];
/// DoH 兜底：少数环境把到公网 DNS 的 443 也封了，此时退回明文 UDP 仍能解析
const CN_DNS_PLAIN: [&str; 2] = ["223.5.5.5", "119.29.29.29"];
/// 解析器自身流量要在 rules 里单独放行 DIRECT 的 IP 集合（DoH 与明文去重）。
/// respect-rules 下不放行就会命中 MATCH 绕进隧道，等于没换解析器；
/// `proxy-server-nameserver` 也指向这几个 IP，而那时隧道还没建立，
/// 所以放行规则在**所有模式**下都要输出（不只 bypass-mainland）。
const CN_DNS_DIRECT: [&str; 3] = ["223.5.5.5", "1.12.12.12", "119.29.29.29"];

/// `default-nameserver`（引导解析器）只能用**纯 IP**：mihomo 会对它强制 UDP 53，
/// 写 DoH URL 无效。它的职责是解析 `nameserver` 里出现的域名（用户自定义
/// `https://dns.google/dns-query` 这类），因此必须优先选墙内真能通的地址 ——
/// 8.8.8.8 / 1.1.1.1 的 53/udp 在墙内几乎必被丢弃，放在前面等于每次引导白等超时。
const BOOTSTRAP_DNS: [&str; 4] = ["223.5.5.5", "119.29.29.29", "1.1.1.1", "8.8.8.8"];

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoreResult {
    pub ok: bool,
    pub exit_ip: String,
    pub country: String,
    pub city: String,
    pub colo: String,
    pub latency: u32,
    pub error: String,
    /// 致命错误（核心进程已退出等），前端据此立即断开而不是继续重试
    #[serde(default)]
    pub fatal: bool,
    /// 本次连接实际使用的凭证来源：user / auto / builtin
    #[serde(default)]
    pub credential_source: String,
    /// 是否发生了"凭证失败 → 回退内置凭证"的自动降级
    #[serde(default)]
    pub fallback: bool,
    /// 降级前那次失败的原因（便于用户在日志里看到根因）
    #[serde(default)]
    pub fallback_reason: String,
    /// 本次连接实际写入配置的出口端点（用于核对"择优/锁定"是否真的生效）
    #[serde(default)]
    pub endpoint_host: String,
    #[serde(default)]
    pub endpoint_port: u16,
    /// 出口网络归属（ASN + 运营商），例如 "AS13335 Cloudflare, Inc."
    /// 出口 IP 会轮换的节点，ASN 是唯一稳定的对照项：测速站和本机看到不同 IP
    /// 但 ASN 相同，就说明是同一张出口网络，不是探测错了。
    #[serde(default)]
    pub isp: String,
    /// 同一目标连问两次 IP 不同 → 出口池在轮换
    #[serde(default)]
    pub rotating: bool,
    /// 不同目标看到的出口不同 → 节点按目标分流（CF 前置站点走 proxyIP 等）
    #[serde(default)]
    pub split: bool,
    /// 本次采样到的出口 IP（去重，最多 3 个），给用户看"确实每次不一样"
    #[serde(default)]
    pub samples: Vec<String>,
    /// 本次连接成功时刻（毫秒）。前端用它给出口信息补全做配对，
    /// 避免断开重连后旧隧道的采样结果贴到新连接上。
    #[serde(default)]
    pub connected_at_ms: u64,
}

impl CoreResult {
    fn fail(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            exit_ip: String::new(),
            country: String::new(),
            city: String::new(),
            colo: String::new(),
            latency: 0,
            error: msg.into(),
            ..Default::default()
        }
    }

    fn fail_fatal(msg: impl Into<String>) -> Self {
        let mut r = Self::fail(msg);
        r.fatal = true;
        r
    }
}

/// Windows 下所有子进程都隐藏控制台窗口：
/// mihomo / curl / powershell 都是控制台程序，直接 Command::new 会闪出黑框。
pub(crate) fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

/// 核心链路专用：在隐藏窗口之外，还要剥掉外部代理软件写进环境的
/// HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY 等变量。
/// 这些变量会污染 mihomo 的 DoH、出口探测的 curl、Psiphon 与节点测速，
/// 表现为「同样的配置有时连得上、有时连不上」。核心一律用显式参数，不继承系统代理。
/// 注意：下载 mihomo 核心 / 更新包这类命令不要用这个函数——它们可能需要系统代理才能出网，
/// 应继续用 hidden_command。core_update.rs 自带独立的 hidden_command，不受影响。
pub(crate) fn proxy_free_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = hidden_command(program);
    for k in [
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    ] {
        cmd.env_remove(k);
    }
    cmd
}

pub(crate) fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))
}

fn core_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("mihomo.exe"))
}

pub(crate) fn cred_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("warp-credential.json"))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("config.yaml"))
}

/// 内核输出日志：连接失败时这是唯一能看出根因的地方（此前一律丢进 null）。
/// 每次连接覆盖写入，避免无限增长；只保留本次会话。
fn core_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("core.log"))
}

/// 读取内核日志末尾若干行，用于把真实失败原因带回前端。
fn core_log_tail(app: &AppHandle, max_lines: usize) -> String {
    let Ok(path) = core_log_path(app) else { return String::new() };
    let Ok(text) = std::fs::read_to_string(&path) else { return String::new() };
    let lines: Vec<&str> = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter(|l| l.contains("error") || l.contains("fatal") || l.contains("warn") || l.contains("failed"))
        .collect();
    lines[lines.len().saturating_sub(max_lines)..].join(" | ")
}

fn proxy_snapshot_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("proxy-snapshot.json"))
}

const PROXY_BYPASS: &str = "<local>;127.0.0.1;localhost;*.local";

/// 系统代理原始状态快照。只在本 App 成功设置代理时写入，断开时据此还原。
#[derive(Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProxySnapshot {
    enabled: u32,
    server: String,
    had_server: bool,
    bypass: String,
    had_bypass: bool,
}

fn load_snapshot(app: &AppHandle) -> Result<Option<ProxySnapshot>, String> {
    let path = proxy_snapshot_path(app)?;
    if !path.exists() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(serde_json::from_str(&text).ok())
}

fn save_snapshot(app: &AppHandle, snapshot: &ProxySnapshot) -> Result<(), String> {
    let path = proxy_snapshot_path(app)?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(path, serde_json::to_string_pretty(snapshot).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
fn current_proxy_snapshot() -> Result<ProxySnapshot, String> {
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .map_err(|e| format!("打开代理设置: {}", e))?;
    let enabled = key.get_value("ProxyEnable").unwrap_or(0u32);
    let server: String = key.get_value("ProxyServer").unwrap_or_default();
    let bypass: String = key.get_value("ProxyOverride").unwrap_or_default();
    Ok(ProxySnapshot {
        enabled,
        had_server: !server.is_empty(),
        server,
        had_bypass: !bypass.is_empty(),
        bypass,
    })
}

#[cfg(not(windows))]
fn current_proxy_snapshot() -> Result<ProxySnapshot, String> {
    Ok(ProxySnapshot::default())
}

#[cfg(windows)]
fn apply_proxy_snapshot(s: &ProxySnapshot) -> Result<(), String> {
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            KEY_READ | KEY_WRITE,
        )
        .map_err(|e| format!("打开代理设置: {}", e))?;
    key.set_value("ProxyEnable", &s.enabled).map_err(|e| e.to_string())?;
    if s.had_server {
        key.set_value("ProxyServer", &s.server).map_err(|e| e.to_string())?;
    } else {
        let _ = key.delete_value("ProxyServer");
    }
    if s.had_bypass {
        key.set_value("ProxyOverride", &s.bypass).map_err(|e| e.to_string())?;
    } else {
        let _ = key.delete_value("ProxyOverride");
    }
    Ok(())
}

#[cfg(not(windows))]
fn apply_proxy_snapshot(_s: &ProxySnapshot) -> Result<(), String> {
    Ok(())
}

/// 通知 WinINET / 浏览器立即刷新代理设置，无需重启浏览器。
#[cfg(windows)]
fn refresh_proxy_settings() {
    unsafe {
        InternetSetOptionW(
            std::ptr::null(),
            INTERNET_OPTION_SETTINGS_CHANGED,
            std::ptr::null(),
            0,
        );
        InternetSetOptionW(std::ptr::null(), INTERNET_OPTION_REFRESH, std::ptr::null(), 0);
    }
}

#[cfg(not(windows))]
fn refresh_proxy_settings() {}

/// 连接成功后把浏览器/系统流量切到本地 mihomo 端口。
fn set_system_proxy(app: &AppHandle, port: u16) -> Result<(), String> {
    // 已保存过快照说明本 App 正在管理代理，不覆盖用户原始状态
    if load_snapshot(app)?.is_none() {
        save_snapshot(app, &current_proxy_snapshot()?)?;
    }
    #[cfg(windows)]
    {
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(
                "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
                KEY_READ | KEY_WRITE,
            )
            .map_err(|e| format!("打开代理设置: {}", e))?;
        key.set_value("ProxyEnable", &1u32).map_err(|e| e.to_string())?;
        key.set_value("ProxyServer", &format!("127.0.0.1:{}", port))
            .map_err(|e| e.to_string())?;
        key.set_value("ProxyOverride", &PROXY_BYPASS).map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = port;
    refresh_proxy_settings();
    Ok(())
}

/// 恢复连接前的系统代理状态。
fn restore_system_proxy(app: &AppHandle) -> Result<(), String> {
    let Some(snapshot) = load_snapshot(app)? else {
        return Ok(());
    };
    apply_proxy_snapshot(&snapshot)?;
    refresh_proxy_settings();
    let _ = std::fs::remove_file(proxy_snapshot_path(app)?);
    Ok(())
}

// ============ TUN 全局模式 ============

/// 当前进程是否以管理员身份运行。
///
/// TUN 要建 wintun 适配器、改路由表，非提权运行时 mihomo 会静默失败，所以连接前先问一次。
#[cfg(windows)]
pub fn is_elevated() -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elevation as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        );
        CloseHandle(token);
        ok != 0 && elevation.TokenIsElevated != 0
    }
}

#[cfg(not(windows))]
pub fn is_elevated() -> bool {
    true
}

/// TUN 网卡是否真的建立起来了。
///
/// 不能用「核心进程还活着」代替：非提权时 mihomo 只打一行
/// `Start TUN listening error: Access is denied.`，混合端口照常监听，
/// 于是出口探测（走 127.0.0.1 代理）依然成功 —— 用户会以为全局模式生效了，
/// 实际上整机流量一点没进隧道。必须看网卡本身。
#[cfg(windows)]
fn tun_adapter_up() -> bool {
    let out = match proxy_free_command("netsh")
        .args(["interface", "show", "interface"])
        .output()
    {
        Ok(o) => o,
        Err(_) => return false,
    };
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines().any(|line| {
        line.contains(TUN_DEVICE)
            && (line.contains("Connected") || line.contains("已连接") || line.contains("已启用"))
    })
}

#[cfg(not(windows))]
fn tun_adapter_up() -> bool {
    false
}

/// 等 TUN 网卡起来（mihomo 建适配器 + 下发路由通常 1~3 秒）
fn wait_tun_adapter(timeout: Duration) -> bool {
    let started = std::time::Instant::now();
    while started.elapsed() < timeout {
        if tun_adapter_up() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    tun_adapter_up()
}

/// 确保 mihomo 找得到 wintun.dll。
///
/// mihomo 自己不内置这个驱动，运行时按「exe 所在目录 → 系统目录 → PATH」找 DLL。
/// AnTun 不重打包 wintun（GPLv2 二进制，不随 MIT 项目分发），而是复用本机已有副本：
/// 装了 Cloudflare WARP / WireGuard 的机器上一定有，复制一份到核心目录即可。
fn ensure_wintun(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_dir(app)?;
    let dst = dir.join("wintun.dll");
    if dst.exists() {
        return Ok(dst);
    }
    #[cfg(windows)]
    {
        let mut candidates: Vec<PathBuf> = Vec::new();
        for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Ok(base) = std::env::var(var) {
                candidates.push(PathBuf::from(&base).join("Cloudflare").join("Cloudflare WARP").join("wintun.dll"));
                candidates.push(PathBuf::from(&base).join("WireGuard").join("wintun.dll"));
            }
        }
        if let Ok(sys) = std::env::var("SystemRoot") {
            candidates.push(PathBuf::from(sys).join("System32").join("wintun.dll"));
        }
        for src in candidates {
            if src.exists() {
                std::fs::copy(&src, &dst).map_err(|e| format!("复制 wintun.dll 失败: {}", e))?;
                return Ok(dst);
            }
        }
    }
    Err("TUN 需要 wintun.dll 驱动：本机没有找到（装了 Cloudflare WARP 或 WireGuard 的机器会自带）。请安装其一，或把 wintun.dll 放到数据目录后重试。".into())
}

/// 提权重启时新实例带的标记参数：告诉新进程「你是被旧实例提权拉起来的」。
const RELAUNCH_ARG: &str = "--elevated-relaunch";
/// 新实例要等待退出的旧进程 pid。
pub(crate) const RELAUNCH_WAIT_ARG: &str = "--elevated-wait-pid=";

/// 启动阶段的诊断日志。
///
/// 提权重启的进程是 ShellExecuteW 拉起的独立进程，没有控制台，stderr 无处可看；
/// 出问题时只能靠这个文件回溯（`%APPDATA%\com.antun.client\relaunch.log`）。
pub fn boot_log(msg: &str) {
    let Some(dir) = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("com.antun.client"))
    else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join("relaunch.log");
    // 只保留最近的一段：超过 64 KB 就清空重写，避免长期使用后无限增长
    if std::fs::metadata(&path).map(|m| m.len() > 64 * 1024).unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path)
    {
        use std::io::Write;
        let _ = writeln!(f, "[{}] {}", ms, msg);
    }
}

/// 把 panic 也写进启动日志，避免面板进程崩溃后完全无迹可查。
pub fn install_panic_log() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        boot_log(&format!("PANIC {}", info));
        default_hook(info);
    }));
}

/// 本次启动是否由「以管理员身份重启」发起，并返回需要等待退出的旧进程 pid。
///
/// 旧实例在 ShellExecuteW 返回后才退出，而新实例可能已经起来了：如果不先等旧进程
/// 真正结束，新实例会撞上单实例插件被判定为二次启动直接退掉，旧实例随后也退出，
/// 结果一个进程都不剩（表现为「点了以管理员身份重启，应用没起来」）。
pub fn pending_relaunch_pid() -> Option<u32> {
    std::env::args()
        .find_map(|a| a.strip_prefix(RELAUNCH_WAIT_ARG).and_then(|v| v.parse::<u32>().ok()))
}

/// 等待指定进程退出，最多 `timeout`。用于提权重启时等旧实例释放单实例锁与 WebView2 数据目录。
pub fn wait_for_process_exit(pid: u32, timeout: std::time::Duration) {
    let started = std::time::Instant::now();
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, WAIT_OBJECT_0, WAIT_TIMEOUT,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };
        const WAIT_FAILED: u32 = 4294967295;
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            boot_log(&format!(
                "wait pid={} OpenProcess failed err={}",
                pid,
                GetLastError()
            ));
            return;
        }
        let rc = WaitForSingleObject(handle, timeout.as_millis() as u32);
        boot_log(&format!(
            "wait pid={} rc={}{} elapsed={}ms",
            pid,
            rc,
            if rc == WAIT_OBJECT_0 {
                " (exited)"
            } else if rc == WAIT_TIMEOUT {
                " (timeout)"
            } else if rc == WAIT_FAILED {
                " (failed)"
            } else {
                ""
            },
            started.elapsed().as_millis()
        ));
        CloseHandle(handle);
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, timeout);
    }
}

/// 以管理员身份重启本应用。
///
/// TUN 模式必须提权才能建虚拟网卡。用 ShellExecuteW 的 runas 动词拉起同一份 exe，
/// 并把当前 pid 一起传过去：新实例启动时会先等旧进程退出，再继续初始化。
/// 如果用户取消了 UAC，ShellExecuteW 返回错误码，此时保持当前实例运行。
#[tauri::command]
pub fn relaunch_elevated(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let exe = std::env::current_exe().map_err(|e| format!("定位程序: {}", e))?;
        let verb: Vec<u16> = "runas\0".encode_utf16().collect();
        let file: Vec<u16> = exe.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let params: Vec<u16> = format!("{} {}{}", RELAUNCH_ARG, RELAUNCH_WAIT_ARG, std::process::id())
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                params.as_ptr(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (rc as isize) <= 32 {
            return Err(format!("提权启动被拒绝（错误码 {}）", rc as isize));
        }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("仅 Windows 支持以管理员身份重启".into())
    }
}

/// 是否是「以管理员身份重启」拉起来的新实例（此时不注册单实例插件）。
pub fn is_elevated_relaunch() -> bool {
    std::env::args().any(|a| a == RELAUNCH_ARG)
}

#[tauri::command]
pub fn elevated_status() -> bool {
    is_elevated()
}

/// 上次异常退出留下的代理快照：启动时自动还原，避免指向已死掉的本地端口。
pub fn restore_orphan_proxy(app: &AppHandle) {
    if proxy_snapshot_path(app).map(|p| p.exists()).unwrap_or(false) {
        let _ = restore_system_proxy(app);
    }
}

/// 统一停止核心子进程。
fn stop_child(state: &CoreState) {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    close_job(state);
}

/// 结束与本 App 同路径的所有残留 mihomo 进程（不动用户自己装的其它内核）。
///
/// 只按 exe 完整路径匹配，避免误杀用户正在用的别的代理客户端。
fn kill_stale_core(app: &AppHandle) {
    let Ok(exe) = core_path(app) else { return };
    let pids = crate::appicon::pids_with_exe(&exe);
    if pids.is_empty() {
        return;
    }
    for pid in pids {
        let _ = proxy_free_command("taskkill.exe")
            .args(["/F", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    // 给系统一点时间回收监听套接字，避免紧接着的绑定撞上 TIME_WAIT。
    // 这个等待只在真的杀掉残留核心时才需要 —— 平时没有残留就直接返回，
    // 不该在每次连接都固定付 400ms（这是纯等待，什么也没做）。
    std::thread::sleep(Duration::from_millis(180));
}

/// 把核心进程放进「随主进程一起结束」的 Job 对象。
///
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`：最后一个句柄关闭时（含主程序被强杀、
/// 崩溃、任务管理器结束进程）系统会一并结束子进程，不留孤儿核心。
/// 失败时静默降级为普通子进程，不影响连接。
#[cfg(windows)]
pub(crate) fn bind_child_to_job(child: &Child) -> Option<isize> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set == 0 {
            let _ = CloseHandle(job);
            return None;
        }
        let handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        if AssignProcessToJobObject(job, handle) == 0 {
            let _ = CloseHandle(job);
            return None;
        }
        Some(job as isize)
    }
}

#[cfg(not(windows))]
pub(crate) fn bind_child_to_job(_child: &Child) -> Option<isize> {
    None
}

/// 关闭 Job 句柄：KILL_ON_JOB_CLOSE 生效，句柄所属的子进程会被系统结束。
pub(crate) fn close_job_handle(handle: isize) {
    #[cfg(windows)]
    unsafe {
        let _ = windows_sys::Win32::Foundation::CloseHandle(
            handle as windows_sys::Win32::Foundation::HANDLE,
        );
    }
    #[cfg(not(windows))]
    let _ = handle;
}

fn close_job(state: &CoreState) {
    if let Ok(mut guard) = state.job.lock() {
        if let Some(handle) = guard.take() {
            close_job_handle(handle);
        }
    }
}

/// 供内核更新命令判断是否有正在运行的隧道，避免替换被占用的 exe。
pub fn is_running(state: &tauri::State<'_, CoreState>) -> bool {
    state.child.lock().map(|guard| guard.is_some()).unwrap_or(false)
}

/// 查找随安装包内置的资源文件（兼容 resources/ 子目录与根目录两种布局）
pub(crate) fn bundled_resource_path(app: &AppHandle, name: &str) -> Option<PathBuf> {
    let base = app.path().resource_dir().ok()?;
    [base.join("resources").join(name), base.join(name)]
        .into_iter()
        .find(|p| p.is_file())
}

/// 把内置的 Psiphon 配套文件复制到用户数据目录，供后续启用 Psiphon 出口时直接使用。
pub fn ensure_bundled_extras(app: &AppHandle) {
    let Ok(dir) = app_dir(app) else { return };
    for name in ["psiphon.exe", "client.config", "server_list.dat", "GPL-3.0.txt"] {
        let dest = dir.join(name);
        if dest.exists() {
            continue;
        }
        if let Some(src) = bundled_resource_path(app, name) {
            let _ = std::fs::copy(src, dest);
        }
    }
}

/// 取得 mihomo 核心：优先用安装包内置文件，缺失时才走网络下载。
pub(crate) fn download_core(app: &AppHandle) -> Result<PathBuf, String> {
    let dest = core_path(app)?;
    if dest.exists() {
        return Ok(dest);
    }
    let dir = app_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create dir: {}", e))?;

    if let Some(src) = bundled_resource_path(app, "mihomo.exe") {
        std::fs::copy(src, &dest).map_err(|e| format!("复制内置核心: {}", e))?;
        return Ok(dest);
    }

    let name = format!("mihomo-windows-amd64-compatible-{}.zip", MIHOMO_VERSION);
    let file_name = format!("mihomo-{}.zip", MIHOMO_VERSION);
    let zip_path = dir.join(&file_name);
    let url_origin = format!("{}{}/{}", GH_ORIGIN, MIHOMO_VERSION, name);
    let url_proxy = format!("{}{}", GH_PROXY, url_origin);

    let curl = || -> Result<bool, String> {
        let status = hidden_command("curl.exe")
            .args([
                "-sL", "--fail", "--max-time", "180", "--retry", "2",
                "-o", zip_path.to_string_lossy().as_ref(),
                url_proxy.as_str(),
            ])
            .status()
            .map_err(|e| format!("curl: {}", e))?;
        Ok(status.success())
    };

    if !curl()? {
        // 镜像失败回退源站
        let status = hidden_command("curl.exe")
            .args([
                "-sL", "--fail", "--max-time", "180", "--retry", "2",
                "-o", zip_path.to_string_lossy().as_ref(),
                url_origin.as_str(),
            ])
            .status()
            .map_err(|e| format!("curl origin: {}", e))?;
        if !status.success() {
            return Err("核心下载失败：镜像与源站均不可达，请检查网络后重试".into());
        }
    }

    // 解压出 exe（仅用 PowerShell 内置 Expand-Archive，无第三方依赖）
    let extract_dir = dir.join("core-extract");
    let _ = std::fs::remove_dir_all(&extract_dir);
    let ps = format!(
        "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
        zip_path.to_string_lossy(),
        extract_dir.to_string_lossy(),
    );
    let status = hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
        .status()
        .map_err(|e| format!("unzip: {}", e))?;
    if !status.success() {
        return Err("核心解压失败".into());
    }

    // 找到 exe 并搬到目标位置
    let mut found: Option<PathBuf> = None;
    if let Ok(entries) = std::fs::read_dir(&extract_dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().map(|x| x == "exe").unwrap_or(false) {
                found = Some(p);
                break;
            }
        }
    }
    let exe = found.ok_or("解压后未找到 mihomo.exe")?;
    std::fs::copy(&exe, &dest).map_err(|e| format!("copy core: {}", e))?;
    let _ = std::fs::remove_dir_all(&extract_dir);
    let _ = std::fs::remove_file(&zip_path);
    Ok(dest)
}

/// 生成一条 WireGuard 出站。dialer-proxy 非空时即为内层隧道。
fn wg_proxy(
    name: &str,
    private_key: &str,
    peer: &str,
    ip: &str,
    host: &str,
    port: u16,
    mtu: u16,
    dialer: Option<&str>,
) -> String {
    let mut s = format!(
        r#"  - name: "{name}"
    type: wireguard
    private-key: "{private_key}"
    ip: {ip}
    peers:
      - server: {host}
        port: {port}
        public-key: "{peer}"
        allowed-ips: ['0.0.0.0/0']
        persistent-keepalive: 25
    mtu: {mtu}
    udp: true
"#
    );
    if let Some(d) = dialer {
        s.push_str(&format!(
            "    dialer-proxy: \"{}\"\n    remote-dns-resolve: true\n    dns: ['8.8.8.8', '1.1.1.1', '1.0.0.1']\n",
            d
        ));
    }
    s
}

/// 生成一条 MASQUE 出站。network=h2 对应 MASQUE H2，否则为 H3/QUIC。
fn masque_proxy(name: &str, cred: &WarpCredential, mtu: u16, network_h2: bool, dialer: Option<&str>) -> String {
    let mut s = format!(
        r#"  - name: "{name}"
    type: masque
    server: {server}
    port: {mport}
    sni: {sni}
    private-key: "{private_key}"
    public-key: "{public_key}"
    ip: {v4}
    congestion-controller: bbr
    ip-stack:
      mode: gvisor
    handshake-timeout: 5
    mtu: {mtu}
    udp: true
    remote-dns-resolve: true
    dns: ['8.8.8.8', '1.1.1.1', '1.0.0.1']
"#,
        server = MASQUE_SERVER,
        sni = MASQUE_SNI,
        mport = MASQUE_PORT,
        private_key = cred.masque_private_key,
        public_key = cred.masque_public_key,
        v4 = cred.address_v4,
    );
    if network_h2 {
        s.push_str("    network: h2\n");
    }
    if let Some(d) = dialer {
        s.push_str(&format!("    dialer-proxy: \"{}\"\n", d));
    }
    s
}

/// 内网域名后缀的默认集合（用户填了「内网域名后缀」就整份替换）。
///
/// 为什么需要这些：`nameserver` 里只有 1.1.1.1 / 8.8.8.8，公网解析器对
/// `nas.lan`、`router.home` 这类名字只会回 NXDOMAIN —— 内网设备在浏览器里
/// 一律打不开，而 IP 直连又是通的，看起来像「DNS 坏了」。
const LAN_DNS_SUFFIXES: [&str; 7] =
    ["lan", "local", "home", "home.arpa", "internal", "intranet", "localdomain"];

/// 校验内网 DNS 地址：只接受裸 IP 字面量。
///
/// 这段字符串直接拼进 YAML，用户手滑贴进一个 DoH URL 或带引号的地址就能让整份
/// 配置解析失败（内核起不来 = 连不上），因此非 IP 一律丢弃而不是原样透传。
fn lan_dns_addr(raw: &str) -> Option<std::net::IpAddr> {
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    t.parse::<std::net::IpAddr>().ok()
}

/// 清洗内网域名后缀：容忍用户写 `*.lan`、`+.lan`、`.lan`、大写与多余分隔符。
///
/// 返回空表示「没填」，调用方回落到 `LAN_DNS_SUFFIXES`；非法字符整条丢弃，
/// 理由同上 —— 这里只允许出现在域名里的字符。
fn lan_suffixes(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in raw.split(|c| c == ',' || c == ';' || c == ' ' || c == '\n' || c == '\r') {
        let s = part
            .trim()
            .trim_start_matches("*.")
            .trim_start_matches("+.")
            .trim_matches('.')
            .to_ascii_lowercase();
        if s.is_empty() || s.len() > 64 {
            continue;
        }
        if !s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.') {
            continue;
        }
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

/// 构建 DNS 段。
/// preset 使用 IP 形式的 DoH（无需本地引导解析），配合 respect-rules 让解析走隧道；
/// guard 开启 fake-ip，浏览器只把域名交给核心，避免系统 DNS 明文外泄。
///
/// `lan_dns` 非空时，内网域名后缀改由它解析（见 `LAN_DNS_SUFFIXES`）。注意
/// `nameserver-policy` 是 YAML 顶层键、只能出现一次，所以内网与国内两组策略
/// 必须拼进同一个块 —— 各写一份会让内核直接拒绝启动。
fn render_dns(
    dns_mode: &str,
    dns_custom: &str,
    guard: bool,
    ipv6: bool,
    cn_policy: bool,
    cn_rule_set: bool,
    lan_dns: &str,
    lan_dns_suffix: &str,
) -> String {
    if dns_mode == "off" {
        return String::new();
    }
    let mut servers: Vec<String> = if dns_mode == "custom" {
        dns_custom
            .split(|c| c == ',' || c == '\n' || c == '\r' || c == ' ' || c == ';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        vec![
            "https://1.1.1.1/dns-query".to_string(),
            "https://8.8.8.8/dns-query".to_string(),
        ]
    };
    if servers.is_empty() {
        servers.push("https://1.1.1.1/dns-query".to_string());
    }

    // 内网 DNS 只在用户显式填了地址时起作用：没填就完全不碰 DNS 策略，
    // 免得给默认配置凭空加一层「猜后缀」的行为。
    let lan_ip = lan_dns_addr(lan_dns);
    let mut suffixes = if lan_ip.is_some() { lan_suffixes(lan_dns_suffix) } else { Vec::new() };
    if lan_ip.is_some() && suffixes.is_empty() {
        suffixes = LAN_DNS_SUFFIXES.iter().map(|s| s.to_string()).collect();
    }

    let mut s = String::from("dns:\n  enable: true\n");
    s.push_str(&format!("  ipv6: {}\n", ipv6));
    s.push_str("  respect-rules: true\n");
    s.push_str("  default-nameserver:\n");
    for d in BOOTSTRAP_DNS {
        s.push_str(&format!("    - {d}\n"));
    }
    // 代理服务器（订阅节点）地址的解析器。订阅里写域名而不是 IP 很常见，
    // 而这一步发生在**隧道建立之前**，只能用直连可用的解析器：
    // 之前的 8.8.8.8 / 1.1.1.1 明文在丢 53/udp 的网络里必然超时，节点地址解析
    // 不出来就整个连不上，报错只有「连接超时」，几乎无法定位。
    // 与国内域名同口径：DoH 优先（443/tcp，穿透性最好），明文兜底。
    s.push_str("  proxy-server-nameserver:\n");
    for d in CN_DNS_DOH.iter().chain(CN_DNS_PLAIN.iter()) {
        s.push_str(&format!("    - {d}\n"));
    }
    if guard {
        s.push_str(
            "  enhanced-mode: fake-ip\n  fake-ip-range: 198.18.0.1/16\n  fake-ip-filter:\n    - '*.lan'\n    - '*.local'\n    - '+.msftconnecttest.com'\n    - '+.msftncsi.com'\n    - 'localhost.ptlogin2.qq.com'\n",
        );
        // 内网域名不能拿假 IP：fake-ip 只保留域名映射，真正连出去要解析出内网地址
        // 才能落在 lan 规则集上直连。`*.lan` 只覆盖一级，这里按后缀补 `+.x`。
        for suf in &suffixes {
            s.push_str(&format!("    - '+.{}'\n", suf));
        }
    }
    s.push_str("  nameserver:\n");
    for d in servers {
        s.push_str(&format!("    - {}\n", d));
    }
    // 「国内直连」模式下，国内域名必须用国内解析器：nameserver 里只有国外 DoH，
    // respect-rules 又会把它钉在隧道上，于是「直连的站」仍要绕代理做一次 DNS，
    // 拿到的还是境外 CDN 节点 —— 连接直连了但一点没快。
    // 用 nameserver-policy 按域名分流，policy 优先于 nameserver，境外域名不受影响。
    //
    // 内网域名同样走 policy（交给用户自己的 DNS）。两者共用一个 `nameserver-policy:`
    // 头：YAML 顶层键写两次会让内核报 `mapping key already defined` 并拒绝启动，
    // 1.9.36 的阻断级故障就是这么来的。
    let mut policy = String::new();
    if let Some(ip) = &lan_ip {
        policy.push_str("    # 内网域名 → 内网解析器：公网 DoH 对 nas.lan 只会回 NXDOMAIN\n");
        for suf in &suffixes {
            policy.push_str(&format!("    \"+.{}\": [{}]\n", suf, ip));
        }
    }
    if cn_policy {
        // 列表顺序即尝试顺序：先 DoH（443/tcp，穿透性最好），再明文 UDP 兜底。
        // mihomo 只在当前项**超时**后才试下一项，所以把慢的明文放最后。
        let mut list: Vec<String> = CN_DNS_DOH.iter().map(|s| s.to_string()).collect();
        list.extend(CN_DNS_PLAIN.iter().map(|s| s.to_string()));
        let joined = list.join(", ");
        if cn_rule_set {
            // 一份清单同时驱动路由与 DNS。11 万条域名逐条铺 policy 会让 dns 段涨到
            // 4 MB 以上，且每次启停都要重新解析；`rule-set:` 引用只需一行。
            policy.push_str(&format!(
                "    # 国内域名 → 国内解析器（DoH 优先，明文兜底；引用 rule-providers 里的 cn-domain）\n    \"rule-set:cn-domain\": [{}]\n",
                joined
            ));
        } else {
            // 回落路径：规则集不可用时逐条展开（仅测试与降级场景会走到）
            policy.push_str(
                "    # 国内域名 → 国内解析器（DoH 优先，明文兜底；直连，见 rules 里的 CN_DNS 段）\n",
            );
            for d in crate::cn_direct::domains() {
                policy.push_str(&format!("    \"+.{}\": [{}]\n", d, joined));
            }
        }
    }
    if !policy.is_empty() {
        s.push_str("  nameserver-policy:\n");
        s.push_str(&policy);
    }
    s
}

/// 用户自定义规则（规则页「添加规则」+ 直连/代理域名，前端已过滤成生效的那些）。
///
/// 只承载用户显式配置；内置规则（内网直连、DOMAIN-SUFFIX local、MATCH）由
/// `render_config` 硬编码，不进这里 —— 两处都写会重复，而且用户关掉内置开关时
/// 也拦不住硬编码那份（内网直连是兜底，关掉会直接断局域网访问）。
#[derive(serde::Deserialize, Clone, Debug)]
pub struct UserRule {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub policy: String,
}

// 不含 GEOSITE：本项目刻意不带 geosite 数据文件（避免首次下载失败），
// 写了这条规则内核会因缺数据加载失败 —— 用户看到的是「连不上」，没有别的线索。
const USER_RULE_TYPES: [&str; 5] = [
    "DOMAIN-SUFFIX",
    "DOMAIN-KEYWORD",
    "IP-CIDR",
    "PROCESS-NAME",
    "MATCH",
];
const USER_RULE_POLICIES: [&str; 3] = ["DIRECT", "WARP", "REJECT"];

/// 把用户规则渲染成 rules 段的行。
///
/// 返回 `(非 MATCH 行, MATCH 行)`：MATCH 必须整体排在最后，否则它后面的规则
/// 永远命中不到；用户写了 MATCH 就用用户的，没写则回落到默认的 `MATCH,PROXY`。
///
/// 校验口径与前端 `engine/userRules.ts` 一致，这里再审一遍是因为配置是最终产物：
/// 一条含逗号或换行的取值就能让整份 YAML 解析失败，内核起不来 = 连不上。
#[allow(clippy::type_complexity)]
fn render_user_rules(rules: &[UserRule]) -> (String, Option<String>) {
    let mut body = String::new();
    let mut catch_all: Option<String> = None;

    for r in rules {
        let kind = r.kind.trim().to_ascii_uppercase();
        let policy = r.policy.trim().to_ascii_uppercase();
        if !USER_RULE_TYPES.contains(&kind.as_str()) || !USER_RULE_POLICIES.contains(&policy.as_str()) {
            continue;
        }
        if kind == "MATCH" {
            // 多条 MATCH 只认第一条：后面的本来也命中不到
            if catch_all.is_none() {
                catch_all = Some(format!("  - MATCH,{policy}\n"));
            }
            continue;
        }
        let value = r.value.trim();
        // 逗号会多拆出一段、换行会截断整份 YAML、`#` 后面全被当注释吃掉
        if value.is_empty() || value.chars().any(|c| c == ',' || c == '#' || c == '\n' || c == '\r') {
            continue;
        }
        // IP-CIDR 不带 no-resolve 会先把域名解析成 IP 再匹配，等于给每条连接
        // 多一次 DNS 查询；用户写 IP 段的本意基本都是「按目标地址分流」。
        if kind == "IP-CIDR" {
            body.push_str(&format!("  - {kind},{value},{policy},no-resolve\n"));
        } else {
            body.push_str(&format!("  - {kind},{value},{policy}\n"));
        }
    }
    (body, catch_all)
}

/// 渲染 mihomo 配置：支持 WG / AWG / GOOL / MASQUE H3 / H2 / in-MASQUE。
/// 不依赖 GEOSITE/GEOIP 数据文件，避免首次下载失败；「国内直连」用内置静态清单
/// （`cn_direct.rs`）实现同样的效果。
#[allow(clippy::too_many_arguments)]
fn render_config(
    cred: &WarpCredential,
    protocol: &str,
    port: u16,
    api_port: u16,
    mtu: u16,
    allow_lan: bool,
    front_config: Option<&str>,
    dns_mode: &str,
    dns_custom: &str,
    // 内网 DNS 地址（空 = 不接管内网域名解析）与内网域名后缀（空 = 内置默认）
    lan_dns: &str,
    lan_dns_suffix: &str,
    dns_guard: bool,
    ip_family: &str,
    sub_exit: &str,
    sub_via_warp: bool,
    psiphon_socks_port: Option<u16>,
    capture_mode: &str,
    ad_block: bool,
    // 代理模式：custom（默认，全部走代理）/ bypass-mainland（国内域名直连）/ global
    proxy_mode: &str,
    // 用户自定义规则：只有 custom 模式会带内容（见前端 buildUserRules）
    user_rules: &[UserRule],
    // 规则集目录：`core_connect` 建连前把三份清单落盘后传入；None 表示落盘失败，
    // 退回硬编码内网段（不带国内判据），保证仍能上网。
    rules_dir: Option<&str>,
    api_secret: &str,
) -> String {
    let effective_mtu = if mtu > 0 { mtu } else { 1280 };
    let allow_lan_str = if allow_lan { "true" } else { "false" };
    // 局域网共享必须真的监听对外地址：此前 allow-lan 写 true、bind-address 却固定
    // 127.0.0.1，内核只绑回环，别的设备根本连不上（开关等于摆设）。
    // 注意不能用 "*"：YAML 里 '*' 是别名标记，内核会直接报解析错误。
    let bind_addr = if allow_lan { "0.0.0.0" } else { "127.0.0.1" };
    let ipv6 = ip_family != "v4";
    let cn_direct = proxy_mode == "bypass-mainland";
    let dns_block = render_dns(
        dns_mode,
        dns_custom,
        dns_guard,
        ipv6,
        cn_direct,
        rules_dir.is_some(),
        lan_dns,
        lan_dns_suffix,
    );
    // 隧道侧的解析器（1.1.1.1 / 8.8.8.8）流量仍跟随隧道（与 1.7.1 一致），
    // 只有内网/国内解析器需要单独放直连。
    // 1.7.8 中途曾把 1.1.1.1 / 8.8.8.8 强制 DIRECT 以避免「DNS 自举死锁」，
    // 但在 1.1.1.1 被封锁的网络里，DoH 直连必然超时：即使 WG 隧道已经建立，
    // 也解析不了 www.cloudflare.com 去做 trace，最终被误判成「隧道未建立」。
    // 2026-11-28 本机实测：1.1.1.1 / 8.8.8.8 的 UDP 与 DoH 均不可达，
    // 而 1.7.1（解析器走隧道）可正常连接。握手走 IP 端点、不依赖 DNS，
    // 隧道起来后 PROXY DNS 即可用，不存在真正的死锁。
    let dns_rules = if dns_block.is_empty() {
        String::new()
    } else {
        let mut r = String::new();
        // 内网 DNS 必须直连：respect-rules 下它若命中 MATCH 就会绕进隧道，而隧道
        // 另一头根本到不了内网 DNS —— 内网域名解析直接超时，比之前更糟。
        if let Some(ip) = lan_dns_addr(lan_dns) {
            let bits = if ip.is_ipv6() { 128 } else { 32 };
            r.push_str(&format!("  - IP-CIDR,{}/{},DIRECT,no-resolve\n", ip, bits));
        }
        // 解析器地址无条件放行直连（与模式无关）：`proxy-server-nameserver`
        // 解析订阅节点域名时，隧道往往还没建立，命中 MATCH 走 PROXY 就是死锁 ——
        // 节点地址解析不出来 → 连不上 → 更不会有隧道。国内域名解析同样需要它们：
        // respect-rules 下不放行就会绕进隧道，等于没换解析器（还多一跳）。
        // DoH 走 443/tcp，明文走 53/udp，IP-CIDR 不区分端口，一套规则覆盖两者。
        for ip in CN_DNS_DIRECT {
            r.push_str(&format!("  - IP-CIDR,{}/32,DIRECT,no-resolve\n", ip));
        }
        r
    };
    // 订阅节点作为最终出口时，WARP 只作为前置（可选）
    let node_exit = front_config.is_some() && sub_exit == "node";
    // 订阅模式的节点固定命名为 SUB-NODE：WARP 出口时作为最外层 dialer-proxy，节点出口时即最终出站
    let front_name = front_config.filter(|_| !node_exit).map(|_| "SUB-NODE");
    let (mut proxies, mut outbound) = match protocol {
        // GOOL = XEHN 的 wwarp：两层 WARP 隧道，内层通过 dialer-proxy 走外层
        "gool" => (
            format!(
                "{}{}",
                wg_proxy(
                    "WARP OUTER", &cred.private_key, &cred.peer_public_key, &cred.address_v4,
                    &cred.endpoint_host, cred.endpoint_port, effective_mtu, front_name,
                ),
                wg_proxy(
                    "WARP INNER", &cred.inner_private_key, &cred.peer_public_key, &cred.address_v4,
                    &cred.inner_endpoint_host, cred.inner_endpoint_port, 1220, Some("WARP OUTER"),
                ),
            ),
            "WARP INNER",
        ),
        // MASQUE in MASQUE：外层 H3 承载内层 H3
        "masque-mm" => (
            format!(
                "{}{}",
                masque_proxy("MASQUE OUTER", cred, effective_mtu, false, front_name),
                masque_proxy("MASQUE INNER", cred, effective_mtu, false, Some("MASQUE OUTER")),
            ),
            "MASQUE INNER",
        ),
        "masque" => (masque_proxy("WARP", cred, effective_mtu, false, front_name), "WARP"),
        "masque-h2" => (masque_proxy("WARP", cred, effective_mtu, true, front_name), "WARP"),
        _ => (
            wg_proxy(
                "WARP", &cred.private_key, &cred.peer_public_key, &cred.address_v4,
                &cred.endpoint_host, cred.endpoint_port, effective_mtu, front_name,
            ),
            "WARP",
        ),
    };

    if let Some(front) = front_config {
        if node_exit {
            // 节点作为最终出口：SUB-NODE 直接出站，可选让 WARP 承载节点流量
            let mut node_cfg = front.trim_end().to_string();
            if sub_via_warp {
                node_cfg.push_str("\n    dialer-proxy: \"WARP\"");
            }
            node_cfg.push('\n');
            proxies = format!("{}{}", proxies, node_cfg);
            outbound = "SUB-NODE";
        } else {
            proxies = format!("{}\n{}", front.trim_end(), proxies);
        }
    }

    // Psiphon 出口：最终出站指向它的本地 SOCKS。
    // 此时 WARP/节点仍留在 proxies 里，但没有任何组引用它们，因此不会真的建链。
    if let Some(sp) = psiphon_socks_port {
        if !proxies.ends_with('\n') {
            proxies.push('\n');
        }
        proxies.push_str(&format!(
            "  - {{ name: PSIPHON, type: socks5, server: 127.0.0.1, port: {sp}, udp: false }}\n"
        ));
        outbound = "PSIPHON";
    }

    // TUN 全局模式：整机流量经虚拟网卡进核心，不受「应用是否遵守系统代理」影响。
    //
    // 两个必须注意的点：
    // 1. 建 wintun 适配器、改路由表都要管理员权限。非提权时 mihomo 只会打一行
    //    `Start TUN listening error: Access is denied.` 然后继续提供混合端口 ——
    //    表面上"连上了"，实际没有任何流量进隧道。所以 attempt_connect 会真实检测
    //    网卡是否建立（见 tun_adapter_up），起不来就直接判失败，不做静默降级。
    // 2. dns 关闭时不劫持 53：否则所有查询都被塞进一个停用的解析器，等于把 DNS 掐死。
    let tun_block = if capture_mode == "tun" {
        let hijack = if dns_block.is_empty() {
            String::new()
        } else {
            String::from("  dns-hijack:\n    - any:53\n")
        };
        format!(
            "tun:\n  enable: true\n  device: {TUN_DEVICE}\n  stack: gvisor\n  auto-route: true\n  auto-detect-interface: true\n{hijack}"
        )
    } else {
        String::new()
    };

    // 广告拦截：inline rule-provider + 一条 RULE-SET，放在 MATCH 之前，
    // 与分流模式无关（proxy / tun 都生效）。清单在 adblock.rs，仍随包内置，
    // 不依赖远程规则集；只是不再把上百条 DOMAIN-SUFFIX 逐条铺进 rules。
    //
    // 这里只拿**条目**，不带 `rule-providers:` 头 —— 头统一在下面和国内规则集
    // 拼成一段输出，否则同一个键会出现两次，内核拒绝启动。
    let ad_entries = if ad_block {
        crate::adblock::provider_entries()
    } else {
        String::new()
    };
    let ad_rule = if ad_block {
        crate::adblock::rule()
    } else {
        ""
    };

    // 规则集：三份清单由 `core_connect` 在写配置前落盘（`cn_direct::materialize`），
    // 这里只输出 `rule-providers` 定义和引用行。
    //
    // lan 恒启用 —— 内网直连与分流模式无关，TUN 会把 0.0.0.0/0 全接管，不放行的话
    // 路由器管理页、NAS、投屏全被 MATCH 带走（表现为「连上 VPN 后局域网设备失联」）。
    // 挪进规则集后，规则页对这几条的开关才真正起作用（此前写死在渲染函数里）。
    //
    // cn 判据只在 bypass-mainland 插入，顺序与 Karing 一致：**IP 段在前、域名在后**。
    // IP 段不带 no-resolve，允许对域名做一次真实解析 —— 清单外的长尾国内站靠这一步
    // 被判成直连；代价是每个未命中域名的连接多一次 DNS（走 nameserver-policy 的
    // 国内解析器，不受污染影响）。
    //
    // 强制代理层（proxy）必须排在 cn-ip / cn-domain **之前**：允许解析意味着被墙域名
    // 只要解析到国内 CDN 的 IP 段就会被 cn-ip 抢先判成直连 —— 打不开且不报错。
    let (rule_providers, lan_block, proxy_block, cn_block) = match rules_dir {
        Some(dir) => (
            format!(
"  lan:
    type: file
    behavior: classical
    format: yaml
    path: '{dir}/lan.yaml'
  proxy:
    type: file
    behavior: domain
    format: yaml
    path: '{dir}/proxy.yaml'
  cn-ip:
    type: file
    behavior: ipcidr
    format: yaml
    path: '{dir}/cn-ip.yaml'
  cn-domain:
    type: file
    behavior: domain
    format: yaml
    path: '{dir}/cn-domain.yaml'
"
            ),
            String::from("  - RULE-SET,lan,DIRECT\n"),
            if cn_direct {
                String::from(crate::cn_direct::proxy_rule())
            } else {
                String::new()
            },
            if cn_direct {
                String::from("  - RULE-SET,cn-ip,DIRECT\n  - RULE-SET,cn-domain,DIRECT\n")
            } else {
                String::new()
            },
        ),
        // 落盘失败（磁盘满等）：退回硬编码内网段，不带国内判据 —— 全走代理仍能上网，
        // 比「连不上」好。这种情况由 core_connect 记一条 warn。
        None => (
            String::new(),
            String::from(
                "  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve\n  \
                   - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve\n  \
                   - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve\n  \
                   - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve\n  \
                   - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve\n  \
                   - IP-CIDR,224.0.0.0/4,DIRECT,no-resolve\n  \
                   - DOMAIN-SUFFIX,local,DIRECT\n",
            ),
            String::new(),
            String::new(),
        ),
    };

    // 一个 `rule-providers:` 头顶两组条目：广告（inline）+ 国内分流（file）。
    // YAML 顶层键只能出现一次，各写一份会得到重复键，内核启动直接失败。
    let providers_block = if ad_entries.is_empty() && rule_providers.is_empty() {
        String::new()
    } else {
        format!("rule-providers:\n{ad_entries}{rule_providers}")
    };

    // 用户自定义规则：只认 custom 模式。bypass-mainland / global 由本函数按模式
    // 注入固定规则，这时再插用户规则会和模式语义打架（切了全局却被旧规则截走）。
    // 位置在内网直连之后、广告之前：用户显式写的优先于内置默认行为，
    // 但不能抢在内网 IP 前面（否则配错一条就把局域网访问切断）。
    let (user_body, user_match) = if proxy_mode == "custom" {
        render_user_rules(user_rules)
    } else {
        (String::new(), None)
    };
    // 用户写了 MATCH 就用它兜底，否则回落到默认的「其余全走代理」
    let match_rule = user_match.unwrap_or_else(|| String::from("  - MATCH,PROXY\n"));

    format!(
        r#"# AnTun 自动生成的配置（请勿手动修改）· protocol={protocol}
mixed-port: {port}
bind-address: {bind_addr}
allow-lan: {allow_lan_str}
mode: rule
log-level: warning
ipv6: {ipv6}
external-controller: 127.0.0.1:{api_port}
secret: "{api_secret}"
tcp-concurrent: true
unified-delay: true
# 首页「连接设备」要显示是哪个应用在走 VPN：进程信息只在这项打开后才随
# /connections 的 metadata.processPath 返回（默认的 strict 模式下系统代理进来的
# 连接拿不到 PID）。always 只多一次本地 socket 归属查询，开销可忽略。
find-process-mode: always

{providers_block}{dns_block}
proxies:
{proxies}
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - {outbound}

rules:
{dns_rules}{lan_block}{user_body}{ad_rule}{proxy_block}{cn_block}{match_rule}{tun_block}"#,
        protocol = protocol,
        port = port,
        api_port = api_port,
        ipv6 = ipv6,
        bind_addr = bind_addr,
        api_secret = api_secret,
        dns_block = dns_block,
        dns_rules = dns_rules,
        proxies = proxies,
        outbound = outbound,
        allow_lan_str = allow_lan_str,
        tun_block = tun_block,
        providers_block = providers_block,
        ad_rule = ad_rule,
        lan_block = lan_block,
        proxy_block = proxy_block,
        cn_block = cn_block,
        user_body = user_body,
        match_rule = match_rule,
    )
}

/// 取消正在进行的连接
///
/// 连接链路里最长的两段是「Psiphon 建隧道」和「出口探测」，都只能靠轮询等待。
/// 光置标志不够——正在等的那一轮还得等它自己超时，所以这里同时把两条阻塞源掐掉：
/// Psiphon 子进程一死，它的等待循环立刻返回；核心一停，出口探测的 curl 立刻连接失败。
/// 两者都会让 attempt_connect 在几百毫秒内走到下一个检查点并返回「已取消连接」。
#[tauri::command]
pub fn core_cancel_connect(app: AppHandle) {
    app.state::<CoreState>().cancel.store(true, Ordering::SeqCst);
    crate::psiphon::stop(&app);
    stop_child(app.state::<CoreState>().inner());
    let _ = restore_system_proxy(&app);
}

/// 自更新专用：停核心并还原系统代理。
///
/// **必须在安装包下载、校验都完成之后才调用**。有些网络环境只有连上 VPN 才能访问
/// GitHub，提前断开等于把下载路径一起切断——旧流程「先断开再下载」在这些环境里
/// 永远走不通，用户只能看到下载失败。
pub(crate) fn stop_for_update(app: &AppHandle) {
    if let Some(state) = app.try_state::<CoreState>() {
        stop_child(state.inner());
        // 口令随会话失效：停止后旧口令不再对应任何东西
        if let Ok(mut guard) = state.api_secret.lock() {
            guard.clear();
        }
    }
    // Psiphon 出口与核心同生命周期
    crate::psiphon::stop(app);
    // 安装器会杀掉本进程、走不到退出钩子：代理快照必须现在就还原，
    // 否则装完系统代理仍指向已经消失的本地端口，表现为「装完就没网」
    let _ = restore_system_proxy(app);
}

/// 停止核心进程
#[tauri::command]
pub fn core_stop(app: AppHandle, state: tauri::State<'_, CoreState>) -> Result<(), String> {
    stop_child(state.inner());
    // 口令随会话失效：停止后即便旧端口被别的进程复用，旧口令也不再对应任何东西
    if let Ok(mut guard) = state.api_secret.lock() {
        guard.clear();
    }
    // Psiphon 出口和核心同生命周期：断开连接必须一并结束，否则它会继续占着端口和网络
    crate::psiphon::stop(&app);
    let _ = restore_system_proxy(&app);
    Ok(())
}

/// 检查核心是否已下载
#[tauri::command]
pub fn core_status(app: AppHandle, state: tauri::State<'_, CoreState>) -> Result<bool, String> {
    let exists = core_path(&app)?.exists();
    let running = state
        .child
        .lock()
        .map(|g| g.as_ref().map(|c| c.id() > 0).unwrap_or(false))
        .unwrap_or(false);
    Ok(exists || running)
}

/// mihomo 实时流量快照（累计字节数）
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CoreTraffic {
    /// 当前上传速率，bytes/s
    pub up: u64,
    /// 当前下载速率，bytes/s
    pub down: u64,
    /// 累计上传字节数
    pub up_total: u64,
    /// 累计下载字节数
    pub down_total: u64,
}

/// 直接从核心 REST API 读第一行 /traffic（NDJSON 流），读到就断开。
///
/// 之前这里用 `curl.exe -s --max-time 2 /traffic`：该接口是**长连接流**，
/// curl 会一直等到 2 秒超时才退出；而同步的 `#[tauri::command]` 跑在主线程上，
/// 于是连接后每秒都把窗口消息循环堵住约 2 秒 —— 表现就是点菜单、拖动窗口明显卡顿。
/// 改成直连 127.0.0.1 读一行就返回，通常 1～5ms。
fn read_traffic_line(api_port: u16, secret: &str) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Write as IoWrite};
    use std::net::{SocketAddr, TcpStream};

    let addr = SocketAddr::from(([127, 0, 0, 1], api_port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(600))
        .map_err(|_| "核心流量接口不可用".to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    // 内核配了 secret 后，不带 Authorization 会直接 401（响应体是空对象），
    // 表现为速率恒为 0 —— 必须在这里带上与配置一致的 Bearer 口令。
    let req = format!(
        "GET /traffic HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
        api_port, secret
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("读取流量失败: {}", e))?;

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let mut in_body = false;
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("读取流量失败: {}", e))?;
        if n == 0 {
            break;
        }
        let text = line.trim();
        if !in_body {
            // 跳过响应头（chunked 编码下正文前还会有一行长度）
            if text.is_empty() {
                in_body = true;
            }
            continue;
        }
        if text.starts_with('{') {
            return Ok(text.to_string());
        }
    }
    Err("核心流量接口不可用".into())
}

/// 读取核心 REST API 的流量快照。
///
/// 命令本身是 async 且把阻塞 IO 放进 spawn_blocking：
/// 绝不能让它在主线程上等网络，否则连接期间窗口会周期性卡死。
#[tauri::command]
pub async fn core_traffic(app: AppHandle, api_port: u16) -> Result<CoreTraffic, String> {
    let secret = app
        .state::<CoreState>()
        .api_secret
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let line =
        tauri::async_runtime::spawn_blocking(move || read_traffic_line(api_port, &secret))
            .await
            .map_err(|e| format!("读取流量失败: {}", e))??;
    let value: serde_json::Value =
        serde_json::from_str(&line).map_err(|e| format!("流量数据解析失败: {}", e))?;
    Ok(CoreTraffic {
        up: value.get("up").and_then(|v| v.as_u64()).unwrap_or(0),
        down: value.get("down").and_then(|v| v.as_u64()).unwrap_or(0),
        up_total: value.get("upTotal").and_then(|v| v.as_u64()).unwrap_or(0),
        down_total: value.get("downTotal").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}

/// 单条连接（把核心 /connections 的原始结构投影成界面要用的字段）
///
/// 只保留「谁在连、连到哪、走了哪条规则和节点、用了多少流量」，
/// 原始结构里还有 dscp、sniffHost 等几十个字段，全量传给前端既慢又没必要。
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoreConn {
    pub id: String,
    /// 目标域名；没有域名时退回目标 IP
    pub host: String,
    pub port: String,
    pub network: String,
    /// 进程名（取 processPath 的文件名部分，例如 chrome.exe）
    pub process: String,
    pub rule: String,
    /// 命中的出口（chain 的最后一段），例如 WARP / 节点名
    pub chain: String,
    pub upload: u64,
    pub download: u64,
    pub start: String,
    pub source_ip: String,
}

/// 当前所有经过核心转发的连接 + 会话累计流量
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoreConns {
    pub connections: Vec<CoreConn>,
    pub upload_total: u64,
    pub download_total: u64,
}

/// 读满缓冲区：返回实际读到的字节数。
///
/// 这里不能用 read_exact —— 核心把 JSON 一次性写完后立刻关连接，
/// 而 read_exact 在超时/提前关闭时会丢掉已经读到的部分，导致整段 JSON 解析失败。
fn read_full<R: std::io::Read>(reader: &mut R, buf: &mut [u8]) -> usize {
    let mut filled = 0;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => break,
        }
    }
    filled
}

/// 从核心 REST API 读一个完整 JSON 响应体。
///
/// 与 `/traffic`（NDJSON 长流，读一行就够）不同，`/connections` 是一次性完整对象：
/// Go 的 http 服务在没有 Content-Length 时用 chunked 编码，若直接 read_to_end，
/// 块长度行会混进正文让 serde 解析失败；所以这里按响应头分别处理两种编码。
fn read_api_json(api_port: u16, path: &str, secret: &str) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Read, Write as IoWrite};
    use std::net::{SocketAddr, TcpStream};

    let addr = SocketAddr::from(([127, 0, 0, 1], api_port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(600))
        .map_err(|_| "核心接口不可用".to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
        path, api_port, secret
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("读取核心接口失败: {}", e))?;

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let mut chunked = false;
    let mut content_length: Option<usize> = None;
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("读取核心接口失败: {}", e))?;
        if n == 0 {
            return Err("核心接口无响应".into());
        }
        let text = line.trim_end();
        if text.is_empty() {
            break;
        }
        let lower = text.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("transfer-encoding:") {
            chunked = v.contains("chunked");
        } else if let Some(v) = lower.strip_prefix("content-length:") {
            content_length = v.trim().parse::<usize>().ok();
        }
    }

    let mut body: Vec<u8> = Vec::new();
    if chunked {
        loop {
            line.clear();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                break;
            }
            let size_text = line.trim().split(';').next().unwrap_or("");
            let size = usize::from_str_radix(size_text, 16).unwrap_or(0);
            if size == 0 {
                break;
            }
            let mut buf = vec![0u8; size];
            let read = read_full(&mut reader, &mut buf);
            body.extend_from_slice(&buf[..read]);
            if read < size {
                break;
            }
            // 吃掉块尾 CRLF
            let mut crlf = [0u8; 2];
            let _ = read_full(&mut reader, &mut crlf);
        }
    } else if let Some(len) = content_length {
        let mut buf = vec![0u8; len];
        let read = read_full(&mut reader, &mut buf);
        body.extend_from_slice(&buf[..read]);
    } else {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => body.extend_from_slice(&buf[..n]),
                Err(_) => break,
            }
        }
    }

    String::from_utf8(body).map_err(|e| format!("核心接口编码错误: {}", e))
}

/// 读取当前经过隧道的连接列表（首页「连接设备」）。
///
/// 和 core_traffic 一样是 async + spawn_blocking：这条请求要等核心把整个
/// 连接数组写完，放主线程会周期性卡住窗口。
#[tauri::command]
pub async fn core_connections(app: AppHandle, api_port: u16) -> Result<CoreConns, String> {
    let secret = app
        .state::<CoreState>()
        .api_secret
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let body = tauri::async_runtime::spawn_blocking(move || {
        read_api_json(api_port, "/connections", &secret)
    })
    .await
    .map_err(|e| format!("读取连接失败: {}", e))??;
    let value: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("连接数据解析失败: {}", e))?;

    let text = |v: &serde_json::Value, key: &str| -> String {
        v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
    };

    let mut list: Vec<CoreConn> = Vec::new();
    if let Some(items) = value.get("connections").and_then(|v| v.as_array()) {
        for item in items {
            let meta = item.get("metadata").cloned().unwrap_or(serde_json::Value::Null);
            // 优先域名，其次 sniff 出来的域名，最后退回目标 IP
            let mut host = text(&meta, "host");
            if host.is_empty() {
                host = text(&meta, "sniffHost");
            }
            if host.is_empty() {
                host = text(&meta, "destinationIP");
            }
            // processPath 是完整路径，界面只显示进程名
            let path = text(&meta, "processPath");
            let process = path.rsplit(&['\\', '/'][..]).next().unwrap_or("").to_string();
            let rule_name = text(item, "rule");
            let rule_payload = text(item, "rulePayload");
            let rule = if rule_payload.is_empty() {
                rule_name
            } else if rule_name.is_empty() {
                rule_payload
            } else {
                format!("{}({})", rule_name, rule_payload)
            };
            let chain = item
                .get("chains")
                .and_then(|v| v.as_array())
                .and_then(|a| a.last())
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            list.push(CoreConn {
                id: text(item, "id"),
                host,
                port: text(&meta, "destinationPort"),
                network: text(&meta, "network"),
                process,
                rule,
                chain,
                upload: item.get("upload").and_then(|v| v.as_u64()).unwrap_or(0),
                download: item.get("download").and_then(|v| v.as_u64()).unwrap_or(0),
                start: text(item, "start"),
                source_ip: text(&meta, "sourceIP"),
            });
        }
    }
    // 流量大的排前面：用户最关心的是「谁在占带宽」
    list.sort_by(|a, b| (b.upload + b.download).cmp(&(a.upload + a.download)));

    Ok(CoreConns {
        connections: list,
        upload_total: value.get("uploadTotal").and_then(|v| v.as_u64()).unwrap_or(0),
        download_total: value.get("downloadTotal").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}

/// 保存 WARP 凭证（DPAPI 加密落盘，见 `vault`）
#[tauri::command]
pub fn save_credential(app: AppHandle, cred: WarpCredential) -> Result<(), String> {
    let mut cred = cred;
    // 用户手动导入 = 自备身份，后续不会被自动注册覆盖
    cred.source = "user".into();
    let path = cred_path(&app)?;
    crate::vault::write_json(&path, &cred).map_err(|e| format!("保存凭证: {}", e))
}

/// 内置默认凭证：来自公开 WARP 注册端点生成的免费账户，经本机实测可建立隧道。
/// 作用：新用户安装后无需任何配置即可连接；用户导入自己的凭证后会覆盖它。
pub(crate) const BUILTIN_OUTER_KEY: &str = "AO9FFXpvI2abd29iiuIskLoRg3nkT3j1VGs1M/1cj3s=";
pub(crate) const BUILTIN_WARP_PEER: &str = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
pub(crate) const BUILTIN_INNER_KEY: &str = "4FC385+GIJMWmOwT9e8NcD6WozjEyZePpV2uxhVE3k0=";
pub(crate) const BUILTIN_INNER_HOST: &str = "8.34.70.19";
pub(crate) const BUILTIN_MASQUE_KEY: &str = "MHcCAQEEIOiNkR2CFenP3pkGT6gKbMXdWSEA95DclNVCKs3wP089oAoGCCqGSM49AwEHoUQDQgAEqSoE25D8CGO4Wyb5NdDx0/t+2mPRZN0QALyEsMI4a17HXxzu4Lt4+bB0PsCNeQGAWAvGYpQ/G6Elqn7XCGiZow==";
pub(crate) const BUILTIN_MASQUE_PEER: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEIaU7MToJm9NKp8YfGxR6r+/h4mcG7SxI8tsW8OR1A5tv/zCzVbCRRh2t87/kxnP6lAy0lkr7qYwu+ox+k3dr6w==";

/// 用内置凭证补齐缺失字段，保证嵌套协议开箱可用。
pub(crate) fn fill_defaults(mut cred: WarpCredential) -> WarpCredential {
    if cred.private_key.is_empty() { cred.private_key = BUILTIN_OUTER_KEY.into(); }
    if cred.peer_public_key.is_empty() { cred.peer_public_key = BUILTIN_WARP_PEER.into(); }
    if cred.address_v4.is_empty() { cred.address_v4 = "172.16.0.2".into(); }
    if cred.endpoint_host.is_empty() { cred.endpoint_host = "8.35.211.178".into(); }
    if cred.endpoint_port == 0 { cred.endpoint_port = 2408; }
    if cred.inner_private_key.is_empty() { cred.inner_private_key = BUILTIN_INNER_KEY.into(); }
    if cred.inner_endpoint_host.is_empty() { cred.inner_endpoint_host = BUILTIN_INNER_HOST.into(); }
    if cred.inner_endpoint_port == 0 { cred.inner_endpoint_port = 2408; }
    if cred.masque_private_key.is_empty() { cred.masque_private_key = BUILTIN_MASQUE_KEY.into(); }
    if cred.masque_public_key.is_empty() { cred.masque_public_key = BUILTIN_MASQUE_PEER.into(); }
    cred
}

pub(crate) fn builtin_credential() -> WarpCredential {
    fill_defaults(WarpCredential::default())
}

/// 前端 localStorage 的加密密钥（Base64 的 32 字节）。
///
/// 前端用 WebCrypto AES-GCM 把订阅地址、节点链接、收藏加密后再写 localStorage；
/// 密钥本身不能明文落盘，这里用 DPAPI 保护后存 `storage-key.bin`。
/// 首次调用生成，之后固定 —— 换机器/换用户解不开，属于预期行为（等同于本地数据不可迁移）。
#[tauri::command]
pub fn storage_key(app: AppHandle) -> Result<String, String> {
    let path = app_dir(&app)?.join("storage-key.bin");
    if let Some(existing) = crate::vault::read_text(&path) {
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("生成存储密钥失败: {}", e))?;
    let encoded = {
        use base64::{engine::general_purpose::STANDARD, Engine};
        STANDARD.encode(bytes)
    };
    crate::vault::write_text(&path, &encoded).map_err(|e| format!("保存存储密钥: {}", e))?;
    Ok(encoded)
}

/// 读取凭证：优先用户导入的，否则返回内置默认
#[tauri::command]
pub fn load_credential(app: AppHandle) -> Result<WarpCredential, String> {
    let path = cred_path(&app)?;
    if path.exists() {
        if let Some(cred) = crate::vault::read_json::<WarpCredential>(&path) {
            return Ok(fill_defaults(cred));
        }
    }
    Ok(builtin_credential())
}

/// 一次连接尝试的输入参数（首次尝试与回退重试用同一份）
struct ConnectArgs {
    protocol: String,
    port: u16,
    api_port: u16,
    mtu: u16,
    timeout_sec: u32,
    allow_lan: bool,
    front_config: Option<String>,
    dns_mode: String,
    dns_custom: String,
    /// 内网 DNS（如 192.168.1.1）：非空时内网域名后缀改由它解析
    lan_dns: String,
    /// 内网域名后缀（逗号分隔；空 = 用 LAN_DNS_SUFFIXES 默认集合）
    lan_dns_suffix: String,
    dns_guard: bool,
    ip_family: String,
    sub_exit: String,
    sub_via_warp: bool,
    /// 选定的出口端点（自动择优 / 手动锁定），为空则用凭证注册下发的端点。
    /// 只对 WireGuard 系（wg/awg/gool 外层）生效：MASQUE 端点由 Cloudflare 固定下发。
    endpoint_host: Option<String>,
    endpoint_port: Option<u16>,
    /// Psiphon 出口：开则先拉起 Psiphon 客户端，最终出站改走它的本地 SOCKS
    psiphon: bool,
    /// Psiphon 出口地区（ISO alpha-2，空为自动）
    psiphon_region: String,
    /// 捕获模式：proxy = 只设系统代理；tun = 另建 TUN 虚拟网卡做整机全局
    capture_mode: String,
    /// 广告拦截：把内置广告/追踪域名直接 REJECT（见 adblock.rs）
    ad_block: bool,
    /// 代理模式：custom / bypass-mainland（国内域名直连）/ global
    proxy_mode: String,
    /// 用户自定义规则（规则页 + 直连/代理域名），仅 custom 模式参与渲染
    rules: Vec<UserRule>,
}

/// 真正建立连接：下载核心 → 写配置 → 启动 → 通过代理探测出口
///
/// 凭证失效（导入错密钥、自动注册身份被吊销、内置共享身份被风控）时，
/// 自动回退内置凭证重试一次，并在结果里带上 `fallback` / `fallbackReason`，
/// 避免用户只看到"连接超时"却不知道是凭证的问题。
#[tauri::command]
pub async fn core_connect(
    app: AppHandle,
    _state: tauri::State<'_, CoreState>,
    cred: WarpCredential,
    protocol: String,
    port: u16,
    api_port: u16,
    mtu: u16,
    timeout_sec: u32,
    allow_lan: bool,
    front_config: Option<String>,
    dns_mode: Option<String>,
    dns_custom: Option<String>,
    lan_dns: Option<String>,
    lan_dns_suffix: Option<String>,
    dns_guard: Option<bool>,
    ip_family: Option<String>,
    sub_exit: Option<String>,
    sub_via_warp: Option<bool>,
    endpoint_host: Option<String>,
    endpoint_port: Option<u16>,
    psiphon: Option<bool>,
    psiphon_region: Option<String>,
    capture_mode: Option<String>,
    ad_block: Option<bool>,
    proxy_mode: Option<String>,
    // 用户自定义规则：前端只传生效的那些（非内置 + 已启用 + 已清洗），
    // 原生在 render_user_rules 里再按类型/策略白名单过一遍。
    rules: Option<Vec<UserRule>>,
) -> Result<CoreResult, String> {
    let cred = fill_defaults(cred);
    let src = crate::credential::source_of(&cred).to_string();
    // 每次连接开始都清一次取消标志：上一次的取消不该影响这一次
    app.state::<CoreState>().cancel.store(false, Ordering::SeqCst);
    let args = ConnectArgs {
        protocol,
        port,
        api_port,
        mtu,
        timeout_sec,
        allow_lan,
        front_config,
        dns_mode: dns_mode.unwrap_or_else(|| "preset".into()),
        dns_custom: dns_custom.unwrap_or_default(),
        lan_dns: lan_dns.unwrap_or_default(),
        lan_dns_suffix: lan_dns_suffix.unwrap_or_default(),
        dns_guard: dns_guard.unwrap_or(true),
        ip_family: ip_family.unwrap_or_else(|| "v4".into()),
        sub_exit: sub_exit.unwrap_or_else(|| "warp".into()),
        sub_via_warp: sub_via_warp.unwrap_or(false),
        endpoint_host: endpoint_host.filter(|h| !h.trim().is_empty()),
        endpoint_port: endpoint_port.filter(|p| *p > 0),
        psiphon: psiphon.unwrap_or(false),
        psiphon_region: psiphon_region.unwrap_or_default(),
        capture_mode: capture_mode.unwrap_or_else(|| "proxy".into()),
        ad_block: ad_block.unwrap_or(false),
        proxy_mode: proxy_mode.unwrap_or_else(|| "custom".into()),
        rules: rules.unwrap_or_default(),
    };

    // 连接全过程是同步阻塞的（起 Psiphon 进程、等隧道、起核心、轮询出口），
    // Psiphon 首次启动就要几十秒。直接在 async 命令体里跑会占住运行时线程、
    // 期间界面与 WebView2 都拿不到响应，所以整段丢进阻塞线程池。
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<CoreState>();
        let state = st.inner();
        match attempt_connect(&app, state, &cred, &args) {
            Ok(mut r) => {
                r.credential_source = src;
                Ok(r)
            }
            Err(first_err) => {
                // 用户主动取消：不回退内置凭证，也不该弹「凭证失效」误导用户
                if is_cancelled(&app) {
                    return Ok(CoreResult {
                        error: CANCELLED.into(),
                        credential_source: src,
                        ..Default::default()
                    });
                }
                if src == "builtin" {
                    return Ok(CoreResult {
                        error: first_err,
                        credential_source: src,
                        ..Default::default()
                    });
                }
                // 只有失败原因指向「凭证」时才回退内置共享凭证。
                //
                // 以前是不管什么原因都回退重试一次，代价是等待时间直接翻倍：
                // 前端按「每次尝试 12 秒」换端点的设计被放大成 24 秒，用户设 30 秒
                // 就变成 60 秒；订阅节点不通时回退内置 WARP 更是完全跑偏
                // （那条链路根本没用到凭证，白白多等一轮）。
                let cred_related = {
                    let l = first_err.to_lowercase();
                    [
                        "authentication", "handshake", "bad key", "invalid key",
                        "reserved", "unauthorized", "credential", "认证", "密钥",
                    ]
                    .iter()
                    .any(|k| l.contains(k))
                };
                if !cred_related {
                    return Ok(CoreResult {
                        error: first_err,
                        credential_source: src,
                        ..Default::default()
                    });
                }
                // 当前凭证建立不了隧道 → 回退内置共享凭证再试一次
                let _ = app.emit(
                    "antun-credential",
                    serde_json::json!({
                        "kind": "fallback",
                        "source": "builtin",
                        "ok": true,
                        "error": first_err,
                    }),
                );
                match attempt_connect(&app, state, &builtin_credential(), &args) {
                    Ok(mut r) => {
                        r.credential_source = "builtin".into();
                        r.fallback = true;
                        r.fallback_reason = first_err;
                        Ok(r)
                    }
                    Err(second) => {
                        if is_cancelled(&app) {
                            return Ok(CoreResult {
                                error: CANCELLED.into(),
                                credential_source: "builtin".into(),
                                ..Default::default()
                            });
                        }
                        Ok(CoreResult {
                            error: format!("{}；回退内置凭证仍失败：{}", first_err, second),
                            credential_source: "builtin".into(),
                            fallback: true,
                            fallback_reason: first_err,
                            ..Default::default()
                        })
                    }
                }
            }
        }
    })
    .await
    .map_err(|e| format!("连接任务异常: {}", e))?
}

/// 失败时清理 Psiphon：连接链路上任何一步出错都不该留下一个占着端口的游离客户端。
/// 成功连接时把 keep 置真，进程交还给 state，由 core_stop / 下次连接接管。
struct PsiphonGuard<'a> {
    app: &'a AppHandle,
    keep: bool,
}

impl Drop for PsiphonGuard<'_> {
    fn drop(&mut self) {
        if !self.keep {
            crate::psiphon::stop(self.app);
        }
    }
}

/// 单次尝试：失败一律返回 Err（区分于"成功但结果不完美"），便于上层决定是否回退。
/// 连接阶段播报。
///
/// 连接要经过「准备 → 起内核 → 验证出口」三段，耗时从几百毫秒到几十秒不等
/// （Psiphon 首次启动要下载服务器列表）。只给用户一个转圈的秒表，他不知道
/// 是在正常等待还是卡住了；播报当前阶段至少能让他判断「有在动」。
fn emit_stage(app: &AppHandle, stage: &str) {
    let _ = app.emit("antun-connect-stage", serde_json::json!({ "stage": stage }));
}

fn attempt_connect(
    app: &AppHandle,
    state: &CoreState,
    cred: &WarpCredential,
    a: &ConnectArgs,
) -> Result<CoreResult, String> {
    emit_stage(app, "prepare");
    let mut cred = fill_defaults(cred.clone());
    // 选定的端点覆盖凭证里的默认端点：这是「自动择优 / 手动锁定」真正生效的地方。
    // MASQUE 系不走这里（端点与 SNI 由 Cloudflare 固定下发，改了反而连不上）。
    if !a.protocol.starts_with("masque") {
        if let Some(h) = a.endpoint_host.as_ref() {
            cred.endpoint_host = h.clone();
        }
        if let Some(p) = a.endpoint_port {
            cred.endpoint_port = p;
        }
    }
    let cred = &cred;
    // 1. 先把之前的核心停掉并还原系统代理，避免端口冲突与旧代理残留
    stop_child(state);
    let _ = restore_system_proxy(app);
    // 1.1 再清一次「不在 state 里的同名残留」：上次进程被杀、或升级覆盖安装时，
    // 旧核心可能活下来继续占着混合端口。新核心绑不上就会静默退出，
    // 表面现象是出口探测一直超时，根因全被掩盖。
    kill_stale_core(app);

    // 1.2 TUN 全局模式的前置条件：提权 + wintun 驱动。都在动手之前判掉，
    // 免得已经拉起 Psiphon、写了一半配置才发现建不了网卡。
    if a.capture_mode == "tun" {
        if !is_elevated() {
            return Err("TUN 全局模式需要管理员权限（要给网卡改路由表）。请用「以管理员身份重启」后再连接，或关闭 TUN 改回仅系统代理。".into());
        }
        ensure_wintun(app)?;
    }

    // 1.5 Psiphon 出口：先把它拉起来拿到本地 SOCKS 端口，再渲染配置。
    // 首次启动要下载远程服务器列表（实测约 30 秒），所以用独立的长超时。
    // 失败一律清理（guard），避免留下一个占着端口的孤儿进程。
    let mut psi_guard = PsiphonGuard { app, keep: !a.psiphon };
    let psiphon_port = if a.psiphon {
        psi_guard.keep = false;
        // 首次启动要下载服务器列表（实测约 30 秒），单独播报这一段，
        // 否则界面会一直停在「准备中」，看起来像卡死。
        emit_stage(app, "psiphon");
        if is_cancelled(app) {
            return Err(CANCELLED.into());
        }
        match crate::psiphon::start(
            app,
            &a.psiphon_region,
            Duration::from_secs(crate::psiphon::DEFAULT_TIMEOUT_SECS),
            cancel_flag(state),
        ) {
            Ok(p) => Some(p),
            Err(e) => return Err(if is_cancelled(app) { CANCELLED.into() } else { format!("Psiphon 出口启动失败：{}", e) }),
        }
    } else {
        crate::psiphon::stop(app);
        None
    };

    // 2. 确保核心存在
    if is_cancelled(app) {
        return Err(CANCELLED.into());
    }
    let exe = download_core(app)?;
    ensure_bundled_extras(app);

    // 规则集落盘：配置里写的是绝对路径，必须在写配置和 `-t` 校验之前把三份
    // provider 文件准备好。失败不阻断连接 —— 降级为「不带国内判据」，全走代理。
    //
    // 必须把内核的 home（`-d`）指到 app_dir：mihomo 只允许 file provider 读取
    // home 目录内的文件（SAFE_PATHS 白名单），否则报
    // `path is not subpath of home directory`。规则放在 `<app_dir>/rules/` 正好在内。
    let core_home = app_dir(app).ok().map(|d| d.to_string_lossy().to_string());
    let rules_dir = match core_home.as_deref() {
        Some(home) => match crate::cn_direct::materialize(std::path::Path::new(home).join("rules").as_path()) {
            Ok(p) => Some(p),
            Err(e) => {
                eprintln!("[antun] 规则集落盘失败，本次不含国内直连: {e}");
                None
            }
        },
        None => {
            eprintln!("[antun] 应用目录不可用，本次不含国内直连");
            None
        }
    };

    // 3. 写配置
    // 控制口令：每次连接重新生成。写在配置里交给内核，同时留在进程内供
    // core_traffic / core_connections 带上，未授权请求一律被内核回 401。
    let api_secret = gen_api_secret();
    if let Ok(mut guard) = state.api_secret.lock() {
        *guard = api_secret.clone();
    }
    let cfg = render_config(
        cred,
        &a.protocol,
        a.port,
        a.api_port,
        a.mtu,
        a.allow_lan,
        a.front_config.as_deref(),
        &a.dns_mode,
        &a.dns_custom,
        &a.lan_dns,
        &a.lan_dns_suffix,
        a.dns_guard,
        &a.ip_family,
        &a.sub_exit,
        a.sub_via_warp,
        psiphon_port,
        &a.capture_mode,
        a.ad_block,
        &a.proxy_mode,
        &a.rules,
        rules_dir.as_deref(),
        &api_secret,
    );
    let cfg_path = config_path(app)?;
    std::fs::write(&cfg_path, &cfg).map_err(|e| format!("写配置: {}", e))?;

    // 4. 启动前先校验配置，配置非法直接返回具体错误（避免"正在连接"卡死）
    let mut check_cmd = proxy_free_command(&exe);
    check_cmd.args(["-t", "-f", cfg_path.to_string_lossy().as_ref()]);
    if let Some(h) = &core_home {
        check_cmd.args(["-d", h.as_str()]);
    }
    if let Ok(check) = check_cmd.output() {
        let err_text = String::from_utf8_lossy(&check.stderr);
        if err_text.contains("failed") || err_text.contains("error") {
            let _ = std::fs::remove_file(&cfg_path);
            return Err(format!("核心配置校验失败：{}", err_text.trim()));
        }
    }

    // 5. 启动核心
    if is_cancelled(app) {
        let _ = std::fs::remove_file(&cfg_path);
        return Err(CANCELLED.into());
    }
    // 内核的 stdout/stderr 落到 core.log：配置非法、端口占用、节点握手失败
    // 都会在这里留痕。1.9.18 起改成管道 + 逐行脱敏：直接把文件句柄塞给 Stdio 虽然省事，
    // 但内核日志会带出节点链接里的 UUID、订阅 token，等于在磁盘上攒一份凭据与访问记录。
    let log_sink = core_log_path(app)
        .ok()
        .and_then(|p| std::fs::File::create(p).ok())
        .map(|f| Arc::new(Mutex::new(f)));
    let mut cmd = proxy_free_command(&exe);
    cmd.args(["-f", cfg_path.to_string_lossy().as_ref()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(h) = &core_home {
        cmd.args(["-d", h.as_str()]);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            // 启动失败也要把含凭据的配置删掉，别留在 app data 里
            let _ = std::fs::remove_file(&cfg_path);
            if let Ok(mut guard) = state.api_secret.lock() {
                guard.clear();
            }
            return Err(format!("启动核心: {}", e));
        }
    };
    // 读走 stdout/stderr 并脱敏写盘。必须有人读，否则管道缓冲满了内核会阻塞在写日志上。
    if let Some(sink) = &log_sink {
        if let Some(out) = child.stdout.take() {
            let sink = sink.clone();
            std::thread::spawn(move || crate::redact::pump(out, sink));
        }
        if let Some(err) = child.stderr.take() {
            let sink = sink.clone();
            std::thread::spawn(move || crate::redact::pump(err, sink));
        }
    }
    // 核心进程加入 Job：主程序异常退出时由系统一并结束，避免残留占用端口
    let job = bind_child_to_job(&child);
    if let Ok(mut guard) = state.job.lock() {
        *guard = job;
    }
    if let Ok(mut guard) = state.child.lock() {
        *guard = Some(child);
    }
    // 内核已在跑，接下来是等隧道握手 + 连通性判定，这一段才是真正要等的
    emit_stage(app, "verify");

    // 配置里含节点 UUID / 密码 / REALITY 公钥，属凭据级材料，不该长期留在磁盘。
    // mihomo 启动时同步解析配置并建监听；这里延迟 1.5 秒删除（慢磁盘也够），
    // 后续失败路径会再删一次，删除是幂等的。
    {
        let path = cfg_path.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            let _ = std::fs::remove_file(&path);
        });
    }

    // 5.5 TUN 模式：等虚拟网卡真的建起来再进入出口探测。
    // 网卡没建起来时「走 127.0.0.1 代理」照样能通（那是核心自己的出口），
    // 所以绝不能拿出口探测成功去冒充「全局生效」——这正是这里单独判一次的原因。
    if a.capture_mode == "tun" && !wait_tun_adapter(Duration::from_secs(12)) {
        stop_child(state);
        let _ = restore_system_proxy(app);
        return Err(format!(
            "TUN 网卡 {TUN_DEVICE} 未能建立：请确认以管理员身份运行；若缺 wintun.dll，安装 Cloudflare WARP 或 WireGuard 后重试。"
        ));
    }

    // 6. 等待隧道可用（轮询，直到成功或超时）
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // 等待窗口完全交给调用方：自动择优/订阅候选由前端按「每次尝试一个较短窗口」传入，
    // 失败立刻换下一个端点或节点。这里再硬抬到 30 / 60 秒会让「换下一个」彻底失效
    // ——实测订阅节点不可用时用户要干等一分钟，换端点的意图全被这个 floor 吃掉了。
    // 只保 6 秒下限，避免调用方传 0 或极小值时探测窗口不足（内核冷启动实测 88ms 就绪）。
    let max_wait = a.timeout_sec.max(6) as u64;
    // 订阅节点出口（CF Worker + 优选 IP）：单次探测超时要更短，好在窗口内多试几轮
    let node_exit = a.front_config.is_some() && a.sub_exit == "node";
    let proxy_url = format!("http://127.0.0.1:{}", a.port);
    let mut last_err = String::new();
    // 首轮不睡：核心从 spawn 到 REST 就绪实测只要 88ms，先立刻给它一次机会。
    // 之后按 150 → 250 → 400 → 600(封顶) 退避 —— 隧道刚起来时失败是常态，
    // 前几轮探得密一点能更早撞上可用窗口，而不是每轮都固定赔 600ms。
    let mut backoff = 0u64;
    let mut round: u32 = 0;

    loop {
        // 用户点「取消连接」：立刻收尾，不把这一轮的探测跑完
        if is_cancelled(app) {
            stop_child(state);
            let _ = restore_system_proxy(app);
            return Err(CANCELLED.into());
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if now.saturating_sub(started) >= max_wait {
            break;
        }
        if backoff > 0 {
            std::thread::sleep(Duration::from_millis(backoff));
        }
        round += 1;
        backoff = match round {
            1 => 150,
            2 => 250,
            3 => 400,
            _ => 600,
        };

        // 内核若已退出（端口被占、配置被拒、二进制损坏），继续等探测没有意义：
        // 探测会一直打到别人占着的端口上，最后报成「超时」，根因全被掩盖。
        let exited = {
            let mut guard = state.child.lock().ok();
            guard
                .as_mut()
                .and_then(|g| g.as_mut())
                .and_then(|c| c.try_wait().ok().flatten())
        };
        if let Some(status) = exited {
            let tail = core_log_tail(app, 2);
            stop_child(state);
            let _ = restore_system_proxy(app);
            return Err(if tail.is_empty() {
                format!("内核启动后立即退出（{}），请检查端口 {} 是否被其他程序占用", status, a.port)
            } else {
                format!("内核启动后立即退出（{}）：{}", status, tail)
            });
        }

        // 判据只有一个 204。后端不稳定时用 5 秒单次超时，换取更多次重试机会。
        match probe_online(&proxy_url, 5) {
            Ok(ms) => {
                // 隧道已验证可用：把系统代理指向本地核心，浏览器才会真正走 WARP
                if let Err(e) = set_system_proxy(app, a.port) {
                    stop_child(state);
                    let _ = restore_system_proxy(app);
                    return Err(format!("设置系统代理失败：{}", e));
                }
                // 连接成功：Psiphon 进程交给 state 持有，随 core_stop 一起结束
                psi_guard.keep = true;
                let connected_at_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                // 出口 IP / 归属 / 轮换判定全在后台补，不占用户的上网时间
                enrich_exit_info(
                    app.clone(),
                    proxy_url.clone(),
                    connected_at_ms,
                    if node_exit { 5 } else { 8 },
                );
                return Ok(CoreResult {
                    ok: true,
                    latency: ms,
                    credential_source: String::new(),
                    // 如实回报实际使用的端点，便于前端核对而不是靠猜
                    endpoint_host: cred.endpoint_host.clone(),
                    endpoint_port: cred.endpoint_port,
                    connected_at_ms,
                    ..Default::default()
                });
            }
            Err(e) => last_err = e,
        }
    }

    // 超时：停掉核心并返回原因。
    // 不再武断断言「网络阻断了 WARP 的 UDP 出站」：本机网络可能完全支持 WARP 直连，
    // 超时更多来自端点临时不可达、探测窗口内隧道尚未就绪、或 DNS 解析被旧配置拖累。
    // 这类情况重试一次往往就能连上，所以只给中性、可操作的建议。
    stop_child(state);
    let log_tail = core_log_tail(app, 2);
    let detail = if log_tail.is_empty() {
        last_err.clone()
    } else {
        format!("{}（内核日志：{}）", last_err, log_tail)
    };
    // 订阅节点出口和 WARP 是两条完全不同的链路：文案不能混，否则用户会去查
    // 根本没被使用的 WARP 凭证。
    if node_exit {
        return Err(format!(
            "节点不通：{}。该节点可能已失效或当前不稳定，已尝试的候选节点都不通，请在「模式」页换一个节点或点「测速节点」重新测速。",
            detail
        ));
    }
    let head = if a.psiphon {
        "Psiphon 出口连接超时"
    } else {
        "WARP 连接超时"
    };
    Err(format!(
        "{}：{}。建议重试一次或换一个端点；若反复失败再检查 WARP 凭证，或临时启用 Psiphon 出口。",
        head, detail
    ))
}

/// 连接成功的唯一判据：经本地代理能不能拿到 204。
///
/// 以前这里用的是完整出口探测（trace 拿 IP + 204 复核 + 三次采样 + 一次 ASN
/// 反查，共 6 个请求），等于让「给用户看的展示信息」决定了「要等多久」。
/// 实测那 5 个额外请求在节点型出口上会吃掉 2-4 秒（api.ip.sb 常挂满 5 秒超时）。
/// 现在判据只留这一个请求，出口信息在后台补齐（见 `enrich_exit_info`）。
fn probe_online(proxy_url: &str, timeout_secs: u64) -> Result<u32, String> {
    let t0 = SystemTime::now();
    let budget = timeout_secs.to_string();
    let out = proxy_free_command("curl.exe")
        .args([
            "-s", "-o", "NUL", "-w", "%{http_code}", "--max-time", &budget,
            "-x", proxy_url, "http://www.gstatic.com/generate_204",
        ])
        .output()
        .map_err(|e| format!("连通性检查: {}", e))?;
    let code = String::from_utf8_lossy(&out.stdout);
    if !code.trim().starts_with('2') {
        return Err(format!("外网连通性检查失败（HTTP {}）", code.trim()));
    }
    Ok(SystemTime::now().duration_since(t0).unwrap_or_default().as_millis() as u32)
}

/// 隧道已确认可用后，在后台补齐出口详情并推给前端。
///
/// 这些字段只影响展示（出口 IP / 国家 / 城市 / ASN / 是否轮换或分流），
/// 不影响「是否连上」。放在后台的意义是：用户点连接后几百毫秒就能看到
/// 「已连接」并立刻开始上网，IP 信息随后自己补上，而不是盯着转圈等采样。
///
/// `connected_at_ms` 是这次连接的标识：前端只在它和自己记录的连接时刻一致时
/// 才合并结果，避免用户中途断开/换节点后旧隧道的信息被贴到新连接上。
fn enrich_exit_info(app: AppHandle, proxy_url: String, connected_at_ms: u64, _timeout_secs: u64) {
    std::thread::spawn(move || {
        // 第一段：一次请求同时拿「出口 IP + 归属」。
        //
        // 走的是「普通网站」那条路径，隧道一通就能用，200-500ms 就回来。
        // 先把它推上去，界面不用一直停在「识别中」，国旗也不会先空一格再补。
        //
        // 这里刻意不用 Cloudflare trace 打头：节点型出口（CF Worker + proxyIP）
        // 对 cloudflare.com 走的是 proxyIP 那条支路，隧道刚建立时经常还没通，
        // 实测这一等就是 8 秒超时，然后要等下一次健康检查才补上（11-17 秒）。
        let quick = sample_self_loc(&proxy_url, 3)
            // ip-api 偶发限速/拦截，退回纯回显源：至少先把 IP 填上
            .or_else(|| sample_plain_t(&proxy_url, "https://checkip.amazonaws.com", 3));
        if let Some(s) = &quick {
            let _ = app.emit(
                "antun-exit-info",
                serde_json::json!({
                    "connectedAtMs": connected_at_ms,
                    "exitIp": s.ip,
                    "country": s.country,
                    "city": s.city,
                    "isp": s.isp,
                }),
            );
        }

        // 第二段：trace 拿国家 / 边缘机房，再采样判轮换与分流，最后反查 ASN。
        // 都是展示信息，慢一点没关系，但每项都给短超时，避免一项挂住拖全局。
        let trace = probe_trace(&proxy_url, 4).ok();
        let trace_ip = trace.as_ref().map(|t| t.ip.clone()).unwrap_or_default();
        let trace_loc = trace.as_ref().map(|t| t.loc.clone()).unwrap_or_default();
        let colo_code = match trace.as_ref() {
            Some(t) if !t.colo.trim().is_empty() => t.colo.clone(),
            Some(t) if t.warp == "on" || t.warp == "plus" => "WARP".to_string(),
            _ => String::new(),
        };

        let probe = probe_exit_samples(&proxy_url);
        // 主出口：普通站点看到的地址优先（那才是用户访问网站时真实出去的 IP）；
        // 一次都没采到时退回 trace 的结果，trace 也没有就退回第一段的快速采样。
        let (ip, country, city, colo) = match probe.primary.as_ref() {
            Some(p) if !p.ip.is_empty() && p.ip != trace_ip => (
                p.ip.clone(),
                if p.country.is_empty() { trace_loc } else { p.country.clone() },
                p.city.clone(),
                // 机房代码与真实落地不在同一地区，留着会误导（US·LAX 配 HK 出口）
                String::new(),
            ),
            _ => (
                if !trace_ip.is_empty() {
                    trace_ip
                } else {
                    quick.as_ref().map(|s| s.ip.clone()).unwrap_or_default()
                },
                trace_loc,
                String::new(),
                if probe.rotating || probe.split { String::new() } else { colo_code },
            ),
        };
        if ip.is_empty() {
            return;
        }
        let isp = probe.primary.as_ref().map(|s| s.isp.clone()).unwrap_or_default();
        let _ = app.emit(
            "antun-exit-info",
            serde_json::json!({
                "connectedAtMs": connected_at_ms,
                "exitIp": ip,
                "country": country,
                "city": city,
                "colo": colo,
                "isp": isp,
                "rotating": probe.rotating,
                "split": probe.split,
                "samples": probe.samples,
            }),
        );
    });
}

/// 通过本地代理真实探测出口（这是判断"已连接"的唯一依据）
///
/// 用 Cloudflare trace 同时拿到出口 IP 与国家（经隧道请求，能通即证明隧道可用），
/// 再用 gstatic generate_204 做连通性二次确认——两者都通过才算真正连上。
fn probe_exit(proxy_url: &str) -> Result<CoreResult, String> {
    probe_exit_with(proxy_url, 8)
}

/// Cloudflare trace 的结果：只含「一次请求」就能拿到的字段。
///
/// 拆出来是为了让连接后的出口补全可以分两段上报：trace 通常几百毫秒就回来，
/// 先把这个 IP / 国家 / 机房推给界面，采样和 ASN 反查慢慢跟在新的一次上报里。
/// 以前全部串在一起，界面要盯着「识别中」十几秒（实测 11-17 秒）。
struct TraceInfo {
    ip: String,
    loc: String,
    warp: String,
    colo: String,
    ms: u32,
}

fn probe_trace(proxy_url: &str, timeout_secs: u64) -> Result<TraceInfo, String> {
    let budget = timeout_secs.to_string();
    let trace = proxy_free_command("curl.exe")
        .args([
            "-s", "--max-time", &budget, "-x", proxy_url,
            "-w", "\n__ANTUN_MS__%{time_total}",
            "https://www.cloudflare.com/cdn-cgi/trace",
        ])
        .output()
        .map_err(|e| format!("trace 请求: {}", e))?;
    let trace_text = String::from_utf8_lossy(&trace.stdout);
    if !trace.status.success() || !trace_text.contains("warp=") {
        return Err("经代理请求 trace 失败（无响应或超时）".into());
    }

    let mut ip = String::new();
    let mut loc = String::new();
    let mut warp = String::new();
    let mut colo = String::new();
    let mut ms = 0u32;
    for line in trace_text.lines() {
        if let Some(v) = line.strip_prefix("ip=") { ip = v.to_string(); }
        if let Some(v) = line.strip_prefix("loc=") { loc = v.to_string(); }
        if let Some(v) = line.strip_prefix("warp=") { warp = v.to_string(); }
        if let Some(v) = line.strip_prefix("colo=") { colo = v.to_string(); }
        if let Some(v) = line.strip_prefix("__ANTUN_MS__") {
            ms = (v.trim().parse::<f64>().unwrap_or(0.0) * 1000.0) as u32;
        }
    }
    if ip.is_empty() {
        return Err("未获取到出口 IP".into());
    }
    Ok(TraceInfo { ip, loc, warp, colo, ms })
}

/// 同 `probe_exit`，但可指定单次请求超时。
///
/// 订阅节点出口（CF Worker 优选 IP）存在「TCP 连上却一直不回包」的情况，
/// 单次 8 秒要白等很久；缩短到 5 秒能在同样窗口内多试几轮。
fn probe_exit_with(proxy_url: &str, timeout_secs: u64) -> Result<CoreResult, String> {
    let t0 = SystemTime::now();
    let budget = timeout_secs.to_string();

    // 1. Cloudflare trace：经隧道请求，返回 ip= / loc= 字段
    let t = probe_trace(proxy_url, timeout_secs)?;
    let trace_ip = t.ip;
    let loc = t.loc;
    let warp = t.warp;
    let colo = t.colo;
    let elapsed_ms = t.ms;

    // 2. 二次确认：gstatic 204（YouTube 系服务，能通即证明可访问外网）
    let check = proxy_free_command("curl.exe")
        .args([
            "-s", "-o", "NUL", "-w", "%{http_code}", "--max-time", &budget,
            "-x", proxy_url, "http://www.gstatic.com/generate_204",
        ])
        .output()
        .map_err(|e| format!("连通性检查: {}", e))?;
    let code = String::from_utf8_lossy(&check.stdout);
    if !code.trim().starts_with('2') {
        return Err(format!("外网连通性检查失败（HTTP {}）", code.trim()));
    }

    let latency = if elapsed_ms > 0 {
        elapsed_ms
    } else {
        SystemTime::now().duration_since(t0).unwrap_or_default().as_millis() as u32
    };

    // colo= 是 Cloudflare 边缘机房代码（NRT / HKG / LAX …），
    // 之前误把 warp=on 写进了这里，导致界面显示「CN · WARP on」；
    // 现在如实返回机房代码，只有拿不到时才退回 WARP 标记。
    let colo_code = if !colo.trim().is_empty() {
        colo.trim().to_string()
    } else if warp == "on" || warp == "plus" {
        "WARP".into()
    } else {
        String::new()
    };

    // 3. 复核「普通网站看到的出口」，并判断它稳不稳定
    //
    // trace 用的是 Cloudflare 自家域名：CF Worker 型节点对 Cloudflare 目标走 proxyIP、
    // 对普通站点走另一条出网，两条路径的出口完全不同（实测同一节点：
    // cloudflare.com → 64.83.29.200 US，普通站点 → 104.28.x）。只报 trace 的 IP，
    // 会给出一个用户实际访问网站时不会出现的地址。
    let probe = probe_exit_samples(proxy_url);
    let isp = probe.primary.as_ref().map(|s| s.isp.clone()).unwrap_or_default();
    let (ip, loc, city, colo) = match probe.primary.as_ref() {
        Some(p) if !p.ip.is_empty() && p.ip != trace_ip => (
            p.ip.clone(),
            if p.country.is_empty() { loc } else { p.country.clone() },
            p.city.clone(),
            // 边缘机房代码与真实落地不在同一地区，留着会误导（US·LAX 配 HK 出口）；
            // 出口在轮换/分流时，这一个 colo 只是其中一次采样，同样不该当成结论
            String::new(),
        ),
        _ => (
            trace_ip,
            loc,
            String::new(),
            if probe.rotating || probe.split { String::new() } else { colo_code },
        ),
    };

    Ok(CoreResult {
        ok: true,
        exit_ip: ip,
        country: loc,
        city,
        colo,
        latency,
        error: String::new(),
        isp,
        rotating: probe.rotating,
        split: probe.split,
        samples: probe.samples,
        ..Default::default()
    })
}

/// 一次「中立站点」采样。带归属信息的源会填 isp，纯回显源只给 IP。
#[derive(Default, Clone, Debug)]
struct ExitSample {
    ip: String,
    country: String,
    city: String,
    isp: String,
}

fn curl_text(proxy_url: &str, timeout: &str, url: &str) -> Option<String> {
    let out = proxy_free_command("curl.exe")
        .args(["-s", "--max-time", timeout, "-x", proxy_url, url])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

/// 按 IP 反查归属：ip-api 支持 /json/<ip>，不依赖请求本身走哪条路。
/// 这样「出口 IP」由 HTTPS 回显源决定（和普通网站同一条路），归属再按这个 IP 查，
/// 两者一定是对同一个地址的描述。
fn geo_by_ip(proxy_url: &str, ip: &str) -> Option<ExitSample> {
    let url = format!(
        "http://ip-api.com/json/{}?fields=status,countryCode,city,as,isp",
        ip
    );
    // 反查只是给界面补 ASN / 城市，不是判据：宁可查不到，也别让一次挂住的
    // 请求把整条出口补全流程拖到十几秒（实测 5 秒超时会吃满）。
    let text = curl_text(proxy_url, "3", &url)?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    if v.get("status").and_then(|s| s.as_str()) != Some("success") {
        return None;
    }
    let pick = |k: &str| v.get(k).and_then(|s| s.as_str()).unwrap_or("").to_string();
    let isp = {
        let a = pick("as");
        if a.is_empty() { pick("isp") } else { a }
    };
    Some(ExitSample { ip: ip.to_string(), country: pick("countryCode"), city: pick("city"), isp })
}

/// 一次请求同时拿到「自己的出口 IP + 归属」。
///
/// ip-api 的 `query` 就是请求方地址，所以不用先取 IP 再反查，一个往返拿全。
/// 用于连接后的第一段快速填值：只填展示字段，不参与任何判定。
fn sample_self_loc(proxy_url: &str, timeout_secs: u64) -> Option<ExitSample> {
    let text = curl_text(
        proxy_url,
        &timeout_secs.to_string(),
        "http://ip-api.com/json/?fields=status,countryCode,city,as,isp,query",
    )?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    if v.get("status").and_then(|s| s.as_str()) != Some("success") {
        return None;
    }
    let pick = |k: &str| v.get(k).and_then(|s| s.as_str()).unwrap_or("").to_string();
    let ip = pick("query");
    if ip.is_empty() {
        return None;
    }
    let isp = {
        let a = pick("as");
        if a.is_empty() { pick("isp") } else { a }
    };
    Some(ExitSample { ip, country: pick("countryCode"), city: pick("city"), isp })
}

/// 纯回显源：只要 IP，用来判断「同一时刻不同站点看到的出口是否一致」。
fn sample_plain(proxy_url: &str, url: &str) -> Option<ExitSample> {
    sample_plain_t(proxy_url, url, 3)
}

/// 同 `sample_plain`，可指定单次超时。
///
/// 采样只用于展示（出口是否在轮换/分流），不该和判据一起等满 5 秒：
/// 隧道刚起来时这几个外部站点常有 1-2 个连不上，等满就是白等。
fn sample_plain_t(proxy_url: &str, url: &str, timeout_secs: u64) -> Option<ExitSample> {
    let text = curl_text(proxy_url, &timeout_secs.to_string(), url)?;
    let ip = text.lines().next().unwrap_or("").trim().to_string();
    // 只接受像 IP 的响应，避免把错误页当 IP
    if ip.is_empty() || ip.len() > 45 || !ip.chars().all(|c| c.is_ascii_hexdigit() || c == '.' || c == ':') {
        return None;
    }
    Some(ExitSample { ip, ..Default::default() })
}

/// 一次出口探测的结论：主采样 + 两种"不稳定"的判定。
#[derive(Debug)]
struct ExitProbe {
    /// 主采样（决定界面显示的 IP / 国家 / 城市 / ASN）
    primary: Option<ExitSample>,
    /// 去重后的采样 IP（最多 3 个），给用户看"确实不一样"
    samples: Vec<String>,
    /// 同一目标两次采样不同 → 出口在轮换
    rotating: bool,
    /// 不同目标看到不同出口 → 节点按目标分流（CF 前置站点走 proxyIP 之类）
    split: bool,
}

/// 采样策略：同一个目标问两次 + 另一个目标问一次。
///
/// 为什么要分两个维度：
/// - **轮换**：同一个站点（AWS）连问两次拿到不同 IP。这类节点（CF Worker + WARP 出口池）
///   每次 TCP 连接都由服务端随机分配出口，用户拿 ping0.cc 对照必然对不上。
/// - **分流**：不同站点看到不同出口。Cloudflare 前置的站点（如 api.ip.sb）常被
///   proxyIP 接管，而普通站点走另一条出网，两者 IP 天然不同，这是节点设计如此。
/// 两者都不是"探测失败"，但用户看到的现象一样（和测速站不一致），所以都要如实标注。
fn probe_exit_samples(proxy_url: &str) -> ExitProbe {
    let (a, b, c) = (proxy_url.to_string(), proxy_url.to_string(), proxy_url.to_string());
    // AWS 的 checkip 不是 Cloudflare 前置，代表"普通 HTTPS 站点"看到的样子
    let h1 = std::thread::spawn(move || sample_plain(&a, "https://checkip.amazonaws.com"));
    let h2 = std::thread::spawn(move || sample_plain(&b, "https://checkip.amazonaws.com"));
    // ip.sb 是 Cloudflare 前置，用来发现 proxyIP 分流
    let h3 = std::thread::spawn(move || sample_plain(&c, "https://api.ip.sb/ip"));

    let first = h1.join().ok().flatten();
    let second = h2.join().ok().flatten();
    let cf_fronted = h3.join().ok().flatten();

    let rotating = match (&first, &second) {
        (Some(x), Some(y)) => x.ip != y.ip,
        _ => false,
    };
    // 主采样用第二次（时间上最接近现在）；一次都没成功就交回给 trace 的结果
    let main_ip = second
        .as_ref()
        .map(|s| s.ip.clone())
        .or_else(|| first.as_ref().map(|s| s.ip.clone()))
        .or_else(|| cf_fronted.as_ref().map(|s| s.ip.clone()));

    let split = match (&main_ip, &cf_fronted) {
        (Some(m), Some(cf)) => cf.ip != *m,
        _ => false,
    };

    let mut samples: Vec<String> = Vec::new();
    for s in [&first, &second, &cf_fronted].into_iter().flatten() {
        if !samples.iter().any(|x| x == &s.ip) {
            samples.push(s.ip.clone());
        }
    }

    let primary = main_ip.as_deref().and_then(|ip| geo_by_ip(proxy_url, ip));
    ExitProbe { primary, samples, rotating, split }
}

/// 轻量存活探测：只发一次 generate_204，用最短时间判断隧道是否还能出网。
///
/// 定时健康检查用它而不是完整 `probe_exit`（trace + 204 两次请求），
/// 避免 Cloudflare trace 被限速或网络抖动时把可用隧道误判为断开。
fn probe_alive(proxy_url: &str) -> Result<u32, String> {
    // 与连接判据是同一个请求，直接复用，避免两份实现日后各自改动跑偏
    probe_online(proxy_url, 6)
}

/// 独立探测命令（供前端定时调用，验证隧道是否仍可用）
///
/// `lite = true` 时只做一次轻量 204 探测，用于 6 秒一次的定时健康检查；
/// 完整探测（trace 取出口 IP + 204 复核）只在连接、手动刷新时使用。
#[tauri::command]
pub async fn probe_status(
    app: AppHandle,
    state: tauri::State<'_, CoreState>,
    port: u16,
    lite: Option<bool>,
) -> Result<CoreResult, String> {
    // 核心意外退出时立即还原系统代理，否则浏览器会一直指向死端口
    let mut child_gone = false;
    if let Ok(mut guard) = state.child.lock() {
        if let Some(child) = guard.as_mut() {
            if matches!(child.try_wait(), Ok(Some(_))) {
                child_gone = true;
            }
        }
        if child_gone {
            *guard = None;
        }
    }
    if child_gone {
        let _ = restore_system_proxy(&app);
        return Ok(CoreResult::fail_fatal("核心进程已退出，系统代理已还原"));
    }

    let proxy_url = format!("http://127.0.0.1:{}", port);
    let lite = lite.unwrap_or(false);

    // 探测内部是 curl 子进程 + 最长 8 秒超时，必须放到阻塞线程池，
    // 否则会占住 async 运行时的工作线程，和流量读取、窗口事件抢资源。
    tauri::async_runtime::spawn_blocking(move || {
        if lite {
            return match probe_alive(&proxy_url) {
                Ok(ms) => Ok(CoreResult {
                    ok: true,
                    exit_ip: String::new(),
                    country: String::new(),
                    city: String::new(),
                    colo: String::new(),
                    latency: ms,
                    error: String::new(),
                    ..Default::default()
                }),
                Err(e) => Ok(CoreResult::fail(e)),
            };
        }

        match probe_exit(&proxy_url) {
            Ok(r) => Ok(r),
            Err(e) => {
                // trace 可能被限速或偶发超时：再用一次轻量 204 复核，
                // 只要还能出网就当作存活，避免单次抖动被误判为断线。
                match probe_alive(&proxy_url) {
                    Ok(ms) => Ok(CoreResult {
                        ok: true,
                        exit_ip: String::new(),
                        country: String::new(),
                        city: String::new(),
                        colo: String::new(),
                        latency: ms,
                        error: String::new(),
                        ..Default::default()
                    }),
                    Err(_) => Ok(CoreResult::fail(e)),
                }
            }
        }
    })
    .await
    .map_err(|e| format!("探测任务失败: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg_with(dns_mode: &str, guard: bool, sub_exit: &str, sub_via_warp: bool) -> String {
        cfg_capture(dns_mode, guard, sub_exit, sub_via_warp, "proxy")
    }

    fn cfg_capture(dns_mode: &str, guard: bool, sub_exit: &str, sub_via_warp: bool, capture: &str) -> String {
        cfg_ad(dns_mode, guard, sub_exit, sub_via_warp, capture, false)
    }

    /// ad = 是否开启广告拦截
    fn cfg_ad(dns_mode: &str, guard: bool, sub_exit: &str, sub_via_warp: bool, capture: &str, ad_block: bool) -> String {
        cfg_mode(dns_mode, guard, sub_exit, sub_via_warp, capture, ad_block, "custom")
    }

    /// mode = 代理模式：custom / bypass-mainland / global
    fn cfg_mode(
        dns_mode: &str,
        guard: bool,
        sub_exit: &str,
        sub_via_warp: bool,
        capture: &str,
        ad_block: bool,
        proxy_mode: &str,
    ) -> String {
        let cred = builtin_credential();
        let front = "  - name: \"SUB-NODE\"\n    type: ss\n    server: 1.2.3.4\n    port: 8388\n    cipher: aes-128-gcm\n    password: test";
        let cfg = render_config(
            &cred,
            "wg",
            7890,
            9090,
            1280,
            false,
            Some(front),
            dns_mode,
            "",
            "",
            "",
            guard,
            "v4",
            sub_exit,
            sub_via_warp,
            None,
            capture,
            ad_block,
            proxy_mode,
            &[],
            Some("C:/antun/rules"),
            "test-secret",
        );
        // 排障用：把渲染结果落盘，方便拿真实内核跑 `mihomo -t -f` 校验
        if let Ok(p) = std::env::var("ANTUN_DUMP_CFG") {
            let _ = std::fs::write(&p, &cfg);
        }
        cfg
    }

    /// 带用户规则的渲染（其余参数固定，便于断言规则段的相对顺序）
    fn cfg_rules(rules: &[UserRule], proxy_mode: &str) -> String {
        let cred = builtin_credential();
        let cfg = render_config(
            &cred,
            "wg",
            7890,
            9090,
            1280,
            false,
            None,
            "preset",
            "",
            "",
            "",
            true,
            "v4",
            "warp",
            false,
            None,
            "proxy",
            true,
            proxy_mode,
            rules,
            Some("C:/antun/rules"),
            "test-secret",
        );
        // 排障用：拿这份产物跑 `mihomo -t -f`，确认用户规则拼进去后 YAML 仍合法
        if let Ok(p) = std::env::var("ANTUN_DUMP_RULES_CFG") {
            let _ = std::fs::write(&p, &cfg);
        }
        cfg
    }

    /// 内网 DNS 场景：地址、后缀、代理模式、是否开 fake-ip
    fn cfg_lan(lan_dns: &str, suffix: &str, proxy_mode: &str, guard: bool) -> String {
        let cred = builtin_credential();
        let cfg = render_config(
            &cred,
            "wg",
            7890,
            9090,
            1280,
            false,
            None,
            "preset",
            "",
            lan_dns,
            suffix,
            guard,
            "v4",
            "warp",
            false,
            None,
            "proxy",
            false,
            proxy_mode,
            &[],
            Some("C:/antun/rules"),
            "test-secret",
        );
        // 排障用：拿这份产物配真内核跑 `mihomo -t -f`，并可直接起 DNS 监听验证策略
        if let Ok(p) = std::env::var("ANTUN_DUMP_LAN_CFG") {
            let _ = std::fs::write(&p, &cfg);
        }
        cfg
    }

    #[test]
    fn lan_dns_adds_policy_and_direct_rule() {
        let cfg = cfg_lan("192.168.1.1", "", "custom", true);
        assert!(cfg.contains("  nameserver-policy:\n"), "缺 nameserver-policy");
        assert!(cfg.contains("    \"+.lan\": [192.168.1.1]\n"), "缺内网 DNS 策略");
        assert!(cfg.contains("    \"+.home.arpa\": [192.168.1.1]\n"), "缺默认后缀");
        // 内网 DNS 自身必须直连：respect-rules 下绕进隧道后根本到不了它
        let direct = cfg.find("  - IP-CIDR,192.168.1.1/32,DIRECT,no-resolve\n").expect("内网 DNS 未直连");
        // fake-ip 会把这些域名换成 198.18.x.x，内网设备就再也连不上
        assert!(cfg.contains("    - '+.lan'\n"), "内网后缀没进 fake-ip-filter");
        let lan_rule = cfg.find("RULE-SET,lan,DIRECT").expect("缺内网直连规则集");
        assert!(direct < lan_rule, "DNS 直连规则要排在规则段最前面");
    }

    #[test]
    fn lan_dns_suffix_override_and_sanitize() {
        // 用户可能照着别的客户端写 *.corp / +.corp / 大写，甚至混进中文字符
        let cfg = cfg_lan("10.0.0.1", "*.Corp,+.example.lan, bad_suffix;域名", "custom", true);
        assert!(cfg.contains("    \"+.corp\": [10.0.0.1]\n"), "没去掉 *. 前缀或没转小写");
        assert!(cfg.contains("    \"+.example.lan\": [10.0.0.1]\n"));
        assert!(!cfg.contains("bad_suffix"), "下划线不是合法域名后缀");
        // 只剩两条策略：非法后缀（含中文字符）一条都没进来
        assert_eq!(cfg.matches(": [10.0.0.1]").count(), 2, "非法后缀混进了策略");
        // 显式填了后缀就整份替换，不再叠加默认集合
        assert!(!cfg.contains("\"+.home.arpa\""), "填了后缀不该再用默认集合");
    }

    #[test]
    fn lan_dns_invalid_ip_is_ignored() {
        // 贴进一个 DoH URL 会让整份配置语法出错，比「内网域名解析不了」严重得多
        let cfg = cfg_lan("https://dns.example/dns-query", "lan", "custom", true);
        assert!(!cfg.contains("nameserver-policy"), "非 IP 输入不该写进配置");
        assert!(!cfg.contains("dns.example"), "非法地址不该被原样透传");
        assert!(!cfg.contains("'+.lan'"), "没生效就不该改 fake-ip-filter");
    }

    #[test]
    fn lan_and_cn_share_one_nameserver_policy_block() {
        let cfg = cfg_lan("192.168.1.1", "lan", "bypass-mainland", true);
        // 顶层键写两次 = 内核报 mapping key already defined 并拒绝启动（1.9.36 故障）
        assert_eq!(cfg.matches("nameserver-policy:").count(), 1);
        let pol = cfg.find("nameserver-policy:").unwrap();
        let lan = cfg.find("\"+.lan\": [192.168.1.1]").expect("缺内网策略");
        let cn = cfg.find("\"rule-set:cn-domain\"").expect("缺国内策略");
        assert!(pol < lan && lan < cn, "两组策略必须在同一个块里");
        assert!(cfg.contains("  - IP-CIDR,192.168.1.1/32,DIRECT,no-resolve\n"));
        assert!(cfg.contains("  - IP-CIDR,223.5.5.5/32,DIRECT,no-resolve\n"));
    }

    #[test]
    fn user_rules_land_between_lan_and_ad_block() {
        let rules = vec![
            UserRule { kind: "DOMAIN-SUFFIX".into(), value: "example.com".into(), policy: "REJECT".into() },
            UserRule { kind: "IP-CIDR".into(), value: "1.2.3.0/24".into(), policy: "DIRECT".into() },
        ];
        let cfg = cfg_rules(&rules, "custom");
        let lan = cfg.find("  - RULE-SET,lan,DIRECT").expect("缺少内网直连规则集");
        let domain = cfg.find("  - DOMAIN-SUFFIX,example.com,REJECT").expect("缺少用户域名规则");
        // IP-CIDR 必须自动补 no-resolve，否则每条连接都多一次 DNS 查询
        let ip = cfg.find("  - IP-CIDR,1.2.3.0/24,DIRECT,no-resolve").expect("IP-CIDR 缺少 no-resolve");
        let ad = cfg.find("  - RULE-SET,adblock,REJECT").expect("缺少广告规则");
        let m = cfg.find("  - MATCH,PROXY").expect("缺少 MATCH");
        assert!(lan < domain, "用户规则不能抢在内网直连之前");
        assert!(domain < ip && ip < ad, "用户规则要在广告拦截之前（显式配置优先）");
        assert!(ad < m, "用户规则必须在 MATCH 之前，否则永远命中不到");
    }

    #[test]
    fn user_match_replaces_default_match() {
        let rules = vec![UserRule { kind: "MATCH".into(), value: "".into(), policy: "DIRECT".into() }];
        let cfg = cfg_rules(&rules, "custom");
        assert!(cfg.contains("  - MATCH,DIRECT"), "用户的 MATCH 应生效");
        assert!(!cfg.contains("  - MATCH,PROXY"), "默认 MATCH 应让位给用户的");
        assert_eq!(cfg.matches("\n  - MATCH,").count(), 1, "MATCH 只能有一条");
    }

    #[test]
    fn user_rules_only_apply_in_custom_mode() {
        let rules = vec![UserRule {
            kind: "DOMAIN-SUFFIX".into(),
            value: "example.com".into(),
            policy: "REJECT".into(),
        }];
        for mode in ["bypass-mainland", "global"] {
            let cfg = cfg_rules(&rules, mode);
            assert!(!cfg.contains("example.com"), "{mode} 模式不该插入用户规则");
        }
    }

    #[test]
    fn user_rule_deserializes_from_frontend_payload() {
        // 前端经 invoke 传的就是这个形状；字段名对不上会静默变成空规则
        let raw = r#"[{"type":"DOMAIN-SUFFIX","value":"a.com","policy":"WARP"},
                      {"type":"MATCH","value":"","policy":"DIRECT"}]"#;
        let rules: Vec<UserRule> = serde_json::from_str(raw).expect("解析失败");
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].kind, "DOMAIN-SUFFIX");
        assert_eq!(rules[0].value, "a.com");
        assert_eq!(rules[0].policy, "WARP");
        assert_eq!(rules[1].kind, "MATCH");
    }

    #[test]
    fn malformed_user_rules_are_dropped() {
        let rules = vec![
            // 未知类型 / 未知策略
            UserRule { kind: "DOMAIN-REGEX".into(), value: "a.com".into(), policy: "WARP".into() },
            UserRule { kind: "DOMAIN-SUFFIX".into(), value: "b.com".into(), policy: "PROXY".into() },
            // 取值含逗号 → 会多拆出一段，整行失效
            UserRule { kind: "DOMAIN-SUFFIX".into(), value: "c.com,REJECT".into(), policy: "WARP".into() },
            // 空取值
            UserRule { kind: "DOMAIN-SUFFIX".into(), value: "  ".into(), policy: "WARP".into() },
            // `#` 之后会被 YAML 当注释吃掉，值只剩半截
            UserRule { kind: "DOMAIN-SUFFIX".into(), value: "d.com #x".into(), policy: "WARP".into() },
            // 唯一合法的一条
            UserRule { kind: "DOMAIN-KEYWORD".into(), value: "github".into(), policy: "WARP".into() },
        ];
        // 直接断言渲染产物：拿整份配置做子串判断会被广告清单里的长域名误伤
        let (body, catch_all) = render_user_rules(&rules);
        assert_eq!(body, "  - DOMAIN-KEYWORD,github,WARP\n", "只有合法规则能进配置");
        assert!(catch_all.is_none());
        assert!(cfg_rules(&rules, "custom").contains("  - DOMAIN-KEYWORD,github,WARP"));
    }

    #[test]
    fn tun_mode_emits_real_adapter_config() {
        let cfg = cfg_capture("preset", true, "warp", false, "tun");
        assert!(cfg.contains("tun:\n  enable: true"));
        assert!(cfg.contains("device: AnTun"));
        assert!(cfg.contains("auto-route: true"));
        // DNS 打开时劫持 53，交给核心内部解析器（否则会绕过 fake-ip 规则）
        assert!(cfg.contains("dns-hijack:\n    - any:53"));
    }

    #[test]
    fn ad_block_rules_come_before_match() {
        let cfg = cfg_ad("preset", true, "warp", false, "proxy", true);
        let provider_pos = cfg.find("      - doubleclick.net\n").expect("缺少广告 provider payload");
        let rule_pos = cfg.find("  - RULE-SET,adblock,REJECT").expect("缺少 RULE-SET 规则");
        let match_pos = cfg.find("  - MATCH,PROXY").expect("缺少 MATCH 规则");
        assert!(provider_pos < rule_pos, "provider 必须定义在 rules 之前");
        assert!(rule_pos < match_pos, "RULE-SET 必须在 MATCH 之前，否则永远命中不到");
        assert_eq!(
            cfg.lines().filter(|l| l.trim() == "- RULE-SET,adblock,REJECT").count(),
            1,
            "广告规则应只留一条 RULE-SET"
        );
    }

    #[test]
    fn ad_block_off_emits_no_reject_rules() {
        let cfg = cfg_with("preset", true, "warp", false);
        assert!(!cfg.contains("adblock:"), "关闭广告拦截后不应有 adblock provider");
        assert!(!cfg.contains("RULE-SET,adblock"), "关闭广告拦截后不应有 RULE-SET");
        assert!(!cfg.contains(",REJECT"), "关闭广告拦截后不应有 REJECT 规则");
    }

    #[test]
    fn ad_block_also_applies_in_tun_mode() {
        // TUN 只是捕获方式变了，规则表是同一份，广告拦截必须照样在
        let cfg = cfg_ad("preset", true, "warp", false, "tun", true);
        assert!(cfg.contains("  - RULE-SET,adblock,REJECT"));
        assert!(cfg.contains("      - doubleclick.net\n"));
        assert!(cfg.contains("tun:\n  enable: true"));
    }

    #[test]
    fn ad_block_rules_survive_dns_off() {
        // DNS 关闭时 dns 段为空，广告规则仍要写进 rules
        let cfg = cfg_ad("off", true, "warp", false, "proxy", true);
        assert!(!cfg.contains("dns:\n"));
        assert!(cfg.contains("  - RULE-SET,adblock,REJECT"));
        assert!(cfg.contains("      - doubleclick.net\n"));
    }

    #[test]
    fn bypass_mainland_emits_cn_direct_before_match() {
        let cfg = cfg_mode("preset", true, "warp", false, "proxy", false, "bypass-mainland");
        let ip = cfg.find("  - RULE-SET,cn-ip,DIRECT").expect("缺少国内 IP 判据");
        let dom = cfg.find("  - RULE-SET,cn-domain,DIRECT").expect("缺少国内域名判据");
        let match_pos = cfg.find("  - MATCH,PROXY").expect("缺少 MATCH 规则");
        assert!(ip < dom, "IP 判据要排在域名判据之前（与 Karing 一致）");
        assert!(dom < match_pos, "国内判据必须在 MATCH 之前，否则永远命中不到");
        // 强制代理层必须排在 cn-ip 之前：cn-ip 允许对域名做真实解析，被墙域名若
        // 解析到国内 CDN 的 IP 段就会被 cn-ip 抢先判成直连 —— 打不开且不报错。
        let prox = cfg
            .find("  - RULE-SET,proxy,PROXY")
            .expect("缺少强制代理层");
        assert!(prox < ip, "强制代理层必须排在 cn-ip 之前");
        // 四份规则集都要有定义，且必须出现在规则引用之前
        assert!(cfg.contains("  lan:\n    type: file\n    behavior: classical"), "缺少内网规则集定义");
        assert!(cfg.contains("  proxy:\n    type: file\n    behavior: domain"), "缺少强制代理规则集定义");
        assert!(cfg.contains("  cn-ip:\n    type: file\n    behavior: ipcidr"), "缺少 IP 规则集定义");
        assert!(cfg.contains("  cn-domain:\n    type: file\n    behavior: domain"), "缺少域名规则集定义");
        let prov = cfg.find("rule-providers:").expect("缺少 rule-providers 段");
        assert!(prov < prox, "provider 定义必须在 rules 之前");
        // 本用例 ad_block=false，此时也必须有且只有一个头
        assert_eq!(
            cfg.lines().filter(|l| l.trim_end() == "rule-providers:").count(),
            1,
            "没有广告时也必须且只能有一个头"
        );
    }

    #[test]
    fn proxy_layer_only_in_bypass_mainland() {
        // 自定义模式下用户自己排规则，插一层强制代理会和用户的 DIRECT 规则打架；
        // 全局模式本来就全走代理，这层没有意义。
        for mode in ["custom", "global"] {
            let cfg = cfg_mode("preset", true, "warp", false, "proxy", false, mode);
            assert!(
                !cfg.contains("RULE-SET,proxy"),
                "{mode} 模式下不该注入强制代理层"
            );
        }
    }

    #[test]
    fn adblock_and_cn_providers_share_one_header() {
        // ad_block=true 时，广告 inline provider 与国内三份 file provider 必须挂在
        // 同一个 `rule-providers:` 头下面。各写一份会得到重复顶层键，内核报
        // `mapping key "rule-providers" already defined` 直接拒绝启动 —— 1.9.36
        // 在真机上的表现就是「点连接立刻失败，预检内核启动失败」。
        let cfg = cfg_mode("preset", true, "warp", false, "proxy", true, "bypass-mainland");
        assert!(
            cfg.contains("  adblock:\n    type: inline"),
            "广告 provider 条目不能丢"
        );
        assert!(cfg.contains("  cn-domain:\n    type: file"), "国内规则集不能丢");
        let heads = cfg
            .lines()
            .filter(|l| l.trim_end() == "rule-providers:")
            .count();
        assert_eq!(heads, 1, "rule-providers 顶层键必须只出现一次，实际 {heads} 次");
        // 广告条目要排在国内规则集之前，且都落在 rules 之前
        let ad = cfg.find("  adblock:\n    type: inline").unwrap();
        let cn = cfg.find("  cn-ip:\n    type: file").unwrap();
        let rules = cfg.find("\nrules:\n").unwrap();
        assert!(ad < cn && cn < rules, "provider 定义顺序错乱");
    }

    #[test]
    fn bypass_mainland_also_routes_cn_dns_directly() {
        // 直连的域名必须用国内解析器，且解析器流量本身要放行 DIRECT，
        // 否则「直连」只是省了传输，DNS 仍绕隧道（拿到的还是境外 CDN 节点）
        let cfg = cfg_mode("preset", true, "warp", false, "proxy", false, "bypass-mainland");
        assert!(cfg.contains("  nameserver-policy:\n"), "缺少国内域名解析策略");
        // 11 万条域名逐条铺 policy 会让 dns 段涨到 4 MB，改为引用规则集（一份清单两用）
        assert!(
            cfg.contains(
                "\"rule-set:cn-domain\": [https://223.5.5.5/dns-query, https://1.12.12.12/dns-query, 223.5.5.5, 119.29.29.29]"
            ),
            "DNS 应按规则集分流，且 DoH 在前、明文兜底在后"
        );
        // DoH 目标（443/tcp）与明文目标（53/udp）都要直连，否则查询绕隧道必超时
        for ip in ["223.5.5.5", "1.12.12.12", "119.29.29.29"] {
            assert!(
                cfg.contains(&format!("  - IP-CIDR,{}/32,DIRECT,no-resolve", ip)),
                "{ip} 未放行直连"
            );
        }
        // policy 引用的规则集必须先定义好（dns 段在 rule-providers 之后）
        let prov = cfg.find("rule-providers:").unwrap();
        let pol = cfg.find("nameserver-policy").unwrap();
        assert!(prov < pol, "nameserver-policy 引用规则集，必须排在定义之后");
    }

    #[test]
    fn cn_dns_prefers_doh_over_plain_udp() {
        // 裸 UDP 53 在部分网络被丢，mihomo 要等满超时才回落（实测每次白等 ~5s，
        // 表现为国内网盘登录/上传极慢）。DoH 必须排在明文前面。
        let cfg = cfg_mode("preset", true, "warp", false, "proxy", false, "bypass-mainland");
        let line = cfg
            .lines()
            .find(|l| l.contains("\"rule-set:cn-domain\""))
            .expect("缺国内域名策略");
        let doh = line.find("https://").expect("没有 DoH 解析器");
        let plain = line.find("119.29.29.29").expect("没有明文兜底");
        assert!(doh < plain, "DoH 必须排在明文 UDP 之前");
        assert!(line.contains("https://223.5.5.5/dns-query"), "DoH 必须用 IP 形式，避免引导解析");
    }

    #[test]
    fn proxy_server_nameserver_uses_doh() {
        // 订阅节点写成域名时，内核要在隧道建立前解析它。裸 UDP 53 在丢包网络必挂，
        // 所以 proxy-server-nameserver 必须 DoH 优先，且引导解析器先选墙内地址。
        let cfg = cfg_mode("preset", true, "node", false, "proxy", false, "bypass-mainland");
        let mut in_block = false;
        let mut lines: Vec<&str> = Vec::new();
        for l in cfg.lines() {
            if l.starts_with("  proxy-server-nameserver:") { in_block = true; continue; }
            if in_block {
                if !l.starts_with("    - ") { break }
                lines.push(l.trim().trim_start_matches("- "));
            }
        }
        assert!(!lines.is_empty(), "缺 proxy-server-nameserver");
        let doh = lines.iter().position(|s| s.starts_with("https://")).expect("没有 DoH");
        let plain = lines.iter().position(|s| !s.starts_with("https://")).expect("没有明文兜底");
        assert!(doh < plain, "proxy-server-nameserver 必须 DoH 在前、明文在后");
        assert!(lines[doh].contains("https://223.5.5.5/dns-query"), "DoH 必须是 IP 形式");

        // 引导解析器只能是纯 IP：写 DoH URL 内核会当无效值忽略（引导直接失效）
        let boot = cfg.lines().skip_while(|l| !l.contains("default-nameserver:")).nth(1).unwrap().trim();
        assert!(boot.starts_with("- "), "default-nameserver 缺条目");
        assert!(!boot.contains("://"), "default-nameserver 不能写 DoH URL");
        assert!(boot.contains("223.5.5.5"), "引导解析器应优先墙内地址");
    }

    #[test]
    fn custom_and_global_leave_dns_strategy_untouched() {
        // custom / global 不改分流策略，也不需要国内判据；但解析器地址仍要放行直连 ——
        // proxy-server-nameserver 要用它们解析订阅节点域名，那时隧道还没建立。
        for mode in ["custom", "global"] {
            let cfg = cfg_mode("preset", true, "warp", false, "proxy", false, mode);
            assert!(!cfg.contains("nameserver-policy"), "{mode} 不该改 DNS 策略");
            assert!(!cfg.contains("RULE-SET,cn-domain"), "{mode} 不该带国内判据");
            assert!(
                cfg.contains("  - IP-CIDR,223.5.5.5/32,DIRECT,no-resolve"),
                "{mode} 仍需放行解析器地址，否则节点域名解析会绕进隧道"
            );
        }
    }

    #[test]
    fn cn_dns_rules_disappear_when_dns_off() {
        // DNS 关掉后没有 dns 段，也就不需要给解析器放行
        let cfg = cfg_mode("off", true, "warp", false, "proxy", false, "bypass-mainland");
        assert!(!cfg.contains("nameserver-policy"));
        assert!(!cfg.contains("223.5.5.5"));
        // 但域名判据仍要在
        assert!(cfg.contains("  - RULE-SET,cn-domain,DIRECT"));
    }

    #[test]
    fn custom_and_global_emit_no_cn_rules() {
        for mode in ["custom", "global"] {
            let cfg = cfg_mode("preset", true, "warp", false, "proxy", false, mode);
            assert!(
                !cfg.contains("RULE-SET,cn-domain") && !cfg.contains("RULE-SET,cn-ip"),
                "{mode} 模式不该带国内判据"
            );
            assert!(cfg.contains("  - MATCH,PROXY"));
        }
    }

    #[test]
    fn bypass_mainland_keeps_ad_block_ahead_of_cn_rules() {
        // 广告命中要能先被拦掉：REJECT 段必须在国内直连段之前
        let cfg = cfg_mode("preset", true, "warp", false, "proxy", true, "bypass-mainland");
        let ad = cfg.find("  - RULE-SET,adblock,REJECT").expect("缺少广告规则");
        let cn = cfg.find("  - RULE-SET,cn-ip,DIRECT").expect("缺少国内判据");
        assert!(ad < cn, "广告拦截规则要排在国内判据之前");
    }

    /// 联网用例（默认忽略）：验证「同目标两次采样 / 跨目标分流」的判定真的能跑通。
    /// 需要本机已有可用隧道（默认读 7890 混合端口）。
    /// 跑法：cargo test --lib exit_samples_classify -- --ignored --nocapture
    #[test]
    #[ignore = "需要本机 7890 端口上有可用隧道"]
    fn exit_samples_classify_local_proxy() {
        let proxy = std::env::var("ANTUN_TEST_PROXY").unwrap_or_else(|_| "http://127.0.0.1:7890".into());
        let probe = probe_exit_samples(&proxy);
        println!("probe = {:?}", probe);
        assert!(!probe.samples.is_empty(), "三路采样至少要有一个成功");
        if let Some(p) = &probe.primary {
            assert!(!p.ip.is_empty(), "主采样必须有 IP");
            // 主采样的 IP 必须出现在采样列表里，否则界面会显示一个没被采样到的地址
            assert!(probe.samples.iter().any(|s| s == &p.ip));
        }
        // 同一目标两次结果不同才算轮换；单次成功不应误判
        if probe.samples.len() < 2 {
            assert!(!probe.rotating);
        }
    }

    #[test]
    fn proxy_mode_has_no_tun_block() {
        let cfg = cfg_with("preset", true, "warp", false);
        assert!(!cfg.contains("\ntun:"));
    }

    #[test]
    fn tun_with_dns_off_skips_hijack() {
        // DNS 关闭还劫持 53，会把所有查询塞进停用的解析器 —— 等于把 DNS 掐死
        let cfg = cfg_capture("off", true, "warp", false, "tun");
        assert!(cfg.contains("tun:\n  enable: true"));
        assert!(!cfg.contains("dns-hijack"));
    }

    #[test]
    fn dns_guard_uses_fake_ip_and_doh() {
        let cfg = cfg_with("preset", true, "warp", false);
        assert!(cfg.contains("enhanced-mode: fake-ip"));
        assert!(cfg.contains("https://1.1.1.1/dns-query"));
        assert!(cfg.contains("ipv6: false"));
        // 解析器流量跟随隧道，不再给 1.1.1.1/8.8.8.8 放 IP-CIDR 直连例外：
        // 在封锁 1.1.1.1 的网络里那样写会让 DoH 直接超时（1.7.8 已回退）
        assert!(!cfg.contains("IP-CIDR,1.1.1.1/32,PROXY"));
        assert!(!cfg.contains("IP-CIDR,8.8.8.8/32,PROXY"));
    }

    #[test]
    fn dns_off_removes_dns_block() {
        let cfg = cfg_with("off", true, "warp", false);
        assert!(!cfg.contains("\ndns:/n"));
        assert!(!cfg.contains("IP-CIDR,1.1.1.1/32,PROXY"));
    }

    #[test]
    fn node_exit_turns_node_into_final_outbound() {
        let cfg = cfg_with("preset", true, "node", true);
        // WARP 不再以节点为前置，改为承载节点流量
        assert!(!cfg.contains("dialer-proxy: \"SUB-NODE\""));
        assert!(cfg.contains("dialer-proxy: \"WARP\""));
        assert!(cfg.contains("      - SUB-NODE"));
    }

    #[test]
    fn warp_exit_keeps_node_as_front() {
        let cfg = cfg_with("preset", true, "warp", false);
        assert!(cfg.contains("dialer-proxy: \"SUB-NODE\""));
        assert!(cfg.contains("      - WARP"));
    }

    /// /traffic 是长连接流：核心发完一行后不会关连接。
    /// 读取必须拿到第一行就返回，不能像 `curl --max-time 2` 那样等满 2 秒。
    #[test]
    fn traffic_line_returns_before_stream_ends() {
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n41\r\n{\"up\":10,\"down\":20,\"upTotal\":100,\"downTotal\":200}\r\n",
                );
                let _ = s.flush();
                // 模拟 mihomo：连接保持打开，后续每秒一行
                std::thread::sleep(Duration::from_secs(5));
            }
        });

        let t0 = std::time::Instant::now();
        let line = read_traffic_line(port, "test").expect("应读到第一行 JSON");
        let elapsed = t0.elapsed();
        assert!(line.starts_with('{'), "line={line}");
        assert!(line.contains("\"up\""));
        assert!(
            elapsed < Duration::from_millis(300),
            "读取耗时 {elapsed:?}，仍在等流结束"
        );
    }
}
