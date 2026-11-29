package com.antun.app

import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * JS ⇄ 原生 的唯一通道。
 *
 * 不用「一个方法一个 @JavascriptInterface」的写法，而是单一入口 `call(method, argsJson, cbId)`：
 *  - 增加方法不需要改 Kotlin 类结构，只需在 [NativeOps] 加一个分支；
 *  - 天然支持 Promise（回调按 cbId 回来），前端可以 await。
 *
 * 与前端约定：
 *  注入对象  window.AnTunNative（addJavascriptInterface 的名字）
 *  调用      AnTunNative.call(method, JSON.stringify(args), cbId)
 *  回结果    window.__antunBridgeResult(cbId, ok, payloadJson)
 *  主动事件  window.__antunEmit(name, payloadJson)
 */
class AnTunBridge(
    private val activity: MainActivity,
    private val web: WebView,
) {

    /**
     * 调用线程池。
     *
     * 以前是单线程 executor，一次慢调用会把后面**所有**桥接调用排死：
     * 出口探测（6s 超时）、订阅抓取（30s）一跑，断开连接、速率轮询就只能干等，
     * 表现出来就是「点断开没反应」「导入订阅卡很久」。这里给 4 条线程，
     * 慢的网络 I/O 不再阻塞急的状态查询。
     */
    private val io = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "antun-bridge").apply { isDaemon = true }
    }
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var closed = false

    @JavascriptInterface
    fun call(method: String, argsJson: String?, cbId: String?) {
        if (closed) return
        val cb = cbId ?: return
        io.execute {
            val args = runCatching { JSONObject(argsJson ?: "{}") }.getOrDefault(JSONObject())
            val out = JSONObject()
            try {
                val value = NativeOps.handle(activity, method, args)
                out.put("ok", true)
                out.put("data", value ?: JSONObject.NULL)
            } catch (e: BridgeUnsupported) {
                out.put("ok", false)
                out.put("error", e.message ?: "该能力在 Android 版尚未接入")
                out.put("unsupported", true)
            } catch (e: Throwable) {
                out.put("ok", false)
                out.put("error", e.message ?: e.toString())
            }
            deliver(cb, out)
        }
    }

    private fun deliver(cbId: String, out: JSONObject) {
        if (closed) return
        val ok = out.optBoolean("ok", false)
        val payload: Any? = if (ok) {
            out.opt("data")
        } else {
            // 错误也走 JSON，前端才能读到 unsupported 标志区分"没做"与"出错"
            JSONObject()
                .put("message", out.optString("error"))
                .put("unsupported", out.optBoolean("unsupported"))
        }
        val js = buildString {
            append("window.__antunBridgeResult&&window.__antunBridgeResult(")
            append(JSONObject.quote(cbId))
            append(',')
            append(ok)
            append(',')
            append(JSONObject.quote(jsonOf(payload)))
            append(')')
        }
        main.post { if (!closed) web.evaluateJavascript(js, null) }
    }

    /** 原生 → 前端的事件推送（更新进度、凭证降级、隧道丢失等） */
    fun emit(name: String, payload: Any?) {
        val js = "window.__antunEmit&&window.__antunEmit(${JSONObject.quote(name)},${JSONObject.quote(jsonOf(payload))})"
        main.post { if (!closed) web.evaluateJavascript(js, null) }
    }

    fun shutdown() {
        closed = true
        if (current === this) current = null
        io.shutdownNow()
        main.removeCallbacksAndMessages(null)
    }

    private fun jsonOf(value: Any?): String = when (value) {
        null, JSONObject.NULL -> "null"
        is String -> JSONObject.quote(value)
        is Number, is Boolean -> value.toString()
        is JSONObject, is JSONArray -> value.toString()
        else -> JSONObject.quote(value.toString())
    }

    companion object {
        @Volatile
        private var current: AnTunBridge? = null

        /**
         * 给不在 UI/桥接线程上的代码（下载线程、内核线程）主动推事件用。
         * 没有活动桥接（Activity 已销毁）时静默丢弃，不抛异常。
         */
        fun emitEvent(name: String, payload: Any?) {
            current?.emit(name, payload)
        }
    }

    init {
        current = this
    }
}

/** 明确「不支持」的能力：前端收到 unsupported=true 应当提示而不是当成网络错误 */
class BridgeUnsupported(message: String) : RuntimeException(message)
