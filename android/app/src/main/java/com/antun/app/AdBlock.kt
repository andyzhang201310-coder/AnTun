package com.antun.app

import android.content.Context

/**
 * 广告 / 追踪域名清单（Android）。
 *
 * 清单本体是 `assets/adblock-domains.txt`，与桌面端 `src-tauri/src/adblock.rs`
 * 编译期内联的是**同一个文件** —— 之前只有 Rust 侧有这份清单，安卓的配置里
 * 压根没有规则，开关等于摆设。
 *
 * 放 assets 而不是硬编码字符串：换清单不用改代码，也免得两端各抄一份慢慢走散。
 * 解析结果按进程缓存在内存里（清单 160 条左右，读一次就够）。
 */
object AdBlock {

    private const val ASSET = "adblock-domains.txt"
    private var cached: List<String>? = null

    /** 读取并缓存域名列表；读不到就当空（连接照常，只是不拦广告） */
    fun domains(context: Context): List<String> {
        cached?.let { return it }
        val list = runCatching {
            context.assets.open(ASSET).bufferedReader().useLines { lines ->
                lines.map { it.trim() }
                    .filter { it.isNotEmpty() && !it.startsWith("#") }
                    .toList()
            }
        }.getOrElse { emptyList() }
        cached = list
        return list
    }

    /** 渲染成 mihomo 规则行（带两空格缩进与换行，直接拼进配置的 rules 段） */
    fun rules(context: Context): String {
        val sb = StringBuilder()
        for (d in domains(context)) {
            sb.append("  - DOMAIN-SUFFIX,").append(d).append(",REJECT\n")
        }
        return sb.toString()
    }

    /** 规则页展示用的条数 */
    fun count(context: Context): Int = domains(context).size
}
