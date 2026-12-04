package com.antun.app

import android.content.Context
import java.io.File

/**
 * 国内分流清单（Android）：域名 + IP 段。
 *
 * 清单本体是 `assets/cn-direct-domains.txt` 与 `assets/cn-ip-cidr.txt`，与桌面端
 * `src-tauri/src/cn_direct.rs` 编译期内联的是**同一批文件** —— 和广告拦截清单一样，
 * 两端各写一份必然走散。
 *
 * 不用 GEOSITE/GEOIP：那两个要下载 geosite.dat / geoip.metadb，墙内首次连接拉不下来，
 * 内核会直接起不来。静态清单随包分发，离线可用。
 *
 * 运行时不再把 11 万条逐条拼进 rules，而是落盘成 mihomo 的 file rule-provider
 * （[materialize]）：配置里只留 `RULE-SET` 与 `rule-set:` 引用。逐条内联会让配置
 * 涨到 2 MB 以上，每次启停都要重新解析。
 *
 * 解析结果按进程缓存，读一次就够。
 */
object CnDirect {

    private const val DOMAIN_ASSET = "cn-direct-domains.txt"
    private const val IP_ASSET = "cn-ip-cidr.txt"
    private const val PROXY_ASSET = "cn-proxy-domains.txt"

    /**
     * 内网直连（与桌面 `cn_direct::LAN_RULES` 同口径）。
     *
     * 做成规则集而不是硬编码：规则页的开关此前对这几条完全无效，因为它们写死在
     * 渲染函数里。`behavior: classical` 允许 IP 段与域名混排，一条 RULE-SET 带走全部。
     */
    val LAN_RULES = listOf(
        "IP-CIDR,10.0.0.0/8,no-resolve",
        "IP-CIDR,172.16.0.0/12,no-resolve",
        "IP-CIDR,192.168.0.0/16,no-resolve",
        "IP-CIDR,100.64.0.0/10,no-resolve",
        "IP-CIDR,127.0.0.0/8,no-resolve",
        // 组播：TUN 的 0.0.0.0/0 把组播也接走了，而投屏/设备发现走的就是组播
        // （SSDP 239.255.255.250:1900、mDNS 224.0.0.251:5353），不排除就会落到
        // MATCH 走代理 —— 表现为「能看到局域网里的设备但投放失败」。
        // /4 已覆盖 224.0.0.0 – 239.255.255.255，不必再单列 239.0.0.0/8。
        "IP-CIDR,224.0.0.0/4,no-resolve",
        "DOMAIN-SUFFIX,local",
    )

    private var cachedDomains: List<String>? = null
    private var cachedIps: List<String>? = null
    private var cachedProxies: List<String>? = null

    /** 读取并缓存域名列表；读不到就当空（连接照常，只是国内判据不生效） */
    fun domains(context: Context): List<String> {
        cachedDomains?.let { return it }
        val list = readAsset(context, DOMAIN_ASSET)
        cachedDomains = list
        return list
    }

    /** 国内 IP 段（含 IPv6） */
    fun ipCidrs(context: Context): List<String> {
        cachedIps?.let { return it }
        val list = readAsset(context, IP_ASSET)
        cachedIps = list
        return list
    }

    /**
     * 强制代理域名（被墙）。
     *
     * 单独一层排在 `cn-ip` / `cn-domain` **之前**：国内 IP 判据允许对域名做真实解析，
     * 被墙域名一旦解析到国内 CDN 的 IP 段就会被抢先判成直连 —— 打不开且不报错。
     * 清单与直连清单有几十条重叠，靠顺序覆盖，不做剔除。
     */
    fun proxyDomains(context: Context): List<String> {
        cachedProxies?.let { return it }
        val list = readAsset(context, PROXY_ASSET)
        cachedProxies = list
        return list
    }

    private fun readAsset(context: Context, name: String): List<String> = runCatching {
        context.assets.open(name).bufferedReader().useLines { lines ->
            lines.map { it.trim() }
                .filter { it.isNotEmpty() && !it.startsWith("#") }
                .distinct()
                .toList()
        }
    }.getOrElse { emptyList() }

    /**
     * 把四份规则集写到 `dir`，返回是否成功。
     *
     * 失败由调用方降级（不带国内判据，全走代理），**不阻断连接**：写盘失败的正常
     * 场景是存储满，这时让用户连不上比绕代理更糟。
     *
     * 注意 `dir` 必须在内核 home（`NativeCore.init` 传入的 filesDir）之内，
     * 否则 mihomo 会以 `path is not subpath of home directory` 拒绝加载。
     *
     * @param empty 只写 `payload:` 空占位。B 方案（快速连接）用：启动配置里保留
     *   rule-providers 定义与 RULE-SET 引用，但文件是空的 —— 内核解析 9 字节而非
     *   1.5 MB，实测启动 27ms。隧道通后再写真实内容并 `PUT /providers/rules/{name}`
     *   热加载（ruleCount 0 → 110098 已验证）。空占位也保证上一轮的真实规则不会
     *   在新一轮里被顺带加载。
     */
    fun materialize(context: Context, dir: File, empty: Boolean = false): Boolean = runCatching {
        dir.mkdirs()
        val names = listOf("proxy.yaml", "cn-domain.yaml", "cn-ip.yaml", "lan.yaml")
        if (empty) {
            for (name in names) File(dir, name).writeText("payload:\n")
        } else {
            writeProvider(File(dir, "proxy.yaml"), proxyDomains(context)) { "+.$it" }
            writeProvider(File(dir, "cn-domain.yaml"), domains(context)) { "+.$it" }
            writeProvider(File(dir, "cn-ip.yaml"), ipCidrs(context)) { it }
            writeProvider(File(dir, "lan.yaml"), LAN_RULES) { it }
        }
        true
    }.getOrElse { false }

    /**
     * 写 provider。内容没变就跳过 —— 域名清单 1.4 MB，预检与正式连接各写一次没必要。
     * 清单全是 ASCII，字符数即字节数，直接拿 length 比对。
     */
    private fun writeProvider(file: File, items: List<String>, transform: (String) -> String) {
        val body = buildString(items.size * 24 + 16) {
            append("payload:\n")
            for (it in items) append("  - '").append(transform(it)).append("'\n")
        }
        if (file.exists() && file.length() == body.length.toLong()) return
        // 先写临时文件再改名：避免内核正好读到半截规则集
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(body)
        if (!tmp.renameTo(file)) {
            file.delete()
            if (!tmp.renameTo(file)) {
                tmp.delete()
                throw IllegalStateException("rename 失败: ${file.name}")
            }
        }
    }

    /** 规则页展示用的条数 */
    fun count(context: Context): Int = domains(context).size

    /** 规则页展示用的 IP 段条数 */
    fun ipCount(context: Context): Int = ipCidrs(context).size

    /** 规则页展示用的强制代理域名条数 */
    fun proxyCount(context: Context): Int = proxyDomains(context).size
}
