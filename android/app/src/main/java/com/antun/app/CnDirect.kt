package com.antun.app

import android.content.Context

/**
 * 国内站点直连清单（Android）。
 *
 * 清单本体是 `assets/cn-direct-domains.txt`，与桌面端 `src-tauri/src/cn_direct.rs`
 * 编译期内联的是**同一个文件** —— 和广告拦截清单一样，两端各写一份必然走散。
 *
 * 不用 GEOSITE/GEOIP：那两个要下载 geosite.dat / geoip.metadb，墙内首次连接拉不下来，
 * 内核会直接起不来。静态清单随包分发，离线可用。
 *
 * 解析结果按进程缓存（180 条左右，读一次就够）。
 */
object CnDirect {

    private const val ASSET = "cn-direct-domains.txt"
    private var cached: List<String>? = null

    /** 读取并缓存域名列表；读不到就当空（连接照常，只是国内站点也走代理） */
    fun domains(context: Context): List<String> {
        cached?.let { return it }
        val list = runCatching {
            context.assets.open(ASSET).bufferedReader().useLines { lines ->
                lines.map { it.trim() }
                    .filter { it.isNotEmpty() && !it.startsWith("#") }
                    .distinct()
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
            sb.append("  - DOMAIN-SUFFIX,").append(d).append(",DIRECT\n")
        }
        return sb.toString()
    }

    /** 规则页展示用的条数 */
    fun count(context: Context): Int = domains(context).size
}
