//! 本地敏感文件加密
//!
//! 目标：`warp-credential.json` 里躺着 WireGuard 私钥，明文落盘等于谁拿到这台机器
//! 就直接拿到用户的 WARP 身份。这里统一走操作系统提供的用户态密钥保护：
//!
//! - Windows：DPAPI（`CryptProtectData`），密钥绑定当前用户登录凭据，换用户/换机器解不开；
//! - 其它平台：原样落盘（本项目只发 Windows 与 Android，Android 侧用 Keystore，见 `SecretStore.kt`）。
//!
//! 文件格式：`ANTUN-ENC1:` + Base64(密文)。没有这个前缀的就是老版本遗留的明文，
//! 读取时照常解析并立刻重写成密文，用户升级后不需要任何操作。

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{de::DeserializeOwned, Serialize};
use std::io;
use std::path::Path;

/// 密文文件头。改了它等于换格式，必须同时写迁移
const MAGIC: &str = "ANTUN-ENC1:";

/// 写一个加密后的文本文件（父目录不存在会自动创建）
pub fn write_text(path: &Path, plain: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let sealed = seal(plain.as_bytes())?;
    std::fs::write(path, format!("{MAGIC}{}", B64.encode(sealed)))
}

/// 读一个加密文本文件；兼容老版本明文并顺手迁移成密文
pub fn read_text(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    if let Some(rest) = raw.trim_end().strip_prefix(MAGIC) {
        let blob = B64.decode(rest.trim()).ok()?;
        let plain = unseal(&blob).ok()?;
        return String::from_utf8(plain).ok();
    }
    // 老明文：保持可用优先，能被解析就顺手加密回去
    let _ = write_text(path, &raw);
    Some(raw)
}

/// 写 JSON（加密）
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    write_text(path, &text)
}

/// 读 JSON（解密），解析失败或文件不存在返回 None
pub fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let text = read_text(path)?;
    serde_json::from_str(&text).ok()
}

/// 文件是否为密文（设置页展示"已加密"，也用于验证加固是否真的生效）
pub fn is_sealed_file(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .map(|t| t.starts_with(MAGIC))
        .unwrap_or(false)
}

#[cfg(windows)]
fn seal(data: &[u8]) -> io::Result<Vec<u8>> {
    unsafe {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        // 描述串只用于 DPAPI 自己的提示，UI 必须禁用（后台线程弹窗会卡死）
        let descr: Vec<u16> = "AnTun credential\0".encode_utf16().collect();
        let ok = CryptProtectData(
            &input,
            descr.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        );
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let out = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as *mut core::ffi::c_void);
        Ok(out)
    }
}

#[cfg(windows)]
fn unseal(blob: &[u8]) -> io::Result<Vec<u8>> {
    unsafe {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let input = CRYPT_INTEGER_BLOB {
            cbData: blob.len() as u32,
            pbData: blob.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        );
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let out = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as *mut core::ffi::c_void);
        Ok(out)
    }
}

#[cfg(not(windows))]
fn seal(data: &[u8]) -> io::Result<Vec<u8>> {
    Ok(data.to_vec())
}

#[cfg(not(windows))]
fn unseal(blob: &[u8]) -> io::Result<Vec<u8>> {
    Ok(blob.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("antun-vault-{}-{}", std::process::id(), name))
    }

    #[test]
    fn roundtrip_and_ciphertext() {
        let p = tmp("roundtrip.json");
        let _ = std::fs::remove_file(&p);
        write_json(&p, &serde_json::json!({ "privateKey": "super-secret" })).unwrap();
        let raw = std::fs::read_to_string(&p).unwrap();
        assert!(raw.starts_with(MAGIC), "落盘必须是密文");
        assert!(!raw.contains("super-secret"), "明文不能出现在文件里");
        let back: serde_json::Value = read_json(&p).unwrap();
        assert_eq!(back["privateKey"], "super-secret");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn migrates_plaintext() {
        let p = tmp("migrate.json");
        let _ = std::fs::remove_file(&p);
        std::fs::write(&p, r#"{"a":1}"#).unwrap();
        let back: serde_json::Value = read_json(&p).unwrap();
        assert_eq!(back["a"], 1);
        let raw = std::fs::read_to_string(&p).unwrap();
        assert!(raw.starts_with(MAGIC), "读到明文后应自动迁移成密文");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn garbage_returns_none() {
        let p = tmp("garbage.json");
        let _ = std::fs::remove_file(&p);
        std::fs::write(&p, format!("{MAGIC}bm90LWEtYmxvYg==")).unwrap();
        assert!(read_json::<serde_json::Value>(&p).is_none());
        let _ = std::fs::remove_file(&p);
    }
}
