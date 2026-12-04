import { useCallback, useEffect, useState } from 'react'

/** 电视端首次渲染的行数：大约铺满一屏，让用户按完方向键立刻看到内容 */
const TV_FIRST = 16
/** 焦点逼近窗口尾部时，一次往下接多少行 */
const TV_STEP = 6
/** 焦点距离窗口尾部还剩几行就开始接下一段（必须先于最后一行触发） */
const TV_PREFETCH = 2

function isTvShell(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('tv')
}

/**
 * 长列表在电视上的渐进渲染窗口（焦点驱动）。
 *
 * 为什么需要：电视那颗 ARM 核 + Chromium 66 渲染一行要十几到二十毫秒（一行
 * 六七个单元格，还带国旗和几个内联 SVG 图标）。实测（索尼 ATV3）日志页 148ms，
 * 而 92 行的节点页/模式页要 1100ms，差别几乎全在这张表上。
 *
 * 早先的做法是「首屏 16 行，之后每帧补 24 行，直到补齐全量」。问题是总渲染量
 * 根本没减少：24 行约 240ms，远超一帧预算，连续几帧把主线程占满近一秒，用户
 * 按遥控器时照样没反应 —— 只是把一次长卡顿拆成了几次连着的卡顿。
 *
 * 现在的做法：不补齐。首屏只出 16 行；焦点每逼近窗口尾部，才往下接一小段
 * （6 行）。用户不往下按，页面就一直只渲染这一屏，切菜单自然就快了。
 *
 * 为什么步长要小：一次扩展 6 行约几十毫秒，短于遥控器长按的重复间隔
 * （TV_REPEAT_GAP=110ms），连续按 ↓ 时每一段都能赶在下一次按键前画完。
 *
 * @returns limit 当前要渲染的行数；grow(index) 在焦点落到第 index 行时调用
 */
export function useRowWindow(total: number): { limit: number; grow: (index: number) => void } {
  const tv = isTvShell()
  const [limit, setLimit] = useState(() => (tv ? Math.min(TV_FIRST, total) : total))

  // 订阅导入、搜索过滤会改变总行数：变短必须跟着收缩（否则停在一个比实际更长的
  // 窗口上）；变长则至少保证首屏那段在 —— 首次进页面时 total 还是 0，等数据到了
  // 才能把窗口撑到 16。
  useEffect(() => {
    if (!tv) return
    const base = Math.min(TV_FIRST, total)
    setLimit((v) => Math.min(total, Math.max(v, base)))
  }, [tv, total])

  /** 焦点落到第 index 行：只有逼近尾部时才接下一段，往回走不缩窗口 */
  const grow = useCallback(
    (index: number) => {
      if (!tv) return
      setLimit((v) => (index < v - TV_PREFETCH ? v : Math.min(total, Math.max(v, index + TV_STEP))))
    },
    [tv, total],
  )

  // 兜底：焦点已经停在最后一个已渲染行时，浏览器找不到下一个可聚焦元素，
  // 方向键会「按不动」—— 而焦点没变就不会再触发 focus，窗口永远长不出来。
  // 所以在捕获阶段先接一段，用户顶多多按一次方向键。
  useEffect(() => {
    if (!tv || limit >= total) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowDown' && e.key !== 'Down') return
      const el = document.activeElement as HTMLElement | null
      const row = (el?.closest?.('[data-row]') ?? null) as HTMLElement | null
      if (!row) return
      const idx = Number(row.dataset.row)
      if (!Number.isFinite(idx) || idx < limit - 1) return
      setLimit((v) => Math.min(total, Math.max(v + TV_STEP, idx + TV_STEP)))
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [tv, limit, total])

  return { limit: tv ? Math.min(limit, total) : total, grow }
}
