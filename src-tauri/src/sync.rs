//! 备份与局域网同步
//!
//! 设计取舍：一份备份包含订阅链接、几十个节点与收藏，序列化后动辄几十 KB，
//! 直接塞进二维码必然超出容量上限（QR 最大约 2953 字节二进制）。所以二维码只承载
//! 一个局域网 URL：本机临时起一个 HTTP 服务，对端扫码后按方向取或送。
//!
//! 四种组合（与 Karing 的交互一致）：
//!
//! |          | 生成二维码              | 扫描二维码              |
//! |----------|------------------------|------------------------|
//! | 发送     | 对方扫码来拉           | 扫对方的接收码，推过去  |
//! | 接收     | 显示码等对方推（电视）  | 扫对方的分享码，拉过来  |
//!
//! 服务只有两个动词：`GET /p/<token>` 取走本机备份，`POST /r/<token>` 收下对方备份。
//! 二维码里编的就是这两种路径之一，扫码方读路径就知道该 GET 还是 POST。
//!
//! 安全边界：
//! - 只监听分享期间，最长 1 小时，到期线程自动退出、端口释放；
//! - URL 里带 128 位随机 token，收发各一份，互不通用；
//! - 只接受私有网段来源，公网地址一律拒绝；
//! - 收到备份后服务立即停止，且**不自动应用** —— 必须由本机用户确认合并或替换；
//! - 备份内容由前端组装，不包含 WARP 私钥（见 src/backup.ts 的说明）。

use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::State;

/// 备份上限：正常一份几十 KB，给到 8 MB 足够容错，也避免被塞进巨型文件。
const MAX_PAYLOAD: usize = 8 * 1024 * 1024;
const DEFAULT_TTL: u64 = 600;

#[derive(Default)]
pub struct ShareState {
    inner: Mutex<Option<Share>>,
}

/// 收到对方推来的备份（只保留摘要，正文按需取走）。
#[derive(Clone)]
struct Received {
    text: String,
    bytes: usize,
    at: u64,
    peer: String,
}

struct Share {
    url: String,
    token: String,
    port: u16,
    ips: Vec<String>,
    expires_at: u64,
    bytes: usize,
    /// "send" | "recv"
    mode: String,
    stop: Arc<AtomicBool>,
    hits: Arc<AtomicU64>,
    /// recv 模式下收到的内容
    received: Arc<Mutex<Option<Received>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivedInfo {
    pub bytes: usize,
    /// 收到时间（Unix 秒）
    pub at: u64,
    pub peer: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareInfo {
    /// 二维码内容，形如 http://192.168.3.7:53211/p/<token>
    pub url: String,
    pub token: String,
    pub port: u16,
    /// 本机局域网地址；首项用于生成二维码，其余仅作展示
    pub ips: Vec<String>,
    /// 过期时间（Unix 秒）
    pub expires_at: u64,
    pub bytes: usize,
    /// "send"（供对方拉取）或 "recv"（等对方推送）
    pub mode: String,
    /// 被访问次数（下载页 + JSON 都算）
    pub hits: u64,
    /// 服务是否仍在监听（收到推送后会自动停止）
    pub listening: bool,
    /// 已收到的推送摘要；正文用 sync_listen_take 取
    pub received: Option<ReceivedInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportInfo {
    pub path: String,
    pub size: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFile {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// 修改时间（Unix 秒）
    pub modified: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_token() -> Result<String, String> {
    let mut buf = [0u8; 16];
    getrandom::getrandom(&mut buf).map_err(|e| format!("随机数生成失败：{e}"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// 探测本机在局域网里的地址。
/// 用 UDP connect 拿默认路由出口地址：UDP connect 不发包，只做路由选择，
/// 因此不需要任何外部依赖，也不会因为断网卡住。
fn lan_ips() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() && !ip.is_unspecified() {
                    out.push(ip.to_string());
                }
            }
        }
    }
    out
}

/// 只接受私有网段来源。局域网里跑的可写入口，不能让公网随手推配置进来。
fn is_private_peer(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback() || v4.is_private() || v4.is_link_local() || {
                // 100.64.0.0/10（CGNAT，部分路由器/组网工具会用）
                let o = v4.octets();
                o[0] == 100 && (64..128).contains(&o[1])
            }
        }
        IpAddr::V6(v6) => {
            v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00 || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Unix 秒 → (年, 月, 日, 时, 分)，UTC。只为文件名好看，不引第三方日期库。
fn civil(secs: u64) -> (i64, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m) = ((rem / 3600) as u32, ((rem % 3600) / 60) as u32);
    // Howard Hinnant 的 civil_from_days
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let mth = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if mth <= 2 { y + 1 } else { y };
    (year, mth, d, h, m)
}

fn stamp_compact() -> String {
    let (y, mo, d, h, mi) = civil(now_secs());
    format!("{y:04}{mo:02}{d:02}-{h:02}{mi:02}")
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn downloads_dir() -> Option<PathBuf> {
    let home = home_dir()?;
    let dl = home.join("Downloads");
    if dl.is_dir() {
        Some(dl)
    } else {
        Some(home)
    }
}

#[cfg(windows)]
fn hidden_cmd(program: impl AsRef<std::ffi::OsStr>) -> Command {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new(program);
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

#[cfg(not(windows))]
fn hidden_cmd(program: impl AsRef<std::ffi::OsStr>) -> Command {
    Command::new(program)
}

// ============ 局域网服务 ============

fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn header_value(head: &str, name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    head.lines()
        .skip(1)
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().to_ascii_lowercase() == lower)
        .map(|(_, v)| v.trim().to_string())
}

/// 读完整请求（含 body）。POST 的备份正文在 `\r\n\r\n` 之后，必须按 Content-Length 读满。
fn read_request(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut data: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    let mut head_len: Option<usize> = None;
    let mut body_len = 0usize;

    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                data.extend_from_slice(&buf[..n]);
                if data.len() > MAX_PAYLOAD + 8192 {
                    return None;
                }
                if head_len.is_none() {
                    if let Some(pos) = find_sub(&data, b"\r\n\r\n") {
                        let end = pos + 4;
                        let head = String::from_utf8_lossy(&data[..pos]).to_string();
                        body_len = header_value(&head, "content-length")
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        if body_len > MAX_PAYLOAD {
                            return None;
                        }
                        head_len = Some(end);
                    }
                }
                if let Some(h) = head_len {
                    if data.len() >= h + body_len {
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }

    let h = head_len?;
    let head = String::from_utf8_lossy(&data[..h]).to_string();
    let mut body = data[h..].to_vec();
    if body.len() > body_len {
        body.truncate(body_len);
    }
    Some((head, body))
}

fn respond(stream: &mut TcpStream, status: &str, ctype: &str, body: &[u8], extra: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n{extra}Cache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn respond_text(stream: &mut TcpStream, status: &str, text: &str, extra: &str) {
    respond(stream, status, "text/plain; charset=utf-8", text.as_bytes(), extra);
}

/// 浏览器直接打开二维码时的落地页：发送端给下载按钮，接收端说明「请在 App 里扫码发送」。
fn page_html(mode: &str, bytes: usize, url: &str) -> String {
    let kb = format!("{:.1} KB", bytes as f64 / 1024.0);
    let (title, lead, action, tip) = if mode == "recv" {
        (
            "AnTun 等待接收配置",
            "这台设备已经打开接收通道，正在等同局域网的另一台设备把配置推过来。",
            String::from("<div class=\"btn ghost\">请回到 AnTun 里操作</div>"),
            "在另一台设备的 AnTun → 设置 → 备份与同步 → 发送 → 扫描二维码，扫这个码即可推送。",
        )
    } else {
        (
            "AnTun 配置备份",
            "这是另一台设备通过 AnTun「备份与同步」共享出来的配置快照。",
            format!("<a class=\"btn\" href=\"{}\">下载备份文件</a>", doc_path(url)),
            "也可以把下面的地址粘贴到 AnTun → 设置 → 备份与同步 → 接收 → 扫描/粘贴链接。",
        )
    };
    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title>
<style>
:root{{color-scheme:light}}
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f4f5f7;color:#17181a;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:20px}}
.card{{width:100%;max-width:420px;background:#fff;border:1px solid #e3e5e9;border-radius:16px;
padding:24px;box-shadow:0 8px 28px rgba(17,19,23,.07)}}
h1{{margin:0 0 6px;font-size:19px}}
p{{margin:8px 0;color:#5b6069;font-size:13.5px}}
.meta{{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;color:#8a8f98;margin:14px 0 18px}}
a.btn,.btn{{display:block;text-align:center;text-decoration:none;background:#2b6fff;color:#fff;
font-weight:600;padding:12px 16px;border-radius:10px}}
.btn.ghost{{background:#eef1f6;color:#3c4148}}
code{{display:block;word-break:break-all;background:#f4f5f7;border:1px solid #e3e5e9;border-radius:8px;
padding:9px 11px;font-size:12px;color:#3c4148;margin-top:6px}}
.tip{{margin-top:16px;font-size:12.5px;color:#8a8f98}}
</style></head><body>
<div class="card">
<h1>{title}</h1>
<p>{lead}</p>
<div class="meta"><span>{kb}</span><span>仅本次有效</span><span>局域网直连</span></div>
{action}
<p style="margin-top:18px">这个地址也可以直接粘贴到 AnTun 里：</p>
<code>{url}</code>
<div class="tip">{tip}</div>
</div></body></html>"#,
        title = title,
        lead = lead,
        kb = kb,
        action = action,
        url = url,
        tip = tip,
    )
}

/// 从分享 URL 推出 JSON 下载地址（URL 是 http://ip:port/p/<token>）。
fn doc_path(url: &str) -> String {
    url.trim_end_matches('/').to_string() + "/antun-backup.json"
}

fn handle_conn(
    mut stream: TcpStream,
    mode: &str,
    token: &str,
    payload: &Option<String>,
    url: &str,
    hits: &AtomicU64,
    received: &Mutex<Option<Received>>,
    stop: &AtomicBool,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(6)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let peer = stream
        .peer_addr()
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| "?".into());
    if let Ok(addr) = stream.peer_addr() {
        if !is_private_peer(addr.ip()) {
            respond_text(&mut stream, "403 Forbidden", "只接受局域网内的设备访问", "");
            return;
        }
    }

    let Some((head, body)) = read_request(&mut stream) else {
        respond_text(&mut stream, "400 Bad Request", "请求无法解析", "");
        return;
    };
    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let raw_path = parts.next().unwrap_or("/").to_string();
    let path = raw_path.split('?').next().unwrap_or("/").to_string();

    let pull_root = format!("/p/{token}");
    let pull_doc = format!("{pull_root}/antun-backup.json");
    let push_root = format!("/r/{token}");

    // 浏览器跨域预检（桌面端用 curl 不需要，但留着手动调试方便）
    if method == "OPTIONS" {
        respond(
            &mut stream,
            "204 No Content",
            "text/plain",
            b"",
            "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n",
        );
        return;
    }

    // ---- 接收方向：POST /r/<token> ----
    if method == "POST" && path == push_root {
        if mode != "recv" {
            respond_text(&mut stream, "405 Method Not Allowed", "这台设备当前是发送端，不接受推送", "");
            return;
        }
        if body.is_empty() {
            respond_text(&mut stream, "400 Bad Request", "推送内容为空", "");
            return;
        }
        let text = String::from_utf8_lossy(&body).to_string();
        if !text.trim_start().starts_with('{') {
            respond_text(&mut stream, "400 Bad Request", "推送内容不是 AnTun 备份 JSON", "");
            return;
        }
        hits.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut slot) = received.lock() {
            *slot = Some(Received {
                bytes: body.len(),
                text,
                at: now_secs(),
                peer,
            });
        }
        // 只收一份：收到即退出监听，端口立刻释放
        stop.store(true, Ordering::Relaxed);
        respond_text(&mut stream, "200 OK", "OK", "Access-Control-Allow-Origin: *\r\n");
        return;
    }

    // ---- 发送方向：GET /p/<token>[/antun-backup.json] ----
    if path == pull_doc {
        if mode != "send" {
            respond_text(&mut stream, "404 Not Found", "这台设备在等待接收，没有可下载的备份", "");
            return;
        }
        let Some(text) = payload.as_ref() else {
            respond_text(&mut stream, "404 Not Found", "没有可下载的备份", "");
            return;
        };
        hits.fetch_add(1, Ordering::Relaxed);
        let name = format!("antun-backup-{}.json", stamp_compact());
        let extra = format!(
            "Content-Disposition: attachment; filename=\"{name}\"\r\nAccess-Control-Allow-Origin: *\r\n"
        );
        respond(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            text.as_bytes(),
            &extra,
        );
        return;
    }

    if path == pull_root || path == format!("{pull_root}/") || path == push_root
        || path == format!("{push_root}/")
    {
        hits.fetch_add(1, Ordering::Relaxed);
        let body = page_html(mode, payload.as_ref().map(|p| p.len()).unwrap_or(0), url);
        respond(
            &mut stream,
            "200 OK",
            "text/html; charset=utf-8",
            body.as_bytes(),
            "",
        );
        return;
    }

    respond_text(
        &mut stream,
        "404 Not Found",
        "404 链接已失效，请在 AnTun 里重新生成二维码",
        "",
    );
}

fn stop_share(state: &ShareState) -> Result<(), String> {
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
    if let Some(share) = guard.take() {
        share.stop.store(true, Ordering::Relaxed);
    }
    Ok(())
}

fn info_of(share: &Share) -> ShareInfo {
    let received = share.received.lock().ok().and_then(|g| {
        g.as_ref().map(|r| ReceivedInfo {
            bytes: r.bytes,
            at: r.at,
            peer: r.peer.clone(),
        })
    });
    ShareInfo {
        url: share.url.clone(),
        token: share.token.clone(),
        port: share.port,
        ips: share.ips.clone(),
        expires_at: share.expires_at,
        bytes: share.bytes,
        mode: share.mode.clone(),
        hits: share.hits.load(Ordering::Relaxed),
        listening: !share.stop.load(Ordering::Relaxed) && now_secs() < share.expires_at,
        received,
    }
}

/// 起一个局域网同步服务。
///
/// - `mode = "send"`：`payload` 是本机备份，对方扫码后 GET 拉走；
/// - `mode = "recv"`：`payload` 忽略，对方扫码后 POST 推过来。
///
/// 同一时刻只保留一个服务：重新生成二维码即替换旧的，避免残留监听。
#[tauri::command]
pub fn sync_listen_start(
    state: State<'_, ShareState>,
    mode: String,
    payload: Option<String>,
    ttl_secs: Option<u64>,
) -> Result<ShareInfo, String> {
    let mode = match mode.as_str() {
        "recv" => "recv".to_string(),
        _ => "send".to_string(),
    };
    let payload = if mode == "send" {
        let p = payload.unwrap_or_default();
        if p.trim().is_empty() {
            return Err("备份内容为空".into());
        }
        if p.len() > MAX_PAYLOAD {
            return Err("备份内容超过 8 MB，无法共享".into());
        }
        Some(p)
    } else {
        None
    };
    stop_share(&state)?;

    let listener = TcpListener::bind(("0.0.0.0", 0u16))
        .map_err(|e| format!("局域网端口监听失败：{e}（可能被防火墙拦截）"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = random_token()?;
    let ips = lan_ips();
    let ip = ips.first().cloned().unwrap_or_else(|| "127.0.0.1".into());
    let ttl = ttl_secs.unwrap_or(DEFAULT_TTL).clamp(30, 3600);
    let expires_at = now_secs() + ttl;
    let prefix = if mode == "recv" { "r" } else { "p" };
    let url = format!("http://{ip}:{port}/{prefix}/{token}");

    let stop = Arc::new(AtomicBool::new(false));
    let hits = Arc::new(AtomicU64::new(0));
    let received: Arc<Mutex<Option<Received>>> = Arc::new(Mutex::new(None));
    let bytes = payload.as_ref().map(|p| p.len()).unwrap_or(0);
    let payload_arc = Arc::new(payload);

    {
        let stop = stop.clone();
        let hits = hits.clone();
        let received = received.clone();
        let token = token.clone();
        let url = url.clone();
        let payload = payload_arc.clone();
        let mode = mode.clone();
        // 到期、被手动停止、或收到推送后线程自行退出，listener 随之 drop，端口立刻释放
        std::thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            let deadline = Instant::now() + Duration::from_secs(ttl);
            while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
                match listener.accept() {
                    Ok((stream, _peer)) => {
                        // 单连接串行处理：备份只有几十 KB，没有必要并发
                        handle_conn(stream, &mode, &token, &payload, &url, &hits, &received, &stop);
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(80));
                    }
                    Err(_) => break,
                }
            }
        });
    }

    let info = ShareInfo {
        url: url.clone(),
        token: token.clone(),
        port,
        ips: ips.clone(),
        expires_at,
        bytes,
        mode: mode.clone(),
        hits: 0,
        listening: true,
        received: None,
    };
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
    *guard = Some(Share {
        url,
        token,
        port,
        ips,
        expires_at,
        bytes,
        mode,
        stop,
        hits,
        received,
    });
    Ok(info)
}

#[tauri::command]
pub fn sync_listen_stop(state: State<'_, ShareState>) -> Result<(), String> {
    stop_share(&state)
}

/// 前端用它刷新「已下载次数」「是否还在听」「有没有收到推送」。
#[tauri::command]
pub fn sync_listen_status(state: State<'_, ShareState>) -> Result<Option<ShareInfo>, String> {
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
    let Some(share) = guard.as_ref() else {
        return Ok(None);
    };
    let expired = now_secs() >= share.expires_at;
    if expired {
        if let Some(s) = guard.take() {
            s.stop.store(true, Ordering::Relaxed);
        }
        return Ok(None);
    }
    let info = info_of(share);
    Ok(Some(info))
}

/// 取走收到的备份正文（一次性）。取完清空，避免重复弹确认。
#[tauri::command]
pub fn sync_listen_take(state: State<'_, ShareState>) -> Result<Option<String>, String> {
    let guard = state.inner.lock().map_err(|e| e.to_string())?;
    let Some(share) = guard.as_ref() else {
        return Ok(None);
    };
    let taken = share
        .received
        .lock()
        .map_err(|e| e.to_string())?
        .take()
        .map(|r| r.text);
    Ok(taken)
}

// ============ 文件备份 ============

#[tauri::command]
pub fn backup_export(payload: String) -> Result<ExportInfo, String> {
    if payload.trim().is_empty() {
        return Err("备份内容为空".into());
    }
    let dir = downloads_dir().ok_or("找不到下载目录")?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
    let path = dir.join(format!("antun-backup-{}.json", stamp_compact()));
    fs::write(&path, payload.as_bytes()).map_err(|e| format!("写入失败：{e}"))?;
    let size = fs::metadata(&path).map(|m| m.len() as usize).unwrap_or(0);
    Ok(ExportInfo {
        path: path.to_string_lossy().to_string(),
        size,
    })
}

/// 列出「下载」与「桌面」里最近的备份文件，供设置页直接点选导入，
/// 免去手输路径（应用没有文件选择器依赖）。
#[tauri::command]
pub fn backup_list() -> Vec<BackupFile> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(dl) = downloads_dir() {
        dirs.push(dl);
    }
    if let Some(home) = home_dir() {
        dirs.push(home.join("Desktop"));
        dirs.push(home.join("OneDrive").join("Desktop"));
    }
    let mut out: Vec<BackupFile> = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let lower = name.to_ascii_lowercase();
            if !lower.starts_with("antun-backup") || !lower.ends_with(".json") {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() || meta.len() > MAX_PAYLOAD as u64 {
                continue;
            }
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            out.push(BackupFile {
                name,
                path: path.to_string_lossy().to_string(),
                size: meta.len(),
                modified,
            });
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out.truncate(12);
    out
}

#[tauri::command]
pub fn backup_read(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    let lower = path.to_ascii_lowercase();
    if !lower.ends_with(".json") {
        return Err("只接受 .json 备份文件".into());
    }
    let meta = fs::metadata(&p).map_err(|e| format!("文件不可读：{e}"))?;
    if meta.len() as usize > MAX_PAYLOAD {
        return Err("文件超过 8 MB，不是 AnTun 备份".into());
    }
    fs::read_to_string(&p).map_err(|e| format!("读取失败：{e}"))
}

/// 在资源管理器里定位文件。
#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let _ = hidden_cmd("explorer.exe").arg(format!("/select,{path}")).spawn();
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = &path;
        Err("当前平台未实现".into())
    }
}

// ============ 拉取与推送 ============

/// 把本机备份推给对端的接收服务（POST）。
///
/// 这是「发送 → 扫描二维码」的实现：扫到的是对方 `recv` 模式生成的
/// `http://ip:port/r/<token>`，直接把 JSON 推过去。
#[tauri::command]
pub fn sync_push(url: String, payload: String) -> Result<usize, String> {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("链接需以 http:// 或 https:// 开头".into());
    }
    if payload.trim().is_empty() {
        return Err("备份内容为空".into());
    }
    if payload.len() > MAX_PAYLOAD {
        return Err("备份内容超过 8 MB，无法推送".into());
    }
    // 临时文件比 stdin 管道可靠：Windows 上 curl 读管道时偶尔会因控制台编码截断内容
    let tmp = std::env::temp_dir().join(format!("antun-push-{}.json", random_token()?));
    fs::write(&tmp, payload.as_bytes()).map_err(|e| format!("写入临时文件失败：{e}"))?;
    let body_arg = format!("@{}", tmp.to_string_lossy());
    let out = hidden_cmd("curl.exe")
        .args([
            "-sS",
            "--noproxy",
            "*",
            "--max-time",
            "30",
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "-H",
            "Expect:",
            "--data-binary",
            body_arg.as_str(),
            "-w",
            "%{http_code}",
            "-o",
            "-",
            url.trim(),
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("调用 curl 失败：{e}"));
    let _ = fs::remove_file(&tmp);
    let out = out?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    // -w 把状态码追加在正文末尾，正文是 "OK" 之类；取最后 3 位
    let code = stdout
        .trim_end()
        .chars()
        .rev()
        .take(3)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    if code == "200" {
        Ok(payload.len())
    } else if code.is_empty() {
        Err(format!(
            "推送失败：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    } else {
        Err(format!("对端拒绝接收（HTTP {code}），请确认对方停在「接收」页面"))
    }
}

/// 从局域网链接拉取备份（GET）。
/// 必须显式 --noproxy：共享端就在同网段，走系统代理会绕一大圈甚至直接失败。
///
/// 二维码里编的是「给人看的下载页」，直接 GET 会拿到 HTML。所以只要链接不是 .json，
/// 就先试着拼上 /antun-backup.json；拼不出 JSON 再回退原始地址
/// （对端可能是个直接吐 JSON 的简单服务，也兼容旧的 /p/<token> 分享链接）。
#[tauri::command]
pub fn sync_fetch_url(url: String) -> Result<String, String> {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("链接需以 http:// 或 https:// 开头".into());
    }
    let base = url.trim().trim_end_matches('/').to_string();
    let mut candidates: Vec<String> = Vec::new();
    if !base.to_ascii_lowercase().ends_with(".json") {
        candidates.push(format!("{base}/antun-backup.json"));
    }
    candidates.push(base);

    let mut last_err = String::from("对端没有返回可用的备份内容");
    for target in candidates {
        match curl_text(&target) {
            Ok(text) => {
                if text.trim_start().starts_with('{') {
                    return Ok(text);
                }
                last_err = format!("{target} 返回的不是备份 JSON");
            }
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

fn curl_text(url: &str) -> Result<String, String> {
    let out = hidden_cmd("curl.exe")
        .args([
            "-sSfL",
            "--noproxy",
            "*",
            "--max-time",
            "20",
            "--max-filesize",
            "8388608",
            "-A",
            "AnTun-Sync/1",
            url,
        ])
        .output()
        .map_err(|e| format!("调用 curl 失败：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("拉取失败：{}", err.trim()));
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    if text.trim().is_empty() {
        return Err("对端返回了空内容".into());
    }
    Ok(text)
}
