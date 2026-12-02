import { useEffect, useState } from 'react'

/** 电视端首次渲染的行数：大约铺满一屏，让用户按完方向键立刻看到内容 */
const TV_FIRST = 16
/** 之后每帧补多少行 */
const TV_STEP = 24

function isTvShell(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('tv')
}

/**
 * 长列表在电视上的渐进渲染窗口。
 *
 * 为什么需要：电视那颗 ARM 核 + Chromium 66 渲染一行要二十多毫秒（一行十几个
 * 元素，还带国旗图片和四五个内联 SVG 图标），九十多行就是一两秒。用户按一下
 * 方向键，焦点环立刻动了、右侧却要等一秒才有内容 —— 体感就是「侧栏切换卡」。
 * 实测（1.9.26 真机，索尼 ATV3）：日志页 148ms，而带 92 行的节点页/模式页
 * 要 1100ms，差别几乎全在这张表上。
 *
 * 做法：首屏只渲染前 TV_FIRST 行，剩下的在后续帧里分批补齐。页面先出现，
 * 内容随后长出来 —— 总的 CPU 时间差不多，但用户不再对着空白等。
 * 桌面和手机不受影响：那边一帧就能画完，直接全量返回。
 */
export function useRowWindow(total: number): number {
  const tv = isTvShell()
  const [limit, setLimit] = useState(() => (tv && total > TV_FIRST ? TV_FIRST : total))

  useEffect(() => {
    if (!tv || limit >= total) return
    const raf = requestAnimationFrame(() => setLimit((v) => Math.min(total, v + TV_STEP)))
    return () => cancelAnimationFrame(raf)
  }, [tv, limit, total])

  // 桌面/手机直接全量；电视端用窗口值，列表变短（换订阅、搜索过滤）时不能
  // 停在一个比实际行数还大的窗口上
  return tv ? Math.min(limit, total) : total
}
