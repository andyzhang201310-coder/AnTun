/**
 * 电视端切页耗时打点。
 *
 * 为什么需要它：真机上的「卡不卡」没法靠肉眼判断，帧统计（`dumpsys gfxinfo`）
 * 又只反映单帧耗时，看不出用户到底等了多久。这里在三个关键点打时间戳，
 * 就能把一次切页拆成「按键 → React 开始渲染 → React 渲染完 → 上屏」四段，
 * 一眼看出钱花在哪。实测就是靠它发现「保活 8 个页面反而更慢」这件事。
 *
 * 输出走 `console.log('[tv-switch] …')`，原生侧 MainActivity 会把带 `[tv-`
 * 前缀的消息转发到 logcat（tag `AnTunWeb`），所以真机上：
 *
 *     adb logcat -s AnTunWeb
 *
 * 就能看到每一跳的真实数字。桌面/手机不调用这些函数，零开销。
 */

let focusAt = 0
let renderStartAt = 0
let renderEndAt = 0

/** 遥控器焦点落到菜单项的那一刻（一次按键的起点） */
export function markFocus(): void {
  focusAt = performance.now()
}

/** App 函数体开始执行：此时 React 拿到新 page，准备渲染 */
export function markRenderStart(): void {
  renderStartAt = performance.now()
}

/** App 函数体执行完（子组件还没渲染，但已经能看出 App 自身的开销） */
export function markRenderEnd(): void {
  renderEndAt = performance.now()
}

/**
 * 取走一次打点结果并清空。
 * 返回 null 表示这一次 page 变化不是由遥控器焦点触发的（返回键、程序性跳转），
 * 那种情况没有「按键时刻」，测了也没意义。
 */
export function takeTrace(): { from: number; wait: number; render: number } | null {
  if (!focusAt) return null
  const from = focusAt
  const wait = renderStartAt ? renderStartAt - from : -1
  const render = renderStartAt && renderEndAt ? renderEndAt - renderStartAt : -1
  focusAt = 0
  return { from, wait, render }
}
