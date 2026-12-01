package com.antun.app

import android.content.Context
import java.security.SecureRandom

/**
 * 内核 REST 控制口令。
 *
 * 为什么需要：`external-controller` 是明文 HTTP，之前没有任何认证，本机任意进程
 * 都能读全部连接元数据（目标域名、进程名）、切换节点、改配置。加上 secret 后，
 * mihomo 对不带 `Authorization: Bearer <secret>` 的请求直接回 401。
 *
 * 口令每次连接重新生成，只存在两处：
 *  - 内核配置（启动后立即删除配置文件，见 CoreVpnService）；
 *  - SharedPreferences（供停止/查询时的 `/version` 探活使用）。
 * 不进日志、不写 WebView localStorage。
 */
object ApiAuth {
    private const val PREF = "antun"
    private const val KEY_API_SECRET = "api_secret"

    /** 16 字节 CSPRNG → 32 位 hex。 */
    fun newSecret(): String {
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
    }

    fun current(ctx: Context): String =
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KEY_API_SECRET, "") ?: ""

    fun store(ctx: Context, secret: String) {
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_API_SECRET, secret)
            .apply()
    }

    fun clear(ctx: Context) {
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_API_SECRET)
            .apply()
    }
}
