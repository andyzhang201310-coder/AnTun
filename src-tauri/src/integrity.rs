//! 签名与完整性校验的公共件：公钥、ECDSA 验签、SHA256、并发取文本。
//!
//! 应用整包更新（app_update.rs）与内核更新（core_update.rs）共用这一份：
//! 同一把钥、同一套失败语义 —— 验签不过一律硬失败，没有任何「验不了就放行」的分支。
//! 两条链分开写会把公钥复制成两份，改一处漏一处，正是这类功能最容易出的错。

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ring::digest::{Context, SHA256};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_ASN1};
use std::ffi::OsStr;
use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 更新清单 / 内核清单签名公钥（未压缩点格式 0x04||X||Y，base64）。私钥在 .keys/update-signing-key.pem。
///
/// 注意格式：ring 的 `UnparsedPublicKey` 吃的是裸点，不是 SPKI DER。
/// 安卓侧 `X509EncodedKeySpec` 要的才是 SPKI（见 AppUpdate.kt），两者是同一把钥。
/// 换钥必须发版，否则老客户端验不过新清单。
pub const UPDATE_PUBKEY_B64: &str =
    "BA21VycrN+ijnKKv7p/AQF6YJA3pWiW+vQLHMQpbwyQlcNfk/YuBCbhZiRLwUKkgLWrDAZIVJHnmUZAjKbUAxhI=";

/// GitHub 加速镜像前缀：直连不通时拼在完整 URL 前面。
pub const GH_PROXY: &str = "https://ghfast.top/";

pub fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

/// 校验 ECDSA P-256 / SHA-256 签名（DER 编码，base64 单行）。
///
/// `label` 只用于错误信息（「更新清单」「内核清单」），行为完全一致：
/// 签名缺失、格式非法、验签失败三种情况全部返回 Err，调用方不得降级放行。
pub fn verify_signature(data: &[u8], sig_text: &str, label: &str) -> Result<(), String> {
    let trimmed = sig_text.trim();
    if trimmed.is_empty() {
        return Err(format!("{}缺少签名（不允许在无签名的情况下更新）", label));
    }
    let key = B64
        .decode(UPDATE_PUBKEY_B64)
        .map_err(|e| format!("内置公钥损坏: {}", e))?;
    let sig = B64
        .decode(trimmed)
        .map_err(|_| format!("{}签名格式非法，已拒绝更新", label))?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, &key)
        .verify(data, &sig)
        .map_err(|_| format!("{}签名无效（可能被篡改或来自非官方发布），已拒绝更新", label))
}

pub fn curl_text(url: &str, timeout: u64, connect_timeout: u64) -> Result<String, String> {
    let timeout_arg = timeout.to_string();
    let connect_arg = connect_timeout.to_string();
    let out = hidden_command("curl.exe")
        .args([
            "-sSL",
            "--fail",
            "--connect-timeout",
            connect_arg.as_str(),
            "--retry",
            "0",
            "--max-time",
            timeout_arg.as_str(),
            url,
        ])
        .output()
        .map_err(|e| format!("curl: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("curl 退出码 {}", out.status)
        } else {
            err
        });
    }
    String::from_utf8(out.stdout).map_err(|e| format!("decode response: {}", e))
}

/// 多路并发取文本，谁先成功用谁，返回 `(正文, 命中的地址)`。
///
/// 用途是把「直连 / 镜像 / CDN」从串行改成并行：串行时直连被墙要等满一个
/// connect-timeout 才轮到镜像，用户看到的就是「点了没反应」。并发后总耗时收敛到单次超时。
pub fn fetch_first(
    urls: &[String],
    timeout: u64,
    connect_timeout: u64,
) -> Result<(String, String), String> {
    let Some(first) = urls.first() else {
        return Err("没有可用的下载地址".into());
    };
    if urls.len() == 1 {
        return Ok((curl_text(first, timeout, connect_timeout)?, first.clone()));
    }

    let (tx, rx) = std::sync::mpsc::channel::<(String, Result<String, String>)>();
    for target in urls {
        let tx = tx.clone();
        let target = target.clone();
        // 故意用 detached 线程：先成功的一路立刻返回，另一路超时后自然结束，
        // 不会因为 scope 退出时 join 而把快路径拖慢。
        std::thread::spawn(move || {
            let result = curl_text(&target, timeout, connect_timeout);
            let _ = tx.send((target, result));
        });
    }
    drop(tx);

    let mut errors: Vec<String> = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(timeout + 2);
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok((source, Ok(text))) => return Ok((text, source)),
            Ok((_, Err(e))) => errors.push(e),
            Err(_) => break,
        }
        if errors.len() >= urls.len() {
            break;
        }
    }
    Err(if errors.is_empty() {
        "请求超时".to_string()
    } else {
        errors.join(" | ")
    })
}

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 流式计算文件 SHA256，返回小写十六进制。
///
/// 以前是每次调 PowerShell `Get-FileHash`：多一次进程启动、要引号转义、
/// 非 Windows 环境直接不可用。改 ring 后纯内存流式读，签名链在两端都能用。
pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("打开文件失败（{}）: {}", path.display(), e))?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败（{}）: {}", path.display(), e))?;
        if read == 0 {
            break;
        }
        ctx.update(&buf[..read]);
    }
    Ok(to_hex(ctx.finish().as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 固定样本：用 .keys/ 里的私钥对 TEST_MANIFEST 签过一次。
    /// 换签名密钥时这个 fixture 必须一起换，否则测试会失败（这是刻意的）。
    const TEST_MANIFEST: &str = r#"{"version":"9.9.9","notes":"fixture","asset":{"name":"AnTun_9.9.9_x64-setup.exe","url":"https://example.com/a.exe","sha256":"abc","size":42}}"#;
    const TEST_SIG: &str =
        "MEQCIBK7baymwI147S/BshvFcqPkfWSzuz07v1TmOK5s+S3DAiANYxyr2VTmF6XK+uSRN45JjFj9Nr/FK4+2xIwb9TnSqQ==";

    #[test]
    fn accepts_valid_signature() {
        verify_signature(TEST_MANIFEST.as_bytes(), TEST_SIG, "更新清单").expect("官方签名应通过");
    }

    #[test]
    fn rejects_tampered_payload() {
        let tampered = TEST_MANIFEST.replace("9.9.9", "9.9.8");
        let err = verify_signature(tampered.as_bytes(), TEST_SIG, "更新清单").unwrap_err();
        assert!(err.contains("签名无效"), "实际错误：{err}");
    }

    #[test]
    fn rejects_missing_or_broken_signature() {
        assert!(verify_signature(TEST_MANIFEST.as_bytes(), "   ", "内核清单").is_err());
        assert!(verify_signature(TEST_MANIFEST.as_bytes(), "不是base64!!", "内核清单").is_err());
    }

    #[test]
    fn hashes_known_content() {
        let path = std::env::temp_dir().join(format!("antun-sha-{}.txt", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        // SHA256("abc")
        assert_eq!(
            sha256_file(&path).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_file(&path);
    }
}
