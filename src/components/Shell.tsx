import { Home, Layers, Server, Star, ShieldCheck, Settings, ScrollText, Info, Wifi, WifiOff, Monitor, Smartphone, Tv, Globe } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import type { PageId, Platform } from '../types'
import { useStore } from '../store'
import { tr } from '../i18n'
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
  const t = (k: string) => tr(k, settings.lang)
  // 底部导航可横向滑动后，切页时要把当前项滚回视野中央（否则点「关于」后看不出选中在哪）
  const navRef = useRef<HTMLElement | null>(null)
  const activeNavRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 11, padding: '0 10px 22px' }}>
          <BrandMark size={38} />
          <div>
            <div style={{ fontSize: 19, fontWeight: 800, letterSpacing: '-.5px' }}>{t('appName')}</div>
            <div className="muted" style={{ fontSize: 10, marginTop: 1 }}>{t('appTagline')}</div>
          </div>
        </div>

        <nav style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1 }}>
          {NAV.map((n) => {
            const Icon = n.icon
            const active = page === n.id
            return (
              <button
                key={n.id}
                className="nav-item"
                onClick={() => setPage(n.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', borderRadius: 12,
                  fontSize: 14, fontWeight: 650, textAlign: 'left', transition: 'all .2s',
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

        <div style={{
          borderTop: '1px solid var(--border)', paddingTop: 14, marginTop: 8,
          display: 'flex', flexDirection: 'column', gap: 10,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px', fontSize: 11.5 }} className="muted">
            <PlatformIcon p={platform} />
            <span>{t('platform')}: {platform.toUpperCase()}</span>
          </div>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 9, padding: '10px 12px', borderRadius: 12,
            background: connected ? 'var(--success-soft)' : 'var(--surface-2)',
            color: connected ? 'var(--success)' : 'var(--text-3)', fontSize: 12, fontWeight: 700,
          }}>
            {connected ? <Wifi size={15} /> : <WifiOff size={15} />}
            {t(connected ? 'connected' : 'disconnected')}
            {connected && <span className="dot" style={{ marginLeft: 'auto', animation: 'pulse 1.5s infinite' }} />}
          </div>
          {/* 左下角版本号：与 package.json / 安装包保持一致 */}
          <div className="muted mono" style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
            padding: '0 8px', fontSize: 10.5, letterSpacing: '.2px',
          }}>
            <span>AnTun</span>
            <span title={`${t('version')} ${APP_VERSION}`}>v{APP_VERSION}</span>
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
