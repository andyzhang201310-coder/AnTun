package com.antun.app

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 订阅节点测速（Android 版）。
 *
 * 两个阶段：
 *  1. 延迟：直接对 server:port 做 TCP 握手，快且不依赖内核；
 *  2. 速度：必须经节点真实下载，所以临时起一个「测速专用内核」——
 *     配置里每个节点一个本地 http listener（`listeners[].proxy` 绑定到该节点），
 *     然后按批次走 `127.0.0.1:<port>` 下载测速文件算字节速率。
 *
 * 为什么不在 Kotlin 里自己握手 VLESS/VMess：协议栈全在 mihomo 里，
 * 复用内核才拿得到真实吞吐，也才和桌面端口径一致（桌面是另起 mihomo.exe + curl）。
 *
 * 约束：测速配置会**替换**当前内核配置，所以已连接时不能测速（前端会拦截），
 * 内核启动失败时自动退化为「只测延迟」，不伪造速度值。
 */
object NodeTester {

    private const val TAG = "AnTunSpeed"
    private const val MAX_NODES = 400

    /**
     * 测速源：与桌面端同一套，前一个拿不到数据就换下一个。
     * 只留两个——三个源在「隧道通但域名被拦」的节点上会把每个节点的失败耗时从 8 秒拉到 12 秒，
     * 76 个节点累积起来就是多等两三分钟，收益不值。
     */
    private val SPEED_URLS = arrayOf(
        "https://ash-speed.hetzner.com/100MB.bin",
        "https://speed.cloudflare.com/__down?bytes=104857600",
    )

    private data class Node(
        val id: String,
        val host: String,
        val port: Int,
        /** 前端 SubNode.config：可直接贴进 mihomo 的 YAML 列表项 */
        val config: String,
        /** 本地 http listener 端口；0 表示该节点没有可测速的出站 */
        val listen: Int,
    )

    private val cancelled = AtomicBoolean(false)
    @Volatile private var list: List<Node> = emptyList()
    @Volatile private var coreUp = false
    @Volatile private var sessionDir: File? = null
    @Volatile private var homeDir: File? = null

    /**
     * 测速内核是否正被本模块占用。
     * 端点探测（[WarpProbe]）要临时换内核配置，必须先确认这里没人在用，
     * 否则两边的 start/stop 会互相把对方的配置顶掉。
     */
    val coreRunning: Boolean get() = coreUp

    private val pool = Executors.newFixedThreadPool(8) { r ->
        Thread(r, "antun-node-test").apply { isDaemon = true }
    }
    private val speedPool = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "antun-node-speed").apply { isDaemon = true }
    }

    /**
     * 记录节点清单并为可测速节点准备本地入口。
     * 返回 `{ total, skipped, speed }`：`speed` 为 false 时只有延迟可用。
     */
    fun start(activity: MainActivity, nodes: JSONArray): JSONObject {
        stop()
        // 记下应用目录：stop() 时没有 activity 可用，但要做 core.log 脱敏
        homeDir = activity.filesDir

        val parsed = ArrayList<Node>(nodes.length())
        for (i in 0 until nodes.length()) {
            val n = nodes.optJSONObject(i) ?: continue
            val id = n.optString("id")
            val host = n.optString("server")
            val port = n.optInt("port", 0)
            val cfg = n.optString("config")
            if (id.isEmpty() || host.isEmpty() || port !in 1..65535) continue
            if (parsed.size >= MAX_NODES) break
            parsed.add(Node(id, host, port, cfg, 0))
        }
        if (parsed.isEmpty()) {
            return JSONObject().put("tested", 0).put("skipped", JSONArray()).put("speed", false)
        }

        // 只有带 config 的节点才能挂到 listener 上；缺配置的仍参与延迟测试
        val ported = parsed.map { n ->
            if (n.config.isBlank()) n else n.copy(listen = freePort())
        }
        list = ported
        cancelled.set(false)

        val configurable = ported.filter { it.listen > 0 }
        if (configurable.isEmpty()) {
            return JSONObject().put("tested", ported.size).put("skipped", JSONArray()).put("speed", false)
        }

        val started = runCatching { startCore(activity, configurable) }
            .onFailure { Log.w(TAG, "测速内核启动异常", it) }
            .getOrDefault(false)
        if (!started) {
            Log.w(TAG, "测速内核未启动，本次只有延迟")
        }
        return JSONObject()
            .put("tested", ported.size)
            .put("skipped", JSONArray())
            .put("speed", started)
    }

    /** 并发测握手时延；返回 NodeStat[]（id / delay / speed / bytes / error） */
    fun delay(): JSONArray {
        val targets = list
        val out = JSONArray()
        if (targets.isEmpty()) return out
        // 同一 server:port 在订阅里经常重复出现（多条线路），只测一次再复用结果
        val cache = ConcurrentHashMap<String, Int>()
        val results = arrayOfNulls<Int>(targets.size)
        val tasks = targets.mapIndexed { idx, node ->
            Runnable {
                if (cancelled.get()) return@Runnable
                val key = "${node.host}:${node.port}"
                val ms = cache[key] ?: measure(node).also { cache[key] = it }
                results[idx] = ms
            }
        }
        val futures = tasks.map { pool.submit(it) }
        futures.forEach { runCatching { it.get(6, TimeUnit.SECONDS) } }
        targets.forEachIndexed { idx, node ->
            val ms = results[idx] ?: -1
            out.put(
                JSONObject().apply {
                    put("id", node.id)
                    put("delay", ms)
                    put("speed", 0)
                    put("bytes", 0)
                    put("error", if (ms > 0) "" else "连接超时")
                },
            )
        }
        return out
    }

    /**
     * 经各节点的本地入口下载测速文件，返回 NodeStat[]。
     * [ids] 为空表示测全部可测速节点；[seconds] 为单节点采样时长。
     *
     * delay 固定回 -1：前端 mergeNodeStats 只吸收 delay > 0 的字段，
     * 这样不会把上一阶段测好的延迟覆盖掉（与桌面端 node_test_speed 一致）。
     */
    fun speed(ids: JSONArray, seconds: Int): JSONArray {
        val out = JSONArray()
        if (!coreUp) return out

        val want = HashSet<String>()
        for (i in 0 until ids.length()) want.add(ids.optString(i))
        val targets = list.filter { it.listen > 0 && (want.isEmpty() || it.id in want) }
        if (targets.isEmpty()) return out

        val secs = seconds.coerceIn(2, 20)
        val results = arrayOfNulls<Pair<Long, Long>>(targets.size)
        val futures = targets.mapIndexed { idx, node ->
            speedPool.submit {
                if (cancelled.get()) return@submit
                results[idx] = download(node.listen, secs)
            }
        }
        // 单个节点最坏要试 2 个源，每个源连接+读取各 4s，留足余量
        futures.forEach { runCatching { it.get((secs + 10).toLong(), TimeUnit.SECONDS) } }

        targets.forEachIndexed { idx, node ->
            val (speed, bytes) = results[idx] ?: Pair(0L, 0L)
            out.put(
                JSONObject().apply {
                    put("id", node.id)
                    put("delay", -1)
                    put("speed", speed)
                    put("bytes", bytes)
                    put("error", if (speed > 0) "" else "测速失败")
                    // 标记「速度阶段确实跑过」：前端据此把 0 显示成「—」而不是「· · ·」
                    put("spTried", true)
                },
            )
        }
        return out
    }

    fun stop() {
        cancelled.set(true)
        list = emptyList()
        // 只要内核不在 VpnService 手里就收干净：不管这次是否成功起过，
        // 残留的 listener 会让下一次启动撞端口、也在后台白占资源
        if (!CoreVpnService.isRunning && NativeCore.available) {
            Log.i(TAG, "停止测速内核 (coreUp=$coreUp)")
            runCatching { NativeCore.stop() }
        }
        coreUp = false
        sessionDir?.let { runCatching { it.deleteRecursively() } }
        sessionDir = null
        // 测速内核也会往 core.log 写东西（节点地址、握手报错），停完统一脱敏
        homeDir?.let { Redact.sanitizeCoreLog(File(it, "antun/core.log")) }
    }

    // ── 内核会话 ────────────────────────────────────────────────

    private fun startCore(activity: MainActivity, nodes: List<Node>): Boolean {
        // 触发 libclash.so 加载：external 方法直接调用会抛 UnsatisfiedLinkError，
        // 而 available 是懒加载的唯一入口
        if (!NativeCore.available) {
            Log.w(TAG, "内核库未加载，无法测速")
            return false
        }
        val home = activity.filesDir.absolutePath
        val dir = File(home, "antun/node-test")
        runCatching {
            dir.deleteRecursively()
            dir.mkdirs()
        }
        val cfg = File(dir, "config.yaml")
        // 测速内核同样配控制口令：虽然本轮不读 REST，但外部进程能改测速配置没有道理
        runCatching { cfg.writeText(renderConfig(nodes, freePort(), ApiAuth.newSecret())) }
            .onFailure {
                Log.w(TAG, "写测速配置失败", it)
                return false
            }
        sessionDir = dir

        NativeCore.init(home)
        runCatching { NativeCore.setLog("$home/antun/core.log") }
        val rc = try {
            NativeCore.start(cfg.absolutePath)
        } catch (t: Throwable) {
            Log.w(TAG, "调用内核启动失败", t)
            return false
        }
        if (rc != 0) {
            Log.w(TAG, "内核拒绝测速配置: ${runCatching { NativeCore.lastError() }.getOrNull()}")
            return false
        }
        // 内核已同步读完配置，凭据文件立即删除（目录在 stop() 里整体清理）
        runCatching { cfg.delete() }
        coreUp = true

        // 等入口监听：全部就绪即返回，最多 8 秒（节点多时 bind 会慢一点）
        val deadline = System.currentTimeMillis() + 8000
        while (System.currentTimeMillis() < deadline && !cancelled.get()) {
            if (nodes.all { portReady(it.listen) }) break
            Thread.sleep(120)
        }
        val live = nodes.count { portReady(it.listen) }
        Log.i(TAG, "测速内核就绪 ${live}/${nodes.size} 个入口")
        return live > 0
    }

    /**
     * 测速专用配置：每个节点一个 http listener，listener 直接绑到 `proxy: N{i}`。
     * 与桌面 node_test.rs 的 render_config 同一结构（rules 用 MATCH,DIRECT，
     * 因为 listener 已经指定出站，规则只兜底防止漏网）。
     *
     * 不写 dns 段：Android 上 8.8.8.8/1.1.1.1 未必可达，交给系统解析更稳。
     */
    private fun renderConfig(nodes: List<Node>, apiPort: Int, secret: String): String = buildString {
        append("# AnTun 节点测速专用配置（临时文件，测速结束即删）\n")
        append("mode: rule\n")
        append("log-level: warning\n")
        append("ipv6: false\n")
        append("unified-delay: true\n")
        append("tcp-concurrent: true\n")
        append("external-controller: 127.0.0.1:").append(apiPort).append('\n')
        append("secret: \"").append(secret).append("\"\n")
        append("proxies:\n")
        nodes.forEachIndexed { idx, n -> append(renameProxy(n.config, idx)) }
        append("listeners:\n")
        nodes.forEachIndexed { idx, n ->
            append("  - name: nt").append(idx).append('\n')
            append("    type: http\n")
            append("    port: ").append(n.listen).append('\n')
            append("    listen: 127.0.0.1\n")
            append("    proxy: \"N").append(idx).append("\"\n")
        }
        append("rules:\n  - MATCH,DIRECT\n")
    }

    /** 订阅里的节点名统一是 `SUB-NODE`，这里按序号改名，避免重名被内核拒绝 */
    private fun renameProxy(cfg: String, idx: Int): String = buildString {
        cfg.trimEnd().lines().forEachIndexed { i, line ->
            if (i == 0 && line.trimStart().startsWith("- name:")) {
                append("  - name: \"N").append(idx).append("\"\n")
            } else {
                append(line).append('\n')
            }
        }
    }

    // ── 采样 ────────────────────────────────────────────────────

    private fun measure(node: Node): Int {
        val begin = System.currentTimeMillis()
        return try {
            val addrs = InetAddress.getAllByName(node.host)
            val addr = addrs.firstOrNull() ?: return -1
            Socket().use { s ->
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(addr, node.port), 3000)
            }
            (System.currentTimeMillis() - begin).toInt().coerceAtLeast(1)
        } catch (_: Throwable) {
            -1
        }
    }

    /** 走本地 http 入口下载 [seconds] 秒，返回 (字节/秒, 总字节) */
    private fun download(port: Int, seconds: Int): Pair<Long, Long> {
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", port))
        for (url in SPEED_URLS) {
            if (cancelled.get()) return Pair(0L, 0L)
            var conn: HttpURLConnection? = null
            var total = 0L
            val begin = System.nanoTime()
            try {
                conn = (URL(url).openConnection(proxy) as HttpURLConnection).apply {
                    connectTimeout = 4000
                    readTimeout = 4000
                    instanceFollowRedirects = true
                    setRequestProperty("Accept-Encoding", "identity")
                    setRequestProperty("User-Agent", "AnTun-SpeedTest")
                }
                conn.connect()
                val buf = ByteArray(64 * 1024)
                conn.inputStream.use { ins ->
                    while (true) {
                        val n = ins.read(buf)
                        if (n < 0) break
                        total += n
                        if ((System.nanoTime() - begin) / 1_000_000_000.0 >= seconds) break
                    }
                }
            } catch (t: Throwable) {
                Log.d(TAG, "speed ${Redact.url(url)} via $port: ${t.javaClass.simpleName}")
            } finally {
                runCatching { conn?.disconnect() }
            }
            val elapsed = ((System.nanoTime() - begin) / 1_000_000_000.0).coerceAtLeast(0.05)
            // 低于 32 KB 视为没拿到数据（被拦、源不可达、速度过低），换下一个源
            if (total >= 32L * 1024) {
                return Pair((total / elapsed).toLong().coerceAtLeast(1L), total)
            }
        }
        return Pair(0L, 0L)
    }

    private fun freePort(): Int = runCatching {
        ServerSocket(0).use { it.localPort }
    }.getOrDefault(0)

    private fun portReady(port: Int): Boolean {
        if (port <= 0) return false
        return runCatching {
            Socket().use { s ->
                s.tcpNoDelay = true
                s.connect(InetSocketAddress("127.0.0.1", port), 200)
            }
            true
        }.getOrDefault(false)
    }
}
