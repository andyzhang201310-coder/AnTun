package com.antun.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * NetDiag 的契约测试：端口不可达时必须返回完整的失败报告，而不是抛异常。
 *
 * 用 1 号端口（必然拒绝连接）模拟「未连接 / 内核没起来」，同时确认
 * DNS 与 AI 两条分支的 JSON 字段、条目数量都符合前端 DiagReport 的预期。
 */
class NetDiagTest {

    @Test
    fun `DNS 端口不可达时返回失败报告`() {
        val r = NetDiag.run(1, "dns")
        assertFalse(r.getBoolean("ok"))
        assertEquals("dns", r.getString("kind"))
        assertTrue(r.getString("summary").contains("请确认已连接"))
        val items = r.getJSONArray("items")
        assertEquals(1, items.length())
        assertEquals("DNS 解析器", items.getJSONObject(0).getString("name"))
        assertFalse(items.getJSONObject(0).getBoolean("ok"))
    }

    @Test
    fun `AI 端口不可达时仍返回五个目标`() {
        val r = NetDiag.run(1, "ai")
        assertFalse(r.getBoolean("ok"))
        assertEquals("ai", r.getString("kind"))
        assertEquals(5, r.getJSONArray("items").length())
        assertTrue(r.getString("summary").contains("全部不可达"))
    }
}
