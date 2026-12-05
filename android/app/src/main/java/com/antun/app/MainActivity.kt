package com.antun.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.UiModeManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

/**
 * 唯一的前台界面：一个 WebView 承载桌面端打包出来的 dist/ 产物。
 *
 * 为什么用 WebViewAssetLoader 而不是 file://
 *  - file:// 的 origin 是 null，localStorage / fetch / CORS 行为都不可靠；
 *  - asset loader 用一个虚拟 https 域名（appassets.androidplatform.net）提供资源，
 *    origin 稳定，前端代码零改动即可跑。
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var bridge: AnTunBridge
    private lateinit var assetLoader: WebViewAssetLoader
    /** 等待运行时授权结果的 WebView 摄像头请求（扫码弹层用） */
    private var pendingCamera: PermissionRequest? = null
    /** 隧道撤销广播的接收器，onDestroy 时要注销 */
    private var vpnStateReceiver: BroadcastReceiver? = null

    private val isNight get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES

    /**
     * 是否电视端。
     *
     * 三条判据都要看：真 TV 盒子报 UI_MODE_TYPE_TELEVISION；一部分盒子只声明 Leanback
     * 而不改 uiMode；还有些廉价盒子两者都没有，只带 FEATURE_TELEVISION。
     * 判成 TV 唯一的作用是给 UA 打标记，让前端打开遥控器焦点环（错了也不会崩）。
     */
    private val isTv: Boolean by lazy {
        val ui = getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
        val byMode = ui?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
        val byLeanback = packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
        val byTvFeature = packageManager.hasSystemFeature(PackageManager.FEATURE_TELEVISION)
        /**
         * 调试开关。
         *
         * 真电视三条判据必然命中一条，这个开关只是给「没有 Leanback 声明的模拟器/盒子」
         * 留一条强制路径，否则没法在 MuMu 上验证遥控器交互：
         *   adb shell settings put global antun_tv_mode 1
         *   adb shell settings delete global antun_tv_mode
         * 生产环境没人会去写这个键，行为与以前完全一致。
         */
        val byDebug = runCatching {
            Settings.Global.getInt(contentResolver, TV_MODE_SETTING, 0) == 1
        }.getOrDefault(false)
        val tv = byMode || byLeanback || byTvFeature || byDebug
        Log.i(TAG, "isTv=$tv (uiMode=$byMode leanback=$byLeanback tvFeature=$byTvFeature debug=$byDebug)")
        tv
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 本地存储明文清理：上次「备份 → 重启」已完成时在这里删掉 WebView 数据目录。
        // 必须早于 WebView 创建（下方 `WebView(this)`），否则 leveldb 文件被打开，
        // 删除只会 unlink 掉目录项，数据仍写进不可见的 inode。
        StorageScrub.applyPendingWipe(this)

        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        // 电视上系统导航栏是多余的，部分盒子还会在底部压一条半透明条盖住内容
        if (isTv) enterTvFullscreen()

        // 电视布局必须横屏。真电视面板本来就是横的，这句是幂等的；但模拟器/廉价盒子
        // 常把面板报成竖屏（例如 MuMu 默认 900×1600），此时 Android 会把 1920×1080 的
        // 帧缓冲按比例塞进竖屏画布，界面缩成中间一小块、四周全黑。锁定横屏后系统自己
        // 转屏，模拟器窗口也会跟着变成 16:9，画面就铺满了。
        if (isTv) {
            runCatching { requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
        }

        val root = ViewGroup.LayoutParams.MATCH_PARENT
        // debug 包开 WebView 调试端口（adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>），
        // 电视端调遥控焦点全靠它读 DOM 状态；release 包默认关闭（同机应用能连上 CDP
        // 读到代理配置），需要量耗时/量布局时把 TIMING_BUILD 临时改 true 编一版。
        if (BuildConfig.DEBUG || TIMING_BUILD) WebView.setWebContentsDebuggingEnabled(true)
        web = WebView(this)
        val bg = if (isNight) Color.parseColor("#0B0F14") else Color.parseColor("#F7F8FA")
        web.setBackgroundColor(bg)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // 前端资源全部走 asset loader，禁掉本地文件访问缩小攻击面
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            // 固定 100% 文字缩放：系统字号放大不该把三档响应式布局顶乱
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            // TV 的 CSS 视口只有 960px（1080p + density 320），前端会把 viewport 锁到 1920；
            // 没有这两个开关 WebView 会忽略 width=1920，仍按设备宽排版
            loadWithOverviewMode = true
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_DEFAULT
            // TV 端给 UA 加标记：前端据此启用遥控器焦点环与首屏自动聚焦（src/lib/tvnav.ts）
            // 先取出来再拼：apply 里直接写 userAgentString 会和 StringBuilder 的作用域叠在一起，读起来像自引用
            val baseUa = userAgentString
            userAgentString = buildString {
                append(baseUa)
                append(" AnTun/").append(BuildConfig.VERSION_NAME)
                if (isTv) append(" AnTunTV")
            }
        }

        web.webViewClient = object : WebViewClient() {
            /**
             * 本地资源一律 `no-store`。
             *
             * 前端资源全在 APK 里，走 WebViewAssetLoader 从 assets 读，本来就没有网络开销。
             * 但 WebView 的 HTTP 缓存是按 URL 记的：`index.html` 的 URL 永远不变，
             * 覆盖安装后它可能直接命中旧副本，于是新 APK 里装的是新 JS，页面却还在跑上一版
             * —— 表现为「更新了但界面没变」，而且新版 index.html 引用的 hash 文件名同样存在，
             * 旧 JS 又不会被删，看起来一切正常，极难排查。关掉缓存成本几乎为零。
             */
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)?.apply {
                    setResponseHeaders(
                        (responseHeaders ?: emptyMap()) + mapOf(
                            "Cache-Control" to "no-store, must-revalidate",
                            "Pragma" to "no-cache",
                        )
                    )
                }

            /** 站外链接（GitHub 等）交给系统浏览器，别把 WebView 变成囚笼 */
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == ASSET_HOST) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }
        }

        bridge = AnTunBridge(this, web)
        web.addJavascriptInterface(bridge, "AnTunNative")

        // 扫码走 getUserMedia：WebView 必须显式接住 onPermissionRequest 并授权 VIDEO_CAPTURE，
        // 否则不管 Manifest 有没有 CAMERA，getUserMedia 都直接抛 NotAllowedError（真机实测）。
        web.webChromeClient = object : WebChromeClient() {
            /**
             * 只转发带 `[tv-` 前缀的控制台消息到 logcat。
             *
             * 新版 WebView 不再默认把 console 转发到 logcat，没有这条就完全看不到
             * 前端打点。只放行自己的诊断前缀，避免把业务数据（订阅地址等）写进
             * 可被 adb 读取的日志里。
             */
            override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                val text = msg.message()
                // [tv- 是电视端焦点/渲染的打点；[antun] 是连接链路的打点
                if (text.startsWith("[tv-") || text.startsWith("[antun]")) {
                    Log.i("AnTunWeb", text)
                }
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                val wantsCamera = request.resources.any {
                    it == PermissionRequest.RESOURCE_VIDEO_CAPTURE
                }
                if (!wantsCamera) {
                    request.deny()
                    return
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                } else {
                    pendingCamera = request
                    runCatching { requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA) }
                        .onFailure {
                            pendingCamera = null
                            request.deny()
                        }
                }
            }
        }

        setContentView(web, ViewGroup.LayoutParams(root, root))
        web.loadUrl("https://$ASSET_HOST/assets/www/index.html")

        // 系统撤销隧道（被别的 VPN 抢占 / 在系统设置里关掉）或从通知栏断开时，
        // 服务会广播事件：把它转成前端事件，界面立刻复位。只靠前端 6 秒轮询是不够的 ——
        // WebView 在后台时定时器被 pauseTimers 停掉，回到前台还要再等一轮。
        // 两者必须分开：撤销要触发自动重连，通知栏断开是用户自己的意图，只复位。
        val stateReceiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                if (intent?.action != CoreVpnService.ACTION_STATE) return
                val json = intent.getStringExtra(CoreVpnService.EXTRA_STATE) ?: return
                val obj = runCatching { JSONObject(json) }.getOrNull() ?: return
                val event = when {
                    obj.optBoolean("revoked") -> "antun-tunnel-lost"
                    obj.optBoolean("stopped") -> "antun-vpn-stopped"
                    else -> return
                }
                val msg = obj.optString("error").ifEmpty { "VPN 已断开" }
                val js = "window.dispatchEvent(new CustomEvent(${JSONObject.quote(event)},{detail:${JSONObject.quote(msg)}}))"
                runCatching { web.evaluateJavascript(js, null) }
            }
        }
        val filter = IntentFilter(CoreVpnService.ACTION_STATE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(stateReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(stateReceiver, filter)
        }
        vpnStateReceiver = stateReceiver

        // TV 上没有触摸，焦点必须落在 WebView 上，否则 D-pad 事件没人接
        web.isFocusable = true
        web.isFocusableInTouchMode = true
        web.requestFocus()

        // Android 13+ 通知要显式授权，否则隧道的前台服务通知在抽屉里看不到
        // （服务本身照跑，但用户失去了"隧道还在"的唯一视觉凭据，TV 上尤其难判断）
        // 电视跳过：没有通知抽屉，而部分国产电视的权限对话框遥控器点不到，
        // 开机就卡在这一屏会让用户以为应用没启动。
        if (!isTv &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            runCatching { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIF) }
        }
    }

    /** 电视：吃掉系统栏，让 1920 逻辑宽真正铺满面板（overscan 由前端 CSS 负责） */
    @Suppress("DEPRECATION")
    private fun enterTvFullscreen() {
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_FULLSCREEN
                or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            )
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            // 优先让前端处理（关弹层），前端没路由时才退出
            web.evaluateJavascript("window.__antunBack && window.__antunBack()") { result ->
                if (result != "true") finish()
            }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        web.resumeTimers()
        // 后台期间定时器是停的，隧道可能在这段时间被系统撤掉：
        // 回到前台立刻补一次健康检查，别让用户继续看着后台前的旧「已连接」。
        runCatching { web.evaluateJavascript("window.__antunRecheck && window.__antunRecheck()", null) }
    }

    /** VPN 授权弹窗的回执：交给 CoreController 唤醒正在等待的连接请求 */
    @Deprecated("VpnService.prepare 只提供 startActivityForResult 这一条路径")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == CoreController.VPN_REQUEST_CODE) {
            CoreController.onPermissionResult(resultCode == RESULT_OK)
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    /** 摄像头授权回执：把结果续给挂起的 WebView 请求，前端才能继续出画面 */
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_CAMERA) return
        val req = pendingCamera
        pendingCamera = null
        if (req == null) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            runCatching { req.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) }
        } else {
            runCatching { req.deny() }
        }
    }

    override fun onPause() {
        web.onPause()
        web.pauseTimers()
        super.onPause()
    }

    override fun onDestroy() {
        vpnStateReceiver?.let { runCatching { unregisterReceiver(it) } }
        vpnStateReceiver = null
        bridge.shutdown()
        (web.parent as? ViewGroup)?.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    /** 供桥接层回到主线程执行（授权弹窗、Activity 结束等必须走这里） */
    fun runOnUi(block: () -> Unit) = runOnUiThread(block)

    fun openExternal(url: String) {
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
    }

    companion object {
        const val ASSET_HOST = "appassets.androidplatform.net"
        const val REQ_NOTIF = 1002
        const val REQ_CAMERA = 1003
        private const val TAG = "AnTun"
        /**
         * 排查开关：release 包默认不开 WebView 调试口（同机应用能连上 CDP 读代理配置）。
         * 需要在真机/模拟器上量连接耗时或量 DOM 布局时，临时改 true 编译一版。
         */
        private const val TIMING_BUILD = false
        /** 调试用：settings put global antun_tv_mode 1 可强制电视布局 */
        private const val TV_MODE_SETTING = "antun_tv_mode"
    }
}
