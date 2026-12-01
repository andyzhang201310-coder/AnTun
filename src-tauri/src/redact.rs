//! 日志脱敏。
//!
//! 内核日志（core.log）与安卓 logcat 都可能带出用户隐私：节点分享链接里的 UUID/密码、
//! 订阅地址里的 token、WARP 私钥、内核控制面口令。这些不该以明文长期留在磁盘上——
//! 用户把日志贴出来求助时也不该顺带把节点送人。
//!
//! 三处规则保持一致（Rust / Kotlin）：
//!   1. 分享链接 `scheme://凭据@host` → 凭据替换成 `***`
//!   2. 查询参数 `token=...` / `uuid=...` / `password=...` 等 → 值替换成 `***`
//!   3. `secret: xxxx` / `privateKey: xxxx` → 值替换成 `***`
//!
//! 刻意不动 IP 与域名：端口冲突、DNS 失败这类问题全靠它们定位，脱敏过头日志就废了。
//! 逐连接的目标域名泄漏由日志级别解决（见各平台配置里的 `log-level: warning`）。

use regex::Regex;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::{Arc, Mutex, OnceLock};

static URI_RE: OnceLock<Regex> = OnceLock::new();
static QUERY_RE: OnceLock<Regex> = OnceLock::new();
static KV_RE: OnceLock<Regex> = OnceLock::new();

fn uri_re() -> &'static Regex {
    URI_RE.get_or_init(|| {
        // 分享链接的凭据段：scheme://uuid@host:port?params
        Regex::new(r#"(?i)\b(vless|vmess|ssr?|trojan|hysteria2?|hy2|tuic|anytls|socks5?|http)://([^\s'"<>]+)"#)
            .expect("uri 正则")
    })
}

fn query_re() -> &'static Regex {
    QUERY_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(token|access_token|api_?key|key|password|passwd|pwd|auth|secret|uuid|sid)=([^&\s'"<>]+)"#,
        )
        .expect("query 正则")
    })
}

fn kv_re() -> &'static Regex {
    KV_RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(private[_-]?key|secret|apikey|api_key)\b(\s*[:=]\s*)["']?([A-Za-z0-9+/=_\-]{6,})["']?"#)
            .expect("kv 正则")
    })
}

/// 把一行日志里的敏感片段替换掉。行尾 `\n` 原样保留，方便直接写文件。
pub fn redact(line: &str) -> String {
    // 1. URI 凭据：ss://base64@host 与 vless://uuid@host 都是「@ 之前算凭据」
    let step1 = uri_re().replace_all(line, |caps: &regex::Captures| {
        let scheme = &caps[1];
        let rest = &caps[2];
        match rest.rfind('@') {
            // 没有 @ 就没有凭据（如 http://host/path），原样保留
            None => caps[0].to_string(),
            Some(at) => {
                let tail = &rest[at + 1..];
                // vmess 之类整段是 base64，把「凭据」整段抹掉会连主机一起丢，
                // 这里只保留 @ 之后的部分（host:port?params）
                format!("{}://***@{}", scheme, tail)
            }
        }
    });

    // 2. 查询参数
    let step2 = query_re().replace_all(&step1, |caps: &regex::Captures| {
        format!("{}={}", &caps[1], "***")
    });

    // 3. key: value / key=value 形式（YAML 配置、JSON 报错都可能带出来）
    kv_re()
        .replace_all(&step2, |caps: &regex::Captures| {
            format!("{}{}***", &caps[1], &caps[2])
        })
        .to_string()
}

/// 持续读取子进程输出，逐行脱敏后追加到日志文件。
///
/// 以前是直接把文件句柄塞给 `Stdio`，省事但没法过滤——内核 `log-level: info`
/// 会把每个连接的目标域名原样写进去，等于在磁盘上留一份浏览记录。
pub fn pump<R: Read + Send + 'static>(reader: R, sink: Arc<Mutex<std::fs::File>>) {
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::with_capacity(4096);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                let text = String::from_utf8_lossy(&buf);
                let clean = redact(&text);
                if let Ok(mut file) = sink.lock() {
                    let _ = file.write_all(clean.as_bytes());
                    let _ = file.flush();
                }
            }
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn masks_share_link_credentials() {
        let line = "[TCP] dial vless://11111111-2222-3333-4444-555555555555@example.com:443 ok";
        let out = redact(line);
        assert!(!out.contains("11111111-2222"), "UUID 应被抹掉：{out}");
        assert!(out.contains("vless://***@example.com:443"), "主机要保留：{out}");
    }

    #[test]
    fn masks_subscription_token() {
        let line = "GET https://sub.example.com/api/v1/client/subscribe?token=abc123def&flag=clash 200";
        let out = redact(line);
        assert!(!out.contains("abc123def"), "token 应被抹掉：{out}");
        assert!(out.contains("token=***"), "{out}");
        assert!(out.contains("sub.example.com"), "域名保留便于排障：{out}");
    }

    #[test]
    fn masks_yaml_secret_and_private_key() {
        let a = redact("secret: \"d41d8cd98f00b204e9800998ecf8427e\"");
        assert!(!a.contains("d41d8cd9"), "{a}");
        let b = redact("privateKey: XIW83P3pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        assert!(!b.contains("XIW83P3p"), "{b}");
        assert!(b.contains("privateKey"), "键名保留：{b}");
    }

    #[test]
    fn keeps_plain_lines_and_ip() {
        let line = "level=warning msg=\"listen tcp 127.0.0.1:9090: bind: address already in use\"";
        assert_eq!(redact(line), line);
    }

    #[test]
    fn keeps_trailing_newline() {
        assert!(redact("secret: abcdefg\n").ends_with('\n'));
    }

    /// 端到端跑一遍写盘路径：管道读一行、脱敏、落文件
    #[test]
    fn pump_writes_redacted_lines() {
        use super::pump;
        use std::sync::{Arc, Mutex};

        let dir = std::env::temp_dir().join(format!("antun-redact-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("core.log");
        let sink = Arc::new(Mutex::new(std::fs::File::create(&path).unwrap()));

        let input = "vless://uuid-aaaa-bbbb@example.com:443\n\
                     level=info msg=\"plain line kept\"\n\
                     secret: abcdef123456\n";
        pump(std::io::Cursor::new(input.as_bytes().to_vec()), sink);

        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("uuid-aaaa"), "凭据应被抹掉：{text}");
        assert!(text.contains("vless://***@example.com:443"), "{text}");
        assert!(text.contains("plain line kept"), "普通行要保留：{text}");
        assert!(!text.contains("abcdef123456"), "secret 应被抹掉：{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
