package com.antun.app

import org.json.JSONObject

/**
 * mihomo 配置渲染（Android）。
 *
 * 口径与桌面 src-tauri/src/core.rs 的 render_config / render_dns 保持一致：
 *  - DNS 默认只放国外解析器，respect-rules + proxy-server-nameserver 把解析器钉到隧道；
 *    「国内直连」模式下国内域名额外用 nameserver-policy 走国内解析器；
 *  - 不依赖 GEOIP/GEOSITE 数据文件（AnTun 规则恒为 MATCH + 域名级 REJECT）；
 *  - TUN 用 file-descriptor 接 VpnService 建好的 fd；
 *  - auto-route / auto-detect-interface 都关：路由由 VpnService.Builder 负责，
 *    出站绑定靠 dialer.DefaultSocketHook → VpnService.protect。
 *
 * 覆盖范围：WARP 直连（wg / awg）+ 订阅节点（作为 WARP 前置，或作为最终出口）。
 * GOOL / MASQUE 在 Android 上没有对应实现，明确报错而不是给出半对的配置。
 */
object CoreConfig {

    /**
     * 国内解析器，首选 **IP 形式的 DoH**：阿里 `223.5.5.5` / DNSPod `1.12.12.12`。
     * 写成 IP 就不需要本地引导解析，不会出现「解析器域名本身要解析」的循环。
     *
     * 为什么不用裸 UDP 53：部分网络（企业网、部分家宽）对 53/udp 做丢弃或限速，
     * 内核拿到 `dns resolve failed: context deadline exceeded`，而且**必须等满超时
     * 才会回落**——每次国内域名解析白等约 5s。实测同一份配置只换传输方式：
     * UDP 版网盘登录接口全是 000@5.0s，DoH 版 404/200/200@0.36–0.56s。
     * 与桌面端 `CN_DNS_DOH` / `CN_DNS_PLAIN` 完全一致。
     */
    private val CN_DNS_DOH = listOf("https://223.5.5.5/dns-query", "https://1.12.12.12/dns-query")

    /** DoH 兜底：少数环境把到公网 DNS 的 443 也封了，此时退回明文 UDP 仍能解析。 */
    private val CN_DNS_PLAIN = listOf("223.5.5.5", "119.29.29.29")

    /** 解析器自身流量要放行 DIRECT 的 IP（DoH 目标 + 明文目标，去重）。 */
    private val CN_DNS_DIRECT = listOf("223.5.5.5", "1.12.12.12", "119.29.29.29")

    /**
     * 引导解析器（`default-nameserver`）只能给**纯 IP**：内核会对它强制 UDP 53，
     * 写 DoH URL 无效。它的职责是解析 `nameserver` 里出现的域名，因此必须优先选
     * 墙内真能通的地址 —— 8.8.8.8 / 1.1.1.1 的 53/udp 在墙内几乎必被丢弃，
     * 放前面等于每次引导白等超时。与桌面端 `BOOTSTRAP_DNS` 一致。
     */
    private val BOOTSTRAP_DNS = listOf("223.5.5.5", "119.29.29.29", "1.1.1.1", "8.8.8.8")

    /** `nameserver-policy` 里的列表字面量：DoH 在前、明文兜底在后。 */
    private val CN_DNS_POLICY = (CN_DNS_DOH + CN_DNS_PLAIN).joinToString(", ")

    /**
     * 内网域名后缀的默认集合，与桌面端 `LAN_DNS_SUFFIXES` 完全一致。
     *
     * `nameserver` 里只有 1.1.1.1 / 8.8.8.8，公网解析器对 `nas.lan`、`router.home`
     * 这类名字只会回 NXDOMAIN —— 内网设备在浏览器里一律打不开，而 IP 直连又是通的。
     */
    private val LAN_DNS_SUFFIXES = listOf(
        "lan", "local", "home", "home.arpa", "internal", "intranet", "localdomain",
    )

    /**
     * 校验内网 DNS 地址：只接受 IP 字面量。
     *
     * 这段字符串直接拼进 YAML，用户手滑贴进一个 DoH URL 就能让整份配置解析失败
     * （内核起不来 = 连不上），所以非 IP 一律丢弃而不是原样透传。
     * 先按字符集卡一遍再交给 getByName：纯 IP 字符的输入不会触发任何网络解析
     * （Android 9 没有 InetAddresses.isNumericAddress，只能自己挡）。
     */
    private fun lanDnsAddr(raw: String): String? {
        val t = raw.trim()
        if (t.isEmpty()) return null
        if (t.any { c -> !(c.isDigit() || c in 'a'..'f' || c in 'A'..'F' || c == ':' || c == '.') }) return null
        if (!t.contains('.') && !t.contains(':')) return null
        return try {
            java.net.InetAddress.getByName(t)
            t
        } catch (e: Exception) {
            null
        }
    }

    /** 清洗内网域名后缀：容忍 `*.lan` / `+.lan` / `.lan` / 大写与多余分隔符。 */
    private fun lanSuffixes(raw: String): List<String> {
        val out = mutableListOf<String>()
        for (part in raw.split(',', ';', ' ', '\n', '\r')) {
            val s = part.trim()
                .removePrefix("*.").removePrefix("+.")
                .trim('.')
                .lowercase()
            if (s.isEmpty() || s.length > 64) continue
            if (!s.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' || it == '.' }) continue
            if (!out.contains(s)) out.add(s)
        }
        return out
    }

    class Unsupported(message: String) : RuntimeException(message)

    /** 用户自定义规则的类型与策略白名单，与桌面 `core.rs::render_user_rules` 同一口径。 */
    private val USER_RULE_TYPES = setOf(
        // 不含 GEOSITE：本项目刻意不带 geosite 数据文件，写了内核会加载失败
        "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "IP-CIDR", "PROCESS-NAME", "MATCH",
    )
    private val USER_RULE_POLICIES = setOf("DIRECT", "WARP", "REJECT")

    /**
     * 把 `net.rules` 渲染成 rules 段的行。
     *
     * 前端 `engine/userRules.ts` 已经清洗过一遍，这里再审是因为这份字符串直接喂给内核：
     * 一条含逗号的取值就能多拆出一段、让整行失效；一条含换行的取值能让整份 YAML
     * 解析失败，内核起不来 —— 用户看到的现象是「点了连接没反应」。
     *
     * @return 非 MATCH 行 + 用户的 MATCH 行（没写则为 null，调用方回落到 MATCH,PROXY）
     */
    private fun userRules(net: JSONObject, proxyMode: String): Pair<String, String?> {
        // 只有「自定义规则」模式才吃用户规则：另外两档由本渲染器按模式注入固定规则，
        // 这时再插用户规则会和模式语义打架（切了全局却被旧规则截走）。
        if (proxyMode != "custom") return "" to null
        val arr = net.optJSONArray("rules") ?: return "" to null
        val body = StringBuilder()
        var match: String? = null
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val kind = o.optString("type").trim().uppercase()
            val policy = o.optString("policy").trim().uppercase()
            if (kind !in USER_RULE_TYPES || policy !in USER_RULE_POLICIES) continue
            if (kind == "MATCH") {
                // 多条 MATCH 只认第一条：后面的本来也命中不到
                if (match == null) match = "  - MATCH,$policy\n"
                continue
            }
            val value = o.optString("value").trim()
            // 逗号会多拆出一段、换行会截断整份 YAML、`#` 后面全被当注释吃掉
            if (value.isEmpty() || value.any { it == ',' || it == '#' || it == '\n' || it == '\r' }) continue
            // IP-CIDR 不带 no-resolve 会先把域名解析成 IP 再匹配，等于给每条连接
            // 多一次 DNS 查询；用户写 IP 段的本意基本都是「按目标地址分流」。
            if (kind == "IP-CIDR") body.append("  - $kind,$value,$policy,no-resolve\n")
            else body.append("  - $kind,$value,$policy\n")
        }
        return body.toString() to match
    }

    /**
     * @param adProvider 广告拦截的 inline rule-provider **条目**（`AdBlock.providerEntries(context)`
     *   的产物，不含 `rule-providers:` 头 —— 头由本函数与国内规则集合并输出一次）。
     *   由调用方注入而不是在这里读 assets：本对象是不带 Context 的纯渲染器，
     *   预检（preflight）与真正连接用的是同一份规则，避免两处口径不同。
     * @param cnRules 国内直连规则行（`CnDirect.rules(context)` 的产物），
     *   只有 proxyMode = bypass-mainland 时才拼进配置。
     * @param cnDomains 同一份清单的裸域名，用来生成 DNS 的 `nameserver-policy`。
     *   只传规则不传它，国内站点会「连接直连、解析却绕隧道」，拿到境外 CDN 节点。
     *   **仅在 rulesDir 为 null（规则集不可用）时才会用到。**
     * @param rulesDir 规则集目录（`CnDirect.materialize` 落盘后返回）。非空时规则段
     *   只输出 `RULE-SET` 引用、DNS 用 `rule-set:` 引用，不再内联 11 万条域名。
     *   必须在内核 home 目录内，否则 mihomo 会拒绝加载（SAFE_PATHS）。
     * @param tunFd TUN 的文件描述符；传负数表示「只起代理、不建 TUN」，
     *   用于连接前的出口预检（节点不通时连隧道都不该建，见 CoreVpnService.startCore）。
     */
    fun render(
        req: JSONObject,
        tunFd: Int,
        apiSecret: String,
        adProvider: String = "",
        cnRules: String = "",
        cnDomains: List<String> = emptyList(),
        rulesDir: String? = null,
    ): String {
        val protocol = req.optString("protocol", "wg").lowercase()
        if (protocol != "wg" && protocol != "awg") {
            throw Unsupported("Android 版暂不支持协议「$protocol」，当前仅支持 WireGuard / AWG")
        }
        val cred = req.optJSONObject("cred") ?: throw IllegalArgumentException("缺少 WARP 凭证")
        val net = req.optJSONObject("net") ?: JSONObject()
        if (net.optBoolean("psiphon", false)) {
            throw Unsupported("Android 版未内置 Psiphon：请先关闭「Psiphon 出口」再连接")
        }
        val front = req.optString("frontConfig").takeIf { it.isNotEmpty() && it != "null" }

        val mixedPort = req.optInt("port", 7890)
        val apiPort = req.optInt("apiPort", 9090)
        val mtu = req.optInt("mtu", 1280).let { if (it in 576..9000) it else 1280 }
        val ipv6 = net.optString("ipFamily", "v4") != "v4"
        val v4 = cred.optString("addressV4").substringBefore('/')
        val v6 = cred.optString("addressV6").substringBefore('/')

        /**
         * 订阅节点两种出口（与桌面 render_config 同口径）：
         *  - subExit=warp（默认）：节点只承载 WARP 的底层传输，WARP 才是最终出口，
         *    所以 WARP 出站带 dialer-proxy: SUB-NODE；
         *  - subExit=node：节点直接出站，开启「节点流量经 WARP 承载」时反过来给节点加
         *    dialer-proxy: WARP。
         */
        val nodeExit = front != null && net.optString("subExit", "warp") == "node"
        val subViaWarp = net.optBoolean("subViaWarp", false)
        val outbound = if (nodeExit) "SUB-NODE" else "WARP"

        // 国内直连：规则与 DNS 策略必须用同一个判断，否则会出现
        // 「站点直连了、解析还在境外」的半接线状态。
        val proxyMode = net.optString("proxyMode", "custom")
        val cnDirect = proxyMode == "bypass-mainland"
        val (userBody, userMatch) = userRules(net, proxyMode)

        // tunFd < 0 = 连接前的出口预检（只起 mixed-port、不建 TUN）。
        // 预检只回答一个问题：「这个节点能不能出网」。它不需要任何分流判据 ——
        // 广告 / 国内 11 万域名 / 5.4k IP / 4.5k 代理 / 用户规则 / 内网 DNS 策略
        // 全都不参与判断，却要让内核每次都把 1.5 MB 规则集解析一遍。
        // 1.9.32 加预检后连接从 3–4s 涨到 10–20s，主要就在这里。
        val preflight = tunFd < 0
        val lanDns = net.optString("lanDns")
        val dns = renderDns(
            mode = net.optString("dnsMode", "preset"),
            custom = net.optString("dnsCustom"),
            guard = net.optBoolean("dnsGuard", true),
            ipv6 = ipv6,
            cnDomains = if (cnDirect && !preflight) cnDomains else emptyList(),
            cnRuleSet = cnDirect && rulesDir != null && !preflight,
            lanDns = if (preflight) "" else lanDns,
            lanSuffix = if (preflight) "" else net.optString("lanDnsSuffix"),
        )

        return buildString {
            appendLine("# generated by AnTun Android ${BuildConfig.VERSION_NAME}")
            appendLine("mixed-port: $mixedPort")
            appendLine("allow-lan: false")
            appendLine("bind-address: 127.0.0.1")
            appendLine("mode: rule")
            // warning 而非 info：info 会把每个连接的目标域名写进 core.log，
            // 等于在磁盘上留一份访问记录。排障需要的错误仍在 warning 以上。
            appendLine("log-level: warning")
            appendLine("ipv6: $ipv6")
            appendLine("external-controller: 127.0.0.1:$apiPort")
            // 进程匹配：PROCESS-NAME 规则要靠它才能拿到连接的归属进程。默认 strict
            // 只在系统代理路径上查 PID，TUN 进来的连接一律拿不到 —— 用户加的进程
            // 规则会静默不命中，看起来就像规则没生效。与桌面端保持同一取值。
            appendLine("find-process-mode: always")
            appendLine("secret: \"$apiSecret\"")
            appendLine()
            // 广告（inline）+ 国内分流（file）共用**一个** `rule-providers:` 头。
            // YAML 顶层键只能出现一次，各写一份就得到重复键，内核启动直接失败
            // （mapping key "rule-providers" already defined）—— 1.9.36 的实际故障：
            // 点连接报「预检内核启动失败」，配置根本没被加载。
            // 两组都必须在 rules 之前；lan 恒启用 —— TUN 会把 0.0.0.0/0 全接管，
            // 不放行的话路由器管理页、NAS、投屏全被 MATCH 带走。
            if (!preflight && (adProvider.isNotEmpty() || rulesDir != null)) {
                appendLine("rule-providers:")
                append(adProvider)
                if (rulesDir != null) {
                    appendLine("  lan:")
                    appendLine("    type: file")
                    appendLine("    behavior: classical")
                    appendLine("    format: yaml")
                    appendLine("    path: '$rulesDir/lan.yaml'")
                    appendLine("  proxy:")
                    appendLine("    type: file")
                    appendLine("    behavior: domain")
                    appendLine("    format: yaml")
                    appendLine("    path: '$rulesDir/proxy.yaml'")
                    appendLine("  cn-ip:")
                    appendLine("    type: file")
                    appendLine("    behavior: ipcidr")
                    appendLine("    format: yaml")
                    appendLine("    path: '$rulesDir/cn-ip.yaml'")
                    appendLine("  cn-domain:")
                    appendLine("    type: file")
                    appendLine("    behavior: domain")
                    appendLine("    format: yaml")
                    appendLine("    path: '$rulesDir/cn-domain.yaml'")
                }
                appendLine()
            }
            appendLine("proxies:")
            // 节点作为 WARP 的前置时排在前面：dialer-proxy 允许前向引用，但把被依赖的放前面更好读
            if (front != null && !nodeExit) {
                appendLine(front.trimEnd())
            }
            append(wireguard(cred, mtu, if (front != null && !nodeExit) "SUB-NODE" else null))
            if (front != null && nodeExit) {
                appendLine(front.trimEnd())
                if (subViaWarp) appendLine("    dialer-proxy: \"WARP\"")
            }
            appendLine()
            appendLine("proxy-groups:")
            appendLine("  - name: PROXY")
            appendLine("    type: select")
            appendLine("    proxies: ['$outbound']")
            appendLine()
            appendLine("rules:")
            // 内网直连：与桌面 render_config 完全一致。TUN 会把 0.0.0.0/0 全接管，
            // 这里不放行的话，路由器管理页、NAS、打印机、投屏全部会被 MATCH 吃掉
            // 绕到境外出口 —— 表现为「连上 VPN 后局域网设备全失联」。
            // 预检不建 TUN、没有 dns-hijack，纯 mixed-port 转发，不需要局域网判据。
            if (preflight) {
                // 下面整段规则都跳过，只留 MATCH,PROXY
            } else if (rulesDir != null) {
                appendLine("  - RULE-SET,lan,DIRECT")
            } else {
                // 规则集不可用时的回落：硬编码同一批内网段
                appendLine("  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve")
                appendLine("  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve")
                appendLine("  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve")
                appendLine("  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve")
                appendLine("  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve")
                // 组播（投屏设备发现）同样不能漏，/4 覆盖到 239.255.255.255
                appendLine("  - IP-CIDR,224.0.0.0/4,DIRECT,no-resolve")
                appendLine("  - DOMAIN-SUFFIX,local,DIRECT")
            }
            // 用户自定义规则：内网直连之后、广告之前（显式配置优先于内置默认行为）
            if (!preflight && userBody.isNotEmpty()) append(userBody)
            // 广告/追踪域名在 MATCH 之前判 REJECT：顺序不能反，否则会被 MATCH 全吃掉。
            // provider 已在上面定义，这里只引用一次，不再逐条铺 DOMAIN-SUFFIX。
            if (!preflight && adProvider.isNotEmpty()) append(AdBlock.RULE_LINE)
            // 国内直连：强制代理层在前，IP 段其次、域名最后（与 Karing 一致）。
            // proxy 必须排在 cn-ip 之前 —— IP 判据允许解析，被墙域名解析到国内 CDN
            // 的 IP 段就会被抢先判成直连，表现为打不开且不报错。
            if (cnDirect && !preflight) {
                when {
                    rulesDir != null -> {
                        appendLine("  - RULE-SET,proxy,PROXY")
                        appendLine("  - RULE-SET,cn-ip,DIRECT")
                        appendLine("  - RULE-SET,cn-domain,DIRECT")
                    }
                    cnRules.isNotEmpty() -> append(cnRules)
                }
            }
            // 解析器的流量必须直连：respect-rules 下若不放行，查询会命中 MATCH
            // 绕进隧道 —— 内网 DNS 在隧道另一头根本不存在，等于解析直接超时。
            // 国内解析器同理：换了 DNS 却仍在境外解析，还多一跳。
            // 内网解析器只在正式连接里放行：预检不走内网域名，没必要带这条。
            if (!preflight) {
                lanDnsAddr(lanDns)?.let { ip ->
                    appendLine("  - IP-CIDR,$ip/${if (ip.contains(':')) 128 else 32},DIRECT,no-resolve")
                }
            }
            // 与模式无关（预检也算）：proxy-server-nameserver 解析订阅节点域名时隧道
            // 还没建立，绕进 PROXY 就是死锁（地址解析不出来 → 连不上 → 更没隧道）。
            // DoH 走 443/tcp、明文走 53/udp，IP-CIDR 不区分端口，一套规则覆盖两者。
            if (dns.isNotEmpty()) {
                for (ip in CN_DNS_DIRECT) appendLine("  - IP-CIDR,$ip/32,DIRECT,no-resolve")
            }
            // 用户写了 MATCH 就用它兜底，否则用默认的「其余全走代理」
            // 用户写了 MATCH 就用它兜底，否则用默认的「其余全走代理」。
            // 预检必须走 PROXY —— 预检的目的就是验证节点出网，用户自定义兜底
            // （比如 MATCH,DIRECT）会让探测绕过节点，把「节点不通」误判成成功。
            appendLine(if (preflight) "  - MATCH,PROXY" else (userMatch ?: "  - MATCH,PROXY"))
            appendLine()
            append(dns)
            appendLine()
            // tunFd < 0 = 只起代理、不建 TUN（连接前的出口预检用）。
            // 预检必须能把节点跑通才允许建隧道：节点死了还建 TUN，等于把整机流量
            // 塞进一个出不去的黑洞，电视/手机上表现为「一点连接就断网」。
            if (tunFd >= 0) {
                appendLine("tun:")
                appendLine("  enable: true")
                appendLine("  stack: gvisor")
                appendLine("  device: AnTun")
                appendLine("  file-descriptor: $tunFd")
                appendLine("  mtu: $mtu")
                // 路由交给 VpnService.Builder；auto-detect-interface 会让内核尝试按接口绑 socket，
                // 在 Android 上没有权限，必须由 protect 回调代替。
                appendLine("  auto-route: false")
                appendLine("  auto-detect-interface: false")
                appendLine("  dns-hijack:")
                appendLine("    - any:53")
                if (v4.isNotEmpty()) {
                    appendLine("  inet4-address:")
                    appendLine("    - ${v4}/32")
                }
                if (ipv6 && v6.isNotEmpty()) {
                    appendLine("  inet6-address:")
                    appendLine("    - ${v6}/128")
                }
            }
        }
    }

    private fun wireguard(cred: JSONObject, mtu: Int, dialer: String?): String {
        val priv = cred.optString("privateKey")
        val peer = cred.optString("peerPublicKey")
        val host = cred.optString("endpointHost")
        val port = cred.optInt("endpointPort", 2408)
        val v4 = cred.optString("addressV4").substringBefore('/')
        if (priv.isEmpty() || peer.isEmpty() || host.isEmpty() || v4.isEmpty()) {
            throw IllegalArgumentException("WARP 凭证不完整")
        }
        return buildString {
            appendLine("  - name: \"WARP\"")
            appendLine("    type: wireguard")
            appendLine("    private-key: \"$priv\"")
            appendLine("    ip: $v4")
            appendLine("    peers:")
            appendLine("      - server: $host")
            appendLine("        port: $port")
            appendLine("        public-key: \"$peer\"")
            appendLine("        allowed-ips: ['0.0.0.0/0']")
            appendLine("        persistent-keepalive: 25")
            appendLine("    mtu: $mtu")
            appendLine("    udp: true")
            // 端点域名交给节点侧解析：WARP 端点是 anycast IP 时不走这一步
            if (dialer != null) {
                appendLine("    dialer-proxy: \"$dialer\"")
                appendLine("    remote-dns-resolve: true")
                appendLine("    dns: ['8.8.8.8', '1.1.1.1', '1.0.0.1']")
            }
        }
    }

    /**
     * 与桌面 render_dns 同口径：nameserver 只放国外解析器，国内域名在
     * `cnDomains` 非空时改走 `nameserver-policy` 指定的国内解析器；
     * `lanDns` 非空时内网域名后缀也走 policy，交给用户自己的内网 DNS。
     */
    private fun renderDns(
        mode: String,
        custom: String,
        guard: Boolean,
        ipv6: Boolean,
        cnDomains: List<String>,
        cnRuleSet: Boolean = false,
        lanDns: String = "",
        lanSuffix: String = "",
    ): String {
        if (mode == "off") return ""
        val servers = if (mode == "custom") {
            custom.split(',', '\n', '\r', ' ', ';').map { it.trim() }.filter { it.isNotEmpty() }
        } else {
            listOf("https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query")
        }.ifEmpty { listOf("https://1.1.1.1/dns-query") }

        // 内网 DNS 只在用户显式填了地址时起作用，没填就完全不碰 DNS 策略
        val lanIp = lanDnsAddr(lanDns)
        val suffixes = if (lanIp != null) {
            lanSuffixes(lanSuffix).ifEmpty { LAN_DNS_SUFFIXES }
        } else {
            emptyList()
        }

        return buildString {
            appendLine("dns:")
            appendLine("  enable: true")
            appendLine("  ipv6: $ipv6")
            appendLine("  respect-rules: true")
            appendLine("  default-nameserver:")
            for (d in BOOTSTRAP_DNS) appendLine("    - $d")
            // 订阅节点地址的解析器：这一步发生在**隧道建立之前**，只能用直连可用的解析器。
            // 之前的 8.8.8.8 / 1.1.1.1 明文在丢 53/udp 的网络里必然超时，节点域名解析
            // 不出来就整个连不上，报错只有「连接超时」。与国内域名同口径：DoH 优先。
            appendLine("  proxy-server-nameserver:")
            for (d in CN_DNS_DOH + CN_DNS_PLAIN) appendLine("    - $d")
            if (guard) {
                appendLine("  enhanced-mode: fake-ip")
                appendLine("  fake-ip-range: 198.18.0.1/16")
                appendLine("  fake-ip-filter:")
                appendLine("    - '*.lan'")
                appendLine("    - '*.local'")
                appendLine("    - '+.msftconnecttest.com'")
                appendLine("    - '+.msftncsi.com'")
                // 内网域名不能拿假 IP：要解析出真实内网地址才能落到 lan 规则集上直连
                for (suf in suffixes) appendLine("    - '+.$suf'")
            }
            appendLine("  nameserver:")
            servers.forEach { appendLine("    - $it") }
            // 国内域名的解析器与内网域名的解析器共用一个 `nameserver-policy:` 头：
            // 顶层键写两次会得到 `mapping key already defined`，内核拒绝启动。
            val policy = StringBuilder()
            if (lanIp != null) {
                policy.appendLine("    # 内网域名 → 内网解析器：公网 DoH 对 nas.lan 只会回 NXDOMAIN")
                for (suf in suffixes) policy.appendLine("    \"+.$suf\": [$lanIp]")
            }
            if (cnRuleSet) {
                // 一份清单同时驱动路由与 DNS：11 万条逐条铺 policy 会让 dns 段涨到
                // 4 MB 以上，改为引用上面 rule-providers 里的 cn-domain，一行顶全部。
                policy.appendLine("    \"rule-set:cn-domain\": [$CN_DNS_POLICY]")
            } else if (cnDomains.isNotEmpty()) {
                policy.appendLine("    # 国内域名 → 国内解析器（DoH 优先，明文兜底；直连，见 rules 里的 IP-CIDR 段）")
                for (d in cnDomains) policy.appendLine("    \"+.$d\": [$CN_DNS_POLICY]")
            }
            if (policy.isNotEmpty()) {
                appendLine("  nameserver-policy:")
                append(policy)
            }
        }
    }
}
