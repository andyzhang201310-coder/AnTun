package com.antun.app

import android.content.Context

/**
 * 广告 / 追踪域名清单（Android）。
 *
 * 清单本体是 `assets/adblock-domains.txt`，与桌面端 `src-tauri/src/adblock.rs`
 * 编译期内联的是**同一个文件**。两端都渲染成 inline rule-provider：
 * 仍然零网络依赖，但 rules 表里只留一条 `RULE-SET,adblock,REJECT`。
 *
 * 放 assets 而不是硬编码字符串：换清单不用改代码，也免得两端各抄一份慢慢走散。
 * 解析结果按进程缓存在内存里（清单 160 条左右，读一次就够）。
 */
object AdBlock {

    private const val ASSET = "adblock-domains.txt"
    const val RULE_LINE = "  - RULE-SET,adblock,REJECT\n"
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

    /**
     * 渲染成 mihomo 的 inline rule-provider **条目**，不含 `rule-providers:` 头。
     *
     * 头由 CoreConfig 统一输出一次：配置里还有国内分流的三份 file provider，
     * 各自带头会得到重复的顶层键，内核直接拒绝启动
     * （`mapping key "rule-providers" already defined`），表现为点连接立刻失败。
     *
     * `behavior: domain` 按 domain / 子域匹配，与原来的 DOMAIN-SUFFIX 语义一致；
     * payload 直接内联，内核启动时不需要额外读文件或联网。
     */
    fun providerEntries(context: Context): String {
        val sb = StringBuilder(
            "  adblock:\n    type: inline\n    behavior: domain\n    payload:\n",
        )
        for (d in domains(context)) {
            sb.append("      - ").append(d).append('\n')
        }
        return sb.toString()
    }

    /** 规则页展示用的条数 */
    fun count(context: Context): Int = domains(context).size
}
