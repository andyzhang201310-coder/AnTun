import { memo, useEffect, useState } from 'react'
import type { ComponentType } from 'react'
import { Sidebar, TopBar } from './components/Shell'
import { ThemeLangControls } from './components/ui'
import { BrandMark } from './components/BrandMark'
import { HomePage } from './pages/HomePage'
import { ModesPage } from './pages/ModesPage'
import { NodesPage } from './pages/NodesPage'
import { SavedPage } from './pages/SavedPage'
import { RulesPage } from './pages/RulesPage'
import { SettingsPage } from './pages/SettingsPage'
import { LogsPage } from './pages/LogsPage'
import { AboutPage } from './pages/AboutPage'
import { useStore, applyAppearance } from './store'
import { tr } from './i18n'
import { runBackHandler } from './lib/backstack'
import { ensureStorageRestored, maybeScrubLocalStorage, setScrubUiSink, type ScrubUi } from './lib/storageScrub'
import { focusPageContent } from './lib/tvnav'
import { markRenderEnd, markRenderStart, takeTrace } from './lib/tvTrace'
import type { PageId } from './types'

const PAGE_META: Record<PageId, { key: string; sub: string }> = {
  home: { key: 'homeTitle', sub: 'homeSub' },
  modes: { key: 'modesTitle', sub: 'modesSub' },
  nodes: { key: 'nodesTitle', sub: 'nodesSub' },
  saved: { key: 'savedTitle', sub: 'savedSub' },
  rules: { key: 'rulesTitle', sub: 'rulesSub' },
  settings: { key: 'settingsTitle', sub: 'settingsSub' },
  logs: { key: 'logsTitle', sub: 'logsSub' },
  about: { key: 'aboutTitle', sub: 'openSource' },
}

/**
 * 页面组件表，每页都套 memo。
 *
 * 两个作用：
 *  1. 查表代替 `{page === 'home' && <HomePage/>}` 那一串判断，切页只换一个组件。
 *  2. memo 掉与切页无关的重渲染 —— 页面组件不接收任何 props，渲染只取决于自己
 *     订阅的 store 片段。不套 memo 的话，App 因为切页重渲染时会连带把 8 个页面的
 *     render 全跑一遍（节点页要遍历上百个节点、设置页要拼十几张卡片），
 *     实测这一下就要几百毫秒，而且用户完全看不见。
 */
const MEMO_PAGES: Record<PageId, ComponentType> = {
  home: memo(HomePage),
  modes: memo(ModesPage),
  nodes: memo(NodesPage),
  saved: memo(SavedPage),
  rules: memo(RulesPage),
  settings: memo(SettingsPage),
  logs: memo(LogsPage),
  about: memo(AboutPage),
}

/** 首页「再按一次返回退出」的计时基准（模块级：跨渲染保持） */
let lastBackAt = 0

function useAppearance() {
  const theme = useStore((s) => s.settings.theme)
  const lang = useStore((s) => s.settings.lang)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => applyAppearance(theme, lang, mq.matches)
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [theme, lang])
}

/**
 * 平台识别放在应用根部：不依赖首页是否挂载。
 * 之前只在 useEngine（首页）里检测，从其他页面启动时会一直显示 WEB。
 */
function usePlatformDetect() {
  useEffect(() => {
    let tries = 0
    let timer = 0
    const boot = () => {
      const ua = navigator.userAgent
      let platform: 'android' | 'windows' | 'tv' | 'web' = 'web'
      // AnTunTV 是原生侧根据 Leanback/UI_MODE_TYPE_TELEVISION 追加的标记，最权威：
      // 光靠 UA 里的 "TV" 字样判断并不可靠（电视盒子的 WebView UA 常常只有 Android）
      if (/AnTunTV/i.test(ua)) platform = 'tv'
      else if (/Android/i.test(ua)) platform = 'android'
      else if (/Windows/i.test(ua)) platform = 'windows'
      else if (/TV|SmartTV|HbbTV/i.test(ua)) platform = 'tv'
      // Tauri 桥接可能晚于首帧注入，未识别到就短暂重试。
      // 安卓端桥接对象同样暴露 isDesktop（语义是"原生能力可用"），
      // 因此这里必须排除 Android UA，否则会把平台误判成 windows。
      // 电视端 UA 里带着 AnTunTV，安卓 WebView 桥接同样暴露 isDesktop —— 两者都不能被当成桌面壳
      if ((window as any).AnTunDesktop?.isDesktop && !/Android|AnTunTV/i.test(ua)) platform = 'windows'
      if (platform === 'web' && tries < 6) {
        tries++
        timer = window.setTimeout(boot, 250)
        return
      }
      useStore.getState().setPlatform(platform)
    }
    boot()
    return () => window.clearTimeout(timer)
  }, [])
}

export default function App() {
  markRenderStart()
  useAppearance()
  usePlatformDetect()
  // 逐项订阅：连接后的实时数据在独立的 useLive store 里，这里不会被牵着重渲染
  const settings = useStore((s) => s.settings)
  const page = useStore((s) => s.page)
  const setSetting = useStore((s) => s.setSetting)
  const t = (k: string) => tr(k, settings.lang)
  /**
   * 公告状态不能直接读 localStorage 初始化：明文清理把整个数据库删掉后，
   * 存档是异步恢复的（getItem 里等原生取回备份），首帧读到的必然是空值，
   * 于是每个升级用户都会被重新弹一次公告。改成挂载后等恢复落定再判断。
   */
  const [showNotice, setShowNotice] = useState(false)
  /** 本地存储明文清理状态：working 盖遮罩等重启，manual 提示手动重开 */
  const [scrubUi, setScrubUi] = useState<ScrubUi>('off')

  useEffect(() => {
    let cancelled = false
    void (async () => {
      await ensureStorageRestored()
      if (cancelled) return
      let seen = '1'
      try { seen = localStorage.getItem('antun-notice-seen') || '' } catch { /* 存储被禁则不弹 */ }
      if (!seen) setShowNotice(true)
    })()
    return () => { cancelled = true }
  }, [])

  /**
   * 启动自检：磁盘上还有旧版本的明文块时自动清理一次（备份 → 遮罩 → 重启）。
   *
   * 延后 3.5s 是为了让首屏先画出来 —— 清理会重启进程，太早会把"应用刚打开就消失"
   * 变成第一印象。正在连接/已连接时跳过：隧道不该为了清理被无谓切断，
   * 下次启动再补上（状态机是幂等的）。
   */
  useEffect(() => {
    setScrubUiSink(setScrubUi)
    const timer = window.setTimeout(() => {
      const c = useStore.getState().conn
      if (c.connected || c.connecting) return
      void maybeScrubLocalStorage()
    }, 3500)
    return () => {
      window.clearTimeout(timer)
      setScrubUiSink(null)
    }
  }, [])

  const dismissNotice = () => {
    localStorage.setItem('antun-notice-seen', '1')
    setShowNotice(false)
  }

  /**
   * 电视端切页耗时打点：从「遥控器焦点落到菜单项」到「新页首帧上屏」。
   *
   * 必须排在其他 `[page]` effect 前面：effect 按声明顺序执行，排后面就会被
   * 前面那些 effect 里的强制布局拖住，量出来的不是 React 的提交时间。
   */
  useEffect(() => {
    if (!document.documentElement.classList.contains('tv')) return
    const trace = takeTrace()
    if (!trace) return
    const commitMs = performance.now() - trace.from
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const paintMs = performance.now() - trace.from
      console.log(
        `[tv-switch] ${page} total=${commitMs.toFixed(0)} paint=${paintMs.toFixed(0)} `
        + `wait=${trace.wait.toFixed(0)} render=${trace.render.toFixed(0)}`,
      )
    }))
  }, [page])

  // 换页后把遥控器焦点带进内容区（仅电视端生效，桌面/手机是空操作）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      /**
       * 焦点还在侧栏就别抢。
       *
       * 侧栏现在是「焦点到哪一项，右侧就切到哪一页」，用户在菜单里按上下浏览时
       * 本来就该留在菜单里 —— 每切一页就把焦点搬进内容区，等于按一下下键就被
       * 甩出侧栏，菜单再也走不动。这里直接看真实的 document.activeElement，
       * 比内部记录的 current 可靠（tvnav 只在它自己搬焦点时才更新那个变量）。
       */
      const el = document.activeElement as HTMLElement | null
      if (el && el.closest('.desktop-sidebar')) return
      focusPageContent()
    }, 80)
    return () => window.clearTimeout(timer)
  }, [page])

  /**
   * 保活后所有页共用 `.content-scroll` 这一个滚动条：不重置的话，在节点页
   * 滚到中间再切到设置页，设置页会从同一个位置开始 —— 用户看到的是
   * 「新页刚打开就停在半页」。旧版每次重挂天然从顶部开始，这里显式对齐。
   *
   * 推迟到下一帧：React 刚把新页从 `display:none` 改成可见，此时读/写 scrollTop
   * 会**强制浏览器立刻做完整个布局**并同步返回。在电视上那一次布局要几百毫秒，
   * 全部算进切页延迟里 —— 实测把这条改成同步执行时，连最简单的「关于」页也要
   * 440ms。放到 rAF 里之后，页面先上屏，归零动作落在下一帧，用户看不见。
   */
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>('.content-scroll')
      if (el && el.scrollTop !== 0) el.scrollTop = 0
    })
    return () => cancelAnimationFrame(raf)
  }, [page])

  /**
   * 安卓物理返回键 / 电视遥控器返回键的落点。
   *
   * 原生侧（MainActivity.onKeyDown）会调 window.__antunBack() 并看返回值：
   * 返回 "true" 表示前端消费掉了，返回 false 才真的退出进程。
   * 以前这个函数根本不存在，于是"返回"= 直接杀 App —— 在电视上按一次返回
   * 就把隧道和界面一起关掉，是遥控器体验里最刺眼的一处。
   *
   * 优先级：关公告层 → 回首页 → 交还原生（退出）。
   */
  useEffect(() => {
    const back = () => {
      // 弹窗、下拉菜单先消费：遥控器只有一颗返回键，按一次就该收起最上层
      if (runBackHandler()) return true
      if (showNotice) {
        dismissNotice()
        return true
      }
      const s = useStore.getState()
      if (s.page !== 'home') {
        s.setPage('home')
        return true
      }
      /**
       * 首页再按返回：电视上直接退出太容易误触（隧道跟着断），改成两下确认。
       * 第二下必须返回 false 才会真的 finish —— 原生只认返回值。
       */
      if (/AnTunTV/i.test(navigator.userAgent)) {
        const now = Date.now()
        if (now - lastBackAt < 2000) return false
        lastBackAt = now
        const desk = (window as any).AnTunDesktop
        if (typeof desk?.toast === 'function') {
          void Promise.resolve(desk.toast('再按一次「返回」退出 AnTun')).catch(() => {})
        }
        return true
      }
      return false
    }
    ;(window as any).__antunBack = back
    return () => {
      if ((window as any).__antunBack === back) delete (window as any).__antunBack
    }
    // dismissNotice 只读 showNotice，依赖同步即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNotice])

  markRenderEnd()
  return (
    <div className="app-shell">
      <Sidebar />
      <div className="main-area">
        <TopBar title={t(PAGE_META[page].key)} sub={t(PAGE_META[page].sub)}>
          <ThemeLangControls
            theme={settings.theme} lang={settings.lang}
            onTheme={(v) => setSetting('theme', v)} onLang={(v) => setSetting('lang', v)} t={t}
          />
        </TopBar>
        <div className="content-scroll">
          {(() => {
            const Page = MEMO_PAGES[page]
            return <Page />
          })()}
        </div>
      </div>

      {/* 明文清理遮罩：期间禁止任何操作，随后进程自动重启 */}
      {scrubUi !== 'off' && (
        <div className="notice-mask scrub-mask">
          <div className="scrub-box">
            {scrubUi === 'working' ? <div className="scrub-spin" /> : <div className="scrub-mark">✓</div>}
            <div className="scrub-title">{t(scrubUi === 'working' ? 'scrubWorking' : 'scrubManual')}</div>
            <div className="muted scrub-desc">{t(scrubUi === 'working' ? 'scrubWorkingDesc' : 'scrubManualDesc')}</div>
            {scrubUi === 'manual' && (
              <button
                className="btn btn-primary"
                onClick={() => { void (window as any).AnTunDesktop?.quit?.() }}
              >
                {t('scrubClose')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* 首次启动许可提示（复刻原版启动须知） */}
      {showNotice && (
        <div data-tv-scope="notice" className="notice-mask">
          <div className="card fade-in notice-card" style={{ width: '100%', textAlign: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
              <BrandMark size={58} />
            </div>
            <h2 className="notice-title">AnTun</h2>
            <div className="muted notice-tagline">{t('appTagline')}</div>
            <p className="notice-text" style={{ color: 'var(--text-2)', background: 'var(--surface-2)', borderRadius: 12 }}>
              {t('notice')}
            </p>
            <button className="btn btn-primary btn-block" style={{ marginTop: 18 }} onClick={dismissNotice}>{t('confirm')}</button>
          </div>
        </div>
      )}
    </div>
  )
}
