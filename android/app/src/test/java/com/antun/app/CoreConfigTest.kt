package com.antun.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * 配置渲染的回归测试。
 *
 * 除了断言关键字段，还把渲染结果写到 build/antun-test-config.yaml，
 * 供 `mihomo.exe -t -f` 做真正的语法校验（Kotlin 侧看不出 YAML 是否合法）。
 */
class CoreConfigTest {

    private fun req(
        protocol: String = "wg",
        dnsMode: String = "preset",
        ipFamily: String = "v4",
        lanDns: String = "",
        lanSuffix: String = "",
        proxyMode: String = "custom",
    ): JSONObject = JSONObject()
        .put("protocol", protocol)
        .put("port", 7890)
        .put("apiPort", 9090)
        .put("mtu", 1280)
        .put("timeoutSec", 15)
        .put(
            "cred",
            JSONObject()
                .put("privateKey", "yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=")
                .put("peerPublicKey", "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=")
                .put("addressV4", "172.16.0.2/32")
                .put("addressV6", "2606:4700:110:8a36::2/128")
                .put("endpointHost", "162.159.192.1")
                .put("endpointPort", 2408),
        )
        .put(
            "net",
            JSONObject()
                .put("dnsMode", dnsMode)
                .put("dnsGuard", true)
                .put("ipFamily", ipFamily)
                .put("proxyMode", proxyMode)
                .put("lanDns", lanDns)
                .put("lanDnsSuffix", lanSuffix),
        )

    @Test
    fun `warp 配置包含 tun fd 与必须的分段`() {
        val yaml = CoreConfig.render(req(), 42, "test-secret")
        assertTrue("缺少 tun fd", yaml.contains("file-descriptor: 42"))
        assertTrue("stack 应为 gvisor", yaml.contains("stack: gvisor"))
        // 路由交给 VpnService.Builder，内核不能自己抢
        assertTrue("auto-route 必须关闭", yaml.contains("auto-route: false"))
        assertTrue("auto-detect-interface 必须关闭", yaml.contains("auto-detect-interface: false"))
        assertTrue("缺 rules", yaml.contains("MATCH,PROXY"))
        assertTrue("缺 wireguard 出站", yaml.contains("type: wireguard"))
        assertTrue("缺 REST 控制口", yaml.contains("external-controller: 127.0.0.1:9090"))

        File("build/antun-test-config.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)
    }

    @Test
    fun `广告拦截输出 inline rule-provider 与单条 RULE-SET`() {
        // provider 参数只带**条目**，`rule-providers:` 头由 CoreConfig 统一输出
        val provider = """
            |  adblock:
            |    type: inline
            |    behavior: domain
            |    payload:
            |      - doubleclick.net
        """.trimMargin() + "\n"
        val yaml = CoreConfig.render(req(), 42, "s", provider)
        val providerPos = yaml.indexOf("rule-providers:")
        val payloadPos = yaml.indexOf("      - doubleclick.net")
        val rulePos = yaml.indexOf("  - RULE-SET,adblock,REJECT")
        val matchPos = yaml.indexOf("  - MATCH,PROXY")
        assertTrue("缺少 provider 段", providerPos >= 0)
        assertTrue("payload 位置不对", providerPos < payloadPos)
        assertTrue("缺少 RULE-SET", rulePos > payloadPos)
        assertTrue("RULE-SET 必须在 MATCH 之前", rulePos < matchPos)
        assertTrue("不应再逐条铺 DOMAIN-SUFFIX", !yaml.contains("DOMAIN-SUFFIX,doubleclick.net,REJECT"))
        assertEquals(
            "rule-providers 顶层键只能有一个",
            1,
            Regex("(?m)^rule-providers:$").findAll(yaml).count(),
        )
        File("build/antun-test-config-adblock.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)
    }

    @Test
    fun `用户自定义规则插在内网直连之后、广告与 MATCH 之前`() {
        val r = req()
        r.getJSONObject("net").put(
            "rules",
            JSONArray()
                .put(JSONObject().put("type", "DOMAIN-SUFFIX").put("value", "example.com").put("policy", "REJECT"))
                .put(JSONObject().put("type", "IP-CIDR").put("value", "1.2.3.0/24").put("policy", "DIRECT"))
                // 取值含逗号 → 会多拆出一段，必须被丢弃
                .put(JSONObject().put("type", "DOMAIN-SUFFIX").put("value", "bad,value").put("policy", "WARP"))
                // 未知策略 → 丢弃
                .put(JSONObject().put("type", "DOMAIN-SUFFIX").put("value", "bad2.com").put("policy", "PROXY")),
        )
        // 非空 provider 才会输出 RULE-SET 行，用来断言「用户规则在广告之前」
        val yaml = CoreConfig.render(r, 42, "s", "  adblock:\n    type: inline\n")
        val lan = yaml.indexOf("  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve")
        val domain = yaml.indexOf("  - DOMAIN-SUFFIX,example.com,REJECT")
        val ip = yaml.indexOf("  - IP-CIDR,1.2.3.0/24,DIRECT,no-resolve")
        val ad = yaml.indexOf("  - RULE-SET,adblock,REJECT")
        val match = yaml.indexOf("  - MATCH,PROXY")
        assertTrue("缺少内网直连", lan >= 0)
        assertTrue("缺少用户域名规则", domain >= 0)
        assertTrue("IP-CIDR 必须补 no-resolve", ip >= 0)
        assertTrue("用户规则不能抢在内网直连之前", lan < domain)
        assertTrue("用户规则要在广告之前", domain < ad)
        assertTrue("用户规则必须在 MATCH 之前", ip < match)
        assertTrue("非法取值必须丢弃", !yaml.contains("bad,value") && !yaml.contains("bad2.com"))
    }

    @Test
    fun `用户 MATCH 取代默认 MATCH 且只保留一条`() {
        val r = req()
        r.getJSONObject("net").put(
            "rules",
            JSONArray().put(JSONObject().put("type", "MATCH").put("value", "").put("policy", "DIRECT")),
        )
        val yaml = CoreConfig.render(r, 42, "s")
        assertTrue("用户的 MATCH 应生效", yaml.contains("  - MATCH,DIRECT"))
        assertTrue("默认 MATCH 应让位", !yaml.contains("  - MATCH,PROXY"))
        assertEquals("MATCH 只能有一条", 1, Regex("\n  - MATCH,").findAll(yaml).count())
    }

    @Test
    fun `非自定义模式下用户规则不参与渲染`() {
        for (mode in listOf("global", "bypass-mainland")) {
            val r = req()
            r.getJSONObject("net").put("proxyMode", mode)
            r.getJSONObject("net").put(
                "rules",
                JSONArray().put(JSONObject().put("type", "DOMAIN-SUFFIX").put("value", "example.com").put("policy", "REJECT")),
            )
            val yaml = CoreConfig.render(r, 42, "s")
            assertTrue("$mode 模式不该插入用户规则", !yaml.contains("example.com"))
        }
    }

    @Test
    fun `DNS 关闭时不输出 dns 段`() {        val yaml = CoreConfig.render(req(dnsMode = "off"), 42, "test-secret")
        assertTrue("dns 段不该出现", !yaml.contains("dns:\n"))
    }

    @Test
    fun `暂不支持的协议要明确报错而不是给半对的配置`() {
        try {
            CoreConfig.render(req(protocol = "masque"), 42, "test-secret")
            fail("masque 应当抛 Unsupported")
        } catch (e: CoreConfig.Unsupported) {
            assertTrue(e.message!!.contains("masque"))
        }
    }

    /** 订阅节点（vless/ws/tls）：与真实机场下发的格式一致 */
    private val nodeConfig = """
        |  - name: "SUB-NODE"
        |    type: "vless"
        |    server: "104.16.192.1"
        |    port: 443
        |    uuid: "603b7cb9-f394-486e-b9c6-c505fd7e2482"
        |    udp: true
        |    network: "ws"
        |    ws-opts:
        |      path: "/smroamigrm"
        |      headers:
        |        Host: "jty4homj.pages.dev"
        |    tls: true
        |    server-name: "jty4homj.pages.dev"
    """.trimMargin() + "\n"

    private fun subReq(subExit: String, subViaWarp: Boolean): JSONObject =
        req().put("frontConfig", nodeConfig).apply {
            put(
                "net",
                getJSONObject("net")
                    .put("subExit", subExit)
                    .put("subViaWarp", subViaWarp),
            )
        }

    @Test
    fun `节点作为 WARP 前置时 WARP 走 dialer-proxy`() {
        val yaml = CoreConfig.render(subReq("warp", false), 42, "test-secret")
        assertTrue("节点出站缺失", yaml.contains("type: \"vless\""))
        assertTrue("WARP 必须挂在节点上", yaml.contains("dialer-proxy: \"SUB-NODE\""))
        assertTrue("最终出口应是 WARP", yaml.contains("proxies: ['WARP']"))
        // 节点必须排在 WARP 前面（可读性 + 依赖方向）
        assertTrue(yaml.indexOf("SUB-NODE\"") < yaml.indexOf("- name: \"WARP\""))
        File("build/antun-test-config-subwarp.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)
    }

    @Test
    fun `节点出口时出站指向 SUB-NODE 并可经 WARP 承载`() {
        val plain = CoreConfig.render(subReq("node", false), 42, "test-secret")
        assertTrue("最终出口应是节点", plain.contains("proxies: ['SUB-NODE']"))
        assertTrue("节点出口不该给 WARP 加 dialer", !plain.contains("dialer-proxy: \"SUB-NODE\""))
        File("build/antun-test-config-node.yaml").apply { parentFile?.mkdirs() }.writeText(plain)

        val viaWarp = CoreConfig.render(subReq("node", true), 42, "test-secret")
        assertTrue("节点应经 WARP 承载", viaWarp.contains("dialer-proxy: \"WARP\""))
        assertTrue(viaWarp.contains("proxies: ['SUB-NODE']"))
        File("build/antun-test-config-node-warp.yaml").apply { parentFile?.mkdirs() }.writeText(viaWarp)
    }

    @Test
    fun `Psiphon 在 Android 未内置时必须明确报错`() {
        val r = req().apply {
            put("net", getJSONObject("net").put("psiphon", true))
        }
        try {
            CoreConfig.render(r, 42, "test-secret")
            fail("psiphon 应当抛 Unsupported")
        } catch (e: CoreConfig.Unsupported) {
            assertTrue(e.message!!.contains("Psiphon"))
        }
    }

    @Test
    fun `广告与国内规则集共用同一个 rule-providers 头`() {
        // 回归：1.9.36 安卓端两段各自输出 `rule-providers:`，YAML 出现重复顶层键，
        // 内核报 `mapping key "rule-providers" already defined` 直接拒绝启动，
        // 表现为「点连接立刻失败：预检内核启动失败」。
        val r = req()
        r.getJSONObject("net").put("proxyMode", "bypass-mainland")
        val dir = "/data/user/0/com.antun.app/files/antun/rules"
        val ad = "  adblock:\n    type: inline\n    behavior: domain\n    payload:\n      - doubleclick.net\n"
        val yaml = CoreConfig.render(r, 42, "s", ad, rulesDir = dir)

        assertEquals(
            "rule-providers 顶层键只能出现一次",
            1,
            Regex("(?m)^rule-providers:$").findAll(yaml).count(),
        )
        assertTrue("广告条目不能丢", yaml.contains("  adblock:\n    type: inline"))
        assertTrue("国内规则集不能丢", yaml.contains("  cn-domain:\n    type: file"))
        val adPos = yaml.indexOf("  adblock:")
        val cnPos = yaml.indexOf("  cn-ip:")
        assertTrue("广告要排在国内规则集之前", adPos >= 1 && adPos < cnPos)
        File("build/antun-test-config-adcn.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)
    }

    @Test
    fun `规则集模式只输出引用不再内联清单`() {
        val r = req()
        r.getJSONObject("net").put("proxyMode", "bypass-mainland")
        val dir = "/data/user/0/com.antun.app/files/antun/rules"
        val yaml = CoreConfig.render(r, 42, "s", rulesDir = dir)

        // 四份 provider 定义齐全，且路径是绝对路径（内核按 -d 之外的白名单校验）
        assertTrue("缺 lan provider", yaml.contains("  lan:\n    type: file\n    behavior: classical"))
        assertTrue("缺强制代理规则集", yaml.contains("  proxy:\n    type: file\n    behavior: domain"))
        assertTrue("缺 IP 规则集", yaml.contains("  cn-ip:\n    type: file\n    behavior: ipcidr"))
        assertTrue("缺域名规则集", yaml.contains("  cn-domain:\n    type: file\n    behavior: domain"))
        assertTrue("路径必须是绝对路径", yaml.contains("path: '$dir/cn-domain.yaml'"))

        // 引用顺序：内网 → 强制代理 → IP 判据 → 域名判据 → MATCH
        val lan = yaml.indexOf("  - RULE-SET,lan,DIRECT")
        val prox = yaml.indexOf("  - RULE-SET,proxy,PROXY")
        val ip = yaml.indexOf("  - RULE-SET,cn-ip,DIRECT")
        val dom = yaml.indexOf("  - RULE-SET,cn-domain,DIRECT")
        val match = yaml.indexOf("  - MATCH,PROXY")
        assertTrue("缺内网引用", lan >= 0)
        assertTrue("缺强制代理引用", prox >= 0)
        // cn-ip 允许解析域名：被墙域名解析到国内 CDN 就会被抢先判直连，proxy 必须在前
        assertTrue("强制代理层必须排在 cn-ip 之前", lan < prox && prox < ip)
        assertTrue("IP 判据要排在域名判据之前", ip in 1 until dom)
        assertTrue("国内判据必须在 MATCH 之前", dom < match)

        // 不再内联：11 万条逐条拼进 rules 会让配置涨到 2 MB
        assertTrue("不该再内联网段", !yaml.contains("IP-CIDR,10.0.0.0/8,DIRECT,no-resolve"))
        // DNS 用一条 rule-set 引用顶掉逐条 policy
        assertTrue(
            "DNS 应引用规则集，且 DoH 在前、明文兜底在后",
            yaml.contains(
                "\"rule-set:cn-domain\": [https://223.5.5.5/dns-query, https://1.12.12.12/dns-query, 223.5.5.5, 119.29.29.29]"
            )
        )
        assertTrue("不该逐条铺 policy", !yaml.contains("\"+.baidu.com\""))
        File("build/antun-test-config-ruleset.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)

        // custom 模式：规则集定义仍在（内网直连与模式无关），但不带国内判据
        val plain = CoreConfig.render(req(), 42, "s", rulesDir = dir)
        assertTrue("内网直连应恒启用", plain.contains("  - RULE-SET,lan,DIRECT"))
        assertTrue("custom 不该带国内判据", !plain.contains("RULE-SET,cn-"))
        assertTrue("custom 也不该带强制代理层", !plain.contains("RULE-SET,proxy"))
    }

    @Test
    fun `规则集缺失时回落硬编码内网段且不带国内判据`() {
        val r = req()
        r.getJSONObject("net").put("proxyMode", "bypass-mainland")
        val yaml = CoreConfig.render(r, 42, "s") // rulesDir = null
        assertTrue("应回落到硬编码内网段", yaml.contains("  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve"))
        assertTrue("没有规则集就不该有 RULE-SET 引用", !yaml.contains("RULE-SET,cn-"))
        assertTrue("应仍有 MATCH 兜底", yaml.contains("  - MATCH,PROXY"))
    }

    @Test
    fun `内网 DNS 生成策略与直连规则`() {
        val yaml = CoreConfig.render(req(lanDns = "192.168.1.1"), 42, "s")
        assertTrue("缺 nameserver-policy", yaml.contains("  nameserver-policy:"))
        assertTrue("缺内网策略", yaml.contains("\"+.lan\": [192.168.1.1]"))
        assertTrue("缺默认后缀 home.arpa", yaml.contains("\"+.home.arpa\": [192.168.1.1]"))
        // fake-ip 会给内网域名发 198.18.x.x，设备再也连不上
        assertTrue("内网后缀没进 fake-ip-filter", yaml.contains("    - '+.lan'"))
        // respect-rules 下内网 DNS 绕进隧道就到不了，必须直连
        assertTrue("内网 DNS 未直连", yaml.contains("  - IP-CIDR,192.168.1.1/32,DIRECT,no-resolve"))
        File("build/antun-test-config-landns.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)
    }

    @Test
    fun `内网后缀可覆盖且清洗非法字符`() {
        val yaml = CoreConfig.render(req(lanDns = "10.0.0.1", lanSuffix = "*.Corp,+.example.lan, bad_suffix"), 42, "s")
        assertTrue("没去掉 *\\. 前缀或没转小写", yaml.contains("\"+.corp\": [10.0.0.1]"))
        assertTrue(yaml.contains("\"+.example.lan\": [10.0.0.1]"))
        assertTrue("下划线不是合法后缀", !yaml.contains("bad_suffix"))
        // 显式填了后缀就整份替换，不再叠加默认集合
        assertTrue("填了后缀不该再用默认集合", !yaml.contains("\"+.home.arpa\""))
    }

    @Test
    fun `内网 DNS 非法地址被丢弃`() {
        val yaml = CoreConfig.render(req(lanDns = "https://dns.example/dns-query", lanSuffix = "lan"), 42, "s")
        assertTrue("非 IP 输入不该写进配置", !yaml.contains("nameserver-policy"))
        assertTrue("非法地址不该被原样透传", !yaml.contains("dns.example"))
        assertTrue("没生效就不该改 fake-ip-filter", !yaml.contains("'+.lan'"))
    }

    @Test
    fun `内网与国内策略共用一个 nameserver-policy 块`() {
        // rulesDir=null 走逐条展开的回落路径，policy 里才能直接看到国内那条
        val yaml = CoreConfig.render(
            req(lanDns = "192.168.1.1", lanSuffix = "lan", proxyMode = "bypass-mainland"),
            42,
            "s",
            cnDomains = listOf("baidu.com"),
        )
        // 顶层键写两次 = 内核报 mapping key already defined 并拒绝启动（1.9.36 故障）
        assertEquals("nameserver-policy 只能出现一次", 1, Regex("nameserver-policy:").findAll(yaml).count())
        val pol = yaml.indexOf("nameserver-policy:")
        val lan = yaml.indexOf("\"+.lan\": [192.168.1.1]")
        val cn = yaml.indexOf("\"+.baidu.com\"")
        assertTrue("缺内网策略", lan > pol)
        assertTrue("缺国内策略", cn > lan)
        // DoH 目标（443/tcp）与明文目标（53/udp）都要直连，否则查询绕隧道必超时
        assertTrue(yaml.contains("  - IP-CIDR,223.5.5.5/32,DIRECT,no-resolve"))
        assertTrue(yaml.contains("  - IP-CIDR,1.12.12.12/32,DIRECT,no-resolve"))
        assertTrue(yaml.contains("  - IP-CIDR,119.29.29.29/32,DIRECT,no-resolve"))
    }

    @Test
    fun `代理服务器解析器 DoH 优先，引导解析器只写纯 IP`() {
        // 订阅节点写成域名时，内核要在隧道建立前解析它；裸 UDP 53 在丢包网络必挂，
        // 表现为「连接超时」，几乎无法定位。与桌面端 core.rs 同口径。
        val yaml = CoreConfig.render(req(), 42, "s")

        val block = yaml.substringAfter("  proxy-server-nameserver:").substringBefore("\n  nameserver:")
        val items = block.lines().map { it.trim() }.filter { it.startsWith("- ") }
        assertTrue("缺 proxy-server-nameserver", items.isNotEmpty())
        val doh = items.indexOfFirst { it.contains("://") }
        val plain = items.indexOfFirst { !it.contains("://") }
        assertTrue("必须 DoH 在前、明文兜底在后", doh >= 0 && plain > doh)
        assertTrue("DoH 必须是 IP 形式，避免引导解析", items[doh].contains("https://223.5.5.5/dns-query"))

        val boot = yaml.substringAfter("  default-nameserver:").substringBefore("  proxy-server-nameserver:")
        assertTrue("default-nameserver 不能写 DoH URL", !boot.contains("://"))
        val cn = boot.indexOf("223.5.5.5")
        val abroad = boot.indexOf("8.8.8.8")
        assertTrue("引导解析器应优先墙内地址", cn >= 0 && (abroad < 0 || cn < abroad))
    }

    @Test
    fun `预检配置最小且不加载规则集`() {
        // tunFd=-1 = 出口预检：只验节点能不能出网，不该把 1.5 MB 规则集解析一遍。
        val yaml = CoreConfig.render(
            req(proxyMode = "bypass-mainland", lanDns = "192.168.1.1", lanSuffix = "lan"),
            -1,
            "s",
            adProvider = "  - name: ad\n    type: inline\n    payload: []\n",
            cnDomains = listOf("baidu.com"),
            rulesDir = "/data/rules",
        )
        assertTrue("预检不该有 rule-providers", !yaml.contains("rule-providers:"))
        assertTrue("预检不该有 RULE-SET", !yaml.contains("RULE-SET,"))
        assertTrue("预检不该有国内 DNS 策略", !yaml.contains("nameserver-policy:"))
        assertTrue("预检不该有广告规则", !yaml.contains("name: ad"))
        assertTrue("预检不该有内网策略", !yaml.contains("192.168.1.1"))
        assertTrue("预检不该有 tun 段", !yaml.contains("tun:"))
        assertTrue("预检必须走节点", yaml.contains("  - MATCH,PROXY"))
        assertTrue("预检必须有 WARP 出站", yaml.contains("name: \"WARP\""))
        // 控制口与 mixed-port 仍然要在，供 awaitController / traceViaProxy 使用
        assertTrue(yaml.contains("mixed-port: 7890"))
        assertTrue(yaml.contains("external-controller: 127.0.0.1:9090"))
        write("preflight-min.yaml", yaml)
    }

    @Test
    fun `正式连接仍加载规则集`() {
        val yaml = CoreConfig.render(
            req(proxyMode = "bypass-mainland"),
            42,
            "s",
            rulesDir = "/data/rules",
        )
        assertTrue("正式连接必须有 rule-providers", yaml.contains("rule-providers:"))
        assertTrue("正式连接必须有国内规则", yaml.contains("RULE-SET,cn-domain,DIRECT"))
        assertTrue("正式连接必须有 tun 段", yaml.contains("tun:"))
    }

    @Test
    fun `B 方案正式配置带 RULE-SET 引用但 provider 文件为空`() {
        // 快速连接：内核启动配置与 A 方案完全一致（rule-providers + RULE-SET），
        // 区别只在磁盘上的 provider 文件内容 —— 启动时是 `payload:` 空占位，
        // 隧道通后由 CoreRest.reloadProvider 热加载真实清单。
        // 本用例固化「配置必须仍带全部引用」，否则热加载完了也没有规则命中它们。
        val yaml = CoreConfig.render(
            req(proxyMode = "bypass-mainland"),
            42,
            "s",
            rulesDir = "/data/rules",
        )
        assertTrue("必须保留 rule-providers 段供热加载", yaml.contains("rule-providers:"))
        assertTrue("必须保留内网 RULE-SET", yaml.contains("RULE-SET,lan,DIRECT"))
        assertTrue("必须保留强制代理 RULE-SET", yaml.contains("RULE-SET,proxy,PROXY"))
        assertTrue("必须保留国内 IP RULE-SET", yaml.contains("RULE-SET,cn-ip,DIRECT"))
        assertTrue("必须保留国内域名 RULE-SET", yaml.contains("RULE-SET,cn-domain,DIRECT"))
        assertTrue("DNS 必须引用 cn-domain 供热加载后生效", yaml.contains("\"rule-set:cn-domain\""))
        assertTrue("必须仍用 MATCH,PROXY 兜底", yaml.contains("  - MATCH,PROXY"))
        write("fast-connect.yaml", yaml)
    }

    private fun write(name: String, text: String) {
        File("build/antun-test-config").mkdirs()
        File("build/antun-test-config/$name").writeText(text)
    }
}
