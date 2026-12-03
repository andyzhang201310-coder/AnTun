//! 应用整包自更新：从 GitHub Release 读取 update.json 清单，验签 + 校验 SHA256 后静默覆盖安装。
//!
//! 与 core_update.rs 的区别：这里更新的是 AnTun 本体（NSIS 安装包），
//! 不是 %APPDATA% 里的 mihomo/psiphon。
//!
//! 清单必须带 `update.json.sig`（ECDSA P-256 / SHA-256，DER 转 base64），
//! 公钥内嵌在下方常量里。签名把「能发版」从「能写 Release」收紧到「持有私钥」：
//! 即使 GitHub 账号或 Release 资产被改，客户端也会拒绝安装。
//! 签名缺失同样拒绝——不允许「没有签名就放行」的降级路径。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

use crate::integrity::{self, hidden_command, GH_PROXY};

const GH_API: &str = "https://api.github.com";
const ANTUN_REPO: &str = "andyzhang201310-coder/AnTun";
const MANIFEST_NAME: &str = "update.json";
const SIG_SUFFIX: &str = ".sig";
/// Release 资产的 API 下载端点。拼上 asset id 再带 `Accept: application/octet-stream`
/// 就能直接拿到字节流（302 到 objects.githubusercontent.com）。
const ASSET_API: &str = "https://api.github.com/repos/andyzhang201310-coder/AnTun/releases/assets/";
const EVENT_PROGRESS: &str = "app-update-progress";

/// 校验清单签名。公钥与验签逻辑见 `integrity.rs`（内核清单共用同一把钥）。
fn verify_manifest_signature(manifest: &[u8], sig_text: &str) -> Result<(), String> {
    integrity::verify_signature(manifest, sig_text, "更新清单")
}


#[derive(Deserialize)]
struct GhRelease {
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    /// API 资产 id：走 `/releases/assets/{id}` 下载时要用。
    /// 老版本 API 响应里一定有这个字段，但保持 `default` 以免结构体解析整体失败。
    #[serde(default)]
    id: u64,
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

fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))
}

fn curl_text(url: &str, timeout: u64, connect_timeout: u64) -> Result<String, String> {
    integrity::curl_text(url, timeout, connect_timeout)
}

/// 直连与镜像**并发**拉取，谁先成功用谁。
///
/// 之前是串行「直连失败 → 再试镜像」，两个 10 秒的 connect-timeout 叠起来 20 秒以上；
/// 直连被墙时更要等到完整超时才轮到镜像，用户看到的就是「点了没反应」。
/// 并发后总耗时收敛到单次超时，且成功即返回，不用等另一路慢请求。
fn curl_text_any(url: &str, timeout: u64, connect_timeout: u64) -> Result<String, String> {
    let candidates = [url.to_string(), format!("{}{}", GH_PROXY, url)];
    integrity::fetch_first(&candidates, timeout, connect_timeout).map(|(text, _)| text)
}

/// 直接用 API 资产端点取正文。
///
/// 背景（1.9.28 修）：`github.com` 的 `releases/latest/download/...` 在部分国内网络下
/// 与 `ghfast.top` 这类加速镜像**同时**不通，而 `api.github.com` 与
/// `objects.githubusercontent.com` 可达。安卓端 1.9.18 起就是这么绕的
/// （见 `AppUpdate.kt` 顶部注释），桌面端一直只走直链 + 镜像，于是「检查更新」
/// 长期静默失败 —— 侧栏红点永远不亮，且失败后本次运行不再重试。
fn curl_api_asset(id: u64, timeout: u64, connect_timeout: u64) -> Result<String, String> {
    if id == 0 {
        return Err("资产 id 缺失".into());
    }
    let url = format!("{}{}", ASSET_API, id);
    let connect_arg = connect_timeout.to_string();
    let timeout_arg = timeout.to_string();
    let out = hidden_command("curl.exe")
        .args([
            "-sSL",
            "--fail",
            "-H",
            "Accept: application/octet-stream",
            "--connect-timeout",
            connect_arg.as_str(),
            "--retry",
            "1",
            "--max-time",
            timeout_arg.as_str(),
            url.as_str(),
        ])
        .output()
        .map_err(|e| format!("curl: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("API 资产 {} 请求失败（curl 退出码 {}）", id, out.status)
        } else {
            err
        });
    }
    String::from_utf8(out.stdout).map_err(|e| format!("decode response: {}", e))
}

/// latest release 的元数据。未认证 API 限额 60 次/小时/IP，一次检查只调一次。
fn api_release() -> Result<GhRelease, String> {
    let api = format!("{}/repos/{}/releases/latest", GH_API, ANTUN_REPO);
    let text = curl_text(&api, 8, 5)?;
    serde_json::from_str(&text).map_err(|e| format!("解析 Release 元数据失败：{}", e))
}

fn find_asset<'a>(release: &'a GhRelease, name: &str) -> Option<&'a GhAsset> {
    release.assets.iter().find(|a| a.name == name)
}

/// 经 API 取「清单 + 签名」这一对。两者必须来自同一份 Release，否则验签必然不过。
fn manifest_pair_via_api() -> Result<(String, String), String> {
    let release = api_release()?;
    let manifest = find_asset(&release, MANIFEST_NAME)
        .ok_or_else(|| format!("线上 Release 缺少 {}", MANIFEST_NAME))?;
    let sig_name = format!("{}{}", MANIFEST_NAME, SIG_SUFFIX);
    let sig = find_asset(&release, &sig_name)
        .ok_or_else(|| format!("线上 Release 缺少 {}", sig_name))?;
    Ok((
        curl_api_asset(manifest.id, 8, 5)?,
        curl_api_asset(sig.id, 8, 5)?,
    ))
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
        let direct = || -> Result<(String, String), String> {
            let text = curl_text_any(&url, 12, 6)?;
            let sig_text = match &sig_override {
                Some(path) => std::fs::read_to_string(path)
                    .map_err(|e| format!("读取本地签名失败: {}", e))?,
                // 签名必须和清单一起取：取不到就当作校验失败，不给「无签名放行」的口子
                None => curl_text_any(&format!("{}{}", url, SIG_SUFFIX), 12, 6)
                    .map_err(|e| format!("更新清单签名获取失败（拒绝在无签名的情况下更新）: {}", e))?,
            };
            Ok((text, sig_text))
        };
        match direct() {
            Ok(pair) => pair,
            // 指定了本地签名，说明是端到端测试，不能偷偷换成线上源
            Err(direct_err) if sig_override.is_some() => return Err(direct_err),
            // 直链与镜像都不可达时改走 API：api.github.com 在「github.com 被墙」的
            // 网络里通常仍可达，这是目前唯一稳定的路径。
            Err(direct_err) => manifest_pair_via_api()
                .map_err(|api_err| format!("{}；API 兜底也失败：{}", direct_err, api_err))?,
        }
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

/// 经 API 拿某个资产的下载地址（`/releases/assets/{id}`）。
///
/// 只在直链与镜像都失败后才调用 —— 正常网络下不付这份额外延迟。
fn api_asset_url(name: &str) -> Result<String, String> {
    let release = api_release()?;
    let asset = find_asset(&release, name).ok_or_else(|| format!("线上 Release 缺少 {}", name))?;
    if asset.id == 0 {
        return Err(format!("资产 {} 缺少 id，无法经 API 下载", name));
    }
    Ok(format!("{}{}", ASSET_API, asset.id))
}

fn emit_progress(app: &AppHandle, phase: &str, downloaded: u64, total: u64, message: &str) {
    let _ = app.emit(EVENT_PROGRESS, AppUpdateProgress {
        phase: phase.into(),
        downloaded,
        total,
        message: message.into(),
    });
}

fn download_file(manifest: &UpdateManifest, dest: &Path, total: u64, app: &AppHandle) -> Result<(), String> {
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
                "--max-time", timeout_arg.as_str(),
                // 对直链无影响；对 API 资产端点是必需的头，否则只会返回一段 JSON 元数据
                "-H", "Accept: application/octet-stream",
                "-o", dest_arg.as_str(), target,
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };

    let direct = resolve_asset_url(manifest);
    let mut ok = try_download(&direct) || try_download(&format!("{}{}", GH_PROXY, direct));
    if !ok {
        // github.com 与镜像同时不通时，API 资产端点是唯一还能下到包的路
        if let Ok(api_url) = api_asset_url(&manifest.asset.name) {
            ok = try_download(&api_url);
        }
    }
    stop.store(true, Ordering::Relaxed);
    let _ = watcher.join();

    if !ok {
        let _ = std::fs::remove_file(dest);
        return Err("下载失败：源站、镜像与 API 端点均不可达".into());
    }
    emit_progress(app, "downloading", std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0), total, "下载完成，正在校验");
    Ok(())
}

fn ps_quote(value: &str) -> String {
    value.replace('\'', "''")
}

fn sha256_file(path: &Path) -> Result<String, String> {
    integrity::sha256_file(path)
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
/// 自更新会在下载完成后主动停核心（`core::stop_for_update`），停子进程是同步的，
/// 这里留 5 秒收敛窗口兜底：真的没停下就别急着跑安装器，否则新旧进程会抢同一个端口。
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
    download_file(&manifest, &installer, manifest.asset.size, &app)?;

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

    // 安装包已在本地且校验通过，这时候才断：下载阶段必须保留隧道，
    // 否则「只有连 VPN 才能访问 GitHub」的环境里会直接下载失败。
    emit_progress(&app, "preparing", actual_size, actual_size, "安装包已就绪，正在断开连接");
    crate::core::stop_for_update(&app);
    if !wait_core_idle(&app, Duration::from_secs(5)) {
        return Err("核心未能停止，请手动断开连接后重试".into());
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

    /// 联网 smoke：验证「github.com 与镜像都不通」时的 API 兜底路径确实可用。
    ///
    /// 默认不跑（`cargo test -- --ignored` 手动执行），避免离线环境误报。
    /// 这条对应 1.9.28 修的桌面端更新检查：`manifest_pair_via_api` 取回的
    /// 「清单 + 签名」必须成对且能验签，否则等于换了个地方继续静默失败。
    #[test]
    #[ignore]
    fn api_manifest_pair_fetches_and_verifies() {
        let (text, sig) = manifest_pair_via_api().expect("API 兜底应能取到清单与签名");
        assert!(text.contains("\"version\""), "清单正文不是 JSON：{text}");
        verify_manifest_signature(text.as_bytes(), &sig).expect("API 取回的清单应验签通过");
    }

    /// 联网 smoke（全链路）：跑一次真实的 `check_blocking`。
    ///
    /// 直链与镜像在本机都不通，这条实际走的就是 API 兜底分支 ——
    /// 它通过，才说明侧栏红点有希望亮起来。会有约 15 秒的直链超时开销。
    #[test]
    #[ignore]
    fn check_blocking_survives_blocked_github() {
        let info = check_blocking().expect("更新检查不应失败（直链被墙应回退到 API）");
        assert_eq!(info.current_version, env!("CARGO_PKG_VERSION"));
        assert!(!info.latest_version.is_empty(), "应解析出线上版本号");
    }
}
