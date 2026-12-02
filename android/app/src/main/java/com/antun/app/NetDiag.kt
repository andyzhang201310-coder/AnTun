package com.antun.app

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.Reader
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URL

/**
 * 网络诊断（Android）。
 *
 * 与桌面端 `src-tauri/src/net_diag.rs` 同口径：所有请求都经本地混合端口发出，
 * 结果反映「当前隧道出口」的真实表现。
 *
 * 两个刻意的选择：
 *  - 全部用 HTTPS 目标。targetSdk 36 默认禁止明文 HTTP，ip-api 的免费 HTTP 接口
 *    在安卓上会直接失败，所以出口信息优先用 ipinfo.io，失败再退回 Cloudflare trace。
 *  - 不做「未连接就直接返回」。端口不通时 fetch 会得到 status=0，报告里明确写
 *    「请确认已连接」，比在桥接层抛异常更容易让用户看懂。
 */
object NetDiag {

    private const val TAG = "AnTunDiag"
    private const val UA = "AnTun-Diag/1"
    private const val MAX_BODY = 8192

    private data class Resp(val status: Int, val body: String)

    private val AI_TARGETS = listOf(
        "ChatGPT 网页" to "https://chatgpt.com/robots.txt",
        "OpenAI API" to "https://api.openai.com/v1/models",
        "Gemini 网页" to "https://gemini.google.com/app",
        "Gemini API" to "https://generativelanguage.googleapis.com/v1beta/models",
        "Claude API" to "https://api.anthropic.com/v1/models",
    )

    private val BLOCK_MARKERS = listOf(
        "unsupported_country",
        "user location is not supported",
        "not available in your country",
        "not supported in your country",
        "access denied",
        "request blocked",
        "you do not have access",
        "cf-error-details",
    )

    private val KEY_HINTS = listOf(
        "api key",
        "api_key",
        "unregistered callers",
        "authentication",
        "credential",
        "missing key",
    )

    fun run(port: Int, kind: String): JSONObject {
        val proxyPort = port.takeIf { it in 1..65535 } ?: 7890
        return if (kind == "ai") aiReport(proxyPort) else dnsReport(proxyPort)
    }

    /** 通过本地 HTTP 代理请求；任何异常都收敛成 status=0，不让一次超时打断整份报告。 */
    private fun fetch(port: Int, url: String, timeoutSec: Int): Resp {
        var conn: HttpURLConnection? = null
        return try {
            val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", port))
            conn = URL(url).openConnection(proxy) as HttpURLConnection
            conn.connectTimeout = 7000
            conn.readTimeout = timeoutSec * 1000
            conn.instanceFollowRedirects = true
            conn.setRequestProperty("User-Agent", UA)
            conn.setRequestProperty("Accept", "*/*")
            // 自己解压会把 gzip 当二进制塞进字符串，直接要求明文
            conn.setRequestProperty("Accept-Encoding", "identity")
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { readLimited(it) }.orEmpty()
            runCatching { Log.d(TAG, "fetch $url -> HTTP $code (${body.length}B)") }
            Resp(code, body)
        } catch (t: Throwable) {
            // 端口不通 / CONNECT 被拒 / TLS 失败都收敛成 0，但必须留下原因，
            // 否则界面上只剩「未取到解析器信息」，排障时无从下手。
            runCatching {
                Log.w(TAG, "fetch $url via 127.0.0.1:$port failed: ${t.javaClass.name}: ${t.message}")
            }
            Resp(0, "")
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun readLimited(reader: Reader): String {
        val buf = CharArray(2048)
        val out = StringBuilder()
        while (out.length < MAX_BODY) {
            val n = reader.read(buf)
            if (n < 0) break
            out.append(buf, 0, minOf(n, MAX_BODY - out.length))
        }
        return out.toString()
    }

    /** 出口 IP / 国家。ipinfo 免费接口不需要 token，失败再退回 Cloudflare trace。 */
    private fun exitGeo(port: Int): Pair<String, String> {
        val info = fetch(port, "https://ipinfo.io/json", 8)
        if (info.status == 200 && info.body.isNotBlank()) {
            runCatching {
                val v = JSONObject(info.body)
                val ip = v.optString("ip").trim()
                val cc = v.optString("country").trim()
                if (ip.isNotEmpty()) return ip to cc
            }
        }
        val trace = fetch(port, "https://www.cloudflare.com/cdn-cgi/trace", 8)
        var ip = ""
        var country = ""
        for (line in trace.body.lineSequence()) {
            when {
                line.startsWith("ip=") -> ip = line.removePrefix("ip=").trim()
                line.startsWith("loc=") -> country = line.removePrefix("loc=").trim()
            }
        }
        return ip to country
    }

    private fun dnsReport(port: Int): JSONObject {
        val (exitIp, exitCountry) = exitGeo(port)
        val resp = fetch(port, "https://edns.ip-api.com/json", 10)
        var resolverIp = ""
        var resolverGeo = ""
        if (resp.status == 200 && resp.body.isNotBlank()) {
            runCatching {
                val dns = JSONObject(resp.body).optJSONObject("dns")
                resolverIp = dns?.optString("ip").orEmpty().trim()
                resolverGeo = dns?.optString("geo").orEmpty().trim()
            }
        }

        val geoLower = resolverGeo.lowercase()
        val leak = resolverIp.isNotEmpty() &&
            (geoLower.contains("china") || geoLower.contains("cn -") || geoLower.endsWith(" cn"))
        val (ok, summary) = when {
            resp.status == 0 -> false to "未取到解析器信息：请确认已连接，且核心正在运行"
            resolverIp.isEmpty() -> false to "解析器信息为空，可能是上游接口不可用"
            leak -> false to "检测到可能的 DNS 泄漏：解析器位于 $resolverGeo，与出口不在同一侧"
            resolverIp == exitIp -> true to "无泄漏：解析请求由出口自身完成"
            else -> true to "无泄漏：解析器 $resolverIp（$resolverGeo），未经过本地运营商"
        }

        val detail = if (resolverIp.isEmpty()) "未获取到解析器" else "$resolverIp · $resolverGeo"
        return report(
            kind = "dns",
            ok = ok,
            summary = summary,
            exitIp = exitIp,
            exitCountry = exitCountry,
            resolverIp = resolverIp,
            resolverGeo = resolverGeo,
            leak = leak,
            items = JSONArray().put(item("DNS 解析器", !leak && resp.status == 200, resp.status, detail)),
        )
    }

    private fun aiReport(port: Int): JSONObject {
        val (exitIp, exitCountry) = exitGeo(port)
        val items = JSONArray()
        var reachable = 0

        AI_TARGETS.forEach { (name, url) ->
            val resp = fetch(port, url, 10)
            val lower = resp.body.lowercase()
            val blocked = BLOCK_MARKERS.any { lower.contains(it) }
            val keyHint = KEY_HINTS.any { lower.contains(it) }
            val (ok, detail) = when {
                resp.status == 0 -> false to "连接失败（超时或被重置）"
                blocked -> false to "HTTP ${resp.status} · 地区或 IP 被拒绝"
                keyHint || resp.status == 401 -> true to "HTTP ${resp.status} · 可达（需登录或密钥）"
                resp.status == 403 -> false to "HTTP 403 · 被拒绝（IP 或地区）"
                resp.status in 200..399 -> true to "HTTP ${resp.status} · 可访问"
                resp.status == 429 -> true to "HTTP 429 · 可达（触发限流）"
                else -> false to "HTTP ${resp.status} · 异常响应"
            }
            if (ok) reachable++
            items.put(item(name, ok, resp.status, detail))
        }

        val total = AI_TARGETS.size
        val summary = when (reachable) {
            total -> "$reachable 项全部可达，当前出口可访问 ChatGPT / Gemini / Claude"
            0 -> "全部不可达：出口 IP 可能被拒绝，建议切换到「节点出口」并选择美国/日本/新加坡节点"
            else -> "$reachable/$total 项可达；被拒绝的站点通常需要更换出口 IP（WARP 共享 IP 常被风控）"
        }

        return report(
            kind = "ai",
            ok = reachable == total,
            summary = summary,
            exitIp = exitIp,
            exitCountry = exitCountry,
            resolverIp = "",
            resolverGeo = "",
            leak = false,
            items = items,
        )
    }

    private fun item(name: String, ok: Boolean, status: Int, detail: String): JSONObject =
        JSONObject().apply {
            put("name", name)
            put("ok", ok)
            put("status", status)
            put("detail", detail)
        }

    private fun report(
        kind: String,
        ok: Boolean,
        summary: String,
        exitIp: String,
        exitCountry: String,
        resolverIp: String,
        resolverGeo: String,
        leak: Boolean,
        items: JSONArray,
    ): JSONObject = JSONObject().apply {
        put("ok", ok)
        put("kind", kind)
        put("summary", summary)
        put("exitIp", exitIp)
        put("exitCountry", exitCountry)
        put("resolverIp", resolverIp)
        put("resolverGeo", resolverGeo)
        put("leak", leak)
        put("items", items)
    }
}
