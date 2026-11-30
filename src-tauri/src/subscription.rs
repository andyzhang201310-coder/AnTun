//! 订阅模式：抓取 http/https 订阅，解析为 mihomo 出站节点。
//! 解析出的节点以 `SUB-NODE` 固定名写回配置，作为 WARP 隧道的 dialer-proxy。

use base64::engine::general_purpose::{STANDARD, URL_SAFE};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubNode {
    pub id: String,
    pub sub_id: String,
    pub name: String,
    pub node_type: String,
    pub server: String,
    pub port: u16,
    /// 完整的 mihomo 出站块（两空格缩进的列表项）
    pub config: String,
}

/// 抓取订阅。**必须是 async**：非 async 命令跑在主线程上，
/// 抓取超时（默认 15s）期间整个窗口会「未响应」。放去阻塞线程池后界面照常响应。
///
/// `proxy` 是前端传入的本地混合端口（`http://127.0.0.1:7890`）。机场域名（pages.dev 等）
/// 在国内经常直连被 SNI 阻断，必须借已建立的隧道去拉；不给候选就只能报网络错误，
/// 表现成「点刷新没反应、节点一直是旧的」。
#[tauri::command]
pub async fn subscription_fetch(
    url: String,
    proxy: Option<String>,
) -> Result<Vec<SubNode>, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_and_parse(&url, proxy.as_deref()))
        .await
        .map_err(|e| format!("订阅抓取异常：{}", e))?
}

fn fetch_and_parse(url: &str, proxy: Option<&str>) -> Result<Vec<SubNode>, String> {
    let text = fetch_text(url, proxy)?;
    let mut nodes = parse_subscription(&text)?;
    for node in &mut nodes {
        node.sub_id = url.to_string();
    }
    Ok(nodes)
}

/// 直接解析粘贴的订阅文本 / 节点链接，不经过网络。
#[tauri::command]
pub fn subscription_parse(content: String) -> Result<Vec<SubNode>, String> {
    let mut nodes = parse_subscription(&content)?;
    for node in &mut nodes {
        node.sub_id = "pasted".into();
    }
    Ok(nodes)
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

const UA_ANTUN: &str = "AnTun/1.0 (+subscription)";
/// 部分机场按 UA 分流：未知 UA 给网页或 base64，Clash UA 才给 YAML，所以兜底再问一次
const UA_CLASH: &str = "clash.meta/v1.19.0";

/// 返回 (HTTP 状态码, 响应体)。刻意不用 `--fail`：机场的 403 响应体里通常带
/// `{"ok":false,"error":"订阅令牌无效"}`，比「curl 退出码 22」有用得多。
///
/// `proxy` 为 `None` 时显式 `--noproxy *`：不让环境里的 HTTP_PROXY 之类变量
/// 悄悄改变「直连」的含义，两条候选路径必须各自明确。
fn curl_body(url: &str, ua: &str, proxy: Option<&str>) -> Result<(u16, String), String> {
    let mut cmd = hidden_cmd("curl.exe");
    cmd.args([
        "-sS", "-L", "--connect-timeout", "8", "--max-time", "30", "-A", ua, "-w", "\n%{http_code}",
    ]);
    match proxy {
        Some(p) => cmd.args(["--proxy", p]),
        None => cmd.args(["--noproxy", "*"]),
    };
    let out = cmd
        .arg(url)
        .output()
        .map_err(|e| format!("订阅请求失败: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("订阅下载失败: {}", if err.is_empty() { "网络错误" } else { &err }));
    }
    let raw = String::from_utf8_lossy(&out.stdout).to_string();
    // 末尾一行是 curl 追加的状态码
    match raw.rfind('\n') {
        Some(idx) => Ok((
            raw[idx + 1..].trim().parse::<u16>().unwrap_or(0),
            raw[..idx].to_string(),
        )),
        None => Ok((0, raw)),
    }
}

/// 单次抓取（含 UA 兜底），`proxy` 为 None 表示直连。
fn fetch_once(url: &str, proxy: Option<&str>) -> Result<String, String> {
    let (code, body) = curl_body(url, UA_ANTUN, proxy)?;
    if !(200..300).contains(&code) {
        if let Some(msg) = api_error(&body) {
            return Err(msg);
        }
        let head: String = body.trim().chars().take(120).collect();
        return Err(if head.is_empty() {
            format!("订阅下载失败：HTTP {}", code)
        } else {
            format!("订阅下载失败：HTTP {} · {}", code, head)
        });
    }
    if body.trim_start().starts_with('<') {
        if let Ok((code2, body2)) = curl_body(url, UA_CLASH, proxy) {
            if (200..300).contains(&code2) && !body2.trim_start().starts_with('<') {
                return Ok(body2);
            }
        }
        return Err("订阅地址返回的是网页而不是订阅内容".into());
    }
    Ok(body)
}

/// 订阅域名在国内常被 SNI 阻断，直连会一律失败（实测 0/5）。
/// 先走本地混合端口（隧道已建立时一定可用），失败再退回直连；
/// 两条都失败时把「主路径」的错误带回去，避免用户看到兜底路径的空泛信息。
fn fetch_text(url: &str, proxy: Option<&str>) -> Result<String, String> {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("订阅地址需以 http:// 或 https:// 开头".into());
    }
    let mut first_err: Option<String> = None;
    let mut routes: Vec<Option<&str>> = Vec::with_capacity(2);
    if let Some(p) = proxy {
        routes.push(Some(p));
    }
    routes.push(None);
    for route in routes {
        match fetch_once(url, route) {
            Ok(body) => return Ok(body),
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    // 两条路都不通时补一句可执行的动作：机场域名被 SNI 阻断很常见，
    // 用户看到「handshake failed」只会以为是软件坏了。
    Err(format!(
        "{}；若订阅域名被阻断，请先连接任意可用节点后再刷新",
        first_err.unwrap_or_else(|| "订阅下载失败：网络错误".into())
    ))
}

fn decode_b64(input: &str) -> Option<Vec<u8>> {
    let clean: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    if clean.is_empty() {
        return None;
    }
    let mut padded = clean;
    while padded.len() % 4 != 0 {
        padded.push('=');
    }
    STANDARD.decode(&padded).ok().or_else(|| URL_SAFE.decode(&padded).ok())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = hex_val(bytes[i + 1]);
            let l = hex_val(bytes[i + 2]);
            if let (Some(h), Some(l)) = (h, l) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn q(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\''))) {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

fn make_node(name: &str, node_type: &str, server: &str, port: u16, extra: &[String]) -> SubNode {
    let mut config = format!(
        "  - name: \"SUB-NODE\"\n    type: {}\n    server: {}\n    port: {}\n",
        q(&node_type.to_ascii_lowercase()),
        q(server),
        port
    );
    for line in extra {
        config.push_str(line);
        config.push('\n');
    }
    SubNode {
        id: format!("{}@{}:{}", name, server, port),
        sub_id: String::new(),
        name: if name.is_empty() { format!("{}:{}", server, port) } else { name.to_string() },
        node_type: node_type.to_ascii_lowercase(),
        server: server.to_string(),
        port,
        config,
    }
}

fn host_port(input: &str) -> Option<(String, u16)> {
    let s = input.trim();
    let (host, port_s) = if let Some(rest) = s.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        let tail = &rest[end + 1..];
        let port_s = tail.strip_prefix(':')?;
        (host, port_s)
    } else {
        let (host, port_s) = s.rsplit_once(':')?;
        (host, port_s)
    };
    let port = port_s.parse::<u16>().ok()?;
    Some((host.to_string(), port))
}

fn query_value(query: &str, key: &str) -> String {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k.eq_ignore_ascii_case(key) {
                return percent_decode(v);
            }
        }
    }
    String::new()
}

fn parse_yaml(text: &str) -> Vec<SubNode> {
    let lines: Vec<&str> = text.lines().collect();
    let mut start = None;
    let mut base_indent = 0usize;
    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("proxies:") {
            if rest.trim().is_empty() {
                start = Some(i + 1);
                base_indent = line.len() - trimmed.len();
                break;
            }
        }
    }
    let Some(start) = start else { return vec![] };

    let mut blocks: Vec<Vec<String>> = Vec::new();
    let mut current: Option<Vec<String>> = None;
    for line in &lines[start..] {
        if line.trim().is_empty() {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        let trimmed = line.trim_start();
        if indent <= base_indent && !trimmed.starts_with('-') {
            break;
        }
        if let Some(item) = trimmed.strip_prefix("- ") {
            if let Some(block) = current.take() {
                blocks.push(block);
            }
            current = Some(vec![item.to_string()]);
        } else if let Some(block) = current.as_mut() {
            block.push((*line).to_string());
        }
    }
    if let Some(block) = current {
        blocks.push(block);
    }

    let mut nodes = Vec::new();
    for block in blocks {
        let field = |key: &str| -> String {
            for line in &block {
                let t = line.trim_start().trim_start_matches("- ").trim();
                if let Some((k, v)) = t.split_once(':') {
                    if k.trim() == key {
                        return unquote(v);
                    }
                }
            }
            String::new()
        };
        let node_type = field("type");
        let server = field("server");
        let port = field("port").parse::<u16>().unwrap_or(0);
        let display = field("name");
        if node_type.is_empty() || server.is_empty() || port == 0 {
            continue;
        }

        let mut config = String::from("  - name: \"SUB-NODE\"\n");
        for (idx, line) in block.iter().enumerate() {
            let (content, is_first) = if idx == 0 {
                (line.trim_start().trim_start_matches("- ").trim_start().to_string(), true)
            } else {
                ((*line).to_string(), false)
            };
            if content.trim_start().starts_with("name:") {
                continue;
            }
            let indented = if is_first {
                format!("    {}", content)
            } else if content.starts_with("    ") {
                content
            } else {
                format!("    {}", content.trim_start())
            };
            config.push_str(&indented);
            config.push('\n');
        }
        nodes.push(SubNode {
            id: format!("{}@{}:{}", display, server, port),
            sub_id: String::new(),
            name: if display.is_empty() { format!("{}:{}", server, port) } else { display },
            node_type: node_type.to_ascii_lowercase(),
            server,
            port,
            config,
        });
    }
    nodes
}

fn parse_ss(rest: &str) -> Option<SubNode> {
    let (main, fragment) = match rest.split_once('#') {
        Some((m, f)) => (m, f),
        None => (rest, ""),
    };
    // 老式分享链接把 method:pass@host:port 整段 base64（SIP002 只包 userinfo）
    let main = if !main.contains('@') {
        let dec = decode_b64(main).and_then(|b| String::from_utf8(b).ok())?;
        if !dec.contains('@') {
            return None;
        }
        dec
    } else {
        main.to_string()
    };
    let (userinfo, hp) = main.rsplit_once('@')?;
    let (server, port) = host_port(hp)?;
    let credentials = decode_b64(userinfo)
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_else(|| percent_decode(userinfo));
    let (cipher, password) = credentials.split_once(':')?;
    Some(make_node(
        &percent_decode(fragment),
        "ss",
        &server,
        port,
        &[
            format!("    cipher: {}", q(cipher)),
            format!("    password: {}", q(password)),
            "    udp: true".to_string(),
        ],
    ))
}

fn parse_vmess(rest: &str) -> Option<SubNode> {
    let bytes = decode_b64(rest)?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    let get = |key: &str| -> String {
        v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
    };
    let server = get("add");
    let port = v.get("port").and_then(Value::as_u64).unwrap_or(443) as u16;
    let uuid = get("id");
    if server.is_empty() || uuid.is_empty() {
        return None;
    }
    let network = get("net");
    let host = get("host");
    let path = get("path");
    let tls = get("tls");
    let sni = get("sni");
    let mut extra = vec![
        format!("    uuid: {}", q(&uuid)),
        format!("    alterId: {}", v.get("aid").and_then(Value::as_u64).unwrap_or(0)),
        "    cipher: auto".to_string(),
        "    udp: true".to_string(),
    ];
    extra.extend(transport_opts(
        &network,
        &host,
        &path,
        &get("mode"),
        extra_flag(&get("extra"), "noGRPCHeader"),
    ));
    if tls == "tls" || tls == "1" || tls == "true" {
        extra.push("    tls: true".to_string());
        if !sni.is_empty() || !host.is_empty() {
            extra.push(format!("    servername: {}", q(if sni.is_empty() { &host } else { &sni })));
        }
    }
    Some(make_node(&get("ps"), "vmess", &server, port, &extra))
}

fn parse_trojan(rest: &str) -> Option<SubNode> {
    let (main, fragment) = match rest.split_once('#') {
        Some((m, f)) => (m, f),
        None => (rest, ""),
    };
    let (main, query) = match main.split_once('?') {
        Some((m, q)) => (m, q),
        None => (main, ""),
    };
    let (password, hp) = main.split_once('@')?;
    let (server, port) = host_port(hp)?;
    let mut extra = vec![format!("    password: {}", q(&percent_decode(password))), "    udp: true".to_string()];
    let sni = query_value(query, "sni");
    let host = query_value(query, "host");
    let path = query_value(query, "path");
    let network = query_value(query, "type");
    let mode = query_value(query, "mode");
    let fp = query_value(query, "fp");
    let alpn = query_value(query, "alpn");
    let no_grpc = extra_flag(&query_value(query, "extra"), "noGRPCHeader")
        || is_on(&query_value(query, "noGRPCHeader"))
        || is_on(&query_value(query, "no-grpc-header"));
    extra.extend(transport_opts(&network, &host, &path, &mode, no_grpc));
    let sni_value = if sni.is_empty() { host } else { sni };
    if !sni_value.is_empty() {
        extra.push(format!("    sni: {}", q(&sni_value)));
    }
    extra.extend(alpn_opts(&alpn));
    if !fp.is_empty() {
        extra.push(format!("    client-fingerprint: {}", q(&fp)));
    }
    if is_on(&query_value(query, "allowInsecure")) || is_on(&query_value(query, "insecure")) {
        extra.push("    skip-cert-verify: true".to_string());
    }
    Some(make_node(&percent_decode(fragment), "trojan", &server, port, &extra))
}

fn parse_vless(rest: &str) -> Option<SubNode> {
    let (main, fragment) = match rest.split_once('#') {
        Some((m, f)) => (m, f),
        None => (rest, ""),
    };
    let (main, query) = match main.split_once('?') {
        Some((m, q)) => (m, q),
        None => (main, ""),
    };
    let (uuid, hp) = main.split_once('@')?;
    let (server, port) = host_port(hp)?;
    let mut extra = vec![format!("    uuid: {}", q(&percent_decode(uuid))), "    udp: true".to_string()];
    let sni = query_value(query, "sni");
    let host = query_value(query, "host");
    let path = query_value(query, "path");
    let network = query_value(query, "type");
    let security = query_value(query, "security");
    let mode = query_value(query, "mode");
    let fp = query_value(query, "fp");
    let flow = query_value(query, "flow");
    let alpn = query_value(query, "alpn");
    let no_grpc = extra_flag(&query_value(query, "extra"), "noGRPCHeader")
        || is_on(&query_value(query, "noGRPCHeader"))
        || is_on(&query_value(query, "no-grpc-header"));
    extra.extend(transport_opts(&network, &host, &path, &mode, no_grpc));
    if !flow.is_empty() {
        extra.push(format!("    flow: {}", q(&flow)));
    }
    if security.eq_ignore_ascii_case("reality") {
        let pbk = query_value(query, "pbk");
        let sid = query_value(query, "sid");
        extra.push("    tls: true".to_string());
        let sni_value = if sni.is_empty() { host.clone() } else { sni.clone() };
        if !sni_value.is_empty() {
            extra.push(format!("    servername: {}", q(&sni_value)));
        }
        if !pbk.is_empty() {
            extra.push("    reality-opts:".to_string());
            extra.push(format!("      public-key: {}", q(&pbk)));
            if !sid.is_empty() {
                extra.push(format!("      short-id: {}", q(&sid)));
            }
        }
        extra.push(format!("    client-fingerprint: {}", q(if fp.is_empty() { "chrome" } else { &fp })));
    } else if !security.is_empty() && security != "none" {
        extra.push("    tls: true".to_string());
        let sni_value = if sni.is_empty() { host.clone() } else { sni.clone() };
        if !sni_value.is_empty() {
            extra.push(format!("    servername: {}", q(&sni_value)));
        }
        extra.extend(alpn_opts(&alpn));
        if !fp.is_empty() {
            extra.push(format!("    client-fingerprint: {}", q(&fp)));
        }
        if is_on(&query_value(query, "allowInsecure")) || is_on(&query_value(query, "insecure")) {
            extra.push("    skip-cert-verify: true".to_string());
        }
    }
    Some(make_node(&percent_decode(fragment), "vless", &server, port, &extra))
}


fn is_on(v: &str) -> bool {
    matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
}

/// 逗号 / 竖线分隔的列表字段 → mihomo 的 YAML 列表
fn list_opt(key: &str, raw: &str) -> Vec<String> {
    let items: Vec<&str> = raw.split([',', '|']).map(str::trim).filter(|s| !s.is_empty()).collect();
    if items.is_empty() {
        return vec![];
    }
    let mut out = vec![format!("    {}:", key)];
    for item in items {
        out.push(format!("      - {}", q(item)));
    }
    out
}

/// ws / grpc / h2 / xhttp 的传输层字段（与前端 transportOpts 对齐）
///
/// xhttp 的 `mode` / `no-grpc-header` 必须保留：Cloudflare Worker 类服务端
/// 上行默认伪装成 application/grpc，边缘会直接 403；packet-up 才不依赖全双工。
fn transport_opts(network: &str, host: &str, path: &str, mode: &str, no_grpc: bool) -> Vec<String> {
    let net = network.to_ascii_lowercase();
    if net.is_empty() {
        return vec![];
    }
    let mut out = vec![format!("    network: {}", q(&net))];
    match net.as_str() {
        "ws" => {
            if path.is_empty() && host.is_empty() {
                return out;
            }
            out.push("    ws-opts:".into());
            if !path.is_empty() {
                out.push(format!("      path: {}", q(path)));
            }
            if !host.is_empty() {
                out.push("      headers:".into());
                out.push(format!("        Host: {}", q(host)));
            }
        }
        "grpc" => {
            if path.is_empty() {
                return out;
            }
            out.push("    grpc-opts:".into());
            out.push(format!("      grpc-service-name: {}", q(path)));
        }
        "xhttp" => {
            out.push("    xhttp-opts:".into());
            if !path.is_empty() {
                out.push(format!("      path: {}", q(path)));
            }
            if !host.is_empty() {
                out.push(format!("      host: {}", q(host)));
            }
            if !mode.is_empty() {
                out.push(format!("      mode: {}", q(mode)));
            }
            if no_grpc {
                out.push("      no-grpc-header: true".into());
            }
        }
        "h2" | "http" => {
            out.push("    h2-opts:".into());
            if !path.is_empty() {
                out.push(format!("      path: {}", q(path)));
            }
            if !host.is_empty() {
                out.push("      host:".into());
                out.push(format!("        - {}", q(host)));
            }
        }
        _ => {}
    }
    out
}

/// 从分享链接的 `extra` JSON 里读 XHTTP 的布尔开关（CFPilot 用 extra={"noGRPCHeader":true}）
fn extra_flag(raw: &str, key: &str) -> bool {
    if raw.trim().is_empty() {
        return false;
    }
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.get(key).and_then(Value::as_bool))
        .unwrap_or(false)
}

/// `alpn=h2,http/1.1` → mihomo 的列表字段；HTTP/1.1 不能进 ALPN，过滤掉
fn alpn_opts(raw: &str) -> Vec<String> {
    let items: Vec<&str> = raw
        .split([',', '|'])
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("http/1.1"))
        .collect();
    if items.is_empty() {
        return vec![];
    }
    let rendered: Vec<String> = items.iter().map(|s| q(s)).collect();
    vec![format!("    alpn: [{}]", rendered.join(", "))]
}

fn parse_hysteria2(rest: &str) -> Option<SubNode> {
    let (rest, fragment) = match rest.split_once('#') {
        Some((m, f)) => (m, f),
        None => (rest, ""),
    };
    let (main, query) = match rest.split_once('?') {
        Some((m, q)) => (m, q),
        None => (rest, ""),
    };
    let (userinfo, hp) = main.rsplit_once('@')?;
    let (server, port) = host_port(hp)?;
    let password = percent_decode(userinfo.split_once(':').map(|(_, p)| p).unwrap_or(userinfo));
    if password.is_empty() {
        return None;
    }
    let mut extra = vec![format!("    password: {}", q(&password))];
    let mut sni = query_value(query, "sni");
    if sni.is_empty() {
        sni = query_value(query, "peer");
    }
    if !sni.is_empty() {
        extra.push(format!("    sni: {}", q(&sni)));
    }
    if is_on(&query_value(query, "insecure")) {
        extra.push("    skip-cert-verify: true".into());
    }
    extra.extend(list_opt("alpn", &query_value(query, "alpn")));
    let obfs = query_value(query, "obfs");
    if !obfs.is_empty() && !obfs.eq_ignore_ascii_case("none") {
        extra.push(format!("    obfs: {}", q(&obfs)));
        let mut op = query_value(query, "obfs-password");
        if op.is_empty() {
            op = query_value(query, "obfs_password");
        }
        if !op.is_empty() {
            extra.push(format!("    obfs-password: {}", q(&op)));
        }
    }
    Some(make_node(&percent_decode(fragment), "hysteria2", &server, port, &extra))
}

fn parse_tuic(rest: &str) -> Option<SubNode> {
    let (rest, fragment) = match rest.split_once('#') {
        Some((m, f)) => (m, f),
        None => (rest, ""),
    };
    let (main, query) = match rest.split_once('?') {
        Some((m, q)) => (m, q),
        None => (rest, ""),
    };
    let (userinfo, hp) = main.rsplit_once('@')?;
    let (uuid_raw, pass_raw) = userinfo.split_once(':').unwrap_or((userinfo, ""));
    let uuid = percent_decode(uuid_raw);
    let password = percent_decode(pass_raw);
    let (server, port) = host_port(hp)?;
    if uuid.is_empty() {
        return None;
    }
    let mut extra = vec![format!("    uuid: {}", q(&uuid)), format!("    password: {}", q(&password))];
    let sni = query_value(query, "sni");
    if !sni.is_empty() {
        extra.push(format!("    sni: {}", q(&sni)));
    }
    if is_on(&query_value(query, "insecure")) || is_on(&query_value(query, "allow_insecure")) {
        extra.push("    skip-cert-verify: true".into());
    }
    extra.extend(list_opt("alpn", &query_value(query, "alpn")));
    let mut cc = query_value(query, "congestion_control");
    if cc.is_empty() {
        cc = query_value(query, "congestion-controller");
    }
    if !cc.is_empty() {
        extra.push(format!("    congestion-controller: {}", q(&cc)));
    }
    let mut urm = query_value(query, "udp_relay_mode");
    if urm.is_empty() {
        urm = query_value(query, "udp-relay-mode");
    }
    if !urm.is_empty() {
        extra.push(format!("    udp-relay-mode: {}", q(&urm)));
    }
    Some(make_node(&percent_decode(fragment), "tuic", &server, port, &extra))
}

fn sb_str(v: Option<&Value>, key: &str) -> String {
    match v.and_then(|x| x.get(key)) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

/// sing-box 的 transport 块 → mihomo 传输层字段
fn sb_transport(o: &Value) -> Vec<String> {
    let tr = match o.get("transport") {
        Some(t) => t,
        None => return vec![],
    };
    let raw = sb_str(Some(tr), "type").to_ascii_lowercase();
    if raw.is_empty() {
        return vec![];
    }
    let net = if raw == "httpupgrade" { "ws".to_string() } else { raw.clone() };
    let headers = tr.get("headers");
    let mut host = sb_str(headers, "Host");
    if host.is_empty() {
        host = sb_str(headers, "host");
    }
    if host.is_empty() {
        host = sb_str(Some(tr), "host");
    }
    let path = if raw == "grpc" { sb_str(Some(tr), "service_name") } else { sb_str(Some(tr), "path") };
    let mode = sb_str(Some(tr), "mode");
    let no_grpc = tr.get("no_grpc_header").and_then(Value::as_bool).unwrap_or(false);
    transport_opts(&net, &host, &path, &mode, no_grpc)
}

/// sing-box 的 tls 块 → mihomo TLS 字段；sni_key 按出站类型区分（vmess/vless 用 servername）
fn sb_tls(o: &Value, sni_key: &str) -> Vec<String> {
    let tls = match o.get("tls") {
        Some(t) => t,
        None => return vec![],
    };
    if tls.get("enabled").and_then(Value::as_bool) != Some(true) {
        return vec![];
    }
    let mut out = vec!["    tls: true".to_string()];
    let sni = sb_str(Some(tls), "server_name");
    if !sni.is_empty() {
        out.push(format!("    {}: {}", sni_key, q(&sni)));
    }
    if tls.get("insecure").and_then(Value::as_bool) == Some(true) {
        out.push("    skip-cert-verify: true".into());
    }
    if let Some(Value::Array(alpn)) = tls.get("alpn") {
        let items: Vec<String> = alpn.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
        if !items.is_empty() {
            out.push("    alpn:".into());
            for a in items {
                out.push(format!("      - {}", q(&a)));
            }
        }
    }
    let reality_on = tls
        .get("reality")
        .and_then(|r| r.get("enabled"))
        .and_then(Value::as_bool)
        == Some(true);
    if reality_on {
        let reality = tls.get("reality");
        out.push("    reality-opts:".into());
        let pbk = sb_str(reality, "public_key");
        if !pbk.is_empty() {
            out.push(format!("      public-key: {}", q(&pbk)));
        }
        let sid = sb_str(reality, "short_id");
        if !sid.is_empty() {
            out.push(format!("      short-id: {}", q(&sid)));
        }
        let mut fp = sb_str(tls.get("utls"), "fingerprint");
        if fp.is_empty() {
            fp = "chrome".into();
        }
        out.push(format!("    client-fingerprint: {}", q(&fp)));
    } else {
        let fp = sb_str(tls.get("utls"), "fingerprint");
        if !fp.is_empty() {
            out.push(format!("    client-fingerprint: {}", q(&fp)));
        }
    }
    out
}

/// sing-box（1.12+）订阅：只取 outbounds 里能对应到 mihomo 的真实节点
fn parse_singbox(text: &str) -> Vec<SubNode> {
    let body = text.trim();
    if !body.starts_with('{') && !body.starts_with('[') {
        return vec![];
    }
    let doc: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    let list: Vec<&Value> = if let Some(arr) = doc.as_array() {
        arr.iter().collect()
    } else if let Some(arr) = doc.get("outbounds").and_then(Value::as_array) {
        arr.iter().collect()
    } else {
        return vec![];
    };
    let mut nodes = Vec::new();
    for o in list {
        let typ = sb_str(Some(o), "type").to_ascii_lowercase();
        let server = sb_str(Some(o), "server");
        let port = o.get("server_port").and_then(Value::as_u64).unwrap_or(0) as u16;
        let tag = sb_str(Some(o), "tag");
        if server.is_empty() || port == 0 {
            continue;
        }
        let extra: Vec<String>;
        let node_type: &str;
        match typ.as_str() {
            "shadowsocks" => {
                let method = sb_str(Some(o), "method");
                let password = sb_str(Some(o), "password");
                // 带 plugin（obfs / v2ray-plugin）的节点没法直接映射，宁可不导入
                if method.is_empty() || password.is_empty() || o.get("plugin").is_some() {
                    continue;
                }
                node_type = "ss";
                extra = vec![
                    format!("    cipher: {}", q(&method)),
                    format!("    password: {}", q(&password)),
                    "    udp: true".into(),
                ];
            }
            "vmess" => {
                node_type = "vmess";
                let mut cipher = sb_str(Some(o), "security");
                if cipher.is_empty() {
                    cipher = "auto".into();
                }
                let mut e = vec![
                    format!("    uuid: {}", q(&sb_str(Some(o), "uuid"))),
                    format!("    alterId: {}", o.get("alter_id").and_then(Value::as_u64).unwrap_or(0)),
                    format!("    cipher: {}", q(&cipher)),
                    "    udp: true".to_string(),
                ];
                e.extend(sb_transport(o));
                e.extend(sb_tls(o, "servername"));
                extra = e;
            }
            "vless" => {
                node_type = "vless";
                let mut e = vec![
                    format!("    uuid: {}", q(&sb_str(Some(o), "uuid"))),
                    "    udp: true".to_string(),
                ];
                let flow = sb_str(Some(o), "flow");
                if !flow.is_empty() {
                    e.push(format!("    flow: {}", q(&flow)));
                }
                e.extend(sb_transport(o));
                e.extend(sb_tls(o, "servername"));
                extra = e;
            }
            "trojan" => {
                node_type = "trojan";
                let mut e = vec![
                    format!("    password: {}", q(&sb_str(Some(o), "password"))),
                    "    udp: true".to_string(),
                ];
                e.extend(sb_transport(o));
                e.extend(sb_tls(o, "sni"));
                extra = e;
            }
            "hysteria2" => {
                node_type = "hysteria2";
                let mut e = vec![format!("    password: {}", q(&sb_str(Some(o), "password")))];
                e.extend(sb_tls(o, "sni"));
                if let Some(obfs) = o.get("obfs") {
                    let obfs_type = sb_str(Some(obfs), "type");
                    if !obfs_type.is_empty() {
                        e.push(format!("    obfs: {}", q(&obfs_type)));
                        let pwd = sb_str(Some(obfs), "password");
                        if !pwd.is_empty() {
                            e.push(format!("    obfs-password: {}", q(&pwd)));
                        }
                    }
                }
                extra = e;
            }
            "tuic" => {
                node_type = "tuic";
                let mut e = vec![
                    format!("    uuid: {}", q(&sb_str(Some(o), "uuid"))),
                    format!("    password: {}", q(&sb_str(Some(o), "password"))),
                ];
                e.extend(sb_tls(o, "sni"));
                let cc = sb_str(Some(o), "congestion_control");
                if !cc.is_empty() {
                    e.push(format!("    congestion-controller: {}", q(&cc)));
                }
                let urm = sb_str(Some(o), "udp_relay_mode");
                if !urm.is_empty() {
                    e.push(format!("    udp-relay-mode: {}", q(&urm)));
                }
                extra = e;
            }
            "socks" | "http" => {
                node_type = if typ == "socks" { "socks5" } else { "http" };
                let mut e = Vec::new();
                let user = sb_str(Some(o), "username");
                if !user.is_empty() {
                    e.push(format!("    username: {}", q(&user)));
                }
                let pass = sb_str(Some(o), "password");
                if !pass.is_empty() {
                    e.push(format!("    password: {}", q(&pass)));
                }
                if typ == "http" {
                    e.extend(sb_tls(o, "sni"));
                }
                e.push("    udp: true".into());
                extra = e;
            }
            _ => continue,
        }
        let name = if tag.is_empty() { format!("{}:{}", server, port) } else { tag };
        nodes.push(make_node(&name, node_type, &server, port, &extra));
    }
    nodes
}

/// 机场返回的 JSON 错误（令牌失效 / 流量用尽）比「没有可识别节点」有用得多
fn api_error(text: &str) -> Option<String> {
    let body = text.trim();
    if !body.starts_with('{') {
        return None;
    }
    let v: Value = serde_json::from_str(body).ok()?;
    if v.get("outbounds").and_then(Value::as_array).is_some() {
        return None;
    }
    let mut msg = sb_str(Some(&v), "error");
    if msg.is_empty() {
        msg = sb_str(Some(&v), "message");
    }
    if msg.is_empty() {
        return None;
    }
    let flagged = v.get("ok").and_then(Value::as_bool) == Some(false)
        || v.get("success").and_then(Value::as_bool) == Some(false)
        || sb_str(Some(&v), "status") == "error";
    if flagged {
        Some(msg)
    } else {
        None
    }
}

/// 原文 + 逐层 Base64 解出来的文本，先原文后解码
fn subscription_candidates(text: &str) -> Vec<String> {
    let mut out = vec![text.to_string()];
    let mut cur = text.to_string();
    for _ in 0..2 {
        let compact: String = cur.chars().filter(|c| !c.is_whitespace()).collect();
        let b64_like = compact.len() >= 16
            && compact
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '_' | '-'));
        if !b64_like {
            break;
        }
        let dec = match decode_b64(&compact) {
            Some(b) => b,
            None => break,
        };
        let next = match String::from_utf8(dec) {
            Ok(s) => s.trim().to_string(),
            Err(_) => break,
        };
        if next.is_empty() || next == cur {
            break;
        }
        out.push(next.clone());
        cur = next;
    }
    out
}

fn parse_proxy_uri(line: &str) -> Option<SubNode> {
    let (scheme, rest) = line.split_once("://")?;
    match scheme.to_ascii_lowercase().as_str() {
        "ss" => parse_ss(rest),
        "vmess" => parse_vmess(rest),
        "trojan" => parse_trojan(rest),
        "vless" => parse_vless(rest),
        "hysteria2" | "hy2" => parse_hysteria2(rest),
        "tuic" => parse_tuic(rest),
        "socks5" | "socks" | "http" | "https" => {
            let typ = if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") { "http" } else { "socks5" };
            let (main, fragment) = match rest.split_once('#') {
                Some((m, f)) => (m, f),
                None => (rest, ""),
            };
            let (userinfo, hp) = match main.rsplit_once('@') {
                Some((u, h)) => (u, h),
                None => ("", main),
            };
            let (server, port) = host_port(hp)?;
            let mut extra = Vec::new();
            if !userinfo.is_empty() {
                let (user, pass) = userinfo.split_once(':').unwrap_or((userinfo, ""));
                extra.push(format!("    username: {}", q(&percent_decode(user))));
                if !pass.is_empty() {
                    extra.push(format!("    password: {}", q(&percent_decode(pass))));
                }
            }
            extra.push("    udp: true".to_string());
            Some(make_node(&percent_decode(fragment), typ, &server, port, &extra))
        }
        _ => None,
    }
}

fn parse_uri_lines(text: &str) -> Vec<SubNode> {
    text.lines()
        .filter_map(|line| {
            let t = line.trim();
            if t.is_empty() || t.starts_with('#') {
                return None;
            }
            parse_proxy_uri(t)
        })
        .collect()
}

fn parse_subscription(text: &str) -> Result<Vec<SubNode>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("订阅内容为空".into());
    }
    // 原文优先，Base64 解出来的文本作为候选：纯文本订阅不会被误解，
    // 「base64 外套 base64」也能解到第二层。
    let mut api_err: Option<String> = None;
    for body in subscription_candidates(trimmed) {
        if api_err.is_none() {
            api_err = api_error(&body);
        }
        let mut nodes = parse_singbox(&body);
        if nodes.is_empty() {
            nodes = parse_yaml(&body);
        }
        if nodes.is_empty() {
            nodes = parse_uri_lines(&body);
        }
        if !nodes.is_empty() {
            return Ok(nodes);
        }
    }
    if let Some(err) = api_err {
        return Err(err);
    }
    Err("订阅里没有可识别的节点（支持 Clash YAML、sing-box JSON、Base64 订阅与 ss/vmess/trojan/vless/hysteria2/tuic/socks5/http 链接）".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;

    fn links() -> String {
        [
            "ss://YWVzLTI1Ni1nY206cGFzc3dvcmQ@1.2.3.4:8388#SS%20Node",
            "vmess://eyJ2IjoiMiIsInBzIjoiVk1lc3MiLCJhZGQiOiJ2LmV4YW1wbGUuY29tIiwicG9ydCI6IjQ0MyIsImlkIjoiMTEiLCJuZXQiOiJ3cyIsInRscyI6InRscyJ9",
            "trojan://pw@t.example.com:443?sni=t.example.com#T",
            "hysteria2://hp@h.example.com:8443?sni=h.example.com&insecure=1#H",
            "tuic://uuid-1:pw@tu.example.com:2053?sni=tu.example.com&alpn=h3#TU",
        ]
        .join("\n")
    }

    #[test]
    fn parses_plain_and_base64_and_double_base64() {
        let plain = links();
        for text in [
            plain.clone(),
            STANDARD.encode(&plain),
            STANDARD.encode(STANDARD.encode(&plain)),
        ] {
            let nodes = parse_subscription(&text).expect("should parse");
            assert_eq!(nodes.len(), 5);
        }
    }

    #[test]
    fn parses_singbox_json() {
        let json = r#"{"outbounds":[
          {"type":"selector","tag":"proxy","outbounds":["a"]},
          {"type":"vless","tag":"a","server":"r.example.com","server_port":443,"uuid":"u-1",
           "tls":{"enabled":true,"server_name":"r.example.com","reality":{"enabled":true,"public_key":"PBK","short_id":"ab"}}},
          {"type":"hysteria2","tag":"b","server":"h.example.com","server_port":8443,"password":"pw",
           "tls":{"enabled":true,"server_name":"h.example.com","insecure":true}},
          {"type":"direct","tag":"direct"}]}"#;
        let nodes = parse_subscription(json).expect("should parse");
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].node_type, "vless");
        assert!(nodes[0].config.contains("reality-opts"));
        assert_eq!(nodes[1].node_type, "hysteria2");
    }

    #[test]
    fn surfaces_airport_json_error() {
        let err = parse_subscription(r#"{"ok":false,"error":"订阅令牌无效"}"#).unwrap_err();
        assert_eq!(err, "订阅令牌无效");
    }

    #[test]
    fn parses_cfpilot_xhttp_link() {
        // CFPilot 生成的 VLESS + XHTTP 链接：CF Worker 要求 packet-up + noGRPCHeader
        let link = "vless://603b7cb9-f394-486e-b9c6-c505fd7e2482@104.17.0.1:443?encryption=none&security=tls&sni=cf.example.workers.dev&type=xhttp&host=cf.example.workers.dev&path=%2Fxhttp&mode=packet-up&alpn=h2&fp=chrome&extra=%7B%22noGRPCHeader%22%3Atrue%7D#CFPilot%20XHTTP";
        let nodes = parse_subscription(link).expect("should parse");
        assert_eq!(nodes.len(), 1);
        let cfg = &nodes[0].config;
        assert!(cfg.contains("network: \"xhttp\""), "cfg={cfg}");
        assert!(cfg.contains("xhttp-opts:"), "cfg={cfg}");
        assert!(cfg.contains("path: \"/xhttp\""), "cfg={cfg}");
        assert!(cfg.contains("host: \"cf.example.workers.dev\""), "cfg={cfg}");
        assert!(cfg.contains("mode: \"packet-up\""), "cfg={cfg}");
        assert!(cfg.contains("no-grpc-header: true"), "cfg={cfg}");
        assert!(cfg.contains("alpn: [\"h2\"]"), "cfg={cfg}");
        assert!(cfg.contains("servername: \"cf.example.workers.dev\""), "cfg={cfg}");
        assert!(cfg.contains("client-fingerprint: \"chrome\""), "cfg={cfg}");
        assert!(!cfg.contains("ws-opts:"), "xhttp 不应输出 ws-opts: {cfg}");
    }

    #[test]
    fn parses_xhttp_without_extra_flag() {
        let link = "vless://11111111-2222-3333-4444-555555555555@1.2.3.4:443?encryption=none&security=tls&sni=a.example.com&type=xhttp&host=a.example.com&path=%2F&mode=stream-up#plain";
        let nodes = parse_subscription(link).expect("should parse");
        let cfg = &nodes[0].config;
        assert!(cfg.contains("mode: \"stream-up\""), "cfg={cfg}");
        assert!(!cfg.contains("no-grpc-header"), "未声明时不应写 no-grpc-header: {cfg}");
    }

    #[test]
    fn parses_trojan_ws_with_transport() {
        // CFPilot 的 Trojan 走 WebSocket，之前完全丢了 network/ws-opts
        let link = "trojan://p%40ss@104.17.0.2:443?security=tls&sni=t.example.workers.dev&type=ws&host=t.example.workers.dev&path=%2Ftrojan&fp=chrome#CFPilot%20Trojan";
        let nodes = parse_subscription(link).expect("should parse");
        let cfg = &nodes[0].config;
        assert!(cfg.contains("network: \"ws\""), "cfg={cfg}");
        assert!(cfg.contains("ws-opts:"), "cfg={cfg}");
        assert!(cfg.contains("path: \"/trojan\""), "cfg={cfg}");
        assert!(cfg.contains("Host: \"t.example.workers.dev\""), "cfg={cfg}");
        assert!(cfg.contains("sni: \"t.example.workers.dev\""), "cfg={cfg}");
    }

    #[test]
    fn parses_clash_yaml() {
        let yaml = r#"proxies:
  - name: "HK"
    type: ss
    server: hk.example.com
    port: 443
    cipher: aes-128-gcm
    password: "p"
"#;
        let nodes = parse_subscription(yaml).expect("should parse");
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].node_type, "ss");
    }

    #[test]
    fn fetch_and_parse_over_http() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::mpsc;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let body = STANDARD.encode(links());
        let (tx, rx) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            for _ in 0..3 {
                match listener.accept() {
                    Ok((mut sock, _)) => {
                        let mut buf = [0u8; 2048];
                        let _ = sock.read(&mut buf);
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes());
                        let _ = sock.flush();
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(());
        });

        let url = format!("http://127.0.0.1:{}/sub", port);
        let nodes = fetch_and_parse(&url, None).expect("desktop fetch + parse");
        assert_eq!(nodes.len(), 5);
        assert!(nodes.iter().all(|n| n.sub_id == url));
        drop(rx);
    }
}
