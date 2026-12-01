//! 应用整包自更新：从 GitHub Release 读取 update.json 清单，验签 + 校验 SHA256 后静默覆盖安装。
//!
//! 与 core_update.rs 的区别：这里更新的是 AnTun 本体（NSIS 安装包），
//! 不是 %APPDATA% 里的 mihomo/psiphon。
//!
//! 清单必须带 `update.json.sig`（ECDSA P-256 / SHA-256，DER 转 base64），
//! 公钥内嵌在下方常量里。签名把「能发版」从「能写 Release」收紧到「持有私钥」：
//! 即使 GitHub 账号或 Release 资产被改，客户端也会拒绝安装。
//! 签名缺失同样拒绝——不允许「没有签名就放行」的降级路径。

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_ASN1};
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

const GH_API: &str = "https://api.github.com";
const GH_PROXY: &str = "https://ghfast.top/";
const ANTUN_REPO: &str = "andyzhang201310-coder/AnTun";
const MANIFEST_NAME: &str = "update.json";
const SIG_SUFFIX: &str = ".sig";
const EVENT_PROGRESS: &str = "app-update-progress";

/// 更新清单签名公钥（未压缩点格式 0x04||X||Y，base64）。私钥在 .keys/update-signing-key.pem。
///
/// 注意格式：ring 的 `UnparsedPublicKey` 吃的是裸点，不是 SPKI DER。
/// 安卓侧 `X509EncodedKeySpec` 要的才是 SPKI（见 AppUpdate.kt），两者是同一把钥。
/// 换钥必须发版，否则老客户端验不过新清单。
const UPDATE_PUBKEY_B64: &str =
    "BA21VycrN+ijnKKv7p/AQF6YJA3pWiW+vQLHMQpbwyQlcNfk/YuBCbhZiRLwUKkgLWrDAZIVJHnmUZAjKbUAxhI=";

/// 校验清单签名。签名格式：DER 编码的 ECDSA P-256 + SHA-256，base64 单行。
fn verify_manifest_signature(manifest: &[u8], sig_text: &str) -> Result<(), String> {
    let truncated = sig_text.trim();
    if truncated.is_empty() {
        return Err("更新清单缺少签名（update.json.sig 为空），已拒绝更新".into());
    }
    let key = B64
        .decode(UPDATE_PUBKEY_B64)
        .map_err(|e| format!("内置公钥损坏: {}", e))?;
    let sig = B64
        .decode(truncated)
        .map_err(|_| "更新清单签名格式非法，已拒绝更新".to_string())?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, &key)
        .verify(manifest, &sig)
        .map_err(|_| "更新清单签名无效（可能被篡改或来自非官方发布），已拒绝更新".to_string())
}


#[derive(Deserialize)]
struct GhRelease {
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UpdateManifest {
    version: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    published_at: u64,
    asset: UpdateAsset,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UpdateAsset {
    name: String,
    url: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    size: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    current_version: String,
    latest_version: String,
    notes: String,
    available: bool,
    size: u64,
    published_at: u64,
    asset_name: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateProgress {
    phase: String,
    downloaded: u64,
    total: u64,
    message: String,
}

fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))
}

fn curl_text(url: &str, timeout: u64, connect_timeout: u64) -> Result<String, String> {
    let timeout_arg = timeout.to_string();
    let connect_arg = connect_timeout.to_string();
    let out = hidden_command("curl.exe")
        .args(["-sSL", "--fail", "--connect-timeout", connect_arg.as_str(), "--retry", "0", "--max-time", timeout_arg.as_str(), url])
        .output()
        .map_err(|e| format!("curl: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { format!("curl 退出码 {}", out.status) } else { err });
    }
    String::from_utf8(out.stdout).map_err(|e| format!("decode response: {}", e))
}

/// 直连与镜像**并发**拉取，谁先成功用谁。
///
/// 之前是串行「直连失败 → 再试镜像」，两个 10 秒的 connect-timeout 叠起来 20 秒以上；
/// 直连被墙时更要等到完整超时才轮到镜像，用户看到的就是「点了没反应」。
/// 并发后总耗时收敛到单次超时，且成功即返回，不用等另一路慢请求。
fn curl_text_any(url: &str, timeout: u64, connect_timeout: u64) -> Result<String, String> {
    let mirror = format!("{}{}", GH_PROXY, url);
    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    for target in [url.to_string(), mirror] {
        let tx = tx.clone();
        // 故意用 detached 线程：先成功的一路立刻返回，另一路超时后自然结束，
        // 不会因为 scope 退出时 join 而把快路径拖慢。
        std::thread::spawn(move || {
            let _ = tx.send(curl_text(&target, timeout, connect_timeout));
        });
    }
    drop(tx);

    let mut errors: Vec<String> = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout + 2);
    while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(Ok(text)) => return Ok(text),
            Ok(Err(e)) => errors.push(e),
            Err(_) => break,
        }
        if errors.len() >= 2 {
            break;
        }
    }
    Err(if errors.is_empty() { "清单下载超时".to_string() } else { errors.join(" | ") })
}

/// 优先 GitHub 的 releases/latest/download 直链：不经过 API，避免未认证 API 的出口 IP 限流。
/// 下载失败时由 read_manifest 自动切镜像；本机调试可用 ANTUN_UPDATE_MANIFEST 指向本地文件或 URL。
fn manifest_url() -> Result<String, String> {
    if let Ok(override_value) = std::env::var("ANTUN_UPDATE_MANIFEST") {
        let value = override_value.trim().to_string();
        if !value.is_empty() {
            return Ok(value);
        }
    }
    Ok(format!(
        "https://github.com/{}/releases/latest/download/{}",
        ANTUN_REPO, MANIFEST_NAME
    ))
}

fn read_manifest() -> Result<UpdateManifest, String> {
    let url = manifest_url()?;
    let is_remote = url.starts_with("http://") || url.starts_with("https://");

    // 本地签名文件覆盖：端到端测试时把清单指到本地 http 服务，签名也一起指过去
    let sig_override = std::env::var("ANTUN_UPDATE_MANIFEST_SIG")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let (text, sig_text) = if is_remote {
        let text = curl_text_any(&url, 12, 6)?;
        let sig_text = match &sig_override {
            Some(path) => std::fs::read_to_string(path)
                .map_err(|e| format!("读取本地签名失败: {}", e))?,
            // 签名必须和清单一起取：取不到就当作校验失败，不给「无签名放行」的口子
            None => curl_text_any(&format!("{}{}", url, SIG_SUFFIX), 12, 6)
                .map_err(|e| format!("更新清单签名获取失败（拒绝在无签名的情况下更新）: {}", e))?,
        };
        (text, sig_text)
    } else {
        let text = std::fs::read_to_string(&url).map_err(|e| format!("读取本地清单失败: {}", e))?;
        let sig_path = sig_override.unwrap_or_else(|| format!("{}{}", url, SIG_SUFFIX));
        let sig_text = std::fs::read_to_string(&sig_path)
            .map_err(|e| format!("读取本地签名失败（{}）: {}", sig_path, e))?;
        (text, sig_text)
    };

    verify_manifest_signature(text.as_bytes(), &sig_text)?;
    serde_json::from_str(&text).map_err(|e| format!("解析 update.json 失败: {}", e))
}

fn version_tuple(v: &str) -> [u64; 3] {
    let trimmed = v.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let mut out = [0u64; 3];
    for slot in out.iter_mut() {
        if let Some(part) = parts.next() {
            let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
            *slot = digits.parse().unwrap_or(0);
        }
    }
    out
}

fn is_newer(latest: &str, current: &str) -> bool {
    version_tuple(latest) > version_tuple(current)
}

fn resolve_asset_url(manifest: &UpdateManifest) -> String {
    if manifest.asset.url.starts_with("http://") || manifest.asset.url.starts_with("https://") {
        manifest.asset.url.clone()
    } else {
        let api = format!("{}/repos/{}/releases/latest", GH_API, ANTUN_REPO);
        if let Ok(text) = curl_text(&api, 10, 5) {
            if let Ok(release) = serde_json::from_str::<GhRelease>(&text) {
                if let Some(asset) = release.assets.iter().find(|a| a.name == manifest.asset.name) {
                    return asset.browser_download_url.clone();
                }
            }
        }
        format!("https://github.com/{}/releases/latest/download/{}", ANTUN_REPO, manifest.asset.name)
    }
}

fn emit_progress(app: &AppHandle, phase: &str, downloaded: u64, total: u64, message: &str) {
    let _ = app.emit(EVENT_PROGRESS, AppUpdateProgress {
        phase: phase.into(),
        downloaded,
        total,
        message: message.into(),
    });
}

fn download_file(url: &str, dest: &Path, total: u64, app: &AppHandle) -> Result<(), String> {
    let _ = std::fs::remove_file(dest);
    let dest_arg = dest.to_string_lossy().to_string();
    let timeout_arg = "600".to_string();

    let stop = Arc::new(AtomicBool::new(false));
    let watcher = {
        let stop = stop.clone();
        let app = app.clone();
        let dest_arg = dest_arg.clone();
        std::thread::spawn(move || {
            for _ in 0..3000 {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                let size = std::fs::metadata(&dest_arg).map(|m| m.len()).unwrap_or(0);
                emit_progress(&app, "downloading", size, total, "正在下载安装包");
                std::thread::sleep(Duration::from_millis(200));
            }
        })
    };

    let try_download = |target: &str| -> bool {
        hidden_command("curl.exe")
            .args([
                "-sSL", "--fail", "--connect-timeout", "15", "--retry", "2",
                "--max-time", timeout_arg.as_str(), "-o", dest_arg.as_str(), target,
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };

    let ok = try_download(url) || try_download(&format!("{}{}", GH_PROXY, url));
    stop.store(true, Ordering::Relaxed);
    let _ = watcher.join();

    if !ok {
        let _ = std::fs::remove_file(dest);
        return Err("下载失败：源站与镜像均不可达".into());
    }
    emit_progress(app, "downloading", std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0), total, "下载完成，正在校验");
    Ok(())
}

fn ps_quote(value: &str) -> String {
    value.replace('\'', "''")
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let script = format!(
        "(Get-FileHash -Algorithm SHA256 -LiteralPath '{}').Hash.ToLowerInvariant()",
        ps_quote(&path.to_string_lossy())
    );
    let out = hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .map_err(|e| format!("hash: {}", e))?;
    if !out.status.success() {
        return Err("计算安装包哈希失败".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// 写一个「等主进程退出 → 静默安装 → 重新拉起应用」的临时脚本。
///
/// 以前这里给 NSIS 传 `/S /R`，指望 `/R` 自动重启。实测（1.9.7 装机验证）：
/// 安装确实完成、文件已替换成新版本，但 `/R` 不是 Tauri NSIS 模板认的参数，
/// 进程不会回来 —— 用户点完更新，应用直接消失，得自己去开始菜单再点一次。
/// 现在改成安装器退出后由脚本显式启动 exe，装完即回到界面。
fn launch_installer(app: &AppHandle, installer: &Path) -> Result<(), String> {
    let pid = std::process::id();
    let setup = ps_quote(&installer.to_string_lossy());
    // 当前 exe 就是安装目录里的 antun.exe；安装包会覆盖同一个路径，重启它即是新版本
    let app_exe = std::env::current_exe().map_err(|e| format!("获取程序路径失败: {}", e))?;
    let app_exe = ps_quote(&app_exe.to_string_lossy());
    let log = app_dir(app)?.join("update.log");
    let log = ps_quote(&log.to_string_lossy());
    let script_path = app_dir(app)?.join("updater-helper.ps1");
    let script = format!(
        "$ErrorActionPreference = 'Stop'\n\
         $targetPid = {pid}\n\
         $setup = '{setup}'\n\
         $appExe = '{app_exe}'\n\
         $logPath = '{log}'\n\
         try {{\n\
           $deadline = (Get-Date).AddSeconds(20)\n\
           while ((Get-Process -Id $targetPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {{ Start-Sleep -Milliseconds 200 }}\n\
           Start-Sleep -Milliseconds 500\n\
           $proc = Start-Process -FilePath $setup -ArgumentList '/S' -PassThru -Wait\n\
           \"update install exit=$($proc.ExitCode) at $(Get-Date -Format o)\" | Out-File -LiteralPath $logPath -Append -Encoding utf8\n\
           Start-Sleep -Milliseconds 800\n\
           if (Test-Path -LiteralPath $appExe) {{\n\
             Start-Process -FilePath $appExe | Out-Null\n\
             \"update relaunch $appExe at $(Get-Date -Format o)\" | Out-File -LiteralPath $logPath -Append -Encoding utf8\n\
           }} else {{\n\
             \"update relaunch skipped: $appExe missing\" | Out-File -LiteralPath $logPath -Append -Encoding utf8\n\
           }}\n\
         }} catch {{\n\
           \"update install error=$_\" | Out-File -LiteralPath $logPath -Append -Encoding utf8\n\
         }} finally {{\n\
           Remove-Item -LiteralPath $setup -Force -ErrorAction SilentlyContinue\n\
           Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue\n\
         }}\n",
        pid = pid, setup = setup, app_exe = app_exe, log = log
    );
    std::fs::write(&script_path, script).map_err(|e| format!("写入更新脚本失败: {}", e))?;
    let script_arg = script_path.to_string_lossy().to_string();
    hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-File", &script_arg])
        .spawn()
        .map_err(|e| format!("启动安装程序失败: {}", e))?;
    Ok(())
}

/// **必须是 async 命令**：Tauri 里非 async 的 command 跑在主线程上。
/// 这里要发网络请求（curl），同步执行时整窗都会「未响应」——
/// 用户点「关于」页（挂载即自动检查）或点「检查更新」时就会卡死十几秒。
/// 改成 async + spawn_blocking 后，请求在阻塞线程池里跑，界面照常刷新。
#[tauri::command]
pub async fn app_update_check() -> Result<AppUpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(check_blocking)
        .await
        .map_err(|e| format!("更新检查异常：{}", e))?
}

fn check_blocking() -> Result<AppUpdateInfo, String> {
    let manifest = read_manifest()?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    let newer = is_newer(&manifest.version, &current);
    Ok(AppUpdateInfo {
        // 清单版本可能低于本地版本（本地构建的测试包/刚改完还没发版）。
        // 原样回传会出现「当前 1.9.3 / 最新 1.9.2」这种自相矛盾的界面，
        // 所以只有确实更新时才给线上版本号。
        latest_version: if newer { manifest.version.clone() } else { current.clone() },
        notes: manifest.notes,
        available: newer,
        size: manifest.asset.size,
        published_at: manifest.published_at,
        asset_name: manifest.asset.name,
        current_version: current,
    })
}

/// 应用自更新：下载 + 校验 + 静默安装。
///
/// **必须是 async 命令**：Tauri 里非 async 的 command 跑在主线程上，
/// 下载期间主线程被占住，watcher 线程 emit 出来的 `app-update-progress` 全部排在队列里
/// 发不出 JS —— 表现就是「进度条一直 0%、不动，但确实在下」。改成 async + spawn_blocking 后，
/// 下载线程与主线程解耦，前端每 200ms 能收到一次真实进度。
#[tauri::command]
pub async fn app_update_install(app: AppHandle) -> Result<AppUpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(move || install_blocking(app))
        .await
        .map_err(|e| format!("更新任务异常：{}", e))?
}

/// 等核心进程真正退出。
///
/// 前端点「断开并更新」时会先调 `engineDisconnect()`，但适配器停掉 mihomo 是异步的，
/// 紧接着就进到这里时进程可能还活着。直接判 `is_running` 会撞上这个竞态，
/// 用户明明刚断开却被告知「请先断开连接」。这里给最多 5 秒的收敛窗口。
fn wait_core_idle(app: &AppHandle, max_wait: Duration) -> bool {
    let deadline = std::time::Instant::now() + max_wait;
    loop {
        {
            let state = app.state::<crate::core::CoreState>();
            if !crate::core::is_running(&state) {
                return true;
            }
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

fn install_blocking(app: AppHandle) -> Result<AppUpdateInfo, String> {
    if !wait_core_idle(&app, Duration::from_secs(5)) {
        return Err("核心仍在运行，请断开连接后重试".into());
    }

    let manifest = read_manifest()?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    if !is_newer(&manifest.version, &current) {
        return Err("当前已是最新版本".into());
    }
    // 防回滚 + 防张冠李戴：签名只能证明「这份清单是我签的」，证明不了包名没写错。
    // 多比一次版本与包名，避免手误把所有用户装成旧包。
    if !manifest.asset.name.contains(&manifest.version) {
        return Err(format!(
            "更新清单异常：版本 {} 与安装包 {} 不匹配",
            manifest.version, manifest.asset.name
        ));
    }

    let work_dir = app_dir(&app)?.join("app-update");
    std::fs::create_dir_all(&work_dir).map_err(|e| format!("创建更新目录失败: {}", e))?;
    // 清掉上一轮残留的安装包：每个 23 MB，装完不删会一直堆着
    if let Ok(entries) = std::fs::read_dir(&work_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_exe = path
                .extension()
                .map(|e| e.eq_ignore_ascii_case("exe"))
                .unwrap_or(false);
            if is_exe {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    let installer = work_dir.join(&manifest.asset.name);

    emit_progress(&app, "downloading", 0, manifest.asset.size, "开始下载安装包");
    download_file(&resolve_asset_url(&manifest), &installer, manifest.asset.size, &app)?;

    let actual_size = std::fs::metadata(&installer).map(|m| m.len()).unwrap_or(0);
    if manifest.asset.size > 0 && actual_size != manifest.asset.size {
        let _ = std::fs::remove_file(&installer);
        return Err(format!("安装包大小不符：期望 {}，实际 {}", manifest.asset.size, actual_size));
    }
    if !manifest.asset.sha256.is_empty() {
        let actual_hash = sha256_file(&installer)?;
        if !actual_hash.eq_ignore_ascii_case(&manifest.asset.sha256) {
            let _ = std::fs::remove_file(&installer);
            return Err(format!("安装包校验失败：SHA256 不匹配（实际 {}）", actual_hash));
        }
    }

    emit_progress(&app, "installing", actual_size, actual_size, "正在安装，应用即将重启");
    launch_installer(&app, &installer)?;

    let info = AppUpdateInfo {
        current_version: current,
        latest_version: manifest.version,
        notes: manifest.notes,
        available: true,
        size: actual_size,
        published_at: manifest.published_at,
        asset_name: manifest.asset.name,
    };
    app.exit(0);
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert!(is_newer("1.8.7", "1.8.6"));
        assert!(is_newer("1.9.0", "1.8.9"));
        assert!(is_newer("v2.0.0", "1.9.9"));
        assert!(!is_newer("1.8.6", "1.8.6"));
        assert!(!is_newer("1.8.5", "1.8.6"));
        assert!(!is_newer("1.8.6-beta.1", "1.8.6"));
    }

    #[test]
    fn parses_manifest() {
        let text = r#"{"version":"1.9.0","notes":"test","publishedAt":123,"asset":{"name":"AnTun_1.9.0_x64-setup.exe","url":"https://example.com/a.exe","sha256":"abc","size":42}}"#;
        let m: UpdateManifest = serde_json::from_str(text).unwrap();
        assert_eq!(m.version, "1.9.0");
        assert_eq!(m.asset.size, 42);
        assert_eq!(m.published_at, 123);
    }

    /// 固定样本：用 .keys/ 里的私钥对 TEST_MANIFEST 签过一次。
    /// 换签名密钥时这个 fixture 必须一起换，否则测试会失败（这是刻意的）。
    const TEST_MANIFEST: &str = r#"{"version":"9.9.9","notes":"fixture","asset":{"name":"AnTun_9.9.9_x64-setup.exe","url":"https://example.com/a.exe","sha256":"abc","size":42}}"#;
    const TEST_SIG: &str =
        "MEQCIBK7baymwI147S/BshvFcqPkfWSzuz07v1TmOK5s+S3DAiANYxyr2VTmF6XK+uSRN45JjFj9Nr/FK4+2xIwb9TnSqQ==";

    #[test]
    fn accepts_valid_signature() {
        verify_manifest_signature(TEST_MANIFEST.as_bytes(), TEST_SIG).expect("官方签名应通过");
    }

    #[test]
    fn rejects_tampered_manifest() {
        let tampered = TEST_MANIFEST.replace("9.9.9", "9.9.8");
        let err = verify_manifest_signature(tampered.as_bytes(), TEST_SIG).unwrap_err();
        assert!(err.contains("签名无效"), "实际错误：{err}");
    }

    #[test]
    fn rejects_missing_or_broken_signature() {
        assert!(verify_manifest_signature(TEST_MANIFEST.as_bytes(), "   ").is_err());
        assert!(verify_manifest_signature(TEST_MANIFEST.as_bytes(), "不是base64!!").is_err());
    }
}
