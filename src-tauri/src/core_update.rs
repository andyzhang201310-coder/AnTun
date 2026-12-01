//! 内核更新：mihomo / Psiphon 的在线更新。
//!
//! 安全边界（P3 起）：不再「GitHub 上谁最新就装谁」。内核包必须登记在签名清单
//! `core/core-update.json` 里，客户端先用内嵌公钥（`integrity.rs`，与应用更新同一把钥）
//! 验签，再按清单给的 URL 下载，下载后强制校验 SHA256 —— 清单没给哈希、哈希不符、
//! 签名缺失/无效，一律拒绝更新，没有任何「验不了就装」的兜底分支。
//!
//! 效果：MetaCubeX 仓库被接管、AnTun Release 资产被替换、仓库里的清单被改写，
//! 只要私钥不在攻击者手里，就装不进来。清单里没登记的版本，等于不存在。
//!
//! 更新只替换用户数据目录内的 exe，不改动安装包内置副本，便于失败时回退。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

use crate::integrity::{self, hidden_command, GH_PROXY};

const ANTUN_REPO: &str = "andyzhang201310-coder/AnTun";
/// 仓库内路径；签名覆盖整份 JSON，所以放在 git 里也不怕被改写。
const MANIFEST_PATH: &str = "core/core-update.json";
const ENV_MANIFEST: &str = "ANTUN_CORE_MANIFEST";
const ENV_MANIFEST_SIG: &str = "ANTUN_CORE_MANIFEST_SIG";

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct UpdateMeta {
    mihomo_version: Option<String>,
    psiphon_version: Option<String>,
    mihomo_updated_at: Option<u64>,
    psiphon_updated_at: Option<u64>,
}

/// 签名清单：只描述「允许安装什么」，不含任何执行逻辑。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CoreManifest {
    /// 仅用于诊断（打印清单新鲜度），不参与任何判定
    #[serde(default)]
    #[allow(dead_code)]
    updated_at: u64,
    components: HashMap<String, CoreComponent>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CoreComponent {
    /// 对外展示的版本号（mihomo 是上游 tag，psiphon 用 AnTun 的 tag）
    version: String,
    url: String,
    /// 保存到工作目录时用的文件名，缺省时按组件给默认值
    #[serde(default)]
    asset: String,
    /// 必需：没有哈希就无法确认下载内容，直接拒绝
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreComponentStatus {
    installed: bool,
    version: String,
    updated_at: Option<u64>,
    source: String,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreUpdateStatus {
    mihomo: CoreComponentStatus,
    psiphon: CoreComponentStatus,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreUpdateResult {
    ok: bool,
    component: String,
    version: String,
    message: String,
    needs_restart: bool,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))
}

fn meta_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("core-update.json"))
}

fn read_meta(app: &AppHandle) -> UpdateMeta {
    let Ok(path) = meta_path(app) else {
        return UpdateMeta::default();
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return UpdateMeta::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn write_meta(app: &AppHandle, meta: &UpdateMeta) -> Result<(), String> {
    let path = meta_path(app)?;
    let text = serde_json::to_string_pretty(meta).map_err(|e| format!("serialize meta: {}", e))?;
    std::fs::write(path, text).map_err(|e| format!("write meta: {}", e))
}

fn raw_manifest_url() -> String {
    format!(
        "https://raw.githubusercontent.com/{}/main/{}",
        ANTUN_REPO, MANIFEST_PATH
    )
}

/// 三路并发：直连 raw / jsDelivr / ghfast 镜像。国内任一条通即可。
fn manifest_candidates() -> Vec<String> {
    let raw = raw_manifest_url();
    vec![
        raw.clone(),
        format!(
            "https://cdn.jsdelivr.net/gh/{}@main/{}",
            ANTUN_REPO, MANIFEST_PATH
        ),
        format!("{}{}", GH_PROXY, raw),
    ]
}

/// 读取并验签内核清单。
///
/// 失败语义全部是「拒绝更新」：拿不到清单、拿不到签名、签名无效、JSON 坏掉都不放行。
/// 没有「签名取不到就按 GitHub API 装最新」的分支——那正是 1.9.17 及以前的攻击面。
fn read_core_manifest() -> Result<CoreManifest, String> {
    let override_path = std::env::var(ENV_MANIFEST)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let sign_override = std::env::var(ENV_MANIFEST_SIG)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let candidates: Vec<String> = match &override_path {
        Some(path) => vec![path.clone()],
        None => manifest_candidates(),
    };
    let first = &candidates[0];
    let is_remote = first.starts_with("http://") || first.starts_with("https://");

    let (text, sig_text) = if is_remote {
        let (text, _source) = integrity::fetch_first(&candidates, 12, 6)
            .map_err(|e| format!("内核清单获取失败（拒绝在无签名清单的情况下更新）: {}", e))?;
        let sig_text = match &sign_override {
            Some(path) => {
                std::fs::read_to_string(path).map_err(|e| format!("读取本地内核签名失败: {}", e))?
            }
            None => {
                let sig_urls: Vec<String> =
                    candidates.iter().map(|u| format!("{}{}", u, ".sig")).collect();
                integrity::fetch_first(&sig_urls, 12, 6)
                    .map_err(|e| format!("内核清单签名获取失败（拒绝在无签名的情况下更新）: {}", e))?
                    .0
            }
        };
        (text, sig_text)
    } else {
        let text =
            std::fs::read_to_string(first).map_err(|e| format!("读取本地内核清单失败: {}", e))?;
        let sig_path = sign_override.unwrap_or_else(|| format!("{}.sig", first));
        let sig_text = std::fs::read_to_string(&sig_path)
            .map_err(|e| format!("读取本地内核签名失败（{}）: {}", sig_path, e))?;
        (text, sig_text)
    };

    integrity::verify_signature(text.as_bytes(), &sig_text, "内核清单")?;
    serde_json::from_str(&text).map_err(|e| format!("解析 core-update.json 失败: {}", e))
}

/// 内核包只允许 https；http 仅放行回环地址（本地端到端测试用），
/// 否则等于给「明文下载可执行文件」留了旁路。
fn is_allowed_url(url: &str) -> bool {
    if url.starts_with("https://") {
        return true;
    }
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    rest.starts_with("127.0.0.1:")
        || rest.starts_with("localhost:")
        || rest.starts_with("[::1]:")
}

/// 清单里的文件名不可信到「能拼出目录」的程度：只取最后一段。
fn safe_name(name: &str, fallback: &str) -> String {
    Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .unwrap_or_else(|| fallback.to_string())
}

fn download_file(url: &str, dest: &Path, timeout: u64) -> Result<(), String> {
    let _ = std::fs::remove_file(dest);
    let timeout_arg = timeout.to_string();
    let dest_arg = dest.to_string_lossy().to_string();
    let try_download = |target: &str| -> bool {
        hidden_command("curl.exe")
            .args([
                "-sSL",
                "--fail",
                "--connect-timeout",
                "15",
                "--retry",
                "2",
                "--max-time",
                timeout_arg.as_str(),
                "-o",
                dest_arg.as_str(),
                target,
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    if try_download(url) {
        return Ok(());
    }
    let _ = std::fs::remove_file(dest);
    if try_download(&format!("{}{}", GH_PROXY, url)) {
        return Ok(());
    }
    Err("下载失败：源站与镜像均不可达".into())
}

/// 替换前必须过的大小 + SHA256 校验。失败时删掉半成品，避免下次被当成好包。
fn verify_component_file(path: &Path, component: &CoreComponent) -> Result<u64, String> {
    if component.sha256.trim().is_empty() {
        let _ = std::fs::remove_file(path);
        return Err("签名清单未提供 SHA256，无法确认内核包完整性，已拒绝安装".into());
    }
    let size = std::fs::metadata(path)
        .map_err(|e| format!("读取下载文件失败: {}", e))?
        .len();
    if component.size > 0 && size != component.size {
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "内核包大小不符：期望 {} 字节，实际 {} 字节",
            component.size, size
        ));
    }
    let actual = integrity::sha256_file(path)?;
    if !actual.eq_ignore_ascii_case(component.sha256.trim()) {
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "内核包校验失败：SHA256 不匹配（清单 {} / 实际 {}）",
            component.sha256.trim(),
            actual
        ));
    }
    Ok(size)
}

fn ps_quote(value: &str) -> String {
    value.replace('\'', "''")
}

fn extract_exe(zip: &Path, dest: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(dest);
    std::fs::create_dir_all(dest).map_err(|e| format!("create extract dir: {}", e))?;
    let script = format!(
        "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
        ps_quote(&zip.to_string_lossy()),
        ps_quote(&dest.to_string_lossy()),
    );
    let status = hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .status()
        .map_err(|e| format!("unzip: {}", e))?;
    if !status.success() {
        return Err("内核压缩包解压失败".into());
    }
    Ok(())
}

fn find_exe(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_exe(&path) {
                return Some(found);
            }
        } else if path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("exe"))
            .unwrap_or(false)
        {
            return Some(path);
        }
    }
    None
}

/// 替换内核文件，撞上瞬时占用时重试。
///
/// Windows 上 `%APPDATA%/mihomo.exe` 很容易被短暂占用：状态页刚跑过 `mihomo -v`
/// （进程还在退出）、杀软在扫描刚写下的 60 MB 可执行文件。一次 rename 失败就报
/// 「另一个程序正在使用此文件」对用户毫无意义 —— 等几百毫秒通常就好了。
fn replace_file(from: &Path, dest: &Path) -> Result<(), String> {
    let mut last_error = String::new();
    for attempt in 0..5 {
        match replace_file_once(from, dest) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_error = err;
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(300));
                }
            }
        }
    }
    Err(format!("{}（已重试 5 次；若正在连接或刚点过「检查并更新」，稍后再试）", last_error))
}

fn replace_file_once(from: &Path, dest: &Path) -> Result<(), String> {
    let backup = dest.with_extension("exe.bak");
    let _ = std::fs::remove_file(&backup);
    if dest.exists() {
        std::fs::rename(dest, &backup).map_err(|e| format!("备份旧内核失败: {}", e))?;
    }
    match std::fs::copy(from, dest) {
        Ok(_) => {
            let _ = std::fs::remove_file(&backup);
            Ok(())
        }
        Err(e) => {
            if backup.exists() {
                let _ = std::fs::rename(&backup, dest);
            }
            Err(format!("安装新内核失败: {}", e))
        }
    }
}

fn mihomo_version(exe: &Path) -> String {
    let Ok(out) = hidden_command(exe).arg("-v").output() else {
        return "内置版本".into();
    };
    if !out.status.success() {
        return "内置版本".into();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let fallback = String::from_utf8_lossy(&out.stderr);
    text.lines()
        .chain(fallback.lines())
        .map(|line| line.trim())
        .find(|line| !line.is_empty())
        .unwrap_or("内置版本")
        .to_string()
}

/// 从 `Mihomo Meta v1.19.33 windows amd64 ...` 里取出 `v1.19.33`。
fn short_mihomo_version(text: &str) -> Option<String> {
    text.split_whitespace()
        .find(|token| {
            let mut chars = token.chars();
            chars.next() == Some('v')
                && chars.next().map(|c| c.is_ascii_digit()).unwrap_or(false)
        })
        .map(|token| token.trim_end_matches(',').to_string())
}

/// 已装的就是清单指定的这一版吗？
///
/// mihomo 有可执行版本号，直接比 tag；psiphon 读不出版本（Build Date 为空），
/// 只能比文件哈希——哈希相同即同一份二进制，比 tag 更可靠。
fn already_current(target: &Path, kind: &str, component: &CoreComponent) -> bool {
    if !target.is_file() {
        return false;
    }
    match kind {
        "mihomo" => {
            short_mihomo_version(&mihomo_version(target)).as_deref()
                == Some(component.version.trim())
        }
        _ => {
            let expected = component.sha256.trim();
            if expected.is_empty() {
                return false;
            }
            integrity::sha256_file(target)
                .map(|actual| actual.eq_ignore_ascii_case(expected))
                .unwrap_or(false)
        }
    }
}

fn component_status(app: &AppHandle, exe_name: &str, version: String, updated_at: Option<u64>, meta_marked: bool) -> CoreComponentStatus {
    let path = app_dir(app).map(|dir| dir.join(exe_name)).ok();
    let size = path.as_ref().and_then(|p| std::fs::metadata(p).ok()).map(|m| m.len()).unwrap_or(0);
    CoreComponentStatus {
        installed: path.map(|p| p.is_file()).unwrap_or(false),
        version,
        updated_at,
        source: if meta_marked { "updated" } else { "bundled" }.to_string(),
        size,
    }
}

#[tauri::command]
pub fn core_update_status(app: AppHandle) -> CoreUpdateStatus {
    let meta = read_meta(&app);
    let mihomo = component_status(
        &app,
        "mihomo.exe",
        meta.mihomo_version.clone().unwrap_or_else(|| {
            app_dir(&app)
                .ok()
                .map(|d| d.join("mihomo.exe"))
                .filter(|p| p.is_file())
                .map(|p| mihomo_version(p.as_path()))
                .unwrap_or_else(|| "未安装".into())
        }),
        meta.mihomo_updated_at,
        meta.mihomo_version.is_some(),
    );
    let psiphon = component_status(
        &app,
        "psiphon.exe",
        meta.psiphon_version.clone().unwrap_or_else(|| "内置版本".into()),
        meta.psiphon_updated_at,
        meta.psiphon_version.is_some(),
    );
    CoreUpdateStatus { mihomo, psiphon }
}

/// **必须是 async**：下载内核（最长 240s）若跑在主线程，整个窗口会卡成「未响应」。
#[tauri::command]
pub async fn core_update(
    app: AppHandle,
    kind: String,
    state: State<'_, crate::core::CoreState>,
) -> Result<CoreUpdateResult, String> {
    if crate::core::is_running(&state) {
        return Err("请先断开当前连接再更新内核".into());
    }
    tauri::async_runtime::spawn_blocking(move || update_blocking(app, kind))
        .await
        .map_err(|e| format!("内核更新异常：{}", e))?
}

/// 下载 → 校验 → 解压 → 替换。抽成纯函数，方便 e2e 在不启动 Tauri 的情况下跑全流程。
fn install_mihomo(component: &CoreComponent, work_dir: &Path, target: &Path) -> Result<u64, String> {
    let zip_path = work_dir.join(safe_name(&component.asset, "mihomo-core.zip"));
    download_file(&component.url, &zip_path, 240)?;
    let size = verify_component_file(&zip_path, component)?;
    let extract_dir = work_dir.join("mihomo-extract");
    extract_exe(&zip_path, &extract_dir)?;
    let exe = find_exe(&extract_dir).ok_or("核心包中未找到 mihomo.exe")?;
    replace_file(&exe, target)?;
    Ok(size)
}

fn install_psiphon(component: &CoreComponent, work_dir: &Path, target: &Path) -> Result<u64, String> {
    let exe_path = work_dir.join(safe_name(&component.asset, "psiphon-new.exe"));
    download_file(&component.url, &exe_path, 240)?;
    let size = verify_component_file(&exe_path, component)?;
    replace_file(&exe_path, target)?;
    Ok(size)
}

fn update_blocking(app: AppHandle, kind: String) -> Result<CoreUpdateResult, String> {
    if kind != "mihomo" && kind != "psiphon" {
        return Err("未知的内核类型".into());
    }

    // 顺序很重要：先验签清单，再谈下载。清单本身不可信时后面所有步骤都不必走。
    let manifest = read_core_manifest()?;
    let component = manifest
        .components
        .get(&kind)
        .ok_or_else(|| format!("签名清单未登记 {} 组件，已拒绝更新", kind))?
        .clone();

    if !is_allowed_url(&component.url) {
        return Err(format!(
            "内核下载地址不受信任（必须是 https）: {}",
            component.url
        ));
    }
    if component.version.trim().is_empty() {
        return Err("签名清单缺少版本号，已拒绝更新".into());
    }

    let dir = app_dir(&app)?;
    let exe_name = if kind == "mihomo" { "mihomo.exe" } else { "psiphon.exe" };
    let target = dir.join(exe_name);

    if already_current(&target, &kind, &component) {
        return Ok(CoreUpdateResult {
            ok: true,
            component: kind.clone(),
            version: component.version.clone(),
            message: format!("{} 已是最新（清单指定版本）", kind),
            needs_restart: false,
        });
    }

    let work_dir = dir.join("core-update");
    // 清掉上一轮残留（22 MB 的 zip 攒着没意义），再开始这一轮
    let _ = std::fs::remove_dir_all(&work_dir);
    std::fs::create_dir_all(&work_dir).map_err(|e| format!("create update dir: {}", e))?;

    let mut meta = read_meta(&app);
    let result = match kind.as_str() {
        "mihomo" => {
            let size = install_mihomo(&component, &work_dir, &target)?;
            meta.mihomo_version = Some(component.version.clone());
            meta.mihomo_updated_at = Some(now_secs());
            CoreUpdateResult {
                ok: true,
                component: kind.clone(),
                version: component.version.clone(),
                message: format!("mihomo 已更新到 {}（{} 字节，已验签+校验哈希）", component.version, size),
                needs_restart: true,
            }
        }
        _ => {
            let size = install_psiphon(&component, &work_dir, &target)?;
            meta.psiphon_version = Some(component.version.clone());
            meta.psiphon_updated_at = Some(now_secs());
            CoreUpdateResult {
                ok: true,
                component: kind.clone(),
                version: component.version.clone(),
                message: format!("Psiphon 已更新到 {}（{} 字节，已验签+校验哈希）", component.version, size),
                needs_restart: true,
            }
        }
    };

    write_meta(&app, &meta)?;
    let _ = std::fs::remove_dir_all(&work_dir);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_signed_manifest_shape() {
        let text = r#"{"updatedAt":1700000000,"components":{"mihomo":{"version":"v1.19.34","url":"https://example.com/a.zip","asset":"a.zip","sha256":"AB","size":42}}}"#;
        let m: CoreManifest = serde_json::from_str(text).unwrap();
        assert_eq!(m.updated_at, 1700000000);
        let c = m.components.get("mihomo").unwrap();
        assert_eq!(c.version, "v1.19.34");
        assert_eq!(c.size, 42);
        assert!(m.components.get("psiphon").is_none());
    }

    #[test]
    fn rejects_plaintext_urls() {
        assert!(is_allowed_url("https://github.com/a/b.zip"));
        assert!(is_allowed_url("http://127.0.0.1:8000/a.zip"));
        assert!(is_allowed_url("http://localhost:8000/a.zip"));
        assert!(!is_allowed_url("http://evil.example.com/a.zip"));
        assert!(!is_allowed_url("ftp://example.com/a.zip"));
        assert!(!is_allowed_url("file:///C:/a.zip"));
    }

    #[test]
    fn strips_path_from_asset_name() {
        assert_eq!(safe_name("../../evil.exe", "fallback.exe"), "evil.exe");
        assert_eq!(safe_name("", "fallback.exe"), "fallback.exe");
        assert_eq!(safe_name("..", "fallback.exe"), "fallback.exe");
        assert_eq!(safe_name("mihomo-core.zip", "fallback.exe"), "mihomo-core.zip");
    }

    #[test]
    fn extracts_mihomo_tag() {
        let text = "Mihomo Meta v1.19.33 windows amd64 with go1.26.10 Wed Oct 21 16:40:02 UTC 2026";
        assert_eq!(short_mihomo_version(text).as_deref(), Some("v1.19.33"));
        assert_eq!(short_mihomo_version("内置版本"), None);
    }

    #[test]
    fn rejects_component_without_hash() {
        let dir = std::env::temp_dir().join(format!("antun-core-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("blob.bin");
        std::fs::write(&file, b"payload").unwrap();
        let err = verify_component_file(
            &file,
            &CoreComponent {
                version: "v1".into(),
                url: "https://example.com/a".into(),
                asset: "a".into(),
                sha256: String::new(),
                size: 0,
            },
        )
        .unwrap_err();
        assert!(err.contains("SHA256"), "实际错误：{err}");
        assert!(!file.exists(), "缺哈希时应删除半成品");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_size_mismatch_and_bad_hash() {
        let dir = std::env::temp_dir().join(format!("antun-core2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("blob.bin");
        std::fs::write(&file, b"payload").unwrap();

        let size_err = verify_component_file(
            &file,
            &CoreComponent {
                version: "v1".into(),
                url: "https://example.com/a".into(),
                asset: "a".into(),
                sha256: "00".into(),
                size: 999,
            },
        )
        .unwrap_err();
        assert!(size_err.contains("大小不符"), "实际错误：{size_err}");

        std::fs::write(&file, b"payload").unwrap();
        let hash_err = verify_component_file(
            &file,
            &CoreComponent {
                version: "v1".into(),
                url: "https://example.com/a".into(),
                asset: "a".into(),
                sha256: "00".into(),
                size: 0,
            },
        )
        .unwrap_err();
        assert!(hash_err.contains("SHA256 不匹配"), "实际错误：{hash_err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 仓库里提交的清单必须能被内置公钥验过。
    ///
    /// 这条测试同时盯两件事：清单格式与解析代码没脱节；json 与 .sig 是成对的
    /// （只改清单忘记重签，编译期就会失败，而不是发出去之后让所有客户端更新失败）。
    #[test]
    fn repository_manifest_verifies() {
        let manifest = include_str!("../../core/core-update.json");
        let sig = include_str!("../../core/core-update.json.sig");
        integrity::verify_signature(manifest.as_bytes(), sig, "内核清单")
            .expect("仓库内 core-update.json 必须与 .sig 配对且能被内置公钥验过");
        let parsed: CoreManifest = serde_json::from_str(manifest).expect("清单必须是合法 JSON");
        let mihomo = parsed.components.get("mihomo").expect("清单必须登记 mihomo");
        assert!(!mihomo.sha256.is_empty(), "mihomo 必须带 SHA256");
        assert!(is_allowed_url(&mihomo.url), "mihomo 下载地址必须是 https");
    }
}
