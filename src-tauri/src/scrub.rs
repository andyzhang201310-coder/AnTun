//! 本地存储明文残留清理（1.9.26）
//!
//! 1.9.17 起 localStorage 内容改成 AES-GCM 密文，但 LevelDB 只追加不覆盖：
//! 老版本写进去的明文值是**逻辑删除**，物理块还留在 `*.ldb` / `*.log` 里，
//! 磁盘取证能直接读出订阅地址与节点 UUID。真正抹掉只能把整个数据库目录删掉重建。
//!
//! 文件锁决定了不能在本进程运行期间删（WebView2 持有 leveldb 句柄），所以拆两步：
//!   ① 前端把全量存档（已是密文）交给 `scrub_begin` 写成加密备份并标记 `wipe`，然后重启；
//!   ② 新进程在 `Builder` 之前（WebView2 还没创建）执行 `apply_pending_wipe` 删目录，
//!      标记切到 `restore`，前端启动时 `scrub_restore` 取回备份写回 localStorage。
//!
//! 备份文件本身走 `vault`（DPAPI），所以"为了清理而多出来的一份拷贝"同样是密文。

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};

const STAGE_FILE: &str = "storage-scrub.json";
const BACKUP_FILE: &str = "storage-scrub.bak";
const DONE_FILE: &str = "storage-scrub.done";

/// 应用数据目录（`%APPDATA%\com.antun.client`）。启动早期还没有 AppHandle，只能按约定拼。
fn app_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("com.antun.client"))
}

/// WebView2 用户数据目录（`%LOCALAPPDATA%\com.antun.client\EBWebView`）。
fn webview_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(|p| PathBuf::from(p).join("com.antun.client").join("EBWebView"))
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct StageFile {
    #[serde(default)]
    stage: String,
    /// 上次扫描时 Local Storage 目录的总字节数 + 最新 mtime，用于跳过重复扫描
    #[serde(default)]
    scan_size: u64,
    #[serde(default)]
    scan_mtime: u64,
    #[serde(default)]
    scan_hits: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubStatus {
    pub stage: String,
    pub plain_hits: i32,
    pub has_backup: bool,
}

fn read_stage(dir: &Path) -> StageFile {
    crate::vault::read_json(&dir.join(STAGE_FILE)).unwrap_or_default()
}

fn write_stage(dir: &Path, stage: &str) -> std::io::Result<()> {
    let mut st = read_stage(dir);
    st.stage = stage.to_string();
    if stage != "none" {
        // 状态变化后扫描缓存作废，下次启动重新判断
        st.scan_size = 0;
        st.scan_mtime = 0;
        st.scan_hits = 0;
    }
    crate::vault::write_json(&dir.join(STAGE_FILE), &st)
}

/// 清掉只读属性：WebView2 有些文件是只读的，Windows 上 `remove_dir_all` 会直接失败
fn clear_readonly(path: &Path) {
    if let Ok(md) = std::fs::symlink_metadata(path) {
        let mut perm = md.permissions();
        if perm.readonly() {
            perm.set_readonly(false);
            let _ = std::fs::set_permissions(path, perm);
        }
    }
    if path.is_dir() {
        if let Ok(rd) = std::fs::read_dir(path) {
            for entry in rd.flatten() {
                clear_readonly(&entry.path());
            }
        }
    }
}

fn force_remove(path: &Path) -> std::io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    clear_readonly(path);
    std::fs::remove_dir_all(path)
}

/// 扫描 Local Storage 目录里的明文特征。
///
/// 只认 `subscriptionUrl` 这类 zustand 存档键名与分享链接前缀：LevelDB 的 SSTable
/// 用 snappy 压缩，但字面量本身是可见的，实测能直接 grep 到。压缩后偶尔漏检，
/// 所以设置页还留了手动入口兜底。
fn scan_plain() -> (u64, u64, i32) {
    const PATTERNS: [&[u8]; 5] = [
        b"subscriptionUrl",
        b"vless://",
        b"vmess://",
        b"trojan://",
        b"hysteria2://",
    ];
    /// 单文件扫描上限：leveldb 的单个 sst 正常只有几 MB，超过的多半是日志
    const FILE_LIMIT: u64 = 16 * 1024 * 1024;
    const TOTAL_LIMIT: u64 = 96 * 1024 * 1024;

    let roots = ls_dirs();
    if roots.is_empty() {
        return (0, 0, 0);
    }

    let mut total = 0u64;
    let mut newest = 0u64;
    let mut hits = 0i32;

    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(md) = entry.metadata() else { continue };
            if md.is_dir() {
                // leveldb 子目录
                if let Ok(inner) = std::fs::read_dir(&path) {
                    for f in inner.flatten() {
                        let Ok(fmd) = f.metadata() else { continue };
                        if !fmd.is_file() {
                            continue;
                        }
                        total = total.saturating_add(fmd.len());
                        newest = newest.max(mtime_ms(&fmd));
                        if total > TOTAL_LIMIT {
                            break;
                        }
                        if file_has_plain(&f.path(), &PATTERNS, FILE_LIMIT) {
                            hits += 1;
                        }
                    }
                }
                continue;
            }
            if !md.is_file() {
                continue;
            }
            total = total.saturating_add(md.len());
            newest = newest.max(mtime_ms(&md));
            if file_has_plain(&path, &PATTERNS, FILE_LIMIT) {
                hits += 1;
            }
            if total > TOTAL_LIMIT {
                break;
            }
        }
    }

    (total, newest, hits)
}

/// localStorage 的物理目录。老版 WebView2 在 `EBWebView/Local Storage`，
/// 新版多一层 `Default/`；两种布局都要覆盖，只认一种会安静地漏检。
fn ls_dirs() -> Vec<PathBuf> {
    let Some(root) = webview_dir() else {
        return Vec::new();
    };
    [root.join("Local Storage"), root.join("Default").join("Local Storage")]
        .into_iter()
        .filter(|p| p.is_dir())
        .collect()
}

fn mtime_ms(md: &std::fs::Metadata) -> u64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 分块扫描单个文件，块之间留 64 字节重叠，避免特征词正好被切在边界上
fn file_has_plain(path: &Path, patterns: &[&[u8]], limit: u64) -> bool {
    let Ok(md) = std::fs::metadata(path) else {
        return false;
    };
    if md.len() == 0 || md.len() > limit {
        return false;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = vec![0u8; 64 * 1024];
    let mut carry: Vec<u8> = Vec::new();
    loop {
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        let mut chunk = Vec::with_capacity(carry.len() + n);
        chunk.extend_from_slice(&carry);
        chunk.extend_from_slice(&buf[..n]);
        if patterns.iter().any(|p| contains(&chunk, p)) {
            return true;
        }
        let keep = chunk.len().saturating_sub(64);
        carry = chunk[keep..].to_vec();
    }
    false
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || hay.len() < needle.len() {
        return false;
    }
    hay.windows(needle.len()).any(|w| w == needle)
}

/// 启动早期调用：上次备份完没来得及删库（用户强杀 / 重启失败）时把它补上。
/// 必须在 Tauri `Builder` 之前执行，那时 WebView2 还没打开数据库文件。
pub fn apply_pending_wipe() {
    let Some(dir) = app_dir() else { return };
    apply_pending_wipe_at(&dir, webview_dir().as_deref());
}

/// 真正的状态机。路径显式传入，便于单测用临时目录跑（不碰真实用户数据）。
fn apply_pending_wipe_at(dir: &Path, webview: Option<&Path>) {
    if read_stage(dir).stage != "wipe" {
        return;
    }
    let ok = match webview {
        Some(wv) => match force_remove(wv) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[scrub] remove webview dir failed: {e}");
                false
            }
        },
        None => false,
    };
    eprintln!("[scrub] pending wipe applied ok={ok}");
    // 删成功与否都切到 restore：备份里的数据是有效的，必须还给用户
    let _ = write_stage(dir, "restore");
}

fn dir_of(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))
}

#[tauri::command]
pub fn scrub_status(app: tauri::AppHandle) -> Result<ScrubStatus, String> {
    let dir = dir_of(&app)?;
    let st = read_stage(&dir);
    let stage = if st.stage.is_empty() {
        "none".to_string()
    } else {
        st.stage.clone()
    };
    let has_backup = dir.join(BACKUP_FILE).exists();
    if stage != "none" {
        return Ok(ScrubStatus {
            stage,
            plain_hits: 0,
            has_backup,
        });
    }

    let (size, mtime, fresh) = scan_plain();
    let hits = if size == st.scan_size && mtime == st.scan_mtime {
        // 目录没动过，沿用上次结果
        st.scan_hits
    } else {
        let _ = crate::vault::write_json(
            &dir.join(STAGE_FILE),
            &StageFile {
                stage: "none".into(),
                scan_size: size,
                scan_mtime: mtime,
                scan_hits: fresh,
            },
        );
        fresh
    };

    Ok(ScrubStatus {
        stage,
        plain_hits: hits,
        has_backup,
    })
}

/// 备份当前 localStorage 并打上「下次启动删库」的标记。
///
/// 写完后立刻读回校验：备份坏了宁可放弃这次清理，也不能让用户丢配置。
#[tauri::command]
pub fn scrub_begin(app: tauri::AppHandle, payload: String) -> Result<(), String> {
    let dir = dir_of(&app)?;
    if payload.trim().len() < 2 {
        return Err("本地存储为空，无需清理".into());
    }
    let bak = dir.join(BACKUP_FILE);
    crate::vault::write_text(&bak, &payload).map_err(|e| format!("写备份失败: {e}"))?;
    match crate::vault::read_text(&bak) {
        Some(back) if back == payload => {}
        _ => {
            let _ = std::fs::remove_file(&bak);
            return Err("备份校验失败，已放弃清理".into());
        }
    }
    write_stage(&dir, "wipe").map_err(|e| format!("写状态失败: {e}"))?;
    Ok(())
}

/// 删库后的第一次启动：把备份交回前端写进新的 localStorage。
/// 备份保留一份 `.done` 供人工兜底，很小（几十 KB 的密文）。
#[tauri::command]
pub fn scrub_restore(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
    let dir = dir_of(&app)?;
    if read_stage(&dir).stage != "restore" {
        return Ok(None);
    }
    let bak = dir.join(BACKUP_FILE);
    let Some(text) = crate::vault::read_text(&bak) else {
        let _ = write_stage(&dir, "none");
        return Ok(None);
    };
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("备份格式异常: {e}"))?;
    let _ = std::fs::rename(&bak, dir.join(DONE_FILE));
    let _ = write_stage(&dir, "none");
    Ok(Some(value))
}

/// 重启应用（不带提权）。新实例带 `--elevated-wait-pid=<当前 pid>`，会在 main 里
/// 等旧进程真正退出后再注册单实例插件、创建 WebView2，避免两件事同时发生：
/// 新实例被单实例插件当成重复启动杀掉、以及 WebView2 数据目录被两个进程抢。
#[tauri::command]
pub fn scrub_restart(app: tauri::AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("定位程序: {e}"))?;
    std::process::Command::new(&exe)
        .arg(format!(
            "{}{}",
            crate::core::RELAUNCH_WAIT_ARG,
            std::process::id()
        ))
        .spawn()
        .map_err(|e| format!("重启失败: {e}"))?;
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("antun-scrub-test-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn wipe_removes_webview_and_moves_to_restore() {
        let dir = tmp("state");
        let wv = tmp("webview");
        std::fs::create_dir_all(wv.join("Default/Local Storage/leveldb")).unwrap();
        std::fs::write(wv.join("Default/Local Storage/leveldb/000005.ldb"), b"subscriptionUrl").unwrap();

        write_stage(&dir, "wipe").unwrap();
        apply_pending_wipe_at(&dir, Some(&wv));

        assert!(!wv.exists(), "WebView 数据目录必须被整个删掉");
        assert_eq!(read_stage(&dir).stage, "restore");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_wipe_stage_leaves_webview_alone() {
        let dir = tmp("state2");
        let wv = tmp("webview2");
        std::fs::write(wv.join("keep.txt"), b"x").unwrap();

        write_stage(&dir, "none").unwrap();
        apply_pending_wipe_at(&dir, Some(&wv));

        assert!(wv.join("keep.txt").exists());
        assert_eq!(read_stage(&dir).stage, "none");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&wv);
    }

    #[test]
    fn scan_detects_plaintext_in_compressed_blocks() {
        let dir = tmp("scan");
        let f = dir.join("000005.ldb");
        // 前面垫随机字节，让特征词跨过 64 KiB 块边界
        let mut body = vec![0xABu8; 64 * 1024 - 4];
        body.extend_from_slice(b"subscriptionUrl");
        std::fs::write(&f, &body).unwrap();

        let pats: [&[u8]; 1] = [b"subscriptionUrl"];
        assert!(file_has_plain(&f, &pats, 16 * 1024 * 1024));
        // 逐块扫描必须保留重叠，否则跨边界的词会被漏掉
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_roundtrip_is_sealed() {
        let dir = tmp("bak");
        let payload = r#"{"antun-prefs":"ENC1:abc"}"#;
        let bak = dir.join(BACKUP_FILE);
        crate::vault::write_text(&bak, payload).unwrap();
        let raw = std::fs::read_to_string(&bak).unwrap();
        assert!(raw.starts_with("ANTUN-ENC1:"), "备份必须加密落盘");
        assert_eq!(crate::vault::read_text(&bak).as_deref(), Some(payload));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
