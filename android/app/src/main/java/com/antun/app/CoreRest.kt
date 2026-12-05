package com.antun.app

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 内核 REST 客户端（127.0.0.1:<apiPort>）。
 *
 * 与桌面完全同一套接口（/traffic、/connections），所以这部分不需要移植任何逻辑；
 * Android 上只是从「另一个进程的 HTTP」变成「同进程内的 HTTP」，行为一致。
 */
object CoreRest {

    /**
     * 当前内核 REST 口令。
     *
     * mihomo 配置里带 `secret` 后，`/traffic`、`/connections` 等接口都要求
     * `Authorization: Bearer <secret>`；不带会被回 401，Kotlin 侧表现为
     * 速率恒 0、连接列表永远为空。启动时由 CoreVpnService 设置，停止时清空。
     */
    @Volatile
    var secret: String = ""

    data class Exit(val ip: String, val country: String, val colo: String, val latency: Long)

    fun get(apiPort: Int, path: String, timeoutMs: Int = 1500): JSONObject? = runCatching {
        val body = readBody(apiPort, path, timeoutMs) ?: return null
        JSONObject(body)
    }.getOrNull()

    private fun readBody(apiPort: Int, path: String, timeoutMs: Int): String? {
        val conn = URL("http://127.0.0.1:$apiPort$path").openConnection() as HttpURLConnection
        conn.connectTimeout = 1500
        conn.readTimeout = timeoutMs
        conn.setRequestProperty("Accept", "application/json")
        if (secret.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $secret")
        return try {
            conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            runCatching { conn.disconnect() }
        }
    }

    /**
     * 读 `/traffic` 的**第一行**。
     *
     * 这个接口是流式的：内核每秒写一行 JSON 并保持连接不关闭（见 mihomo hub/route/server.go 的
     * traffic handler）。用 readText() 会一直等到 readTimeout 抛 SocketTimeoutException，
     * 结果永远是 null —— 表现就是首页速率恒为 0、波形图一条平线。
     */
    private fun readFirstLine(apiPort: Int, path: String, timeoutMs: Int): String? {
        val conn = URL("http://127.0.0.1:$apiPort$path").openConnection() as HttpURLConnection
        conn.connectTimeout = 1500
        // 首行要等内核下一次 1 秒节拍，给 3.5 秒余量
        conn.readTimeout = timeoutMs
        conn.setRequestProperty("Accept", "application/json")
        if (secret.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $secret")
        return try {
            conn.inputStream.bufferedReader().use { it.readLine() }
        } finally {
            runCatching { conn.disconnect() }
        }
    }

    fun version(apiPort: Int): String? = get(apiPort, "/version", 800)?.optString("version")

    /**
     * 触发 file rule-provider 从磁盘重新加载（PUT /providers/rules/<name>）。
     *
     * B 方案快速连接：内核以空 provider 占位秒起，隧道通后再把真实清单写盘，
     * 逐个 reload 让规则生效。11 万条加载发生在后台线程，不占连接耗时。
     *
     * file provider 的 reload 会重新 open(path)，所以 [CnDirect.materialize] 的
     * 原子替换（tmp → rename）不会影响它。返回是否 2xx。
     */
    fun reloadProvider(apiPort: Int, name: String, timeoutMs: Int = 20000): Boolean = runCatching {
        val conn = URL("http://127.0.0.1:$apiPort/providers/rules/$name").openConnection() as HttpURLConnection
        conn.requestMethod = "PUT"
        conn.connectTimeout = 1500
        conn.readTimeout = timeoutMs
        if (secret.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $secret")
        try {
            conn.responseCode in 200..299
        } finally {
            runCatching { conn.disconnect() }
        }
    }.getOrDefault(false)

    /**
     * 瞬时速率 + 累计流量。
     * mihomo 的 /traffic 一行里同时带 up/down（本秒增量）与 upTotal/downTotal，
     * 所以一次请求就够，不必再为累计量多打一次 /connections。
     */
    fun traffic(apiPort: Int): JSONObject {
        val line = runCatching { readFirstLine(apiPort, "/traffic", 3500) }.getOrNull()
        val t = runCatching { if (line.isNullOrBlank()) null else JSONObject(line) }.getOrNull()
        var upTotal = t?.optLong("upTotal") ?: -1L
        var downTotal = t?.optLong("downTotal") ?: -1L
        if (upTotal < 0 || downTotal < 0) {
            val c = get(apiPort, "/connections", 1200)
            upTotal = c?.optLong("uploadTotal") ?: 0L
            downTotal = c?.optLong("downloadTotal") ?: 0L
        }
        return JSONObject().apply {
            put("up", t?.optLong("up") ?: 0L)
            put("down", t?.optLong("down") ?: 0L)
            put("upTotal", upTotal)
            put("downTotal", downTotal)
        }
    }

    /**
     * 当前经过隧道的连接。
     *
     * 必须在这里把内核原始结构（metadata.*）压平成前端 ConnEntry 的字段：
     * 桌面端这层映射在 Rust 的 core_connections 里做，Android 少了它，
     * 首页「连接明细」就拿不到 host / rule / chain，设备数会算成 0。
     */
    fun connections(apiPort: Int): JSONObject {
        val raw = get(apiPort, "/connections", 1500)
        val list = JSONArray()
        val items = raw?.optJSONArray("connections")
        if (items != null) {
            data class Row(val json: JSONObject, val bytes: Long)
            val rows = ArrayList<Row>(items.length())
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: continue
                val meta = item.optJSONObject("metadata") ?: JSONObject()
                // 优先域名，其次 sniff 出来的域名，最后退回目标 IP
                var host = meta.optString("host")
                if (host.isEmpty()) host = meta.optString("sniffHost")
                if (host.isEmpty()) host = meta.optString("destinationIP")
                // processPath 是完整路径/包名，界面只显示最后一段
                val path = meta.optString("processPath")
                val process = path.split('/', '\\').lastOrNull().orEmpty()
                val ruleName = item.optString("rule")
                val rulePayload = item.optString("rulePayload")
                val rule = when {
                    rulePayload.isEmpty() -> ruleName
                    ruleName.isEmpty() -> rulePayload
                    else -> "$ruleName($rulePayload)"
                }
                val chains = item.optJSONArray("chains")
                val chain = if (chains != null && chains.length() > 0) chains.optString(chains.length() - 1) else ""
                val upload = item.optLong("upload")
                val download = item.optLong("download")
                val row = JSONObject().apply {
                    put("id", item.optString("id"))
                    put("host", host)
                    put("port", meta.optString("destinationPort"))
                    put("network", meta.optString("network"))
                    put("process", process)
                    put("rule", rule)
                    put("chain", chain)
                    put("upload", upload)
                    put("download", download)
                    put("start", item.optString("start"))
                    put("sourceIp", meta.optString("sourceIP"))
                }
                rows.add(Row(row, upload + download))
            }
            // 流量大的排前面：用户最关心「谁在占带宽」
            rows.sortByDescending { it.bytes }
            rows.forEach { list.put(it.json) }
        }
        return JSONObject().apply {
            put("connections", list)
            put("uploadTotal", raw?.optLong("uploadTotal") ?: 0L)
            put("downloadTotal", raw?.optLong("downloadTotal") ?: 0L)
        }
    }

    /**
     * 轻量存活探测：经隧道打一次 generate_204，2xx 即隧道可用。
     *
     * 前端 4 秒一轮的健康检查走这条（与桌面 `probeStatus(lite=true)` 对齐）。
     * 以前每轮都跑完整 trace（各 6 秒超时），隧道刚起来或有抖动时一次探测就能
     * 占满一整个周期，判定断线的时间也因此被拖长；而健康检查只需要「出得去」。
     */
    fun probeAlive(): Exit {
        val started = System.currentTimeMillis()
        val conn = URL("http://www.gstatic.com/generate_204").openConnection() as HttpURLConnection
        conn.connectTimeout = 4000
        conn.readTimeout = 4000
        conn.useCaches = false
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IllegalStateException("隧道内连通性检查失败（HTTP $code）")
            return Exit("", "", "", System.currentTimeMillis() - started)
        } finally {
            runCatching { conn.disconnect() }
        }
    }

    /**
     * 经隧道取一次真实出口。这是"隧道是否真的通"的唯一判据：
     * 内核进程活着、端口在监听，都不代表流量能出去（桌面端踩过这个坑）。
     *
     * 单次 5 秒超时：这条路只用于「补出口信息」（连接后没拿到 IP 时兜底），
     * 原来的 6+6 在节点型出口下常常白等 12 秒。
     */
    fun probeExit(): Exit {
        val started = System.currentTimeMillis()
        val conn = URL("https://www.cloudflare.com/cdn-cgi/trace").openConnection() as HttpURLConnection
        conn.connectTimeout = 5000
        conn.readTimeout = 5000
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
        if (ip.isEmpty()) throw IllegalStateException("隧道内探测不到出口 IP")
        return Exit(ip, loc, colo, latency)
    }
}
