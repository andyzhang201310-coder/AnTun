import { useEffect, useState } from 'react'
import { ShieldCheck, ExternalLink, Rocket, RefreshCw, Download } from 'lucide-react'
import { useStore } from '../store'
import { tr } from '../i18n'
import { Card } from '../components/ui'
import { formatBytes } from '../backup'
import type { AppInfo, AppUpdateInfo, AppUpdateProgress } from '../desktop'

const LINKS = [
  { key: 'projectHome', url: 'https://github.com/andyzhang201310-coder/AnTun' },
]

export function AboutPage() {
  const store = useStore()
  const t = (k: string, vars?: Record<string, string | number>) => tr(k, store.settings.lang, vars)
  const isDesk = !!(window as any).AnTunDesktop?.isDesktop
  const isAndroid = /Android/i.test(navigator.userAgent)
  // Android 桥接层伪装成 AnTunDesktop，所以这里不能只看 isDesk：
  // 真机与模拟器 UA 都带 Android，必须让「关于」页的更新卡片在手机上也能用。
  const canUpdate = isDesk || isAndroid
  const [appVersion, setAppVersion] = useState('')
  const [appUpdate, setAppUpdate] = useState<AppUpdateInfo | null>(null)
  const [appBusy, setAppBusy] = useState<'check' | 'install' | null>(null)
  const [appProgress, setAppProgress] = useState<AppUpdateProgress | null>(null)
  const [appMsg, setAppMsg] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    if (!canUpdate) return
    const desk = (window as any).AnTunDesktop
    desk.appInfo?.().then((info: AppInfo) => setAppVersion(info.version)).catch(() => {})
    desk.appUpdateCheck?.().then((info: AppUpdateInfo) => setAppUpdate(info)).catch(() => {})
    desk.onAppUpdateProgress?.((p: AppUpdateProgress) => setAppProgress(p))
  }, [canUpdate])

  const checkAppUpdate = async () => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.appUpdateCheck) return
    setAppBusy('check')
    setAppMsg(null)
    try {
      const info = await desk.appUpdateCheck()
      setAppUpdate(info)
      setAppMsg({ ok: true, text: info.available ? t('appUpdateAvailable', { v: info.latestVersion }) : t('appUpdateNone') })
    } catch (e: any) {
      setAppMsg({ ok: false, text: t('appUpdateFail', { msg: e?.message || String(e) }) })
    } finally {
      setAppBusy(null)
    }
  }

  const installAppUpdate = async () => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.appUpdateInstall) return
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
      setAppMsg({ ok: false, text: t('appUpdateFail', { msg: message }) })
      store.log('ERROR', `app update failed: ${message}`)
    } finally {
      setAppBusy(null)
    }
  }

  return (
    <div className="page-wrap fade-in stack">
      <Card title={<><ShieldCheck size={16} />{t('aboutTitle')}</>}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <div style={{
            width: 56, height: 56, borderRadius: 16, display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'linear-gradient(135deg, var(--brand), var(--brand-2))', color: '#fff',
            boxShadow: '0 8px 24px rgba(91,110,245,.35)',
          }}><ShieldCheck size={28} /></div>
          <div>
            <div style={{ fontSize: 22, fontWeight: 800 }}>AnTun</div>
            <div className="muted" style={{ fontSize: 12 }}>{t('appTagline')}</div>
          </div>
        </div>
      </Card>

      {/* 应用整包自更新 */}
      <Card title={<><Rocket size={16} />{t('cardAppUpdate')}</>}>
        <div className="muted" style={{ fontSize: 12, lineHeight: 1.6, marginBottom: 12 }}>
          {isAndroid ? t('cardAppUpdateDescAndroid') : isDesk ? t('cardAppUpdateDesc') : t('appUpdateDesktopOnly')}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <span className="badge">{t('appCurrentVersion')}: {appVersion || '—'}</span>
          {appUpdate && (
            <span className={`badge ${appUpdate.available ? 'badge-orange' : 'badge-green'}`}>
              {t('appLatestVersion')}: {appUpdate.latestVersion}
            </span>
          )}
          {!!appUpdate?.size && <span className="muted" style={{ fontSize: 11 }}>{formatBytes(appUpdate.size)}</span>}
        </div>
        {!!appUpdate?.notes && (
          <div className="muted" style={{ fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap', marginBottom: 10, maxHeight: 96, overflow: 'auto' }}>
            {appUpdate.notes}
          </div>
        )}
        {appProgress && (
          <div className="muted" style={{ fontSize: 11, marginBottom: 8 }}>
            {appProgress.message}
            {appProgress.phase === 'downloading' && appProgress.total > 0
              ? ` ${Math.round((appProgress.downloaded / appProgress.total) * 100)}%`
              : ''}
          </div>
        )}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button className="btn btn-outline btn-sm" disabled={!canUpdate || appBusy !== null}
            onClick={checkAppUpdate}>
            <RefreshCw size={14} />{appBusy === 'check' ? t('appChecking') : t('appCheckUpdate')}
          </button>
          <button className="btn btn-primary btn-sm"
            disabled={!canUpdate || appBusy !== null || !appUpdate?.available || store.conn.connected || store.conn.connecting}
            onClick={installAppUpdate} title={t('appUpdateDisconnectFirst')}>
            <Download size={14} />{appBusy === 'install' ? t('appInstalling') : t('appUpdateNow')}
          </button>
        </div>
        {appMsg && (
          <div style={{ fontSize: 12, marginTop: 10, color: appMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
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
