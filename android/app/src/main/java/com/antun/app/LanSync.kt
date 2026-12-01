package com.antun.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.SecureRandom

/**
 * 局域网同步服务（安卓端）：与桌面端 `src-tauri/src/sync.rs` 同一套协议。
 *
 * 四种组合：
 * |        | 生成二维码          | 扫描二维码            |
 * |--------|--------------------|----------------------|
 * | 发送   | 对方扫码来拉        | 扫对方的接收码，推过去 |
 * | 接收   | 显示码等对方推      | 扫对方的分享码，拉过来 |
 *
 * 服务只有两个动词：`GET /p/<token>` 取走本机备份，`POST /r/<token>` 收下对方备份。
 *
 * 安全边界与桌面端一致：只监听本次同步期间（最长 1 小时）、token 128 位随机、
 * 只接受私有网段来源、收到推送后立即停止监听，且**不自动应用** ——
 * 必须由用户在本机确认合并或替换。
 */
object LanSync {

    private const val MAX_PAYLOAD = 8 * 1024 * 1024
    private const val DEFAULT_TTL = 600L

    private data class Received(val text: String, val bytes: Int, val at: Long, val peer: String)

    private val lock = Any()
    private var server: ServerSocket? = null
    private var worker: Thread? = null
    private var mode = "send"
    private var token = ""
    private var url = ""
    private var port = 0
    private var ips: List<String> = emptyList()
    private var expiresAt = 0L
    private var hits = 0
    private var payload: String? = null

    @Volatile private var listening = false
    @Volatile private var received: Received? = null

    /** 起服务。mode="send" 时 payload 必填，mode="recv" 时忽略。 */
    fun start(modeIn: String, payloadIn: String?, ttlSecs: Long = DEFAULT_TTL): JSONObject {
        stop()
        val m = if (modeIn == "recv") "recv" else "send"
        val body: String?
        if (m == "send") {
            val p = payloadIn.orEmpty()
            if (p.isBlank()) throw IllegalArgumentException("备份内容为空")
            if (p.toByteArray(Charsets.UTF_8).size > MAX_PAYLOAD) {
                throw IllegalArgumentException("备份内容超过 8 MB，无法共享")
            }
            body = p
        } else {
            body = null
        }

        val srv = try {
            ServerSocket(0)
        } catch (e: Exception) {
            throw IllegalStateException("局域网端口监听失败：${e.message ?: e}（可能被系统或防火墙拦截）")
        }
        val p = srv.localPort
        val tok = randomToken()
        val addrs = lanIps()
        val ip = addrs.firstOrNull() ?: "127.0.0.1"
        val ttl = ttlSecs.coerceIn(30L, 3600L)
        val prefix = if (m == "recv") "r" else "p"

        synchronized(lock) {
            server = srv
            mode = m
            token = tok
            port = p
            ips = addrs
            expiresAt = System.currentTimeMillis() / 1000 + ttl
            hits = 0
            payload = body
            received = null
            listening = true
            url = "http://$ip:$p/$prefix/$tok"
        }

        val thread = Thread({
            val deadline = System.currentTimeMillis() + ttl * 1000
            try {
                srv.soTimeout = 500
                while (listening && System.currentTimeMillis() < deadline) {
                    val sock = try {
                        srv.accept()
                    } catch (_: SocketTimeoutException) {
                        continue
                    } catch (_: Exception) {
                        break
                    }
                    try {
                        handle(sock)
                    } catch (_: Exception) {
                        // 单个连接出错不能把整个服务带走
                    } finally {
                        runCatching { sock.close() }
                    }
                }
            } finally {
                listening = false
                runCatching { srv.close() }
            }
        }, "antun-lan-sync")
        thread.isDaemon = true
        synchronized(lock) { worker = thread }
        thread.start()

        return status().orEmptyJson()
    }

    fun stop() {
        val srv: ServerSocket?
        synchronized(lock) {
            listening = false
            srv = server
            server = null
            worker = null
        }
        runCatching { srv?.close() }
    }

    /** 服务状态；没有活动服务时返回 null。 */
    fun status(): JSONObject? {
        synchronized(lock) {
            if (server == null && !listening && received == null) return null
            if (expiresAt > 0 && System.currentTimeMillis() / 1000 >= expiresAt) {
                if (received == null) {
                    runCatching { server?.close() }
                    listening = false
                    server = null
                    return null
                }
            }
            val arr = JSONArray()
            ips.forEach { arr.put(it) }
            val obj = JSONObject().apply {
                put("url", url)
                put("token", token)
                put("port", port)
                put("ips", arr)
                put("expiresAt", expiresAt)
                put("bytes", payload?.toByteArray(Charsets.UTF_8)?.size ?: 0)
                put("mode", mode)
                put("hits", hits)
                put("listening", listening)
                val r = received
                if (r == null) {
                    put("received", JSONObject.NULL)
                } else {
                    put("received", JSONObject().apply {
                        put("bytes", r.bytes)
                        put("at", r.at)
                        put("peer", r.peer)
                    })
                }
            }
            return obj
        }
    }

    /** 取走收到的备份正文（一次性）。 */
    fun take(): String? {
        val r = synchronized(lock) {
            val v = received
            received = null
            v
        } ?: return null
        // 取完就彻底收工：端口释放，状态清空
        stop()
        synchronized(lock) {
            server = null
            url = ""
        }
        return r.text
    }

    // ── 协议实现 ─────────────────────────────────────────────

    private fun handle(sock: Socket) {
        sock.soTimeout = 8000
        val peerIp = sock.inetAddress
        val out = sock.getOutputStream()
        if (!isPrivatePeer(peerIp)) {
            respondText(out, "403 Forbidden", "只接受局域网内的设备访问")
            return
        }
        val input = BufferedInputStream(sock.getInputStream())
        val requestLine = readLine(input) ?: return
        val parts = requestLine.split(' ')
        val method = parts.getOrNull(0) ?: "GET"
        val rawPath = parts.getOrNull(1) ?: "/"
        var contentLength = 0
        while (true) {
            val line = readLine(input) ?: break
            if (line.isEmpty()) break
            val idx = line.indexOf(':')
            if (idx > 0) {
                val key = line.substring(0, idx).trim().lowercase()
                val value = line.substring(idx + 1).trim()
                if (key == "content-length") contentLength = value.toIntOrNull() ?: 0
            }
        }
        if (contentLength > MAX_PAYLOAD) {
            respondText(out, "413 Payload Too Large", "备份超过 8 MB")
            return
        }
        val bodyBytes = if (contentLength > 0) readExactly(input, contentLength) else ByteArray(0)
        val path = rawPath.substringBefore('?')

        val (m, tok, currentPayload, currentUrl) = synchronized(lock) {
            Quad(mode, token, payload, url)
        }

        val pullRoot = "/p/$tok"
        val pullDoc = "$pullRoot/antun-backup.json"
        val pushRoot = "/r/$tok"

        if (method == "OPTIONS") {
            respond(out, "204 No Content", "text/plain", ByteArray(0), corsHeaders())
            return
        }

        // 接收方向
        if (method == "POST" && path == pushRoot) {
            if (m != "recv") {
                respondText(out, "405 Method Not Allowed", "这台设备当前是发送端，不接受推送")
                return
            }
            if (bodyBytes.isEmpty()) {
                respondText(out, "400 Bad Request", "推送内容为空")
                return
            }
            val text = String(bodyBytes, Charsets.UTF_8)
            if (!text.trimStart().startsWith("{")) {
                respondText(out, "400 Bad Request", "推送内容不是 AnTun 备份 JSON")
                return
            }
            synchronized(lock) {
                hits += 1
                received = Received(text, bodyBytes.size, System.currentTimeMillis() / 1000, peerIp.hostAddress ?: "?")
                // 只收一份：收到即停监听，端口立刻释放
                listening = false
                runCatching { server?.close() }
            }
            respond(out, "200 OK", "text/plain; charset=utf-8", "OK".toByteArray(), corsHeaders())
            return
        }

        // 发送方向
        if (path == pullDoc) {
            if (m != "send" || currentPayload == null) {
                respondText(out, "404 Not Found", "这台设备在等待接收，没有可下载的备份")
                return
            }
            synchronized(lock) { hits += 1 }
            val name = "antun-backup-${System.currentTimeMillis()}.json"
            val extra = corsHeaders() + "Content-Disposition: attachment; filename=\"$name\"\r\n"
            respond(out, "200 OK", "application/json; charset=utf-8", currentPayload.toByteArray(Charsets.UTF_8), extra)
            return
        }

        if (path == pullRoot || path == "$pullRoot/" || path == pushRoot || path == "$pushRoot/") {
            synchronized(lock) { hits += 1 }
            val bytes = currentPayload?.toByteArray(Charsets.UTF_8)?.size ?: 0
            respond(out, "200 OK", "text/html; charset=utf-8", pageHtml(m, bytes, currentUrl).toByteArray(Charsets.UTF_8), "")
            return
        }

        respondText(out, "404 Not Found", "404 链接已失效，请在 AnTun 里重新生成二维码")
    }

    private data class Quad(val mode: String, val token: String, val payload: String?, val url: String)

    private fun corsHeaders() = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n"

    private fun respond(out: OutputStream, status: String, ctype: String, body: ByteArray, extra: String) {
        val head = "HTTP/1.1 $status\r\nContent-Type: $ctype\r\nContent-Length: ${body.size}\r\n" +
            extra + "Cache-Control: no-store\r\nConnection: close\r\n\r\n"
        runCatching {
            out.write(head.toByteArray(Charsets.UTF_8))
            out.write(body)
            out.flush()
        }
    }

    private fun respondText(out: OutputStream, status: String, text: String) {
        respond(out, status, "text/plain; charset=utf-8", text.toByteArray(Charsets.UTF_8), "")
    }

    private fun pageHtml(mode: String, bytes: Int, url: String): String {
        val kb = String.format(java.util.Locale.US, "%.1f KB", bytes / 1024.0)
        val title = if (mode == "recv") "AnTun 等待接收配置" else "AnTun 配置备份"
        val lead = if (mode == "recv") {
            "这台设备已经打开接收通道，正在等同局域网的另一台设备把配置推过来。"
        } else {
            "这是另一台设备通过 AnTun「备份与同步」共享出来的配置快照。"
        }
        return "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
            "<title>$title</title></head><body style=\"font:15px/1.6 sans-serif;padding:24px;color:#17181a\">" +
            "<h1 style=\"font-size:19px\">$title</h1><p style=\"color:#5b6069\">$lead</p>" +
            "<p style=\"color:#8a8f98;font-size:13px\">大小 $kb · 仅本次有效 · 局域网直连</p>" +
            "<p style=\"word-break:break-all;background:#f4f5f7;padding:10px;border-radius:8px;font-size:12px\">$url</p>" +
            "<p style=\"color:#8a8f98;font-size:12.5px\">请在另一台设备的 AnTun → 设置 → 备份与同步里操作。</p>" +
            "</body></html>"
    }

    // ── 工具 ─────────────────────────────────────────────────

    private fun readLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val b = input.read()
            if (b == -1) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) break
            if (b != '\r'.code) sb.append(b.toChar())
            if (sb.length > 8192) return null
        }
        return sb.toString()
    }

    private fun readExactly(input: InputStream, len: Int): ByteArray {
        val buf = ByteArray(len)
        var read = 0
        while (read < len) {
            val n = input.read(buf, read, len - read)
            if (n <= 0) break
            read += n
        }
        return if (read == len) buf else buf.copyOf(read)
    }

    private fun randomToken(): String {
        val buf = ByteArray(16)
        SecureRandom().nextBytes(buf)
        return buf.joinToString("") { String.format(java.util.Locale.US, "%02x", it.toInt() and 0xff) }
    }

    /**
     * 枚举本机局域网地址。
     * 只取站点本地地址（192.168/10/172.16-31），筛掉回环、蜂窝网卡与 VPN 的 tun。
     */
    private fun lanIps(): List<String> {
        val out = ArrayList<String>()
        runCatching {
            val all = NetworkInterface.getNetworkInterfaces() ?: return@runCatching
            for (nif in all) {
                if (!nif.isUp || nif.isLoopback) continue
                val name = nif.name.orEmpty()
                if (name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("rmnet")) continue
                for (addr in nif.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
                        addr.hostAddress?.let { if (!out.contains(it)) out.add(it) }
                    }
                }
            }
        }
        return out
    }

    /** 只接受私有网段来源，公网地址一律拒绝。 */
    private fun isPrivatePeer(addr: InetAddress): Boolean {
        if (addr.isLoopbackAddress) return true
        if (addr is Inet4Address) {
            if (addr.isSiteLocalAddress || addr.isLinkLocalAddress) return true
            val b = addr.address
            val b0 = b[0].toInt() and 0xff
            val b1 = b[1].toInt() and 0xff
            // 100.64.0.0/10（CGNAT，部分路由器/组网工具会用）
            if (b0 == 100 && b1 in 64..127) return true
            return false
        }
        val first = addr.address.getOrNull(0)?.toInt()?.and(0xff) ?: return false
        // IPv6 ULA (fc00::/7) 与 link-local (fe80::/10)
        return (first and 0xfe) == 0xfc || (first == 0xfe && (addr.address.getOrNull(1)?.toInt()?.and(0xc0) == 0x80))
    }
}

private fun JSONObject?.orEmptyJson(): JSONObject = this ?: JSONObject()
