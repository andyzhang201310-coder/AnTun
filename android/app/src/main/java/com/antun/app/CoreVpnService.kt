package com.antun.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 隧道服务：建立 TUN → 拿 fd → 启动内核 → 用真实出口确认连通。
 *
 * 关键点（对应 docs/mobile-tv-feasibility.md §2）：
 *  - VPN 授权由系统弹窗给（[CoreController] 里调 VpnService.prepare），不需要提权；
 *  - establish() 的 fd 写进 mihomo 配置的 tun.file-descriptor，包处理全交给 Go 内核；
 *  - 内核缺失时立即 stopSelf，**绝不留下一条没有协议栈的 TUN**（那会把整机流量吞掉）。
 */
class CoreVpnService : VpnService() {

    /**
     * TUN 的 fd（≥0 表示有效）。
     *
     * 这里存的是 **detachFd() 之后的裸 fd**，不是 ParcelFileDescriptor：
     * 内核拿到 fd 后会自己包成 os.File，关闭 TUN 时由它 close()。
     * 如果 Kotlin 还持有 ParcelFileDescriptor 的所有权，原生那次 close 会被
     * fdsan 判定为「越权关闭别人的 fd」并直接 abort 进程：
     *   fdsan: attempted to close file descriptor N, expected to be unowned,
     *          actually owned by ParcelFileDescriptor
     * 所以必须在交给内核之前放弃所有权，由内核做唯一 owner。
     */
    @Volatile private var tunFd: Int = -1
    @Volatile private var worker: Thread? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val req = intent.getStringExtra(EXTRA_REQUEST)
                if (req.isNullOrEmpty()) {
                    report(fail("缺少连接参数"))
                    return START_NOT_STICKY
                }
                // 先转前台再干活：VpnService 本身不算前台服务，切到后台（TV 上尤其常见）
                // 或系统回收内存时进程可能被收走，隧道就断得莫名其妙。
                // 有了常驻通知，进程优先级是前台级别，按 Home 键、熄屏都不会被清。
                startForegroundCompat(getString(R.string.notifConnecting))
                worker?.interrupt()
                worker = Thread({
                    runCatching { startCore(req) }.onFailure {
                        Log.e(TAG, "start failed", it)
                        report(fail(it.message ?: "启动失败"))
                        // 失败必须收回 TUN：内核可能已经起来了但隧道不通，
                        // 留着这条 TUN 会把整机流量吃进一个出不去的黑洞。
                        stopCore()
                    }
                }, "antun-core").apply { start() }
            }
            ACTION_STOP -> {
                // 通知栏「断开」是直接给服务的指令，前端并不知道：
                // 不回报一声，用户从通知栏断开后回到 App 还看到「已连接」。
                if (isRunning) {
                    report(
                        JSONObject().apply {
                            put("ok", false)
                            put("stopped", true)
                            put("error", "已从通知栏断开")
                        },
                    )
                }
                // 停止放到工作线程：内核 Shutdown 会等各栈收尾，占着主线程会 ANR，
                // 而 ANR 期间用户看到的就是「点了断开但界面毫无反应」。
                Thread({ stopCore() }, "antun-stop").start()
            }
            else -> {
                // 系统重启服务（START_STICKY 且 intent 为空）时没有任何连接参数，
                // 恢复不出隧道；留着服务只会让 VPN 网卡带着空配置常驻，直接退出。
                Log.w(TAG, "无有效指令（${intent?.action}），停止服务")
                stopCore()
            }
        }
        return START_NOT_STICKY
    }

    private fun startCore(reqJson: String) {
        if (!NativeCore.available) {
            throw IllegalStateException("核心库 libclash.so 未加载")
        }
        val req = JSONObject(reqJson)
        val cred = req.optJSONObject("cred") ?: throw IllegalArgumentException("缺少 WARP 凭证")
        val apiPort = req.optInt("apiPort", 9090)
        val timeoutMs = (req.optInt("timeoutSec", 15) * 1000L).coerceIn(5000, 60000)
        val mtu = req.optInt("mtu", 1280).let { if (it in 576..9000) it else 1280 }
        val v4 = cred.optString("addressV4").substringBefore('/')
        val v6 = cred.optString("addressV6").substringBefore('/')
        val ipv6 = req.optJSONObject("net")?.optString("ipFamily", "v4")?.let { it != "v4" } ?: false
        val dnsOn = req.optJSONObject("net")?.optString("dnsMode", "preset") != "off"

        if (v4.isEmpty()) throw IllegalArgumentException("WARP 凭证缺少 IPv4 地址")

        // 广告拦截：前端开关随 net.adBlock 一起传下来，与桌面端同一份清单；
        // 渲染成 inline rule-provider，rules 只引用一次 RULE-SET。
        val adProvider = if (req.optJSONObject("net")?.optBoolean("adBlock", false) == true) {
            AdBlock.provider(this)
        } else {
            ""
        }

        // 国内直连清单：同样随包分发，只有「国内直连」模式才真的拼进配置。
        // 规则与 DNS 策略各要一份：只给规则就是「连接直连、解析绕隧道」。
        val bypassMainland = req.optJSONObject("net")?.optString("proxyMode", "custom") == "bypass-mainland"
        val cnDomains = if (bypassMainland) CnDirect.domains(this) else emptyList()
        val cnRules = if (bypassMainland) CnDirect.rules(this) else ""

        // 先把配置渲染一遍（fd 用占位值）：配置有问题应当在建 TUN 之前就失败，
        // 避免白弹一次授权、白建一条隧道。
        CoreConfig.render(req, 1, "preflight", adProvider, cnRules, cnDomains)

        val builder = Builder()
            .setSession("AnTun")
            .setMtu(mtu)
            .addAddress(v4, 32)
            .addRoute("0.0.0.0", 0)
            .setBlocking(true)
        if (dnsOn) builder.addDnsServer("1.1.1.1")
        if (ipv6 && v6.isNotEmpty()) {
            builder.addAddress(v6, 128)
            builder.addRoute("::", 0)
        }

        val pfd = builder.establish() ?: throw IllegalStateException("TUN 建立失败（VPN 授权可能已被撤销）")
        // 立刻放弃所有权：交给内核独占，见 tunFd 的注释（否则 fdsan 会 abort 进程）
        val fd = pfd.detachFd()
        tunFd = fd

        // protect 必须在启动内核之前挂上，否则内核首包的 socket 会漏进隧道形成环路
        NativeCore.setProtector(this)
        val home = filesDir.absolutePath
        NativeCore.init(home)
        // 端点探测会临时占用同一个内核（换成 N 条 WireGuard 出站的配置）。
        // 用户扫着端点又点连接时，必须先把它收掉，否则两套配置互相顶、连接会莫名失败。
        if (WarpProbe.busy) {
            Log.w(TAG, "端点探测正在进行，先停掉探测内核再连接")
            runCatching { NativeCore.stop() }
        }
        runCatching { NativeCore.setLog("$home/antun/core.log") }
            .onFailure { Log.w(TAG, "内核日志重定向失败", it) }

        // 控制口令：每次连接重新生成，写进配置的同时留在进程内给 CoreRest 用。
        // 不带口令的 /connections、/proxies 请求会被内核直接 401。
        val apiSecret = ApiAuth.newSecret()
        ApiAuth.store(this, apiSecret)
        CoreRest.secret = apiSecret

        val cfg = File(filesDir, "antun/config.yaml").apply { parentFile?.mkdirs() }
        cfg.writeText(CoreConfig.render(req, fd, apiSecret, adProvider, cnRules, cnDomains))

        Log.i(TAG, "starting core: api=$apiPort fd=$fd mtu=$mtu")
        if (NativeCore.start(cfg.absolutePath) != 0) {
            // 内核没接管，配置里的凭据没必要留着；fd 还归我们，收回来关掉别泄漏
            runCatching { cfg.delete() }
            runCatching { ParcelFileDescriptor.adoptFd(fd).close() }
            tunFd = -1
            throw IllegalStateException("内核启动失败：${NativeCore.lastError()}")
        }
        // 配置里含 WARP 私钥与订阅节点凭据：内核已同步读完并建好监听，立即删除，
        // 不让它长期躺在 filesDir 里。启动失败分支与 stopCore() 也会补删。
        runCatching { if (cfg.exists() && !cfg.delete()) Log.w(TAG, "配置删除失败：${cfg.absolutePath}") }
        // 内核已接管：把 fd 号登记给 Go 侧，停止时它会核实内核是否真的释放了这条 TUN
        runCatching { NativeCore.setTunFd(fd) }
            .onFailure { Log.w(TAG, "登记 TUN fd 失败", it) }
        // 从这里起内核归本服务所有：测速模块据此判断"能不能停内核"
        isRunning = true

        // 内核"启动了"不等于"隧道通了"：必须真的从隧道里出去一次
        if (!awaitController(apiPort, timeoutMs, apiSecret)) {
            throw IllegalStateException("内核已启动但 REST 未就绪（$apiPort）")
        }
        val probe = traceThroughTunnel()
        report(
            JSONObject().apply {
                put("ok", true)
                put("exitIp", probe.ip)
                put("country", probe.country)
                put("city", "")
                put("colo", probe.colo)
                put("latency", probe.latency)
                put("error", "")
                put("endpointHost", cred.optString("endpointHost"))
                put("endpointPort", cred.optInt("endpointPort", 2408))
                put("session", req.optString("protocol", "wg").uppercase() + " · WARP")
            },
        )
        // 连上之后把通知文案换成真实出口：TV 上用户没有状态栏可看，常驻通知就是唯一的状态指示
        notifyText(
            buildString {
                append(getString(R.string.notifConnected))
                if (probe.ip.isNotEmpty()) append(" · ").append(probe.ip)
                if (probe.colo.isNotEmpty()) append(" · ").append(probe.colo)
            },
        )
    }

    /** 轮询 /version，确认 mihomo 的 REST 控制口真的活了 */    private fun awaitController(port: Int, timeoutMs: Long, apiSecret: String): Boolean {
        val started = System.currentTimeMillis()
        val deadline = started + timeoutMs
        var lastLog = 0L
        while (System.currentTimeMillis() < deadline) {
            if (Thread.currentThread().isInterrupted) return false
            try {
                val conn = URL("http://127.0.0.1:$port/version").openConnection() as HttpURLConnection
                conn.connectTimeout = 1000
                conn.readTimeout = 1000
                conn.setRequestProperty("Authorization", "Bearer $apiSecret")
                if (conn.responseCode == 200) {
                    conn.inputStream.close()
                    Log.i(TAG, "REST ready after ${System.currentTimeMillis() - started}ms")
                    return true
                }
                conn.disconnect()
            } catch (_: Exception) {
                // 内核还没起监听，继续等
            }
            val elapsed = System.currentTimeMillis() - started
            if (elapsed - lastLog >= 3000) {
                lastLog = elapsed
                Log.i(TAG, "waiting REST $port ... ${elapsed}ms")
            }
            Thread.sleep(250)
        }
        return false
    }

    private data class Trace(val ip: String, val country: String, val colo: String, val latency: Long)

    /** 经隧道访问 Cloudflare trace：出口 IP / 机房 / 时延都是实测值 */
    private fun traceThroughTunnel(): Trace {
        val started = System.currentTimeMillis()
        val conn = URL("https://www.cloudflare.com/cdn-cgi/trace").openConnection() as HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        val body = conn.inputStream.bufferedReader().use { it.readText() }
        val latency = System.currentTimeMillis() - started
        conn.disconnect()

        var ip = ""
        var loc = ""
        var colo = ""
        body.lineSequence().forEach { line ->
            val i = line.indexOf('=')
            if (i <= 0) return@forEach
            when (line.substring(0, i)) {
                "ip" -> ip = line.substring(i + 1)
                "loc" -> loc = line.substring(i + 1)
                "colo" -> colo = line.substring(i + 1)
            }
        }
        if (ip.isEmpty()) throw IllegalStateException("出口探测失败：隧道内无法访问外网")
        return Trace(ip, loc, colo, latency)
    }

    // ── 常驻通知 ────────────────────────────────────────────────

    private fun startForegroundCompat(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notifChannel),
                // LOW：常驻但不发声，否则每次连接都"叮"一下
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = getString(R.string.notifChannelDesc)
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)
        }
        runCatching { startForeground(NOTIF_ID, buildNotification(text)) }
            .onFailure { Log.w(TAG, "startForeground 失败（继续以普通服务运行）", it) }
    }

    private fun notifyText(text: String) {
        runCatching {
            getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(text))
        }
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        // 通知栏里的"断开"直接走服务指令，不用先回 App 再点一次圆环
        val stop = PendingIntent.getService(
            this, 1,
            Intent(this, CoreVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL_ID)
            // 通知栏只取图标的 alpha 通道；用彩色启动图会显示成一个白方块。
            // ic_stat_antun 是 24dp 纯白 A 字剪影，专供 smallIcon。
            .setSmallIcon(R.drawable.ic_stat_antun)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, getString(R.string.notifStop), stop).build())
            .build()
    }

    private fun stopCore() {
        isRunning = false
        // 顺序很重要：先让内核关掉 TUN（fd 归它所有），再收尾。
        // 这里**不要**再 close(fd)：内核已经关过，重复关会误关别的 fd。
        runCatching { if (NativeCore.available) NativeCore.stop() }
        // 口令随会话作废：内核已停，旧口令不应继续留在偏好设置里
        CoreRest.secret = ""
        ApiAuth.clear(this)
        // 配置若因异常残留在磁盘上，这里补删一次（正常路径启动成功时已删）
        runCatching { File(filesDir, "antun/config.yaml").delete() }
        // 内核已退出，日志文件不会再被写：这时把残留的节点链接/token 抹掉
        Redact.sanitizeCoreLog(File(filesDir, "antun/core.log"))
        tunFd = -1
        worker?.interrupt()
        worker = null
        // 离开前台并撤掉通知：留着一条"已连接"的通知比没有更糟
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        stopSelf()
    }

    override fun onRevoke() {
        // 用户在系统设置里关掉 VPN，或被别的 VPN 抢占
        Log.w(TAG, "VPN revoked by system")
        // 系统撤掉隧道后，流量会回落到直连：出口探测照样成功，
        // 前端只看「能不能上网」会一直显示已连接，而状态栏的钥匙图标早就没了。
        // 这里把事实直接报给前端，让它立刻复位（开了自动修复还会自动重连）。
        // 只在内核确实跑起来之后才报：连接途中被撤销由 startCore 的失败分支负责。
        if (isRunning) {
            report(
                JSONObject().apply {
                    put("ok", false)
                    put("revoked", true)
                    put("error", "系统撤销了 VPN 隧道")
                },
            )
        }
        // stopCore 要等内核各协议栈收尾，而 onRevoke 是主线程回调：
        // 直接在这里跑会卡住界面（ANR 期间用户看到的就是「断了但一直显示已连接」）。
        Thread({ stopCore() }, "antun-revoke").start()
        super.onRevoke()
    }

    override fun onDestroy() {
        stopCore()
        super.onDestroy()
    }

    private fun fail(message: String) = JSONObject().apply {
        put("ok", false)
        put("error", message)
    }

    private fun report(payload: JSONObject) {
        sendBroadcast(
            Intent(ACTION_STATE).setPackage(packageName).putExtra(EXTRA_STATE, payload.toString()),
        )
    }

    companion object {
        private const val TAG = "AnTunCore"
        const val CHANNEL_ID = "antun_vpn"
        const val NOTIF_ID = 1001
        const val ACTION_START = "com.antun.app.action.START"
        const val ACTION_STOP = "com.antun.app.action.STOP"
        const val ACTION_STATE = "com.antun.app.action.STATE"
        const val EXTRA_REQUEST = "request"
        const val EXTRA_STATE = "state"

        /**
         * 内核此刻是否归本服务所有。
         * 测速模块会临时用同一份内核跑测速配置，靠这个标志判断
         * 「停内核时会不会误停正在使用的连接」。
         */
        @Volatile
        var isRunning = false
            private set

        /** null 表示已授权，可直接 startService；否则是待启动的授权 Intent */
        fun prepare(ctx: Context): Intent? = VpnService.prepare(ctx)

        /**
         * 系统层面本应用的 VPN 隧道是否还在。
         *
         * 这是判断「状态栏钥匙图标还在不在」的同一份事实来源。
         * 不能用「能不能上网」代替：隧道被撤销后流量会直连出去，
         * 出口探测照样成功，界面于是继续显示已连接。
         */
        fun tunnelActive(ctx: Context): Boolean {
            if (!isRunning) return false
            val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return false
            // 只要系统里还有一张带 VPN 传输的网络就算在：状态栏那把钥匙反映的
            // 正是这件事。不能只看 activeNetwork —— 某些机型在没有把 VPN 设为
            // 默认出口时，activeNetwork 仍报底层网络，会把正常连接误判成已断开。
            return cm.allNetworks.any { net ->
                cm.getNetworkCapabilities(net)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            }
        }

        fun start(ctx: Context, requestJson: String) {
            ctx.startService(
                Intent(ctx, CoreVpnService::class.java)
                    .setAction(ACTION_START)
                    .putExtra(EXTRA_REQUEST, requestJson),
            )
        }

        fun stop(ctx: Context) {
            ctx.startService(Intent(ctx, CoreVpnService::class.java).setAction(ACTION_STOP))
        }
    }
}
