package com.antun.app

import android.util.Log
import java.io.File

/**
 * 日志脱敏。与桌面端 `src-tauri/src/redact.rs` 规则一致：
 *   1. 分享链接 `scheme://凭据@host` → 凭据替换成 `***`
 *   2. `token=` / `uuid=` / `password=` 等查询参数的值 → `***`
 *   3. `secret: xxx` / `privateKey: xxx` → 值替换成 `***`
 *
 * IP 与域名刻意保留：端口冲突、DNS 失败这些问题全靠它们定位，脱敏过头日志就没用了。
 * 逐连接的目标域名泄漏靠 `log-level: warning` 解决，不在这里处理。
 */
object Redact {
    private const val TAG = "AnTunRedact"

    private val uriRe = Regex(
        """(?i)\b(vless|vmess|ssr?|trojan|hysteria2?|hy2|tuic|anytls|socks5?|http)://([^\s'"<>]+)""",
    )
    private val queryRe = Regex(
        """(?i)\b(token|access_token|api_?key|key|password|passwd|pwd|auth|secret|uuid|sid)=([^&\s'"<>]+)""",
    )
    private val kvRe = Regex(
        """(?i)\b(private[_-]?key|secret|apikey|api_key)\b(\s*[:=]\s*)["']?([A-Za-z0-9+/=_-]{6,})["']?""",
    )

    fun line(input: String): String {
        var out = uriRe.replace(input) { m ->
            val rest = m.groupValues[2]
            val at = rest.lastIndexOf('@')
            // 没有 @ 说明不带凭据（如 http://host/path），原样保留
            if (at < 0) m.value else "${m.groupValues[1]}://***@${rest.substring(at + 1)}"
        }
        out = queryRe.replace(out) { m -> "${m.groupValues[1]}=***" }
        out = kvRe.replace(out) { m -> "${m.groupValues[1]}${m.groupValues[2]}***" }
        return out
    }

    /** 打日志用的 URL：去掉 userinfo 与查询串，只留协议+主机+路径 */
    fun url(raw: String): String {
        val q = raw.indexOf('?')
        val base = if (q >= 0) raw.substring(0, q) else raw
        val schemeEnd = base.indexOf("://")
        if (schemeEnd < 0) return base
        val at = base.indexOf('@', schemeEnd + 3)
        return if (at < 0) base else base.substring(0, schemeEnd + 3) + "***@" + base.substring(at + 1)
    }

    /**
     * 内核停止后把 core.log 里残留的凭据抹掉。
     *
     * 安卓侧的日志由 Go 内核直接写文件（NativeCore.setLog），拿不到逐行钩子，
     * 所以退一步：停内核后整体重写一遍。文件大到 2 MB 说明已经攒了很多，
     * 直接删掉比逐个读更划算——下次连接会重新生成。
     */
    fun sanitizeCoreLog(file: File) {
        runCatching {
            if (!file.exists()) return
            if (file.length() > 2L * 1024 * 1024) {
                file.delete()
                return
            }
            val text = file.readText()
            val clean = text.split('\n').joinToString("\n") { line(it) }
            if (clean != text) file.writeText(clean)
        }.onFailure { Log.w(TAG, "日志脱敏失败：${it.message}") }
    }
}
