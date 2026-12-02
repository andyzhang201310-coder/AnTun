package com.antun.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.util.Log
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

/**
 * 安卓端应用内更新。
 *
 * 和桌面端的区别：桌面是 NSIS，拿到 setup.exe 直接静默跑；安卓必须按 ABI 下对应的 APK，
 * 交给系统安装器（用户还要点一次「安装」）。
 *
 * 更新源用 GitHub API 而不是 `github.com/releases/latest/download/...`：
 * 2026-11-29 实测国内网络下 github.com:443 经常不通（MuMu 里 ping 通但 TCP 超时），
 * 而 api.github.com 与 objects.githubusercontent.com 可达。API 的 release assets
 * 自带 `digest: sha256:...` 和 asset id，用 `/releases/assets/{id}` + Accept: octet-stream
 * 下载会 302 到 objects.githubusercontent.com，绕开被拦的域名。
 *
 * 从 1.9.18 起清单必须验签：Release 里必须有 `update.json` 与 `update.json.sig`，
 * 用内置公钥验 ECDSA P-256 / SHA-256。版本号与 SHA256 一律取自签名清单，
 * API 返回的 digest 只用于交叉核对——否则「谁改了 Release 谁就能发安装包」。
 */
object AppUpdate {
    private const val TAG = "AnTunUpdate"
    private const val API_URL =
        "https://api.github.com/repos/andyzhang201310-coder/AnTun/releases/latest"
    private const val ASSET_API =
        "https://api.github.com/repos/andyzhang201310-coder/AnTun/releases/assets/"
    private const val MANIFEST_ASSET = "update.json"
    private const val MANIFEST_SIG_ASSET = "update.json.sig"

    /**
     * 清单签名公钥（SPKI DER，base64）。与桌面端 `app_update.rs` 里的是同一把钥，
     * 只是 ring 要裸点、Java 要 SPKI。私钥只在本机 .keys/，换钥必须发版。
     */
    private const val UPDATE_PUBKEY_SPKI =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEDbVXJys36KOcoq/un8BAXpgkDelaJb69AscxClvDJCVw1+T9i4EJuFmJEvBQqSAtasMBkhUkeeZRkCMptQDGEg=="

    /** 当前设备的 ABI 对应的资产键（与清单里的字段名一致） */
    private fun abiKey(): String {
        val arm64 = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }
        return if (arm64) "arm64-v8a" else "armeabi-v7a"
    }

    private data class Asset(
        val version: String,
        val url: String,
        val name: String,
        val size: Long,
        val sha256: String,
        val notes: String,
    )

    private fun fetchJson(url: String, timeoutMs: Int = 20000): JSONObject {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "AnTun-Android/${BuildConfig.VERSION_NAME}")
            setRequestProperty("Accept", "application/json")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("清单请求失败：HTTP $code")
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            return JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchBytes(url: String, accept: String, timeoutMs: Int = 20000): ByteArray {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "AnTun-Android/${BuildConfig.VERSION_NAME}")
            setRequestProperty("Accept", accept)
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("请求失败：HTTP $code")
            return conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }

    private fun assetByName(release: JSONObject, name: String): JSONObject? {
        val assets = release.optJSONArray("assets") ?: return null
        for (i in 0 until assets.length()) {
            val a = assets.optJSONObject(i) ?: continue
            if (a.optString("name") == name) return a
        }
        return null
    }

    /** 验清单签名。任何失败都抛异常——没有「验不了就放行」的降级路径 */
    private fun verifyManifest(bytes: ByteArray, sigBase64: String) {
        val trimmed = sigBase64.trim()
        if (trimmed.isEmpty()) throw IOException("更新清单签名为空，已拒绝更新")
        val key = try {
            KeyFactory.getInstance("EC").generatePublic(
                X509EncodedKeySpec(Base64.decode(UPDATE_PUBKEY_SPKI, Base64.DEFAULT)),
            )
        } catch (t: Throwable) {
            // 内置公钥解析失败是打包事故，绝不能落到「验签通过」分支
            throw IOException("内置更新公钥异常：${t.message}")
        }
        val verifier = Signature.getInstance("SHA256withECDSA")
        verifier.initVerify(key)
        verifier.update(bytes)
        val ok = try {
            verifier.verify(Base64.decode(trimmed, Base64.DEFAULT))
        } catch (t: Throwable) {
            false
        }
        if (!ok) throw IOException("更新清单签名无效（可能被篡改或来自非官方发布），已拒绝更新")
    }

    /** 下载 update.json 与 update.json.sig，验签后返回清单 */
    private fun loadSignedManifest(release: JSONObject): JSONObject {
        val manifestAsset = assetByName(release, MANIFEST_ASSET)
            ?: throw IOException("该版本没有 update.json，无法验证更新来源，请到 GitHub Release 手动下载")
        val sigAsset = assetByName(release, MANIFEST_SIG_ASSET)
            ?: throw IOException("该版本没有 update.json.sig，拒绝在无签名的情况下更新")
        val bytes = fetchBytes(ASSET_API + manifestAsset.optLong("id"), "application/octet-stream")
        val sigText = String(
            fetchBytes(ASSET_API + sigAsset.optLong("id"), "application/octet-stream"),
            Charsets.UTF_8,
        )
        verifyManifest(bytes, sigText)
        return JSONObject(String(bytes, Charsets.UTF_8))
    }

    /**
     * 版本号 / 包名 / 哈希一律取自**签名清单**；API 只用来拿下载地址与交叉核对。
     * 这样即便 Release 资产被人替换，清单签名也对不上，客户端不会装。
     */
    private fun pickAsset(release: JSONObject): Asset? {
        val tagVersion = release.optString("tag_name").removePrefix("v")
        if (tagVersion.isEmpty()) return null
        val manifest = loadSignedManifest(release)
        // 顶层 version 是**桌面段**，安卓段有自己的 version。
        // 只发安卓的版本（如 1.9.24）桌面段会整段沿用上一版，顶层 version 停在 1.9.23，
        // 拿它与 Release tag 比对必然不一致 —— 之前正是这里把跨版本升级全拒了。
        val androidSection = manifest.optJSONObject("android") ?: return null
        val version = androidSection.optString("version").ifEmpty { manifest.optString("version") }
        if (version.isEmpty()) throw IOException("更新清单缺少版本号，已拒绝更新")
        if (version != tagVersion) {
            throw IOException("更新清单安卓版本（$version）与 Release（$tagVersion）不一致，已拒绝更新")
        }
        val abi = abiKey()
        val entry = androidSection.optJSONObject(abi)
            ?: throw IOException("更新清单里没有本机 ABI（$abi）的安装包")
        val name = entry.optString("name").ifEmpty { "AnTun_${version}_$abi.apk" }
        val sha = entry.optString("sha256")
        if (sha.length != 64) throw IOException("更新清单缺少安装包哈希，已拒绝更新")
        val declaredSize = entry.optLong("size")
        // 下载地址按签名清单里的包名精确匹配，避免清单被换成别的资产
        val apiAsset = assetByName(release, name)
            ?: throw IOException("Release 里找不到 $name，请稍后重试或手动下载")
        val id = apiAsset.optLong("id")
        if (id <= 0) throw IOException("Release 资产缺少下载 id")
        val digest = apiAsset.optString("digest")
        if (digest.startsWith("sha256:") && !digest.substring(7).equals(sha, ignoreCase = true)) {
            throw IOException("安装包哈希与 Release 记录不一致，已拒绝更新")
        }
        return Asset(
            version = version,
            url = "$ASSET_API$id",
            name = name,
            size = if (declaredSize > 0) declaredSize else apiAsset.optLong("size"),
            sha256 = sha,
            notes = androidSection.optString("notes")
                .ifEmpty { manifest.optString("notes", release.optString("body")) },
        )
    }

    fun check(context: Context): JSONObject = JSONObject().apply {
        val asset = pickAsset(fetchJson(API_URL))
        val current = BuildConfig.VERSION_NAME
        if (asset == null) {
            put("currentVersion", current)
            put("latestVersion", current)
            put("available", false)
            put("notes", "")
            put("size", 0)
            put("assetName", "")
            put("publishedAt", 0)
            return@apply
        }
        // 线上 Release 可能**落后于**当前安装版本（本地构建的测试包、或刚发完又改了代码）。
        // 这时把 Release 的真实版本号原样显示出来，就会出现「当前 1.9.3 / 最新 1.9.2」这种
        // 自相矛盾的界面。只有确实有新版本时才回传线上版本号，否则按当前版本算。
        val updatable = newer(asset.version, current)
        put("currentVersion", current)
        put("latestVersion", if (updatable) asset.version else current)
        put("available", updatable)
        put("notes", asset.notes)
        put("size", asset.size)
        put("assetName", asset.name)
        put("publishedAt", 0)
    }

    /**
     * 下载当前 ABI 的 APK 并拉起系统安装器。
     *
     * 同步执行（桥接层在线程池里跑，不占 UI 线程）：下载完才会有结果，
     * 这样前端能拿到明确的成功/失败，而不是「点了没反应」。
     */
    fun install(context: Context): JSONObject = JSONObject().apply {
        progress(0, 0, "正在获取更新清单")
        val asset = pickAsset(fetchJson(API_URL))
            ?: throw IOException("更新清单还没有安卓资产，请稍后重试或到 GitHub Release 手动下载")

        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val apk = File(dir, asset.name)
        // 同版本、同大小、校验和一致的包直接复用，避免每次检查都重下 17 MB
        val reusable = apk.exists() && (asset.size <= 0 || apk.length() == asset.size) &&
            (asset.sha256.isEmpty() || sha256(apk).equals(asset.sha256, ignoreCase = true))
        if (!reusable) {
            if (apk.exists()) apk.delete()
            download(asset.url, apk, asset.size)
        } else {
            val size = apk.length().coerceAtLeast(1)
            progress(size, size, "安装包已存在，跳过下载")
        }

        if (asset.sha256.isNotEmpty()) {
            progress(apk.length(), apk.length().coerceAtLeast(1), "正在校验安装包")
            val got = sha256(apk)
            if (!got.equals(asset.sha256, ignoreCase = true)) {
                apk.delete()
                throw IOException("安装包校验失败（SHA256 不匹配），已删除，请重试")
            }
        }

        // Android 8+ 需要用户先允许「安装未知应用」，没允许就带他过去
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            runCatching {
                context.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
                        .setData(Uri.parse("package:${context.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
            progress(apk.length(), apk.length().coerceAtLeast(1), "需要允许「安装未知应用」")
            put("ok", false)
            put("needsPermission", true)
            put("message", "请先允许「安装未知应用」，再回到 AnTun 点一次更新")
            put("version", asset.version)
            return@apply
        }

        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        progress(apk.length(), apk.length().coerceAtLeast(1), "安装包已就绪，正在唤起系统安装器")
        context.startActivity(intent)
        put("ok", true)
        put("needsPermission", false)
        put("message", "已开始安装 ${asset.version}")
        put("version", asset.version)
    }

    /**
     * 推送下载进度到 WebView。
     * 事件名、字段名与桌面端（src-tauri/src/app_update.rs）完全一致，
     * 前端 AboutPage 用同一个 app-update-progress 监听，不需要分平台。
     */
    private fun progress(downloaded: Long, total: Long, message: String) {
        val payload = JSONObject().put("phase", "downloading")
            .put("downloaded", downloaded)
            .put("total", total)
            .put("message", message)
        AnTunBridge.emitEvent("app-update-progress", payload)
    }

    private fun download(url: String, dest: File, expected: Long) {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 20000
            readTimeout = 60000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "AnTun-Android/${BuildConfig.VERSION_NAME}")
            // API asset 地址必须带这个 Accept 才会 302 到真实二进制；
            // 否则返回的是资产 JSON，SHA256 会对不上。
            setRequestProperty("Accept", "application/octet-stream")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("下载失败：HTTP $code")
            // 302 跳到 objects.githubusercontent.com 后 Content-Length 有时缺失，
            // 这时退回清单里 asset.size，进度条才不会因为 total=0 一直空着
            val total = conn.contentLengthLong.takeIf { it > 0 } ?: expected
            var read = 0L
            var lastEmit = 0L
            progress(0, total, "正在下载安装包")
            conn.inputStream.use { input ->
                dest.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        read += n
                        val now = System.currentTimeMillis()
                        // 200ms 一次：再快只是在反复 evaluateJavascript，肉眼也看不出差别
                        if (now - lastEmit >= 200) {
                            lastEmit = now
                            progress(read, total, "正在下载安装包")
                        }
                    }
                }
            }
            progress(read, total.coerceAtLeast(read), "下载完成")
            if (total > 0 && read != total) throw IOException("下载不完整：$read/$total 字节")
            Log.i(TAG, "downloaded ${dest.name} ($read bytes)")
        } catch (e: Exception) {
            dest.delete()
            throw e
        } finally {
            conn.disconnect()
        }
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { ins ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = ins.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /** 语义化版本比较：只要 latest 里存在更高的数字段就认为有更新 */
    private fun newer(latest: String, current: String): Boolean {
        fun parts(v: String) = v.trim().removePrefix("v").split(".", "-")
            .map { it.toIntOrNull() ?: 0 }
        val a = parts(latest)
        val b = parts(current)
        for (i in 0 until maxOf(a.size, b.size)) {
            val x = a.getOrElse(i) { 0 }
            val y = b.getOrElse(i) { 0 }
            if (x != y) return x > y
        }
        return false
    }
}
