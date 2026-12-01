package com.antun.app

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * 原生 HTTP 抓取。
 *
 * 为什么订阅不能让 WebView 里的 fetch 去做：订阅站几乎不给 CORS 头，
 * WebView 的 origin 是 appassets.androidplatform.net，跨域读 body 直接被拦。
 * 原生请求没有同源策略，这也是桌面端走 Rust/curl 的原因。
 */
object NativeHttp {

    private const val UA = "AnTun/1.0 (+subscription)"
    /** 部分机场按 UA 区分返回 Clash YAML 还是 base64 链接，兜底再问一次 */
    private const val UA_CLASH = "clash.meta/v1.19.0"
    /** 与桌面端 sync_fetch_url 的 curl UA 对齐：对端据此判定是同步客户端而不是浏览器 */
    private const val UA_SYNC = "AnTun-Sync/1"

    fun getText(url: String, timeoutMs: Int = 30000): String {
        val lower = url.lowercase()
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            throw IllegalArgumentException("订阅地址需以 http:// 或 https:// 开头")
        }
        val body = request(url, UA, timeoutMs)
        // HTML 落地页 / 空响应通常意味着站点按 UA 分流，用 Clash UA 再要一次
        val looksHtml = body.trimStart().startsWith("<")
        if (body.isBlank() || looksHtml) {
            val retry = runCatching { request(url, UA_CLASH, timeoutMs) }.getOrNull()
            if (!retry.isNullOrBlank() && !retry.trimStart().startsWith("<")) return retry
            if (looksHtml) throw IOException("订阅地址返回的是网页而不是订阅内容")
        }
        return body
    }

    /**
     * 原样抓取，不做「网页 / 订阅」判定。
     *
     * 局域网同步的链接是 `http://ip:port/p/<token>`，这个地址对浏览器返回的是
     * 「下载备份」说明页，真正的 JSON 在同一目录的 `antun-backup.json`。
     * 所以链接导入必须能拿到 HTML 自己去筛候选地址，不能在 getText 里就被判死。
     */
    fun getRaw(url: String, timeoutMs: Int = 20000): String {
        val lower = url.lowercase()
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            throw IllegalArgumentException("链接需以 http:// 或 https:// 开头")
        }
        return request(url, UA_SYNC, timeoutMs)
    }

    /**
     * 把备份 JSON 推给对端的接收服务（POST）。
     *
     * 这是「发送 → 扫描二维码」的实现：扫到的是对方 recv 模式生成的
     * `http://ip:port/r/<token>`。返回 null 表示成功，否则返回失败原因。
     * 必须显式 `Proxy.NO_PROXY`：对端就在同一网段，走系统代理根本到不了。
     */
    fun postJson(url: String, body: String, timeoutMs: Int = 30000): String? {
        val lower = url.lowercase()
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            return "链接需以 http:// 或 https:// 开头"
        }
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url).openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
            conn.connectTimeout = 8000
            conn.readTimeout = timeoutMs
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("User-Agent", UA_SYNC)
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setFixedLengthStreamingMode(body.toByteArray(Charsets.UTF_8).size)
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            if (code in 200..299) {
                null
            } else {
                val err = runCatching { conn.errorStream?.bufferedReader()?.use { it.readText() } }.getOrNull()
                if (code == 405) "对方当前是发送端，不接受推送"
                else "对端拒绝接收（HTTP $code）${if (err.isNullOrBlank()) "" else " · ${err.trim().take(80)}"}"
            }
        } catch (e: Exception) {
            "推送失败：${e.message ?: e.toString()}"
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /** 从机场的 JSON 错误响应里取说明文字；不是 JSON 就返回 null */
    private fun jsonError(body: String?): String? {
        val text = body?.trim().orEmpty()
        if (!text.startsWith("{")) return null
        return runCatching {
            val obj = org.json.JSONObject(text)
            obj.optString("error").ifBlank { obj.optString("message") }.ifBlank { null }
        }.getOrNull()
    }

    private fun request(url: String, ua: String, timeoutMs: Int, redirects: Int = 3): String {
        var current = url
        var hops = 0
        while (true) {
            val conn = URL(current).openConnection() as HttpURLConnection
            conn.connectTimeout = 12000
            conn.readTimeout = timeoutMs
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("User-Agent", ua)
            // 自己解压会把 gzip 当二进制塞进字符串，直接要求明文
            conn.setRequestProperty("Accept-Encoding", "identity")
            conn.setRequestProperty("Accept", "*/*")
            try {
                val code = conn.responseCode
                if (code in 300..399) {
                    val location = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (location.isNullOrEmpty() || hops >= redirects) {
                        throw IOException("订阅跳转失败（HTTP $code）")
                    }
                    current = URL(URL(current), location).toString()
                    hops++
                    continue
                }
                if (code !in 200..299) {
                    val err = runCatching { conn.errorStream?.bufferedReader()?.use { it.readText() } }.getOrNull()
                    conn.disconnect()
                    // 机场的 403/410 通常带 {"ok":false,"error":"订阅令牌无效"}，
                    // 直接把说明抛给用户，比只显示 HTTP 403 有用
                    val serverMsg = jsonError(err)
                    throw IOException(
                        if (serverMsg != null) "$serverMsg（HTTP $code）"
                        else "订阅下载失败：HTTP $code${if (err.isNullOrBlank()) "" else " · ${err.trim().take(120)}"}"
                    )
                }
                return conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } finally {
                // disconnect 已调用的路径上重复调用是无害的
                runCatching { conn.disconnect() }
            }
        }
    }
}
