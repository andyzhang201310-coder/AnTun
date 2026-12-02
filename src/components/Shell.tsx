import { Home, Layers, Server, Star, ShieldCheck, Settings, ScrollText, Info, Wifi, WifiOff, Monitor, Smartphone, Tv, Globe } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import type { PageId, Platform } from '../types'
import { useStore } from '../store'
import { tr } from '../i18n'
import { checkAppUpdateBadge, useAppUpdateBadge } from '../lib/appUpdateBadge'
import { markFocus } from '../lib/tvTrace'
import { BrandMark } from './BrandMark'

const NAV: { id: PageId; key: string; icon: typeof Home }[] = [
  { id: 'home', key: 'navHome', icon: Home },
  { id: 'modes', key: 'navModes', icon: Layers },
  { id: 'nodes', key: 'navNodes', icon: Server },
  { id: 'saved', key: 'navSaved', icon: Star },
  { id: 'rules', key: 'navRules', icon: ShieldCheck },
  { id: 'settings', key: 'navSettings', icon: Settings },
  { id: 'logs', key: 'navLogs', icon: ScrollText },
  { id: 'about', key: 'navAbout', icon: Info },
]

/** 构建时由 vite 从 package.json 注入 */
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev'

/**
 * 电视端焦点切页的合并窗口（ms）。
 *
 * 取值要压住遥控器自动重复的间隔（40–60ms），又不能长到让人以为「按了没反应」：
 * 160ms 大致相当于人眼感知「已经停手」的下限，且刚好盖住 2–3 次重复。
 */
const TV_SWITCH_DELAY = 160

/**
 * 「这是一次新的按键」还是「方向键还在自动重复」的分界（ms）。
 *
 * 遥控器按住不放时 Chromium 每 40–60ms 送一次焦点移动；人手单次按键或者
 * 隔一会儿再按一下，间隔通常在 150ms 以上。取 110ms 正好落在两者中间。
 *
 * 上一版不分情况，所有切换都先等 160ms 再动手 —— 那 160ms 对单次按键是纯空等，
 * 用户按下去、焦点环已经动了、右边却要过半秒才变，这就是「还是卡」的来源。
 */
const TV_REPEAT_GAP = 110

function PlatformIcon({ p }: { p: Platform }) {
  if (p === 'android') return <Smartphone size={14} />
  if (p === 'tv') return <Tv size={14} />
  if (p === 'windows') return <Monitor size={14} />
  return <Globe size={14} />
}

export function Sidebar() {
  // 逐项订阅：连接后的流量/延迟刷新不再让侧栏跟着重渲染
  const page = useStore((s) => s.page)
  const setPage = useStore((s) => s.setPage)
  const settings = useStore((s) => s.settings)
  const platform = useStore((s) => s.platform)
  const connected = useStore((s) => s.conn.connected)
  const t = (k: string, vars?: Record<string, string | number>) => tr(k, settings.lang, vars)
  // 有新版本时在版本号前亮一个小红点（启动后静默查一次，失败不打扰）
  const updateAvailable = useAppUpdateBadge((s) => s.available)
  const updateVersion = useAppUpdateBadge((s) => s.latestVersion)
  useEffect(() => {
    // 延后 5 秒：启动瞬间要拉订阅、起内核，更新检查别去抢那点带宽与线程。
    // 失败会自动重试（见 lib/appUpdateBadge.ts），不要因为一次失败就整天不亮。
    const id = window.setTimeout(() => void checkAppUpdateBadge(), 5000)
    return () => window.clearTimeout(id)
  }, [])
  /**
   * 电视端「焦点即切页」的合并窗口。
   *
   * 遥控器按住方向键时，Chromium 的自动重复大约 40–60ms 一下；如果每一下都换页，
   * 就等于每 50ms 卸载并重建一整页（节点页 92 行 ≈ 上千个 DOM 节点）。电视那颗
   * ARM 核上单页挂载要几百毫秒，从「首页」连按到「关于」会把主线程钉死好几秒，
   * 连焦点环都跟着卡 —— 这就是「左侧菜单切换卡顿」的真身。
   *
   * 焦点移动本身几乎零成本（只换一个 class），所以照旧即时响应；
   * 页面等内容停稳再切，连按 7 下只真正挂载 1 次。
   */
  /**
   * 电视端「焦点即切页」。
   *
   * 遥控器把焦点从一项移到另一项时就已经表达了「我要看这页」，
   * 再要求按一次「确定」等于让人多按一下才知道切没切。
   *
   * 分两种情况：
   *  - 人手单次按键（间隔 > TV_REPEAT_GAP）→ 立刻切，零等待；
   *  - 按住方向键（间隔 40–60ms）→ 合并到停手后 160ms 再切，连按 7 下只切 1 次。
   *
   * 页面本身在电视端是保活的（见 App.tsx），所以哪怕第一下就切，成本也只是
   * 一次 display 切换；只有「这页从没打开过」时才真的要挂载。
   */
  const switchTimer = useRef(0)
  const pendingPage = useRef<PageId | null>(null)
  /** 上一次焦点移动的时间戳：用来区分单次按键与自动重复 */
  const lastFocusAt = useRef(0)
  const goPage = (id: PageId) => {
    window.clearTimeout(switchTimer.current)
    switchTimer.current = 0
    pendingPage.current = null
    if (useStore.getState().page === id) return
    // 不用 startTransition：切页是这次按键唯一的目的，降级成低优先级只会让
    // 后台的流量统计刷新插到前面，页面出现得更晚。导航高亮本身就是同一个
    // setPage 驱动的，不存在「先高亮后换页」的取舍了。
    setPage(id)
  }
  const queuePage = (id: PageId, gap: number) => {
    if (useStore.getState().page === id) return
    pendingPage.current = id
    window.clearTimeout(switchTimer.current)
    switchTimer.current = 0
    if (gap > TV_REPEAT_GAP) {
      // 新的一次按键：马上切
      goPage(id)
      return
    }
    // 方向键还在重复：等内容停稳
    switchTimer.current = window.setTimeout(() => goPage(id), TV_SWITCH_DELAY)
  }
  /** 焦点离开菜单时把还没落地的切页补上，避免「高亮在这一项、右边还是上一页」 */
  const flushPage = () => {
    const id = pendingPage.current
    if (id) goPage(id)
  }
  useEffect(() => () => window.clearTimeout(switchTimer.current), [])
  // 底部导航可横向滑动后，切页时要把当前项滚回视野中央（否则点「关于」后看不出选中在哪）
  const navRef = useRef<HTMLElement | null>(null)
  const activeNavRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    // 页已经变了（返回键、连接流程等外部切换）：作废还没落地的待切项，
    // 否则 160ms 后它会再切一次，把用户从新页面拽走
    pendingPage.current = null
    window.clearTimeout(switchTimer.current)
    switchTimer.current = 0
    const nav = navRef.current
    const el = activeNavRef.current
    if (!nav || !el) return
    const left = el.offsetLeft - (nav.clientWidth - el.offsetWidth) / 2
    // 直接赋 scrollLeft：WebView 里 scrollTo 的 smooth 行为时常被忽略，
    // 结果切到「关于」后导航看着还停在起点，用户以为点错了
    nav.scrollLeft = Math.max(0, left)
  }, [page])

  return (
    <>
      {/* 桌面侧栏 */}
      <aside className="desktop-sidebar" style={{
        width: 'var(--sidebar-w)', flex: 'none', display: 'flex', flexDirection: 'column',
        background: 'var(--surface)', borderRight: '1px solid var(--border)', padding: '22px 14px',
      }}>
        <div className="side-brand">
          <BrandMark size={38} />
          <div className="side-brand-text">
            <div className="side-brand-name">{t('appName')}</div>
            <div className="side-brand-tag">{t('appTagline')}</div>
          </div>
        </div>

        {/* 焦点真正离开整块菜单时才补上未落地的切页；项与项之间移动不能 flush，
            否则每移一格都立刻换页，上面的合并窗口等于白设 */}
        <nav
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) flushPage()
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1 }}
        >
          {NAV.map((n) => {
            const Icon = n.icon
            const active = page === n.id
            return (
              <button
                key={n.id}
                className="nav-item"
                data-active={active ? '1' : undefined}
                onClick={() => goPage(n.id)}
                /**
                 * 电视端「焦点即切页」，判断与合并规则见 queuePage 上方注释。
                 * 只在电视上启用：桌面端的 Tab 键浏览不应该顺手改页面。
                 * 换页后 tvnav 的 focusPageContent 会识别「焦点在侧栏」而不再抢焦点，
                 * 所以按住上下键可以一路浏览菜单。
                 */
                onFocus={() => {
                  if (!document.documentElement.classList.contains('tv')) return
                  const now = performance.now()
                  const gap = now - lastFocusAt.current
                  lastFocusAt.current = now
                  markFocus()
                  queuePage(n.id, gap)
                }}
                style={{
                  display: 'flex', alignItems: 'center', padding: '12px 14px', borderRadius: 12,
                  // 原来写的是 transition: all，切页时 8 个菜单项的每个属性都被纳入过渡，
                  // 旧 WebView 上等于额外排一轮动画；这里只保留真正会变的三项
                  fontSize: 14, fontWeight: 650, textAlign: 'left',
                  transition: 'background-color .15s, color .15s, box-shadow .15s',
                  background: active ? 'var(--brand-soft)' : 'transparent',
                  color: active ? 'var(--brand)' : 'var(--text-2)',
                  boxShadow: active ? 'inset 3px 0 var(--brand)' : 'none',
                }}
              >
                <Icon size={19} strokeWidth={active ? 2.4 : 2} />
                {t(n.key)}
              </button>
            )
          })}
        </nav>

        <div className="side-foot" style={{
          borderTop: '1px solid var(--border)', paddingTop: 14, marginTop: 8,
        }}>
          <div className="side-meta muted">
            <PlatformIcon p={platform} />
            <span>{t('platform')}: {platform.toUpperCase()}</span>
          </div>
          <div className={`side-conn${connected ? ' on' : ''}`}>
            {connected ? <Wifi size={15} /> : <WifiOff size={15} />}
            {t(connected ? 'connected' : 'disconnected')}
            {connected && <span className="dot" style={{ marginLeft: 'auto', animation: 'pulse 1.5s infinite' }} />}
          </div>
          {/* 左下角版本号：与 package.json / 安装包保持一致 */}
          <div className="side-ver muted mono">
            <span>AnTun</span>
            <span
              className="side-ver-tag"
              title={
                updateAvailable
                  ? updateVersion
                    ? t('appUpdateAvailable', { v: updateVersion })
                    : t('appUpdateBadgeTip')
                  : `${t('version')} ${APP_VERSION}`
              }
            >
              {updateAvailable && <i className="ver-dot" aria-hidden="true" />}
              <span>v{APP_VERSION}</span>
            </span>
          </div>
        </div>
      </aside>

      {/* 手机底部导航：保留每项 60dp 的舒适宽度（1.9.1 曾压成等分，8 项挤在一起很难点），
          总宽超屏时横向滑动即可，切页后自动把当前项滚到中间。 */}
      <nav className="mobile-nav" ref={navRef} style={{
        display: 'none', position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 50,
        background: 'var(--surface)', borderTop: '1px solid var(--border)',
        padding: '6px 6px calc(6px + env(safe-area-inset-bottom))',
        overflowX: 'auto', overflowY: 'hidden', overscrollBehaviorX: 'contain',
        WebkitOverflowScrolling: 'touch', scrollbarWidth: 'none',
      }}>
        {NAV.map((n) => {
          const Icon = n.icon
          const active = page === n.id
          return (
            <button
              key={n.id}
              onClick={() => setPage(n.id)}
              ref={active ? activeNavRef : undefined}
              style={{
                // 0 0 60px：宽度固定、不参与压缩。8 项合计 480dp，360dp 屏上放得下 6 项左右，
                // 其余靠横向滑动（原来 1 1 0 会把每项压到 45dp，图标和文字全挤在一起）。
                flex: '0 0 auto', width: 60, minWidth: 60, display: 'flex', flexDirection: 'column',
                alignItems: 'center', gap: 3,
                padding: '4px 2px', fontSize: 10.5, fontWeight: 650,
                color: active ? 'var(--brand)' : 'var(--text-3)',
                whiteSpace: 'nowrap', scrollSnapAlign: 'center',
              }}>
              <Icon size={21} strokeWidth={active ? 2.5 : 2} />
              {t(n.key)}
            </button>
          )
        })}
      </nav>
    </>
  )
}

export function TopBar({ children, title, sub }: {
  children?: ReactNode; title: string; sub?: string
}) {
  const settings = useStore((s) => s.settings)
  const connected = useStore((s) => s.conn.connected)
  const connecting = useStore((s) => s.conn.connecting)
  const t = (k: string) => tr(k, settings.lang)
  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="topbar-headline">
          <h1 className="section-title">{title}</h1>
          {sub && <span className="section-sub-inline">{sub}</span>}
        </div>
      </div>
      <span className={`topbar-status badge ${connected ? 'badge-green' : 'badge-gray'}`}>
        {/* 未连接时统一显示「未连接」：WARP 直连模式下也不再用「直连中」，
            那容易被读成「已经在连」 */}
        <span className="dot" />{t(connected ? 'connected' : connecting ? 'connecting' : 'disconnected')}
      </span>
      <div className="topbar-controls">{children}</div>
      {/* 免责声明独立成行：手机上它原来被右侧徽标与主题按钮挤在窄列里，
          23 个字要折成两行（「…使用」/「，禁止售卖！」）。放到整行宽度后一行放得下。 */}
      <p className="section-notice">{t('notice')}</p>
    </header>
  )
}
