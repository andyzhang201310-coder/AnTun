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

import { pushBackHandler } from './backstack'

type Dir = 'up' | 'down' | 'left' | 'right'

/** 电视环境：installTvNav 里根据 UA 给 <html> 加 .tv，样式与交互都以它为准 */
function isTv(): boolean {
  return document.documentElement.classList.contains('tv')
}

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
    /**
     * 电视端页面保活后，7 个隐藏页的控件也在 DOM 里。它们本来会被 usable()
     * 通过 rect 判成 0 尺寸而排除，但那是逐个 getComputedStyle + getBoundingClientRect ——
     * 每按一次方向键就对上万个节点做一次强制样式计算，比当初的挂载还慢。
     * 祖先上有 data-page-off 就直接跳过，纯 DOM 遍历，代价可以忽略。
     */
    if (el.closest('[data-page-off]')) return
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
  /**
   * 同步原生焦点：软键盘、输入框的光标行为都依赖它。
   *
   * 但**输入框例外**：Android TV 上 focus() 一个 input 会立刻弹出软键盘，
   * 电视上键盘占掉半个屏幕 —— 用户只是用方向键从「测速间隔」划过去，还没打算改，
   * 屏幕就被键盘糊住了。真正的编辑意图由「确定」键表达（activate 里对可编辑元素再 focus）。
   */
  if (isEditable(el)) return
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
  /**
   * 从内容区按「左」→ 直接回到**当前页**那一项。
   *
   * 纯几何最近邻只按上下位置挑：焦点停在连接环（页面中部）时按左，
   * 落点会是菜单里垂直位置最接近的那一项（可能是「收藏」），而菜单现在是
   * 「焦点到哪一项，右侧就切到哪一页」—— 用户只是想回到菜单，页面却在脚下被换掉了。
   * 落在当前页对应的那一项上既不会误切页，也顺便告诉用户「你现在在这一页」。
   */
  if (dir === 'left' && fromRegion === 'main' && !scope) {
    const activeNav = document.querySelector<HTMLElement>('.nav-item[data-active="1"]')
    if (activeNav && activeNav !== alive && usable(activeNav)) return activeNav
  }
  const sameVertical = (a: string | null, b: string | null) =>
    a === b || (a === 'top' && b === 'main') || (a === 'main' && b === 'top')
  const pool = !fromRegion
    ? list
    : vertical
      ? list.filter((el) => sameVertical(fromRegion, regionOf(el)))
      : list.filter((el) => (fromRegion === 'top' ? true : regionOf(el) !== 'top'))
  /** 在给定候选集里按方向打分取最优，容差超限的直接跳过 */
  const pick = (cands: HTMLElement[], cap: number): HTMLElement | null => {
    let best: HTMLElement | null = null
    let bestScore = Number.POSITIVE_INFINITY
    for (const el of cands) {
      if (el === alive) continue
      const r = el.getBoundingClientRect()
      const dx = r.left + r.width / 2 - cx
      const dy = r.top + r.height / 2 - cy
      const primary = dir === 'up' ? -dy : dir === 'down' ? dy : dir === 'left' ? -dx : dx
      // 1px 容差：同一行/列的相邻元素中心可能完全等高，等于 0 也要算「在该方向上」
      if (primary <= 1) continue
      /**
       * 上下移动的「偏离」按**横向间隙**算，不用中心点距离。
       *
       * 导入订阅的地址框是整行宽的控件，中心点在卡片正中；从左边那排分段按钮按下，
       * 中心点距离有几百像素，被打分算成「斜下方很远的元素」，而同一列窄按钮的
       * 分数反而更低 —— 结果遥控器永远走不到输入框里，订阅只能靠手指点。
       * 横向有重叠（间隙 0）就说明「在同一列上」，不该再罚分。
       */
      const perp = dir === 'up' || dir === 'down'
        ? (from
            ? Math.max(0, Math.max(from.left - r.right, r.left - from.right))
            : Math.abs(dx))
        : Math.abs(dy)
      if (perp > cap) continue
      const score = primary + perp * 2.2
      if (score < bestScore) {
        bestScore = score
        best = el
      }
    }
    return best
  }
  /**
   * 左右方向：先只认同一条水平带上的控件。
   *
   * 表单行普遍是「左边按钮 + 右边下拉」这样两端对齐的，两端中间空着几百像素。
   * 纯距离打分时，右边那个控件拼不过正下方横跨整行的那一行 —— 从「仅测延迟」
   * 按右会掉进下面的节点表格里，排序下拉永远够不着。这里先把「纵向有重叠」
   * （也就是同一行）的候选取出来单独挑一次，挑不到再退回普通规则。
   */
  if (!vertical && from) {
    const sameRow = pool.filter((el) => {
      if (el === alive) return false
      const r = el.getBoundingClientRect()
      const overlap = Math.min(r.bottom, from.bottom) - Math.max(r.top, from.top)
      return overlap > Math.min(10, r.height * 0.4)
    })
    if (sameRow.length) {
      const hit = pick(sameRow, Number.POSITIVE_INFINITY)
      if (hit) return hit
    }
  }
  /**
   * 上下移动：先定位「最近的一行」，再取该行**最左边**的可聚焦控件。
   *
   * 页面上的按钮常常一左一右（设置页「保存文件/复制文本」靠右，下一行「导入」靠左；
   * 关于页两个按钮也是居中偏右）。纯几何最近邻会尽量沿着当前这一列往下走：
   * 焦点在右边的按钮上时，下一行右边没有控件，它要么斜着跳到一个中间的按钮，
   * 要么直接判定「没有邻居」只能滚屏，遥控器体感是「按下去没反应 / 跳到莫名其妙的地方」。
   *
   * 遥控器的直觉是「换行就回到行首」：上下键只负责换行，行内移动交给左右键。
   * 所以这里按纵向距离选出最近的一行，把焦点落在这一行最左边的控件上，
   * 用户想继续往右再按右键即可。
   */
  if (vertical && from) {
    const inDir: { el: HTMLElement; r: DOMRect; primary: number }[] = []
    for (const el of pool) {
      if (el === alive) continue
      const r = el.getBoundingClientRect()
      // 1px 容差：和当前元素有 1px 以内重叠（卡片描边、行分隔线）也算「在该方向上」
      const primary = dir === 'up' ? from.top - r.bottom : r.top - from.bottom
      if (primary < -1) continue
      /**
       * 换行的横向容差放宽到 80% 屏宽。
       *
       * 上下移动原本也套用 maxPerp（横屏 45%），但换行本来就可能横跨整屏：
       * 从右侧按钮换到下一行左侧按钮，横向间隙几乎是整个内容区宽，卡住就永远走不过去。
       * 纵向活动范围已经由区域过滤（侧栏/顶栏/内容区）限制住了，放宽横向不会飘走。
       */
      const gap = Math.max(0, Math.max(from.left - r.right, r.left - from.right))
      if (gap > window.innerWidth * 0.8) continue
      inDir.push({ el, r, primary })
    }
    if (inDir.length) {
      const minPrimary = Math.min(...inDir.map((x) => x.primary))
      // 同一行的判定：纵向起点相差不超过该行最小控件高度的 70%（表格行、卡片行都够用）
      const tol = Math.max(20, Math.min(...inDir.map((x) => x.r.height)) * 0.7)
      const row = inDir.filter((x) => x.primary <= minPrimary + tol)
      // 取最左；左边界相同的（整行容器 vs 行内按钮）再按纵向先后取
      row.sort((a, b) => a.r.left - b.r.left || a.r.top - b.r.top)
      return row[0].el
    }
  }
  const best = pick(pool, maxPerp)
  if (best) return best
  /**
   * 左右方向没找到 → 单独给侧栏一次机会。
   *
   * 侧栏是固定在左缘的一列菜单，纵向跨度接近满屏；而左右移动的容差按屏高 22% 取，
   * 是为了防止「按右飘到顶栏」。可这条容差对侧栏同样生效时，页面往下滚过一屏之后
   * 按「左」就一个候选都剩不下——用户体感是「遥控器坏了，再也回不到菜单」。
   * 侧栏在水平方向上只有一个，不存在飘走的问题，这里放开纵向容差。
   */
  if (vertical) return null
  const navPool = list.filter((el) => regionOf(el) === 'nav')
  if (!navPool.length) return null
  return pick(navPool, Number.POSITIVE_INFINITY)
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
  /**
   * 原生 <select> 必须单独处理。
   *
   * Android WebView 的下拉列表是系统弹层，只有「真实触摸」才会打开；
   * 遥控器按「确定」走到这里是脚本合成的 el.click()，系统直接忽略 ——
   * 体感就是「下拉框怎么按都展不开」（模式页的「默认顺序」、规则页的类型/策略都是这样）。
   * 所以电视上自己铺一层选项列表，选中后回写 value 并派发 change 事件交给 React。
   */
  if (el.tagName === 'SELECT' && isTv()) {
    openSelectPicker(el as HTMLSelectElement)
    return
  }
  el.click()
}

/* ---------------- 电视端下拉选择器（原生 select 的遥控器替身） ---------------- */

/** 关闭当前打开的选择器（同一时刻只允许一层） */
let closePicker: (() => void) | null = null

/** 把选项写回原生 select，并触发 React 的 onChange（React 监听的是原生 change 事件） */
function applySelectValue(sel: HTMLSelectElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')
  if (desc?.set) desc.set.call(sel, value)
  else sel.value = value
  sel.dispatchEvent(new Event('change', { bubbles: true }))
}

function openSelectPicker(sel: HTMLSelectElement) {
  closePicker?.()
  const options = Array.from(sel.options)
  if (!options.length) return

  const mask = document.createElement('div')
  mask.className = 'tv-picker-mask'
  // 和弹窗/下拉同一套约定：打开期间方向键只在它内部循环
  mask.setAttribute('data-tv-scope', 'picker')

  const box = document.createElement('div')
  box.className = 'tv-picker'
  const title = sel.getAttribute('title') || sel.getAttribute('aria-label') || ''
  if (title) {
    const head = document.createElement('div')
    head.className = 'tv-picker-title'
    head.textContent = title
    box.appendChild(head)
  }

  const list = document.createElement('div')
  list.className = 'tv-picker-list'
  let selected: HTMLButtonElement | null = null
  for (const opt of options) {
    const btn = document.createElement('button')
    btn.type = 'button'
    const current = opt.value === sel.value
    btn.className = `tv-picker-option${current ? ' selected' : ''}`
    btn.textContent = opt.textContent || opt.value
    // 首屏落点：直接停在「当前值」上，用户按一下就能看到自己现在选的是什么
    if (current) {
      btn.setAttribute('data-tv-primary', '')
      selected = btn
    }
    btn.addEventListener('click', () => {
      applySelectValue(sel, opt.value)
      close()
    })
    list.appendChild(btn)
  }
  box.appendChild(list)
  mask.appendChild(box)
  document.body.appendChild(mask)

  const offBack = pushBackHandler(close)

  function close() {
    offBack()
    if (mask.parentNode) mask.parentNode.removeChild(mask)
    if (closePicker === close) closePicker = null
  }
  closePicker = close

  // 焦点交给 watchScope：它会把 highlight 落进新出现的 [data-tv-scope]，
  // 关闭后再还回触发它的那个 select（这里不要手动 focusTo，会顶掉它的 before 记录）
  if (!selected) {
    const first = list.firstElementChild as HTMLElement | null
    if (first) first.setAttribute('data-tv-primary', '')
  }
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
  /**
   * 焦点兜底。
   *
   * 列表异步刷新（扫描完节点、订阅刷新）会把正在聚焦的那一行卸载掉，React 重建后
   * `current` 指向的元素已经不在文档里。此时 nearest() 只能拿 lastPoint 硬算，
   * 一旦那个方向没有邻居，代码只会滚动内容区，焦点永远回不来——用户体感就是
   * 「遥控器突然失灵，怎么按都没反应」。所以任何方向键/确定键进来先补一个落点。
   */
  if (!current || !document.contains(current)) {
    /**
     * 焦点在输入框里时不能「兜底」。
     *
     * 手指/鼠标点进文本框不会经过方向键导航，`current` 往往是空的；这时按任意字母键，
     * 兜底会把焦点甩回侧栏第一个按钮，输入框失焦、软键盘被收起 —— 用户体感是
     * 「打一个字键盘就没了」。这里把输入框本身当作基准点，导航照样有落点，焦点不抢。
     */
    const active = document.activeElement as HTMLElement | null
    if (isEditable(active)) {
      current = active
    } else {
      const recovered = firstFocus()
      if (recovered) focusTo(recovered)
    }
  }
  if (dir) {
    // 光标在输入框里时，左右键属于「移动光标」，不能抢
    if (isEditable(e.target as Element | null) && (dir === 'left' || dir === 'right')) return
    const next = nearest(dir)
    if (!next) {
      /**
       * 侧栏按「右」进内容区。
       *
       * 有些页面一个可聚焦控件都没有（日志页整页都是不可聚焦的文本行），
       * 几何上找不到邻居时焦点就被菜单困住了 —— 遥控器怎么按都是停在菜单上。
       * 这里直接落进内容区（页面自己声明的 data-tv-primary，没有就取第一个控件）。
       */
      if (dir === 'right' && regionOf(current) === 'nav') {
        e.preventDefault()
        focusPageContent(true)
        return
      }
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
 *
 * 例外：焦点还在侧栏上时不能抢。侧栏现在是「焦点到哪一项，右侧就切到哪一页」，
 * 用户按上下浏览菜单时会连续触发换页；如果每次换页都把焦点搬进内容区，
 * 菜单就再也走不动了（按一下往下，人已经被甩到右边）。
 * force = true 用于「在侧栏按右」：这时候用户明确是要进内容区。
 */
export function focusPageContent(force = false) {
  if (!/AnTunTV/i.test(navigator.userAgent)) return
  if (activeScope()) return
  /**
   * 焦点正好停在「当前页那一项」上时让位：这就是用户在菜单里上下浏览，
   * 页面是跟着焦点走的，抢走焦点等于把菜单卡住。
   * 其它情况（返回键切页、焦点落在别的菜单项上）仍然把焦点带进内容区。
   */
  if (!force && current && document.contains(current)
    && current.closest('.desktop-sidebar') && current.hasAttribute('data-active')) return
  /**
   * 取当前可见页的 wrap。电视端页面保活后 8 个 `.page-wrap` 同时在 DOM 里，
   * 直接 `querySelector('.content-scroll .page-wrap')` 永远拿到首页那一棵 ——
   * 从侧栏按「右」进内容区，焦点就飞到看不见的首页去了。
   */
  const wrap =
    document.querySelector<HTMLElement>('.content-scroll .page-slot:not([data-page-off]) .page-wrap')
    ?? document.querySelector<HTMLElement>('.content-scroll .page-wrap')
  if (!wrap) return
  const list: HTMLElement[] = []
  wrap.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => {
    if (usable(el)) list.push(el)
  })
  const target = list.find((el) => el.hasAttribute('data-tv-primary')) ?? list[0]
  if (target) focusTo(target)
  else lastPoint = null
}
