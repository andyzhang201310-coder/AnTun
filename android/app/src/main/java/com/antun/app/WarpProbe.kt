package com.antun.app

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * WARP 端点探测（Android 版）。
 *
 * 为什么不能像桌面端那样自己发 WireGuard 握手：
 * 桌面端主力路径是 Rust 里的 boringtun（`wg_handshake`），Android 侧没有这个依赖，
 * 而 X25519 + BLAKE2s + ChaCha20Poly1305 手搓一套 Noise IK 风险远大于收益。
 * 这里用桌面端的**回退路径**同一套做法：临时起一个内核，把每个候选端点写成一条
 * WireGuard 出站，挂进一个 select 组 `PROBE`，调一次 `/group/PROBE/delay`
 * 让内核内部并发测真实隧道握手 —— 结果口径与桌面端完全一致（真通才算通）。
 *
 * 三个硬约束：
 *  1. 内核是进程内单例，**已连接时绝不能重启**（会把正在用的隧道顶掉）→ 直接报错，
 *     由前端提示「请先断开」；
 *  2. 该接口只在用户点「扫描端点 / 扫描最优」时调用，不常驻；
 *  3. 无论成功失败都要把临时内核停掉并删配置，否则下次连接会捡到探测配置。
 */
object WarpProbe {

    private const val TAG = "AnTunWarpProbe"

    /** 本轮探测内核的 REST 口令（临时内核也不该对全机开放控制面）。 */
    @Volatile private var apiSecret: String = ""

    /**
     * 探测目标：204 端点，成功判定只看状态码，不下载任何内容。
     *
     * 用 HTTP 而不是 HTTPS：握手本来就要 1~2 个 RTT，再叠一层 TLS 容易撞上超时，
     * 而这里只关心「隧道通不通」，明文跳转足够，还省一次证书往返。
     */
    private const val PROBE_URL = "http://cp.cloudflare.com/generate_204"

    /**
     * 每个端点的握手上限。
     *
     * 3 秒实测不够：WARP 首次握手要等 UDP 往返 + keepalive 建立，真机（P40 Pro + 家用 WiFi）
     * 上 12 个端点全部 504 超时，而同一台机器真实连接是完全正常的——就是阈值太紧。
     */
    private const val TIMEOUT_MS = 6000

    /** 候选端点上限：再多内核起的 group 也会明显变慢，界面本身也只有这十来个 */
    private const val MAX_HOSTS = 24

    /**
     * 探测是否正在进行中。
     * 探测期间内核被临时改成了「N 条 WireGuard 出站」的配置，
     * 此时用户点连接（CoreVpnService 启动内核）必须先把它收掉，
     * 否则两套配置会互相顶，连接会莫名失败。
     */
    @Volatile
    var busy: Boolean = false
        private set

    /**
     * 探测 [args.hosts] 里每个端点的真实握手延迟。
     *
     * 入参：`{ cred, hosts[], port, mtu }`；出参：`[{host, port, rtt, ok, error}]`，
     * `rtt = -1` 表示不可用 —— 与桌面端 `EndpointProbe` 逐字段对齐，前端不用区分平台。
     */
    fun probe(activity: MainActivity, args: JSONObject): JSONArray {
        val cred = args.optJSONObject("cred") ?: throw IllegalArgumentException("缺少 WARP 凭证")
        val priv = cred.optString("privateKey")
        val peer = cred.optString("peerPublicKey")
        val v4 = cred.optString("addressV4").substringBefore('/')
        if (priv.isEmpty() || peer.isEmpty() || v4.isEmpty()) {
            throw IllegalArgumentException("WARP 凭证不完整，请先在设置页导入账户")
        }

        val port = args.optInt("port", 2408).let { if (it in 1..65535) it else 2408 }
        val mtu = args.optInt("mtu", 1280).let { if (it in 576..9000) it else 1280 }

        val hosts = ArrayList<String>()
        args.optJSONArray("hosts")?.let { arr ->
            for (i in 0 until arr.length()) {
                val h = arr.optString(i).trim()
                if (h.isEmpty() || hosts.contains(h)) continue
                hosts.add(h)
                if (hosts.size >= MAX_HOSTS) break
            }
        }
        if (hosts.isEmpty()) return JSONArray()

        // 已连接（或内核正被 VpnService 持有）时绝不能换配置：那会把用户正在用的隧道打断
        if (CoreVpnService.isRunning || CoreController.isRunning(activity)) {
            throw IllegalStateException("已连接时不能扫描端点，请先断开连接再扫描")
        }
        if (NodeTester.coreRunning) {
            throw IllegalStateException("节点测速正在使用内核，请等测速结束后再扫描端点")
        }
        if (!NativeCore.available) {
            throw IllegalStateException("内核库未加载，无法扫描端点")
        }

        val apiPort = freePort()
        if (apiPort <= 0) throw IllegalStateException("没有可用的本地端口")

        val dir = File(activity.filesDir, "antun/warp-probe")
        runCatching {
            dir.deleteRecursively()
            dir.mkdirs()
        }
        val secret = ApiAuth.newSecret()
        apiSecret = secret
        val cfg = File(dir, "config.yaml")
        cfg.writeText(renderConfig(priv, peer, v4, hosts, port, apiPort, mtu, secret))

        val home = activity.filesDir.absolutePath
        NativeCore.init(home)
        runCatching { NativeCore.setLog("$home/antun/core.log") }

        val startedAt = System.currentTimeMillis()
        busy = true
        val rc = try {
            NativeCore.start(cfg.absolutePath)
        } catch (t: Throwable) {
            busy = false
            runCatching { dir.deleteRecursively() }
            throw IllegalStateException("探测内核启动异常：${t.message}")
        }
        if (rc != 0) {
            busy = false
            val err = runCatching { NativeCore.lastError() }.getOrNull().orEmpty()
            runCatching { dir.deleteRecursively() }
            throw IllegalStateException("探测内核拒绝配置：${err.ifEmpty { "未知原因" }}")
        }
        // 内核已同步读完配置，凭据文件立刻删掉（目录里只剩缓存）
        runCatching { cfg.delete() }

        try {
            if (!awaitApi(apiPort, 10_000)) {
                throw IllegalStateException("探测内核 10 秒内没有就绪")
            }
            val delays = probeAll(apiPort, hosts.size)
            val okCount = delays.count { it.value > 0 }
            Log.i(
                TAG,
                "probe done: $okCount/${hosts.size} 端点可用，耗时 ${System.currentTimeMillis() - startedAt}ms",
            )
            return buildResult(hosts, port, delays)
        } finally {
            // 一定要收干净：残留的探测内核会让下一次连接直接失败
            busy = false
            apiSecret = ""
            runCatching { NativeCore.stop() }
            runCatching { dir.deleteRecursively() }
            // 探测内核的日志里有 WARP 端点地址，停完统一脱敏
            Redact.sanitizeCoreLog(File(activity.filesDir, "antun/core.log"))
        }
    }

    // ── 探测 ────────────────────────────────────────────────────

    /**
     * 逐端点调 `/proxies/P{i}/delay`，6 路并发。
     *
     * **不用组延迟** `/group/PROBE/delay`：那个接口把整组的超时当成一次请求的上下文，
     * 只要有一个端点握手慢就整体返回 504（实测就是这样，界面上只看到「HTTP 504」）。
     * 单端点接口每个请求各自计时，慢的只影响自己，还能拿到部分结果。
     */
    private fun probeAll(apiPort: Int, count: Int): Map<String, Long> {
        val out = ConcurrentHashMap<String, Long>()
        // 一次全发：端点只有十几个，串行等超时会把扫描拖到一分钟以上
        val threads = count.coerceIn(1, 12)
        val pool = Executors.newFixedThreadPool(threads) { r ->
            Thread(r, "antun-warp-probe").apply { isDaemon = true }
        }
        try {
            val futures = (0 until count).map { idx ->
                val name = "P$idx"
                pool.submit { out[name] = proxyDelay(apiPort, name) }
            }
            // 单端点最坏 = 握手超时 + 建连，给到 15s；拿不到就当不可用，不留悬挂线程
            futures.forEach { runCatching { it.get(15, TimeUnit.SECONDS) } }
        } finally {
            pool.shutdownNow()
        }
        return out
    }

    /**
     * 单端点延迟：内核会真的建一条 WireGuard 隧道再访问 204 端点，返回毫秒数。
     * 失败（握手超时/端口不可达）时内核回 delay=0 或 504，这里统一折算成 -1。
     */
    private fun proxyDelay(apiPort: Int, name: String): Long {
        val url = "http://127.0.0.1:$apiPort/proxies/$name/delay?url=" +
            URLEncoder.encode(PROBE_URL, "UTF-8") + "&timeout=$TIMEOUT_MS"
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 3000
        conn.readTimeout = (TIMEOUT_MS / 1000 + 9) * 1000
        conn.setRequestProperty("Accept", "application/json")
        if (apiSecret.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $apiSecret")
        val body = try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                Log.d(TAG, "delay $name -> HTTP $code ${text.take(60)}")
                return -1L
            }
            text
        } catch (t: Throwable) {
            Log.d(TAG, "delay $name 异常：${t.javaClass.simpleName}")
            return -1L
        } finally {
            runCatching { conn.disconnect() }
        }
        val ms = runCatching { JSONObject(body).optLong("delay", 0L) }.getOrDefault(0L)
        return if (ms > 0) ms else -1L
    }

    // ── 配置 ────────────────────────────────────────────────────

    /**
     * 与桌面端 `endpoint_probe::render_config` 同结构：每个端点一条 WireGuard 出站
     * （密钥与本地地址相同，只换 server:port）。
     *
     * 不写 tun 段 —— 这里不需要 TUN，探测纯走内核的出站，因此也不需要 VPN 授权。
     */
    private fun renderConfig(
        priv: String,
        peer: String,
        v4: String,
        hosts: List<String>,
        port: Int,
        apiPort: Int,
        mtu: Int,
        secret: String,
    ): String = buildString {
        append("# AnTun 端点探测专用配置（临时文件，探测结束即删）\n")
        append("mode: rule\n")
        append("log-level: warning\n")
        append("ipv6: false\n")
        // 内核把完整握手往返计入延迟，与用户体感一致（桌面端同样开启）
        append("unified-delay: true\n")
        append("external-controller: 127.0.0.1:").append(apiPort).append('\n')
        append("secret: \"").append(secret).append("\"\n")
        append("proxies:\n")
        hosts.forEachIndexed { idx, host ->
            append("  - name: \"P").append(idx).append("\"\n")
            append("    type: wireguard\n")
            append("    private-key: \"").append(priv).append("\"\n")
            append("    ip: ").append(v4).append('\n')
            append("    peers:\n")
            append("      - server: ").append(host).append('\n')
            append("        port: ").append(port).append('\n')
            append("        public-key: \"").append(peer).append("\"\n")
            append("        allowed-ips: ['0.0.0.0/0']\n")
            // 与真实连接配置保持一致（CoreConfig.wireguard）：25s 心跳既是 WARP 的推荐值，
            // 也让首次握手后的保活行为与用户实际连上时相同，测出来的数才有可比性
            append("        persistent-keepalive: 25\n")
            append("    mtu: ").append(mtu).append('\n')
            append("    udp: true\n")
        }
        append("rules:\n  - MATCH,DIRECT\n")
    }

    // ── 内核 REST ───────────────────────────────────────────────

    private fun awaitApi(apiPort: Int, timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (apiReady(apiPort)) return true
            Thread.sleep(150)
        }
        return false
    }

    private fun apiReady(apiPort: Int): Boolean = runCatching {
        val conn = URL("http://127.0.0.1:$apiPort/version").openConnection() as HttpURLConnection
        conn.connectTimeout = 800
        conn.readTimeout = 800
        if (apiSecret.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $apiSecret")
        val code = conn.responseCode
        runCatching { conn.inputStream.close() }
        conn.disconnect()
        code == 200
    }.getOrDefault(false)

    private fun buildResult(hosts: List<String>, port: Int, delays: Map<String, Long>): JSONArray {
        val arr = JSONArray()
        hosts.forEachIndexed { idx, host ->
            val ms = delays["P$idx"] ?: -1L
            val ok = ms > 0
            arr.put(
                JSONObject().apply {
                    put("host", host)
                    put("port", port)
                    put("rtt", if (ok) ms else -1L)
                    put("ok", ok)
                    put("error", if (ok) "" else "握手超时或端点不可达")
                },
            )
        }
        return arr
    }

    // ── 杂项 ────────────────────────────────────────────────────

    private fun freePort(): Int = runCatching {
        ServerSocket(0).use { it.localPort }
    }.getOrDefault(0)

    /** 仅用于诊断：确认探测配置里的临时目录是否残留 */
    fun residue(activity: MainActivity): Boolean = File(activity.filesDir, "antun/warp-probe").exists()

    @Suppress("unused")
    private fun portReady(port: Int): Boolean = runCatching {
        Socket().use { s ->
            s.tcpNoDelay = true
            s.connect(InetSocketAddress("127.0.0.1", port), 200)
        }
        true
    }.getOrDefault(false)
}
