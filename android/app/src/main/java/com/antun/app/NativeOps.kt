package com.antun.app

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 桥接方法表：把前端 window.AnTunDesktop 的每一个方法映射到 Android 实现。
 *
 * 约定：这里只返回「可 JSON 化」的值（JSONObject / JSONArray / String / Number / Boolean / null）。
 * 尚未接入的能力一律抛 [BridgeUnsupported]，让前端能明确区分"还没做"和"出错了"。
 */
object NativeOps {

    private const val TAG = "AnTunOps"
    private const val PREF = "antun"
    private const val KEY_AUTOSTART = "auto_start"
    private const val KEY_PSIPHON_REGION = "psiphon_region"
    private const val KEY_CRED_ERROR = "cred_error"

    /**
     * 局域网同步链接 → 备份 JSON。
     *
     * 与桌面端 sync_fetch_url 同一套策略：分享地址 `/p/<token>` 对浏览器返回的是
     * 「下载备份」说明页，真正的 JSON 在同一目录的 `antun-backup.json`。
     * 按「先试 JSON 目录、后试原地址」的顺序取，且只接受以 `{` 开头的内容 ——
     * 否则 HTML 会被当成备份塞进 applyBackup，报出「订阅地址返回的是网页」这种对不上场景的错。
     */
    private fun fetchSyncBackup(url: String): String {
        if (url.isEmpty()) throw IllegalArgumentException("缺少同步链接")
        val base = url.trimEnd('/')
        val candidates = ArrayList<String>(2)
        if (!base.lowercase().endsWith(".json")) candidates.add("$base/antun-backup.json")
        candidates.add(base)
        var lastErr = "对端没有返回可用的备份内容"
        for (target in candidates) {
            try {
                val text = NativeHttp.getRaw(target, 20000)
                if (text.trimStart().startsWith("{")) return text
                lastErr = "该地址返回的不是备份文件，请在 AnTun 里重新生成二维码"
            } catch (e: Exception) {
                lastErr = e.message ?: e.toString()
            }
        }
        throw java.io.IOException(lastErr)
    }

    fun handle(activity: MainActivity, method: String, a: JSONObject): Any? = when (method) {

        // ── 环境 ────────────────────────────────────────────────
        "appInfo" -> JSONObject().apply {
            put("version", BuildConfig.VERSION_NAME)
            put("exePath", "")
            put("resourceDir", activity.filesDir.absolutePath)
            put("dataDir", activity.filesDir.absolutePath)
        }

        // 状态栏/托盘通知：Android 由 VpnService 自己的常驻通知承担，这里空实现
        "notifyStatus" -> null

        /**
         * 轻提示。桥接方法跑在 antun-bridge 线程上，Toast 需要主线程 Looper，
         * 所以统一 post 到 UI 线程，避免 "Can't create handler inside thread that has not called Looper.prepare()"。
         */
        "toast" -> {
            val text = a.optString("text")
            if (text.isNotEmpty()) {
                activity.runOnUi {
                    android.widget.Toast.makeText(activity, text, android.widget.Toast.LENGTH_LONG).show()
                }
            }
            null
        }

        "quit" -> {
            activity.runOnUi { activity.finish() }
            null
        }

        /**
         * 跳到本应用的系统设置页。
         * 摄像头被「拒绝且不再询问」后，getUserMedia 永远失败，只能在系统设置里手动开，
         * 所以扫码弹层需要一个能直接跳过去的入口，而不是让用户自己去翻三层菜单。
         */
        "openAppSettings" -> {
            activity.runOnUi {
                val intent = android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(android.net.Uri.fromParts("package", activity.packageName, null))
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { activity.startActivity(intent) }
            }
            null
        }

        // Android 只有 VpnService 一条路，不存在"以管理员运行"的语义
        "isElevated" -> true
        "relaunchElevated" -> null

        // ── 自启 ───────────────────────────────────────────────
        "setAutoStart" -> {
            prefs(activity).edit().putBoolean(KEY_AUTOSTART, a.optBoolean("enabled")).apply()
            true
        }
        "getAutoStart" -> prefs(activity).getBoolean(KEY_AUTOSTART, false)

        // ── WARP 凭证 ──────────────────────────────────────────
        "saveCredential" -> {
            val cred = a.optJSONObject("cred") ?: throw IllegalArgumentException("缺少凭证")
            credFile(activity).apply { parentFile?.mkdirs() }.writeText(cred.toString())
            null
        }

        // 首次连接前会在本机匿名注册一把独享密钥（对外只暴露公钥，私钥不出设备）。
        // 桌面端在 src-tauri/src/credential.rs 做同样的事：内置共享密钥多人共用时，
        // Cloudflare 会把所有安装视为同一台设备，可能互相顶掉。
        "loadCredential" -> {
            val f = credFile(activity)
            if (!f.exists() && NativeCore.available) {
                val err = runCatching { NativeCore.registerWarp(f.absolutePath) }
                    .getOrElse { it.message ?: "注册异常" }
                if (err.isNotEmpty()) Log.w(TAG, "WARP 自动注册失败：$err")
                // 失败原因留在 prefs 里，设置页的 credentialInfo 会带出去：
                // 否则用户只看到「未配置」，不知道是没网还是被墙了
                prefs(activity).edit().putString(KEY_CRED_ERROR, err).apply()
            }
            if (f.exists()) prefs(activity).edit().remove(KEY_CRED_ERROR).apply()
            if (!f.exists()) null else runCatching { JSONObject(f.readText()) }.getOrNull()
        }

        "credentialInfo" -> {
            val f = credFile(activity)
            val c = if (f.exists()) runCatching { JSONObject(f.readText()) }.getOrNull() else null
            JSONObject().apply {
                put("source", c?.optString("source").orEmpty().ifEmpty { if (c != null) "user" else "builtin" })
                put("unique", !c?.optString("privateKey").isNullOrEmpty())
                put("addressV4", c?.optString("addressV4").orEmpty())
                put("addressV6", c?.optString("addressV6").orEmpty())
                put(
                    "endpoint",
                    if (c == null) "" else "${c.optString("endpointHost")}:${c.optInt("endpointPort", 2408)}",
                )
                // 自动注册失败时把原因带出去（空串 = 没有错误）
                put("error", if (c == null) prefs(activity).getString(KEY_CRED_ERROR, "").orEmpty() else "")
            }
        }

        // ── 备份 ───────────────────────────────────────────────
        "backupExport" -> {
            val payload = a.optString("payload")
            if (payload.isEmpty()) throw IllegalArgumentException("备份内容为空")
            val dir = backupDir(activity).apply { mkdirs() }
            val stamp = java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US)
                .format(java.util.Date())
            val f = File(dir, "antun-$stamp.json")
            // 原子写：先写临时文件再改名，避免中途被杀留下半个文件
            val tmp = File(dir, "${f.name}.tmp")
            tmp.writeText(payload)
            if (!tmp.renameTo(f)) throw IllegalStateException("备份写入失败")
            JSONObject().apply {
                put("path", f.absolutePath)
                put("size", f.length())
            }
        }

        "backupList" -> {
            val dir = backupDir(activity)
            val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: emptyArray()
            JSONArray().apply {
                files.sortedByDescending { it.lastModified() }.forEach { f ->
                    put(
                        JSONObject().apply {
                            put("name", f.name)
                            put("path", f.absolutePath)
                            put("size", f.length())
                            put("modified", f.lastModified() / 1000)
                        },
                    )
                }
            }
        }

        "backupRead" -> {
            val path = a.optString("path")
            val f = File(path)
            // 只允许读自己备份目录里的文件，避免任意路径读取
            if (!f.exists() || f.parentFile?.canonicalPath != backupDir(activity).canonicalPath) {
                throw IllegalArgumentException("备份文件不存在")
            }
            f.readText()
        }

        // ── 内核组件（.so 打进 APK，不可热更新）──────────────────
        "coreUpdateStatus" -> JSONObject().apply {
            put("mihomo", component(NativeCore.available))
            put("psiphon", component(false))
        }

        // Psiphon 首发不内置，地区列表留空，UI 会显示"暂无"
        "psiphonRegions" -> JSONArray()
        "setPsiphonRegion" -> {
            prefs(activity).edit().putString(KEY_PSIPHON_REGION, a.optString("region")).apply()
            null
        }

        // ── 连接链路 ────────────────────────────────────────────
        "coreConnect" -> {
            val req = JSONObject().apply {
                put("cred", a.optJSONObject("cred") ?: throw IllegalArgumentException("缺少 WARP 凭证"))
                put("protocol", a.optString("protocol", "wg"))
                put("port", a.optInt("port", 7890))
                put("apiPort", a.optInt("apiPort", 9090))
                put("mtu", a.optInt("mtu", 1280))
                put("timeoutSec", a.optInt("timeoutSec", 15))
            }
            a.optString("frontConfig").takeIf { it.isNotEmpty() && it != "null" }
                ?.let { front -> req.put("frontConfig", front) }
            a.optJSONObject("net")?.let { net -> req.put("net", net) }
            a.optJSONObject("endpoint")?.let { ep -> req.put("endpoint", ep) }
            CoreController.connect(activity, req)
        }

        "coreStop", "coreCancelConnect" -> {
            CoreController.stop(activity)
            null
        }

        "coreStatus" -> CoreController.isRunning(activity)

        "coreTraffic" -> CoreRest.traffic(a.optInt("apiPort", 9090))

        "coreConnections" -> CoreRest.connections(a.optInt("apiPort", 9090))

        "probeStatus" -> {
            try {
                val exit = CoreRest.probeExit()
                JSONObject().apply {
                    put("ok", true)
                    put("exitIp", exit.ip)
                    put("country", exit.country)
                    put("colo", exit.colo)
                    put("city", "")
                    put("latency", exit.latency)
                    put("error", "")
                }
            } catch (e: Throwable) {
                JSONObject().apply {
                    put("ok", false)
                    put("error", e.message ?: "出口不可达")
                    // 内核已经不在监听 → 致命，前端应立即断开而不是继续重试
                    put("fatal", !CoreController.isRunning(activity))
                }
            }
        }

        // WARP 端点探测：临时起一个内核，把每个候选端点写成 WireGuard 出站，
        // 调 /group/PROBE/delay 让内核自己并发测真实握手（见 WarpProbe）。
        // 之前这里直接报「未接入」，前端把异常吞掉后界面毫无变化 ——
        // 这就是「首页扫描端点 / 节点页扫描最优点了没反应」的原因。
        "probeEndpoints" -> WarpProbe.probe(activity, a)

        // ── 订阅与测速 ──────────────────────────────────────────
        // 只负责把订阅文本抓回来（原生 HTTP 没有 CORS 限制），解析在前端做：
        // src/engine/subscription.ts 与桌面端 Rust 的产出格式逐字段对齐。
        "subscriptionFetch" -> NativeHttp.getText(a.optString("url"))
        "subscriptionParse" -> a.optString("content")

        "nodeTestStart" -> NodeTester.start(activity, a.optJSONArray("nodes") ?: JSONArray())
        "nodeTestDelay" -> NodeTester.delay()
        // 速度：临时起测速专用内核，每个节点一个本地 http 入口，经它真实下载算速率
        "nodeTestSpeed" -> NodeTester.speed(
            a.optJSONArray("ids") ?: JSONArray(),
            a.optInt("seconds", 6),
        )
        "nodeTestStop" -> {
            NodeTester.stop()
            null
        }

        // ── 尚未接入 ────────────────────────────────────────────
        "netDiagnose", "adBlockInfo", "appIcon" ->
            throw BridgeUnsupported(pending(method))

        // 二维码/局域网链接导入：桌面端「分享」起的是一台临时 HTTP 服务，
        // WebView 里的 fetch 会被 CORS 拦，必须回到原生 HTTP（同样是 CORS 无关的实现）。
        // 返回体就是备份 JSON 原文，解析交给前端 applyBackup。
        "syncFetchUrl" -> fetchSyncBackup(a.optString("url").trim())

        // ── 尚未接入：局域网分享服务端（安卓端只做「接收方」，不开端口）──
        "syncShareStart", "syncShareStop", "syncShareStatus" ->
            throw BridgeUnsupported(pending(method))

        // 内核随包分发，不存在「单独热更新核心」这条路径；整包更新走下面的 AppUpdate
        "coreUpdate" ->
            throw BridgeUnsupported("Android 版内核随安装包分发，请直接更新整包")

        // ── 应用内更新（按 ABI 下 APK + 系统安装器）──────────────
        "appUpdateCheck" -> AppUpdate.check(activity)
        "appUpdateInstall" -> AppUpdate.install(activity)

        "revealPath" -> throw BridgeUnsupported("Android 版请通过「分享」导出备份文件")

        else -> throw BridgeUnsupported("未知方法：$method")
    }

    private fun pending(method: String) = "Android 版尚未接入：$method"

    private fun component(installed: Boolean) = JSONObject().apply {
        put("installed", installed)
        put("version", if (installed) BuildConfig.VERSION_NAME else "")
        put("updatedAt", JSONObject.NULL)
        put("source", "bundled")
        put("size", 0)
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)

    private fun credFile(ctx: Context) = File(ctx.filesDir, "antun/credential.json")

    private fun backupDir(ctx: Context) = File(ctx.filesDir, "antun/backups")
}
