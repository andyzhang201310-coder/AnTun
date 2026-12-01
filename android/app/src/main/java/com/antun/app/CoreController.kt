package com.antun.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.os.Build
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 连接编排：处理 VPN 授权 → 启动服务 → 等内核回报结果。
 *
 * 桥接层的 coreConnect 是同步等待的（前端 await 一个 Promise），
 * 所以这里用一把锁把「授权结果」和「服务广播」两件事串成一个阻塞调用，
 * 由 [AnTunBridge] 的 IO 线程承担等待，不阻塞 UI。
 */
object CoreController {

    private const val REQ_VPN = 4021
    private const val PREF = "antun"
    private const val KEY_API_PORT = "last_api_port"

    private val lock = Object()
    private var permissionGranted: Boolean? = null
    private var result: JSONObject? = null
    private var receiver: BroadcastReceiver? = null

    fun connect(activity: MainActivity, req: JSONObject): JSONObject {
        val prep = CoreVpnService.prepare(activity)
        if (prep != null) {
            synchronized(lock) { permissionGranted = null }
            // 授权弹窗必须在主线程发起
            activity.runOnUi { activity.startActivityForResult(prep, REQ_VPN) }
            val granted = synchronized(lock) {
                val deadline = System.currentTimeMillis() + 120_000
                while (permissionGranted == null) {
                    val left = deadline - System.currentTimeMillis()
                    if (left <= 0) break
                    lock.wait(left)
                }
                permissionGranted == true
            }
            if (!granted) return error("未授予 VPN 权限，无法建立隧道")
        }
        return startAndWait(activity, req)
    }

    fun onPermissionResult(granted: Boolean) {
        synchronized(lock) {
            permissionGranted = granted
            lock.notifyAll()
        }
    }

    fun stop(ctx: Context) {
        CoreVpnService.stop(ctx)
        // 给服务一点时间收尾，避免"点了断开但下一次连接还看到旧核心"
        repeat(20) {
            if (!isRunning(ctx)) return
            Thread.sleep(100)
        }
    }

    /** 核心是否在跑：能连上 REST 控制口就算在跑 */
    fun isRunning(ctx: Context): Boolean {
        if (!NativeCore.available) return false
        val port = prefs(ctx).getInt(KEY_API_PORT, 9090)
        return runCatching {
            val conn = URL("http://127.0.0.1:$port/version").openConnection() as HttpURLConnection
            conn.connectTimeout = 600
            conn.readTimeout = 600
            // 内核配了 secret，不带口令会拿到 401，不能当成「正在运行」
            val secret = ApiAuth.current(ctx)
            if (secret.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $secret")
            val code = conn.responseCode
            conn.disconnect()
            code == 200
        }.getOrDefault(false)
    }

    private fun startAndWait(ctx: Context, req: JSONObject): JSONObject {
        ensureReceiver(ctx)
        synchronized(lock) { result = null }

        prefs(ctx).edit().putInt(KEY_API_PORT, req.optInt("apiPort", 9090)).apply()
        CoreVpnService.start(ctx, req.toString())

        val waitMs = req.optInt("timeoutSec", 15) * 1000L + 15_000
        val payload = synchronized(lock) {
            val deadline = System.currentTimeMillis() + waitMs
            while (result == null) {
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) break
                lock.wait(left)
            }
            result
        }
        return payload ?: error("连接超时：内核在 ${waitMs / 1000} 秒内没有回报状态")
    }

    private fun ensureReceiver(ctx: Context) {
        if (receiver != null) return
        val r = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                val json = intent?.getStringExtra(CoreVpnService.EXTRA_STATE) ?: return
                val payload = runCatching { JSONObject(json) }.getOrNull() ?: return
                synchronized(lock) {
                    result = payload
                    lock.notifyAll()
                }
            }
        }
        val filter = IntentFilter(CoreVpnService.ACTION_STATE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ctx.applicationContext.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            ctx.applicationContext.registerReceiver(r, filter)
        }
        receiver = r
    }

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)

    private fun error(message: String) = JSONObject().apply {
        put("ok", false)
        put("error", message)
    }

    const val VPN_REQUEST_CODE = REQ_VPN
}
