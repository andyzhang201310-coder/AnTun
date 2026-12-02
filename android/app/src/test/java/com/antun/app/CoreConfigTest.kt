package com.antun.app

import org.json.JSONObject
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
                .put("ipFamily", ipFamily),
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
        val provider = """
            |rule-providers:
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
        File("build/antun-test-config-adblock.yaml").apply { parentFile?.mkdirs() }.writeText(yaml)
    }

    @Test
    fun `DNS 关闭时不输出 dns 段`() {
        val yaml = CoreConfig.render(req(dnsMode = "off"), 42, "test-secret")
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
}
