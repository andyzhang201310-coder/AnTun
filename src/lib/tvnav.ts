/**
 * TV 遥控器 / 键盘空间导航。
 *
 * 背景：Android TV 上 WebView 里没有「Tab 键」，D-pad 的上下左右到底落在哪个元素上，
 * Chromium 默认什么都不做 —— 页面能滚动，但**焦点不会移动**，于是遥控器只能看点不动、
 * 一个按钮都按不到。这里补一套「空间导航」：按几何位置找方向上的最近邻，移动焦点环。
 *
 * 为什么放在前端而不是原生 dispatchKeyEvent：
 *  - WebView 会把 DPAD 事件以普通 keydown（ArrowUp/ArrowDown/Enter）送进页面，
 *    前端直接监听即可，不需要原生做异步 evaluateJavascript 再回包；
 *  - 焦点环、滚动、激活全部在 DOM 里完成，桌面端用键盘操作也顺带受益。
 *
 * 不做的事：不接管文本框里的左右键（那是移动光标），不接管 Back（原生已有 __antunBack）。
 */

type Dir = 'up' | 'down' | 'left' | 'right'

const SELECTOR = [
  'button',
  'a[href]',
  '[role="button"]',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

/** 当前焦点环所在的元素（DOM 里可能已被卸载，用前必须 contains 校验） */
let current: HTMLElement | null = null
/**
 * 最后一个焦点中心点。
 *
 * 换页后旧元素会被 React 卸载，此时如果直接退回「列表第一个元素」，
 * 遥控器的体感是"又从顶上跳下来了"。记住上一个位置，按同一套几何规则继续找，
 * 换页后按下键就会落在新页面顶部附近的同类控件上。
 */
let lastPoint: { x: number; y: number } | null = null

function isEditable(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type
    return !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file'].includes(type)
  }
  return (el as HTMLElement).isContentEditable === true
}

function usable(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false
  const r = el.getBoundingClientRect()
  if (r.width < 6 || r.height < 6) return false
  const cs = getComputedStyle(el)
  if (cs.visibility === 'hidden' || cs.display === 'none') return false
  if (Number(cs.opacity) < 0.15) return false
  if (cs.pointerEvents === 'none') return false
  return true
}

function candidates(): HTMLElement[] {
  const out: HTMLElement[] = []
  document.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => {
    if (usable(el)) out.push(el)
  })
  return out
}

function paint(el: HTMLElement | null, on: boolean) {
  if (!el) return
  el.classList.toggle('tv-focus', on)
}

function focusTo(el: HTMLElement) {
  if (current && current !== el) paint(current, false)
  current = el
  paint(el, true)
  const r = el.getBoundingClientRect()
  lastPoint = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  // 半屏卡片很多，不居中会因为焦点跑到视口外而「点了没反应」
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' })
  // 同步原生焦点：软键盘、输入框的光标行为都依赖它
  try {
    el.focus({ preventScroll: true })
  } catch {
    /* 某些元素不可 focus，忽略 */
  }
}

/**
 * 找方向上最近的元素。
 *
 * 打分用「主方向距离 + 2.2 × 垂直偏移」而不是纯欧氏距离：
 * 纯距离会把斜下方更远的按钮选中，用户体感是「怎么跳到那儿去了」。
 * 加权后同一列/同一行的邻居明显占优，符合遥控器的直觉。
 */
function nearest(dir: Dir): HTMLElement | null {
  const list = candidates()
  if (!list.length) return null
  const alive = current && document.contains(current) ? current : null
  if (!alive && !lastPoint) return list[0]
  const from = alive?.getBoundingClientRect()
  const cx = from ? from.left + from.width / 2 : lastPoint!.x
  const cy = from ? from.top + from.height / 2 : lastPoint!.y
  let best: HTMLElement | null = null
  let bestScore = Number.POSITIVE_INFINITY
  for (const el of list) {
    if (el === alive) continue
    const r = el.getBoundingClientRect()
    const dx = r.left + r.width / 2 - cx
    const dy = r.top + r.height / 2 - cy
    const primary = dir === 'up' ? -dy : dir === 'down' ? dy : dir === 'left' ? -dx : dx
    // 1px 容差：同一行/列的相邻元素中心可能完全等高，等于 0 也要算「在该方向上」
    if (primary <= 1) continue
    const perp = dir === 'up' || dir === 'down' ? Math.abs(dx) : Math.abs(dy)
    const score = primary + perp * 2.2
    if (score < bestScore) {
      bestScore = score
      best = el
    }
  }
  // 该方向上什么都没有（例如从页面顶部按「上」）：停在原地，别把焦点甩到列表末尾
  return best
}

function activate(el: HTMLElement) {
  if (isEditable(el)) {
    // 文本框的「确定」是唤起键盘，不是点击
    try {
      el.focus()
    } catch {
      /* ignore */
    }
    return
  }
  el.click()
}

/** D-pad 在不同 WebView 版本里既可能是 key，也可能只有 keyCode，两条都认 */
function directionOf(e: KeyboardEvent): Dir | null {
  switch (e.key) {
    case 'ArrowUp':
      return 'up'
    case 'ArrowDown':
      return 'down'
    case 'ArrowLeft':
      return 'left'
    case 'ArrowRight':
      return 'right'
  }
  switch (e.keyCode) {
    case 38:
      return 'up'
    case 40:
      return 'down'
    case 37:
      return 'left'
    case 39:
      return 'right'
  }
  return null
}

function onKeyDown(e: KeyboardEvent) {
  const dir = directionOf(e)
  if (dir) {
    // 光标在输入框里时，左右键属于「移动光标」，不能抢
    if (isEditable(e.target as Element | null) && (dir === 'left' || dir === 'right')) return
    const next = nearest(dir)
    if (!next) return
    e.preventDefault()
    focusTo(next)
    return
  }
  if (e.key === 'Enter' || e.keyCode === 23 || e.keyCode === 13) {
    if (isEditable(e.target as Element | null)) return
    const list = candidates()
    const el = current && document.contains(current) ? current : list[0]
    if (!el) return
    e.preventDefault()
    focusTo(el)
    activate(el)
  }
}

/** 鼠标/手指一旦介入就让出焦点环，避免两套高亮同时存在 */
function onPointerDown(e: PointerEvent) {
  if (current) paint(current, false)
  current = null
  const t = e.target as HTMLElement | null
  const hit = t?.closest<HTMLElement>(SELECTOR) ?? null
  if (hit) current = hit
}

let installed = false

export function installTvNav() {
  if (installed) return
  installed = true
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('pointerdown', onPointerDown, true)

  // TV 上的 WebView UA 带 AnTunTV 标记（原生侧检测到 Leanback/TV 时追加）。
  // 有标记就先把焦点落在一个可点元素上，遥控器第一次按下就有反馈。
  if (/AnTunTV/i.test(navigator.userAgent)) {
    document.documentElement.classList.add('tv')
    /**
     * 电视的面板密度普遍是 2x（1080p + density 320），device-width 只有 960 CSS px，
     * 按设备宽排版等于把 65 寸电视当成一台竖屏手机：侧栏挤掉 1/4 宽、三列卡片挤成一坨。
     * 这里按电视惯例把逻辑宽锁在 1920（1080p 面板 1:1 映射），再用 html.tv 放大字号。
     * 4K 电视 density 同为 2x → 物理 3840 / 2 = 1920，同样命中。
     */
    const vp = document.querySelector('meta[name="viewport"]')
    if (vp) vp.setAttribute('content', 'width=1920, user-scalable=no')
    const kick = () => {
      const first = candidates()[0]
      if (first) focusTo(first)
    }
    if (document.readyState === 'complete') window.setTimeout(kick, 600)
    else window.addEventListener('load', () => window.setTimeout(kick, 600), { once: true })
  }
}
