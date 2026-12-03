import { useEffect, useState } from 'react'
import { ShieldCheck, ExternalLink, Rocket, RefreshCw, Download } from 'lucide-react'
import { useStore } from '../store'
import { engineMarkDisconnected } from '../engine/useEngine'
import { tr } from '../i18n'
import { Card } from '../components/ui'
import { formatBytes } from '../backup'
import { setAppUpdateBadge } from '../lib/appUpdateBadge'
import type { AppInfo, AppUpdateInfo, AppUpdateProgress } from '../desktop'

const LINKS = [
  { key: 'projectHome', url: 'https://github.com/andyzhang201310-coder/AnTun' },
]

/** 行内标记：`**粗体**` 与 `` `代码` `` 只保文本，避免把星号直接显示给用户 */
const stripInline = (s: string) =>
  s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^>\s?/, '')

/**
 * Release notes 的极简 Markdown 渲染。
 * GitHub 的 release body 是 Markdown，直接塞进 <div> 会看到「## 本次改动」「**加粗**」这种原始标记，
 * 手机上尤其难看。这里只认标题 / 列表 / 段落三种结构，行内标记退化为纯文本。
 */
function ReleaseNotes({ text }: { text: string }) {
  const lines = text.split(/\r?\n/)
  return (
    <>
      {lines.map((raw, i) => {
        const line = raw.trim()
        if (!line) return null
        const head = /^#{1,6}\s+(.*)$/.exec(line)
        if (head) return <div key={i} className="note-h">{stripInline(head[1])}</div>
        const item = /^[-*+]\s+(.*)$/.exec(line)
        if (item) return <div key={i} className="note-li">{stripInline(item[1])}</div>
        return <div key={i}>{stripInline(line)}</div>
      })}
    </>
  )
}

export function AboutPage() {
  const store = useStore()
  const t = (k: string, vars?: Record<string, string | number>) => tr(k, store.settings.lang, vars)
  const isDesk = !!(window as any).AnTunDesktop?.isDesktop
  const isAndroid = /Android/i.test(navigator.userAgent)
  // 隧道是否占用中：只用来切换按钮文案。下载阶段保持连接，断开发生在安装包就绪之后
  const liveConn = store.conn.connected || store.conn.connecting
  // Android 桥接层伪装成 AnTunDesktop，所以这里不能只看 isDesk：
  // 真机与模拟器 UA 都带 Android，必须让「关于」页的更新卡片在手机上也能用。
  const canUpdate = isDesk || isAndroid
  const [appVersion, setAppVersion] = useState('')
  const [appUpdate, setAppUpdate] = useState<AppUpdateInfo | null>(null)
  const [appBusy, setAppBusy] = useState<'check' | 'install' | null>(null)
  const [appProgress, setAppProgress] = useState<AppUpdateProgress | null>(null)
  const [appMsg, setAppMsg] = useState<{ ok: boolean; text: string } | null>(null)

  /**
   * 检查更新。silent=true 用于进入页面时的自动检查：
   * 失败不弹红字（用户没主动点，弹错误只会让人以为软件坏了），
   * 但仍显示「检查中」状态，避免十几秒静默期看起来像按钮没生效。
   */
  const runCheck = async (silent: boolean) => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.appUpdateCheck) return
    setAppBusy('check')
    if (!silent) setAppMsg(null)
    try {
      const info: AppUpdateInfo = await desk.appUpdateCheck()
      setAppUpdate(info)
      // 手动检查的结果同步给侧栏小红点：否则「关于」页说已是最新、左下角还亮着红点
      setAppUpdateBadge(info)
      if (!silent) {
        setAppMsg({ ok: true, text: info.available ? t('appUpdateAvailable', { v: info.latestVersion }) : t('appUpdateNone') })
      }
    } catch (e: any) {
      if (!silent) setAppMsg({ ok: false, text: t('appUpdateFail', { msg: e?.message || String(e) }) })
    } finally {
      setAppBusy(null)
    }
  }

  useEffect(() => {
    if (!canUpdate) return
    const desk = (window as any).AnTunDesktop
    /**
     * 注意 `desk?.` —— 只写 `desk.appInfo?.()` 只保护了 appInfo 本身。
     * 桌面壳的 UA 里一定有 Android/桌面标记，但桥还没注入时 `desk` 是 undefined，
     * 这里会直接抛 TypeError，被根部错误边界接住 → 整页变成「界面渲染出错」。
     * 浏览器里预览、或原生桥初始化稍慢时都会命中。
     */
    desk?.appInfo?.().then((info: AppInfo) => setAppVersion(info.version)).catch(() => {})
    desk?.onAppUpdateProgress?.((p: AppUpdateProgress) => {
      setAppProgress(p)
      // 原生在「下载完、校验过」之后才主动拆隧道（preparing）。
      // 这里同步复位界面，否则隧道已经没了、卡片还显示已连接。
      if (p.phase === 'preparing') engineMarkDisconnected('app update')
    })
    // 进页面自动检查一次：Rust 侧已改成 async（spawn_blocking + 直连/镜像并发），
    // 不会再像以前那样把窗口卡成「未响应」
    void runCheck(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canUpdate])

  const checkAppUpdate = () => runCheck(false)

  /**
   * 应用自更新。
   *
   * 旧流程是「先断开再下载」，在「必须连 VPN 才能访问 GitHub」的网络里等于把
   * 下载路径一起切断，永远更新不了。现在改成：
   * - 桌面端：保持连接下载并校验，Rust 在安装包就绪后才停核心、还原系统代理
   *   （安装器会杀掉本进程、走不到退出钩子，代理快照必须提前还原）；
   * - 安卓端：全程不断开，安装 APK 时系统会杀掉本进程，VpnService 随之销毁。
   */
  const installAppUpdate = async () => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.appUpdateInstall) return
    const live = useStore.getState().conn
    const wasLive = live.connected || live.connecting
    setAppBusy('install')
    setAppMsg(null)
    setAppProgress({
      phase: 'downloading', downloaded: 0, total: appUpdate?.size || 0,
      message: isAndroid ? t('appUpdateDownloadingAndroid') : t('appInstalling'),
    })
    try {
      const res: any = await desk.appUpdateInstall()
      // Android 的返回体里带 ok / needsPermission / message：
      // 系统安装权限没开时原生会先跳设置页，这里必须把原因说清楚，不能显示「安装成功」。
      if (res && res.ok === false) {
        setAppMsg({ ok: false, text: res.message || t('appUpdateFail', { msg: res.version || '' }) })
      } else {
        setAppMsg({ ok: true, text: isAndroid ? t('appUpdateOkAndroid') : t('appUpdateOk') })
      }
    } catch (e: any) {
      setAppProgress(null)
      const message = e?.message || String(e)
      // 只有「原生已经断开过」才提示可以重连；下载阶段就失败的话连接还在，别误导
      const offline = wasLive && !useStore.getState().conn.connected
      setAppMsg({
        ok: false,
        text: offline ? t('appUpdateFailDisconnected', { msg: message }) : t('appUpdateFail', { msg: message }),
      })
      store.log('ERROR', `app update failed: ${message}`)
    } finally {
      setAppBusy(null)
    }
  }

  return (
    <div className="page-wrap fade-in stack">
      <Card title={<><ShieldCheck size={16} />{t('aboutTitle')}</>}>
        <div className="about-brand">
          <div className="about-brand-mark"><ShieldCheck size={28} /></div>
          <div className="about-brand-text">
            <div className="about-brand-name">AnTun</div>
            <div className="about-brand-tag">{t('appTagline')}</div>
          </div>
        </div>
      </Card>

      {/* 应用整包自更新 */}
      <Card title={<><Rocket size={16} />{t('cardAppUpdate')}</>}>
        <div className="card-desc" style={{ marginBottom: 12 }}>
          {isAndroid ? t('cardAppUpdateDescAndroid') : isDesk ? t('cardAppUpdateDesc') : t('appUpdateDesktopOnly')}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <span className="badge">{t('appCurrentVersion')}: {appVersion || '—'}</span>
          {appUpdate && (
            appUpdate.available
              // 有新版本才显示线上版本号；否则显示「已是最新」——
              // 线上 Release 落后于本地测试包时，直接显示更低的版本号会自相矛盾
              ? <span className="badge badge-orange">{t('appLatestVersion')}: {appUpdate.latestVersion}</span>
              : <span className="badge badge-green">{t('appUpdateNone')}</span>
          )}
          {!!appUpdate?.available && !!appUpdate.size && (
            <span className="muted" style={{ fontSize: 11 }}>{formatBytes(appUpdate.size)}</span>
          )}
        </div>
        {!!appUpdate?.notes && (
          <div className="release-notes muted" title={appUpdate.notes}>
            <ReleaseNotes text={appUpdate.notes} />
          </div>
        )}
        {appProgress && (() => {
          // 总量未知（清单没带 size / 服务端没给 Content-Length）时走不确定态，
          // 否则进度条会一直停在 0%，看起来像卡死（实际仍在下载）。
          const total = appProgress.total || 0
          const pct = total > 0 ? Math.min(100, Math.round((appProgress.downloaded / total) * 100)) : 0
          return (
            <div className="update-progress">
              <div className="test-progress">
                <i
                  className={total > 0 ? '' : 'indeterminate'}
                  style={total > 0 ? { width: `${Math.max(pct, 2)}%` } : undefined}
                />
              </div>
              <div className="bar-meta">
                <span className="pct">{total > 0 ? `${pct}%` : '…'}</span>
                <span>{appProgress.message}</span>
                {total > 0 && (
                  <span style={{ marginLeft: 'auto' }}>{formatBytes(appProgress.downloaded)} / {formatBytes(total)}</span>
                )}
              </div>
            </div>
          )
        })()}
        <div className="action-row">
          <button className="btn btn-outline btn-sm" disabled={!canUpdate || appBusy !== null}
            onClick={checkAppUpdate}>
            <RefreshCw size={14} />{appBusy === 'check' ? t('appChecking') : t('appCheckUpdate')}
          </button>
          <button className="btn btn-primary btn-sm"
            disabled={!canUpdate || appBusy !== null || !appUpdate?.available}
            onClick={installAppUpdate}
            title={liveConn ? t('appUpdateWillDisconnect') : t('appUpdateNow')}>
            <Download size={14} />
            {appBusy === 'install'
              ? t('appInstalling')
              : liveConn ? t('appUpdateDisconnectAndInstall') : t('appUpdateNow')}
          </button>
        </div>
        {appMsg && (
          <div className="msg-line" style={{ marginTop: 10, color: appMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
            {appMsg.text}
          </div>
        )}
      </Card>

      <Card title={<><ExternalLink size={16} />{t('aboutLinks')}</>}>
        {LINKS.map((l) => (
          <a key={l.key} href={l.url} target="_blank" rel="noreferrer" className="field-row" style={{ display: 'flex' }}>
            <div className="field-label"><div className="t">{t(l.key)}</div><div className="d mono">{l.url}</div></div>
            <ExternalLink size={15} className="muted" />
          </a>
        ))}
      </Card>

      <div className="muted" style={{ textAlign: 'center', fontSize: 11, padding: 12, lineHeight: 1.7 }}>
        {t('notice')}<br />{t('openSource')} · AnTun {new Date().getFullYear()}
      </div>
    </div>
  )
}
