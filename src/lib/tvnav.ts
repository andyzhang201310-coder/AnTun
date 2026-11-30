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

/**
 * 焦点作用域。
 *
 * 弹窗/下拉菜单盖在页面上时，背景按钮在 DOM 里依然"可见可聚焦"，
 * 不隔离的话按方向键会跑到弹窗后面去，遥控器体感是"焦点凭空消失"。
 * 约定：任何模态容器加 `data-tv-scope`，打开期间所有方向键只在它内部循环。
 */
function activeScope(): HTMLElement | null {
  const list = document.querySelectorAll<HTMLElement>('[data-tv-scope]')
  for (const el of list) {
    if (usable(el)) return el
  }
  return null
}

function candidates(): HTMLElement[] {
  const scope = activeScope()
  const root: ParentNode = scope ?? document
  const out: HTMLElement[] = []
  root.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => {
    if (usable(el)) out.push(el)
  })
  return out
}

/**
 * 元素所属的区域。
 *
 * 纯几何最近邻分不清「左侧导航栏」「顶栏」「内容区」，于是会出现两类怪事：
 * 从内容区最下面一行的控件按「下」落到导航栏最底部的「关于」（垂直偏移一米多），
 * 从内容区右侧的开关按「右」落到顶栏右上角那两个图标（垂直偏移半屏）。
 * 遥控器体感都是「焦点凭空飞走了」。
 *
 * 规则：
 *  - 上下：只在同一区域里找；顶栏和内容区算一个整体（从内容区顶部按「上」能进顶栏）。
 *  - 左右：可以跨侧栏↔内容区，但顶栏只允许来自顶栏自己 —— 否则右侧按键会一路飘到屏幕顶端。
 */
function regionOf(el: Element | null): 'nav' | 'top' | 'main' | null {
  if (!el) return null
  if (el.closest('.desktop-sidebar')) return 'nav'
  if (el.closest('.topbar')) return 'top'
  if (el.closest('.main-area') || el.closest('.content-scroll')) return 'main'
  return null
}

/**
 * 首屏落点。
 *
 * 单纯取 DOM 顺序第一个元素会落在侧栏的「首页」上；电视用户开机后的第一件事
 * 是按连接，所以让主操作自己声明 `data-tv-primary`，优先落到它身上。
 */
function firstFocus(): HTMLElement | null {
  const list = candidates()
  return list.find((el) => el.hasAttribute('data-tv-primary')) ?? list[0] ?? null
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
  /**
   * 只在真的看不见时才滚动。
   *
   * 一律 `scrollIntoView` 会把已经完整显示的元素也居中，体感是「按一下方向键，
   * 整页内容先错位一下」—— 刚进新页面时最明显：标题会被顶到可视区外面。
   * 判断基准用内容区自己（顶栏是浮在上面的，window 的 top 不等于可见 top）。
   */
  const view = document.querySelector<HTMLElement>('.content-scroll')?.getBoundingClientRect()
  const visible = view
    ? r.top >= view.top - 4 && r.bottom <= view.bottom + 4
    : r.top >= 0 && r.bottom <= window.innerHeight
  if (!visible) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' })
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
function nearest(dir: Dir, onlyVisible = false): HTMLElement | null {
  let list = candidates()
  if (!list.length) return null
  if (onlyVisible) {
    // 滚动之后只考虑「真的在可视区里」的元素：否则会一发按键直接把焦点丢到屏幕外，
    // 看起来像瞬移（滚动半屏 + 立刻跳到更远的那一行）
    const view = document.querySelector<HTMLElement>('.content-scroll')?.getBoundingClientRect()
    const top = view ? view.top : 0
    const bottom = view ? view.bottom : window.innerHeight
    list = list.filter((el) => {
      const r = el.getBoundingClientRect()
      return r.bottom > top && r.top < bottom
    })
  }
  const scope = activeScope()
  // 焦点已经不在当前作用域里（弹窗刚弹出）→ 先落进弹窗，别拿背景坐标去算邻居
  const alive = current && document.contains(current) && (!scope || scope.contains(current)) ? current : null
  if (!alive && scope) return list[0]
  if (!alive && !lastPoint) return list[0]
  const from = alive?.getBoundingClientRect()
  const cx = from ? from.left + from.width / 2 : lastPoint!.x
  const cy = from ? from.top + from.height / 2 : lastPoint!.y
  /**
   * 跨区域的跳跃上限。
   *
   * 纯几何最近邻有个坏毛病：从内容区右侧的开关按下，屏幕下方没东西可去，
   * 它会把侧栏最底部的「关于」选出来（垂直偏移一米多），遥控器体感是焦点"飞出屏幕"。
   * 上下移动限制横向偏移、左右移动限制纵向偏移，超出就当作该方向没有邻居，
   * 交给外层决定滚动，而不是硬塞一个远处元素。
   *
   * 上下给得宽松（内容区两列卡片可以有几百像素错位），左右必须收紧：
   * 否则从页面中部的开关按「右」，会因为「右边只有顶栏那两个图标」而跳到屏幕最上方，
   * 看上去像焦点突然消失。
   */
  const maxPerp = (dir === 'up' || dir === 'down' ? window.innerWidth * 0.45 : window.innerHeight * 0.22)
  /**
   * 邻居筛选。
   *
   * 上下：侧栏只在侧栏里循环，内容区不会掉到侧栏上；顶栏与内容区视为一体。
   * 左右：可以跨侧栏/内容区，但顶栏只能从顶栏进入，避免右侧按键一路飘到屏幕顶端。
   */
  const vertical = dir === 'up' || dir === 'down'
  const fromRegion = regionOf(alive)
  const sameVertical = (a: string | null, b: string | null) =>
    a === b || (a === 'top' && b === 'main') || (a === 'main' && b === 'top')
  const pool = !fromRegion
    ? list
    : vertical
      ? list.filter((el) => sameVertical(fromRegion, regionOf(el)))
      : list.filter((el) => (fromRegion === 'top' ? true : regionOf(el) !== 'top'))
  let best: HTMLElement | null = null
  let bestScore = Number.POSITIVE_INFINITY
  for (const el of pool) {
    if (el === alive) continue
    const r = el.getBoundingClientRect()
    const dx = r.left + r.width / 2 - cx
    const dy = r.top + r.height / 2 - cy
    const primary = dir === 'up' ? -dy : dir === 'down' ? dy : dir === 'left' ? -dx : dx
    // 1px 容差：同一行/列的相邻元素中心可能完全等高，等于 0 也要算「在该方向上」
    if (primary <= 1) continue
    const perp = dir === 'up' || dir === 'down' ? Math.abs(dx) : Math.abs(dy)
    if (perp > maxPerp) continue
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
    if (!next) {
      // 该方向没有可聚焦元素：让内容区滚动半屏，否则用户在列表底部按「下」毫无反应
      const scroller = document.querySelector<HTMLElement>('.content-scroll')
      if (scroller && (dir === 'up' || dir === 'down')) {
        const step = Math.round(scroller.clientHeight * 0.55)
        scroller.scrollBy({ top: dir === 'down' ? step : -step, behavior: 'smooth' })
        e.preventDefault()
        // 滚动后原来「不存在」的邻居就出现了；等动画走完再找一次，
        // 否则用户得按两下方向键才有反馈（第一下只滚动，焦点不动）
        window.setTimeout(() => {
          // 滚动把 current 的位置也挪了，先用新位置刷新基准，再算邻居
          if (current && document.contains(current)) {
            const r = current.getBoundingClientRect()
            lastPoint = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
          }
          const again = nearest(dir, true)
          if (again && again !== current) focusTo(again)
        }, 260)
      }
      return
    }
    e.preventDefault()
    focusTo(next)
    return
  }
  if (e.key === 'Enter' || e.keyCode === 23 || e.keyCode === 13) {
    if (isEditable(e.target as Element | null)) return
    const scope = activeScope()
    const el = current && document.contains(current) && (!scope || scope.contains(current))
      ? current
      : firstFocus()
    if (!el) return
    e.preventDefault()
    /**
     * 必须吃掉事件，否则「激活两次」。
     *
     * 不少可聚焦行自己带了 `onKeyDown Enter -> doSomething`（节点行、订阅行、连接按钮），
     * 这里又 dispatch 了一次 click。不阻止冒泡的话：click 触发一次 + 元素自己的 Enter
     * 处理再触发一次，体感是「按确定没反应」（两次相反操作互相抵消）或者直接反着来。
     */
    e.stopPropagation()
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

/**
 * 弹窗/下拉的生命周期。
 *
 * 弹出：焦点立刻进弹窗。否则用户按第一下方向键时焦点还在背景元素上，
 *       看起来像「弹出菜单没接住遥控器」。
 * 关闭：焦点回到弹出它的那个控件（触发按钮），而不是跳回页面主按钮 ——
 *       从「协议」下拉退出后接着按下，应该在协议卡片上继续走，而不是飞回连接环。
 */
function watchScope() {
  let had = !!activeScope()
  /** 打开弹层时被顶掉焦点的元素，关闭后还给它 */
  let before: HTMLElement | null = null
  let timer = 0
  /** 弹层刚插入时还在淡入（opacity 从 0 起），第一帧不算「可用」，要轮询几次 */
  let polls = 0

  /**
   * 把焦点落进弹层，并防一次「刚点上就被换掉」。
   *
   * 弹层的列表项是 React 现算的，打开后往往还会再渲染一轮（测量、动画、状态收敛），
   * 刚拿到高亮的节点会被替换成新节点 —— 节点一卸载，高亮就没了，屏幕上看起来
   * 弹层没有任何焦点。稍后再确认一次，没了就补上。
   */
  const focusScopeFirst = () => {
    const first = firstFocus()
    if (!first) return
    focusTo(first)
    window.setTimeout(() => {
      if (!activeScope()) return
      if (current && document.contains(current)) return
      const again = firstFocus()
      if (again) focusTo(again)
    }, 180)
  }

  const tick = () => {
    timer = 0
    const has = !!activeScope()
    if (!had && has) {
      before = current && document.contains(current) ? current : null
      /**
       * 注意别把 `current` 直接清空。
       *
       * focusTo 负责把旧节点的高亮摘掉，提前清空 `current` 就没人去摘了 ——
       * 弹层接管焦点后，原来那个按钮会一直亮着，屏幕上出现两个高亮，
       * 遥控器按方向键时看到的又是另一个位置，非常迷惑。
       */
      focusScopeFirst()
      had = true
      polls = 0
      return
    }
    if (!had && !has && polls < 8) {
      polls++
      timer = window.setTimeout(tick, 110)
      return
    }
    if (had && !has) {
      const back = before && document.contains(before) && usable(before) ? before : null
      if (back) {
        focusTo(back)
      } else {
        paint(current, false)
        current = null
        lastPoint = null
        focusPageContent()
      }
      before = null
      had = false
      polls = 0
      return
    }
    if (had && has) {
      /**
       * 弹层里又重渲染了一次。
       *
       * 下拉/弹窗的列表项是 React 现算的，状态一变整批节点会被重建：焦点环挂在旧节点上，
       * 旧节点一卸载，屏幕上就没有任何高亮了。这里把焦点补回弹层里的第一个可聚焦元素。
       */
      if (!current || !document.contains(current)) focusScopeFirst()
      polls = 0
    }
  }

  const obs = new MutationObserver(() => {
    if (timer) return
    // 每次 DOM 变动都重新给一段轮询预算：弹层插入后还要淡入一两帧，
    // 上一次变动用掉的次数不该影响这一次能不能接住弹层
    polls = 0
    timer = window.setTimeout(tick, 60)
  })
  obs.observe(document.body, { childList: true, subtree: true })
}

export function installTvNav() {
  if (installed) return
  installed = true
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('pointerdown', onPointerDown, true)
  watchScope()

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
      const first = firstFocus()
      if (first) focusTo(first)
    }
    if (document.readyState === 'complete') window.setTimeout(kick, 600)
    else window.addEventListener('load', () => window.setTimeout(kick, 600), { once: true })
  }
}

/**
 * 换页后把焦点带进内容区。
 *
 * 电视上切页靠侧栏导航，切完焦点还停在侧栏，用户必须按「右」才能进新页面，
 * 十次有八次会以为没切换成功。这里在页面挂载后主动把焦点落到内容区第一个控件。
 */
export function focusPageContent() {
  if (!/AnTunTV/i.test(navigator.userAgent)) return
  if (activeScope()) return
  const wrap = document.querySelector<HTMLElement>('.content-scroll .page-wrap')
  if (!wrap) return
  const list: HTMLElement[] = []
  wrap.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => {
    if (usable(el)) list.push(el)
  })
  const target = list.find((el) => el.hasAttribute('data-tv-primary')) ?? list[0]
  if (target) focusTo(target)
  else lastPoint = null
}
