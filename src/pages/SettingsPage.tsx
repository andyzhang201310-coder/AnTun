import { useState, useEffect, useRef } from 'react'
import { Cpu, Route, Rocket, Database, RotateCcw, KeyRound, Check, AlertCircle, Download, RefreshCw, Activity, ShieldCheck, Share2, QrCode, Copy, FolderOpen, FileJson, Upload, ScanLine, Lock, Wifi } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useStore } from '../store'
import { tr } from '../i18n'
import { Card, Toggle, FieldRow, Segment, ProtocolPicker } from '../components/ui'
import { QrScanDialog } from '../components/QrScanDialog'
import { useEngine, waitForConnectIdle, runAutoProbeNow } from '../engine/useEngine'
import { parseWarpCredential } from '../engine/credential'
import { regionName } from '../lib/region'
import { buildBackup, applyBackup, extractUrl, formatBytes, type ImportMode } from '../backup'
import { runStorageScrub, storageRestoredKeys, storageScrubAvailable } from '../lib/storageScrub'
import type { CoreComponentStatus, CoreUpdateStatus, RegionOption, DiagReport, CredentialInfo, ShareInfo, BackupFileInfo } from '../desktop'

export function SettingsPage() {
  const store = useStore()
  const { settings: s } = store
  const { connect, disconnect, cancel } = useEngine()
  const [psiphonBusy, setPsiphonBusy] = useState(false)
  const t = (k: string, vars?: Record<string, string | number>) => tr(k, s.lang, vars)
  const [warpText, setWarpText] = useState('')
  const [warpMsg, setWarpMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [hasCred, setHasCred] = useState(false)
  const [credInfo, setCredInfo] = useState<CredentialInfo | null>(null)
  const [coreStatus, setCoreStatus] = useState<CoreUpdateStatus | null>(null)
  const [coreBusy, setCoreBusy] = useState<'mihomo' | 'psiphon' | null>(null)
  const [coreMsg, setCoreMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [regions, setRegions] = useState<RegionOption[]>([])
  const [regionMsg, setRegionMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [diag, setDiag] = useState<DiagReport | null>(null)
  const [diagBusy, setDiagBusy] = useState<'dns' | 'ai' | null>(null)
  // 本地存储明文清理（1.9.26）
  const [scrubCan] = useState(() => storageScrubAvailable())
  const [scrubBusy, setScrubBusy] = useState(false)
  const [scrubMsg, setScrubMsg] = useState<{ ok: boolean; text: string } | null>(null)
  // 启动时从原生备份恢复了多少项（只读一次，render 里不再调模块函数）
  const [restoredKeys] = useState(() => storageRestoredKeys())
  // 自动测速选优：手动触发一次时要给出「测了几个 / 选了谁」的即时反馈
  const [probeBusy, setProbeBusy] = useState(false)
  const [probeMsg, setProbeMsg] = useState<string | null>(null)
  const isDesk = !!(window as any).AnTunDesktop?.isDesktop
  /**
   * Android 版没有「内置共享凭证」这回事：内核只能拿本机注册（或用户粘贴）的密钥建隧道，
   * 所以卡片说明与身份徽章都要换一套措辞，否则用户会以为失败了还能兜底。
   */
  const isAndroid = /Android/i.test(navigator.userAgent)
  /**
   * WARP 协议是否参与建链。订阅模式「节点出口」且未开启「经 WARP 承载」时，
   * 隧道完全由订阅节点自己的协议（如 VLESS）承担，render_config 里那条 WARP
   * 出站不会被任何组引用，协议项选了也不生效 —— 与首页协议下拉框同一判定。
   */
  const warpInPlay = !(s.connMode === 'subscription' && s.subExit === 'node' && !s.subViaWarp)
  const subNode = store.subNodes.find((n) => n.id === s.frontNodeId)

  // ---- 备份与同步 ----
  const [backupPaste, setBackupPaste] = useState('')
  const [importMode, setImportMode] = useState<ImportMode>('merge')
  const [backupMsg, setBackupMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [backupBusy, setBackupBusy] = useState<'export' | 'share' | 'import' | 'push' | 'pull' | null>(null)
  const [exported, setExported] = useState<{ path: string; size: number } | null>(null)
  /**
   * 局域网同步的角色。与 Karing 一致：发送（我有配置要给别人）/ 接收（我要别人的配置），
   * 每个角色下都有「生成二维码」和「扫描二维码」两个动作，四种组合都成立：
   *   发送 + 生成码 = 对方扫码来拉       发送 + 扫码 = 扫对方的接收码，我推过去
   *   接收 + 生成码 = 我显示码等对方推   接收 + 扫码 = 扫对方的分享码，我拉过来
   */
  // 电视上几乎只会「接收」：遥控器打字难、没有摄像头，默认停在接收端省一次切换。
  // 不能把判断写进 useState 初值：platform 初值是 'web'，要等 UA 探测完才变成 'tv'，
  // 那时组件早就挂载完，初值只会留在 'send'（电视上真的踩到过）。
  const [syncRole, setSyncRole] = useState<'send' | 'recv'>('send')
  /** 用户手动切过角色后，就不再被 platform 探测结果覆盖 */
  const roleTouched = useRef(false)
  const [share, setShare] = useState<ShareInfo | null>(null)
  const [shareLeft, setShareLeft] = useState(0)
  /** 待确认的备份（推送收到或扫码拉取），必须由用户点合并/替换才真正应用 */
  const [incoming, setIncoming] = useState<{ text: string; from: string; bytes: number } | null>(null)
  const incomingTaken = useRef(false)
  const [files, setFiles] = useState<BackupFileInfo[] | null>(null)
  const [scanOpen, setScanOpen] = useState(false)

  /** 复制到剪贴板：WebView2 里 clipboard API 偶发被拒，退回 execCommand 兜底 */
  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch { /* 走兜底 */ }
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch {
      return false
    }
  }

  const doExportFile = async () => {
    if (!isDesk) return
    setBackupBusy('export')
    setBackupMsg(null)
    try {
      const info = await (window as any).AnTunDesktop.backupExport(buildBackup())
      setExported(info)
      setBackupMsg({ ok: true, text: `${t('backupSaved')} ${info.path}` })
      store.log('INFO', `backup exported: ${info.size} bytes`)
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('backupExportFail', { msg: e?.message || e }) })
    } finally {
      setBackupBusy(null)
    }
  }

  const doCopyBackup = async () => {
    const ok = await copyText(buildBackup())
    setBackupMsg(ok ? { ok: true, text: t('backupCopied') } : { ok: false, text: t('backupCopyFail') })
  }

  /** 起一次局域网同步服务。send 下发本机备份，recv 只等对方推送。 */
  const startListen = async (role: 'send' | 'recv') => {
    if (!isDesk) {
      setBackupMsg({ ok: false, text: t('syncNoDesk') })
      return
    }
    setBackupBusy('share')
    setBackupMsg(null)
    setIncoming(null)
    incomingTaken.current = false
    try {
      const payload = role === 'send' ? buildBackup() : null
      const info: ShareInfo = await (window as any).AnTunDesktop.syncListenStart(role, payload, 600)
      setShare(info)
      setShareLeft(Math.max(0, info.expiresAt - Math.floor(Date.now() / 1000)))
      store.log('INFO', `lan sync ${role} started: ${info.url}`)
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('syncFailed', { msg: e?.message || e }) })
    } finally {
      setBackupBusy(null)
    }
  }

  const stopShare = async () => {
    try {
      await (window as any).AnTunDesktop.syncListenStop?.()
      setShare(null)
      store.log('INFO', 'lan sync stopped')
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('syncStopFailed', { msg: e?.message || e }) })
    }
  }

  /** 扫到对方的接收码（/r/）：把本机备份推过去。 */
  const pushToPeer = async (url: string) => {
    if (!isDesk) {
      setBackupMsg({ ok: false, text: t('syncNoDesk') })
      return
    }
    setBackupBusy('push')
    setBackupMsg(null)
    try {
      const payload = buildBackup()
      const n: number = await (window as any).AnTunDesktop.syncPush(url, payload)
      setBackupMsg({ ok: true, text: t('syncPushed', { kb: (n / 1024).toFixed(1) }) })
      store.log('INFO', `lan sync pushed ${n} bytes`)
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('syncPushFail', { msg: e?.message || e }) })
    } finally {
      setBackupBusy(null)
    }
  }

  /** 扫到对方的分享码（/p/）：把对方的备份拉过来，等用户确认。 */
  const pullFromPeer = async (url: string) => {
    if (!isDesk) {
      setBackupMsg({ ok: false, text: t('syncNoDesk') })
      return
    }
    setBackupBusy('pull')
    setBackupMsg(null)
    try {
      const text: string = await (window as any).AnTunDesktop.syncFetchUrl(url)
      const host = url.replace(/^https?:\/\//i, '').split('/')[0]
      setIncoming({ text, from: host, bytes: text.length })
      store.log('INFO', `lan sync pulled ${text.length} bytes from ${host}`)
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('syncPullFail', { msg: e?.message || e }) })
    } finally {
      setBackupBusy(null)
    }
  }

  const doImport = async (raw?: string, modeOverride?: ImportMode) => {
    const mode = modeOverride ?? importMode
    const text = (raw ?? backupPaste).trim()
    if (!text) {
      setBackupMsg({ ok: false, text: t('backupEmpty') })
      return
    }
    setBackupBusy('import')
    setBackupMsg(null)
    try {
      let payload = text
      // 不是 JSON 就当作局域网链接：二维码扫出来是链接，粘贴进来也走这条
      if (!payload.startsWith('{')) {
        const url = extractUrl(payload)
        if (!url) throw new Error('内容不是备份 JSON，也没找到 http(s) 链接')
        if (!isDesk) throw new Error(t('syncNoDesk'))
        payload = await (window as any).AnTunDesktop.syncFetchUrl(url)
      }
      const r = applyBackup(payload, mode)
      const base = mode === 'merge'
        ? t('backupDoneMerge', { s: r.subscriptions, n: r.subNodes, f: r.savedNodes, r: r.rules })
        : t('backupDoneReplace', { s: r.subscriptions, n: r.subNodes, f: r.savedNodes, r: r.rules, k: r.settingsApplied })
      setBackupMsg({ ok: true, text: r.frontNodeFixed ? `${base} · ${t('backupFrontFixed')}` : base })
      store.log('INFO', `backup imported (${mode}): subs=${r.subscriptions} nodes=${r.subNodes} saved=${r.savedNodes} rules=${r.rules}`)
      setBackupPaste('')
      setIncoming(null)
      setFiles(null)
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('backupFail', { msg: e?.message || e }) })
    } finally {
      setBackupBusy(null)
    }
  }

  const importFromFile = async (path: string) => {
    try {
      const text: string = await (window as any).AnTunDesktop.backupRead(path)
      await doImport(text)
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('backupFail', { msg: e?.message || e }) })
    }
  }

  const copyLink = async (url: string) => {
    const ok = await copyText(url)
    setBackupMsg(ok ? { ok: true, text: t('syncCopied') } : { ok: false, text: t('backupCopyFail') })
  }

  const loadFiles = async () => {
    if (!isDesk) return
    try {
      const list: BackupFileInfo[] = await (window as any).AnTunDesktop.backupList()
      setFiles(list)
      if (!list.length) setBackupMsg({ ok: false, text: t('backupNoFiles') })
    } catch (e: any) {
      setBackupMsg({ ok: false, text: t('backupFail', { msg: e?.message || e }) })
    }
  }

  /**
   * 扫码结果按**对端**的角色决定动作，而不是看本机当前选的是哪一端 ——
   * 二维码里已经写清对方在做什么：
   *
   * - `/r/<token>` = 对方开着接收通道 → 本机把备份推过去（POST）
   * - `/p/<token>` = 对方在共享备份     → 本机把备份拉过来（GET）
   *
   * 都不是时退回旧行为：当作链接填进导入框，由用户自己确认。
   * 无论哪条路，拿到的备份都不会自动应用，必须点「合并」或「替换」。
   */
  const onScanResult = (text: string) => {
    setScanOpen(false)
    store.log('INFO', `qr scanned: ${text.slice(0, 80)}`)
    const url = extractUrl(text)
    if (!url) {
      setBackupPaste(text)
      setBackupMsg({ ok: true, text: t('scanFound') })
      return
    }
    const kind = url.match(/\/\/[^/]+\/([rp])\//i)?.[1]?.toLowerCase()
    if (kind === 'r') {
      setSyncRole('send')
      void pushToPeer(url)
    } else if (kind === 'p') {
      setSyncRole('recv')
      void pullFromPeer(url)
    } else {
      setBackupPaste(url)
      setBackupMsg({ ok: true, text: t('scanFound') })
    }
  }

  const loadCoreStatus = async () => {
    const desk = (window as any).AnTunDesktop
    if (!isDesk || !desk?.coreUpdateStatus) return
    try {
      setCoreStatus(await desk.coreUpdateStatus())
    } catch {
      // 状态查询失败时保留上一次结果，不打断其他设置操作
    }
  }

  useEffect(() => {
    if (!isDesk) return
    const desk = (window as any).AnTunDesktop
    void loadCoreStatus()
    desk.psiphonRegions?.().then((list: RegionOption[]) => setRegions(list)).catch(() => setRegions([]))
    // 先读凭证（缺文件时原生会当场匿名注册一把独享身份），**再**查身份信息：
    // 两个请求并发发出去的话，身份信息往往在注册完成前就返回，
    // 界面会一直停在「未配置 / 内置共享」——这也是设置页那张卡看起来不对的原因。
    desk.loadCredential?.()
      .then((c: any) => {
        setHasCred(!!c)
        return desk.credentialInfo?.()
      })
      .then((info: CredentialInfo | null) => setCredInfo(info ?? null))
      .catch(() => setHasCred(true))
    // 开机自启以系统实际状态为准，避免界面与注册表不一致
    desk.getAutoStart?.().then((v: boolean) => {
      if (v !== useStore.getState().settings.autoStart) store.setSetting('autoStart', v)
    }).catch(() => {})
  }, [isDesk])

  /** platform 探测完成后，把电视的默认角色补成「接收」（用户手动切过就不动） */
  useEffect(() => {
    if (roleTouched.current) return
    setSyncRole(store.platform === 'tv' ? 'recv' : 'send')
  }, [store.platform])

  /**
   * 同步服务跑在原生侧，切页不会中断（用户很可能切到别的页面去扫码）。
   * 重新进入设置页时把仍在有效期内、或已经收到推送的服务恢复出来，
   * 避免「二维码丢了」和「收到东西但没提示」两种错觉。
   */
  useEffect(() => {
    if (!isDesk) return
    const desk = (window as any).AnTunDesktop
    desk.syncListenStatus?.()
      .then((info: ShareInfo | null) => {
        if (!info) return
        setSyncRole(info.mode === 'recv' ? 'recv' : 'send')
        if (info.received) {
          // 推送已到但还没取走：直接取出来交给确认区
          void desk.syncListenTake?.().then((text: string | null) => {
            if (!text) return
            incomingTaken.current = true
            setIncoming({ text, from: info.received?.peer ?? '局域网设备', bytes: text.length })
          }).catch(() => {})
          return
        }
        setShare(info)
        setShareLeft(Math.max(0, info.expiresAt - Math.floor(Date.now() / 1000)))
      })
      .catch(() => {})
  }, [isDesk])

  useEffect(() => {
    if (!share) return
    const tick = () => {
      const left = Math.max(0, share.expiresAt - Math.floor(Date.now() / 1000))
      setShareLeft(left)
      if (left === 0) setShare(null)
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [share])

  // 回读状态：既刷新「已访问次数」，也是接收端发现推送的唯一途径。
  // 1.5 秒一次——对方点完推送后，电视上几乎立刻出确认框。
  // 依赖只写 url，否则每次刷新都会重建定时器。
  useEffect(() => {
    if (!share || !isDesk) return
    const desk = (window as any).AnTunDesktop
    let alive = true
    const timer = window.setInterval(() => {
      desk.syncListenStatus?.()
        .then(async (info: ShareInfo | null) => {
          if (!alive) return
          if (!info) {
            setShare(null)
            return
          }
          setShare(info)
          // 收到推送：取走正文 → 交给确认区 → 关掉服务（后端收到即已停监听）
          if (info.received && !incomingTaken.current) {
            incomingTaken.current = true
            const text: string | null = await desk.syncListenTake?.().catch(() => null)
            if (!alive || !text) return
            setIncoming({ text, from: info.received.peer || '局域网设备', bytes: text.length })
            setShare(null)
            store.log('INFO', `lan sync received ${info.received.bytes} bytes from ${info.received.peer}`)
          }
        })
        .catch(() => { /* 轮询失败保留上一次状态，下一次再试 */ })
    }, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [share?.url, isDesk])

  const setAutoStart = async (enabled: boolean) => {
    store.setSetting('autoStart', enabled)
    if (!isDesk) return
    try {
      const ok = await (window as any).AnTunDesktop.setAutoStart?.(enabled)
      if (ok === false) store.setSetting('autoStart', !enabled)
    } catch {
      store.setSetting('autoStart', !enabled)
    }
  }

  const importWarp = async () => {
    try {
      const cred = parseWarpCredential(warpText)
      if (isDesk) {
        await (window as any).AnTunDesktop.saveCredential(cred)
        setHasCred(true)
        void (window as any).AnTunDesktop.credentialInfo?.().then(setCredInfo).catch(() => {})
      }
      setWarpMsg({ ok: true, text: isDesk ? t('accountSaved') : t('accountWebOnly') })
      store.log('INFO', 'warp credential imported')
    } catch (e: any) {
      setWarpMsg({ ok: false, text: `${t('accountInvalid')}: ${e.message}` })
    }
  }

  /**
   * 切换 Psiphon 出口：出口是在连接时写进核心配置的，已连接时必须断开重连才生效
   * （与首页同一个判定，订阅模式下不可用——订阅节点自己出站）
   */
  const togglePsiphon = async (v: boolean) => {
    if (psiphonBusy || s.connMode === 'subscription') return
    store.setSetting('psiphon', v)
    store.log('INFO', `psiphon -> ${v ? 'on' : 'off'}`)
    // 连接中也允许切：先取消当前链路并等它收尾，再按新出口重连（与首页开关同一行为）
    const conn = store.conn
    if (!conn.connected && !conn.connecting) return
    setPsiphonBusy(true)
    try {
      if (conn.connecting) {
        await cancel()
        await waitForConnectIdle()
      } else {
        await disconnect()
      }
      await connect()
    } finally {
      setPsiphonBusy(false)
    }
  }

  const changeRegion = async (code: string) => {
    store.setSetting('psiphonRegion', code)
    setRegionMsg(null)
    const desk = (window as any).AnTunDesktop
    if (!isDesk || !desk?.setPsiphonRegion) return
    try {
      await desk.setPsiphonRegion(code)
      // 地区同样是在连接时写进核心配置的，已连接时提示需要重连才生效
      const live = store.conn.connected
      setRegionMsg({ ok: true, text: t(live ? 'regionSavedNeedReconnect' : 'regionSaved') })
      store.log('INFO', `psiphon egress region -> ${code || 'auto'}`)
    } catch (e: any) {
      setRegionMsg({ ok: false, text: t('regionSaveFail', { msg: e?.message || String(e) }) })
    }
  }

  const runDiag = async (kind: 'dns' | 'ai') => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.netDiagnose) return
    setDiagBusy(kind)
    setDiag(null)
    try {
      const report = await desk.netDiagnose(store.settings.mixedPort, kind) as DiagReport
      setDiag(report)
      store.log(report.ok ? 'INFO' : 'WARN', `diagnose ${kind}: ${report.summary}`)
    } catch (e: any) {
      setDiag({ ok: false, kind, summary: t('diagFail', { msg: e?.message || String(e) }), exitIp: '', exitCountry: '', resolverIp: '', resolverGeo: '', leak: false, items: [] })
    } finally {
      setDiagBusy(null)
    }
  }

  const updateCore = async (kind: 'mihomo' | 'psiphon') => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.coreUpdate) return
    setCoreBusy(kind)
    setCoreMsg(null)
    try {
      const result = await desk.coreUpdate(kind)
      setCoreMsg({
        ok: true,
        // needsRestart=false 说明本地已经是清单指定的那一版（没下载、没替换）
        text: result.needsRestart
          ? t('coreUpdateOk', { v: result.version })
          : t('coreUpToDate', { v: result.version }),
      })
      store.log('INFO', `core update ${kind} -> ${result.version} (restart=${result.needsRestart})`)
    } catch (e: any) {
      const message = e?.message || String(e)
      setCoreMsg({ ok: false, text: t('coreUpdateFail', { msg: message }) })
      store.log('ERROR', `core update ${kind} failed: ${message}`)
    } finally {
      setCoreBusy(null)
      await loadCoreStatus()
    }
  }

  const regionChainDisabled = s.connMode === 'subscription'
  const regionOptions = regions.some((r) => r.code === s.psiphonRegion)
    ? regions
    : [{ code: s.psiphonRegion, nameZh: s.psiphonRegion || t('regionAuto'), nameEn: s.psiphonRegion || 'Automatic', live: false }, ...regions]

  const num = (k: 'mixedPort' | 'apiPort' | 'mtu' | 'timeoutSec', v: string) => {
    const n = Number(v)
    if (!Number.isNaN(n) && n >= 0 && n <= 65535) store.setSetting(k, n)
  }

  /** 切换等待时间：只接受 1–180 之间的输入，边界值由引擎再夹一次 */
  const setSwitchWait = (v: string) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0 || n > 180) return
    store.setSetting('autoSwitchWaitSec', Math.round(n))
  }

  /** 手动跑一轮「测速 + 选最优」，用于确认功能可用（自动循环在 useEngine 里） */
  const probeNow = async () => {
    setProbeBusy(true)
    setProbeMsg(null)
    try {
      const ok = await runAutoProbeNow()
      const st = useStore.getState()
      const best = st.subNodes.find((n) => n.id === st.settings.frontNodeId)
      const delay = best ? (st.nodeStats[best.id]?.delay ?? 0) : 0
      setProbeMsg(ok > 0 && best
        ? t('autoProbeNowDone', { n: ok, name: best.name, d: delay })
        : t('autoProbeNowNone'))
    } catch (e: any) {
      setProbeMsg(String(e?.message || e))
    } finally {
      setProbeBusy(false)
    }
  }

  return (
    <div className="page-wrap fade-in stack">
      {/* 自动测速选优 */}
      <Card title={<><Activity size={16} />{t('cardAutoProbe')}</>}>
        <div className="card-desc" style={{ marginBottom: 12 }}>
          {t(isAndroid ? 'autoProbeDescAndroid' : 'autoProbeDesc')}
        </div>
        <FieldRow title={t('autoProbe')} desc={t('autoProbeHint')} control={
          <Toggle checked={s.autoProbe} onChange={(v) => store.setSetting('autoProbe', v)} />
        } />
        <FieldRow
          title={t('autoProbeInterval')}
          disabled={!s.autoProbe}
          control={
            <select
              className="select"
              value={String(s.autoProbeMin)}
              disabled={!s.autoProbe}
              onChange={(e) => store.setSetting('autoProbeMin', Number(e.target.value))}
              style={{ width: 112, flex: 'none' }}
            >
              {[1, 3, 5, 10, 15, 30].map((m) => (
                <option key={m} value={m}>{t('autoProbeEvery', { n: m })}</option>
              ))}
            </select>
          }
        />
        <FieldRow
          title={t('autoProbeSwitchWait')}
          desc={t('autoProbeSwitchWaitHint')}
          disabled={!s.autoProbe}
          control={
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                className="input"
                type="number"
                min={1}
                max={180}
                step={5}
                value={s.autoSwitchWaitSec}
                disabled={!s.autoProbe}
                onChange={(e) => setSwitchWait(e.target.value)}
                style={{ width: 80 }}
              />
              <span className="unit" style={{ fontSize: 12, color: 'var(--text-2)' }}>{t('autoProbeSecUnit')}</span>
            </div>
          }
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
          <button
            className="btn btn-outline btn-sm"
            disabled={probeBusy || store.nodeTesting || !store.subNodes.length}
            onClick={() => void probeNow()}
          >
            <Activity size={14} />{probeBusy ? t('testing') : t('autoProbeNow')}
          </button>
          {probeMsg && <span className="msg-line" style={{ color: 'var(--text-2)' }}>{probeMsg}</span>}
        </div>
      </Card>

      {/* WARP 账户 */}
      <Card title={<><KeyRound size={16} />{t('cardAccount')}</>}>
        <div className="card-desc" style={{ marginBottom: 12 }}>
          {t(isAndroid ? 'cardAccountDescAndroid' : 'cardAccountDesc')}
        </div>
        <FieldRow title={t('accountStatus')} control={
          <span className={`badge ${hasCred ? 'badge-green' : 'badge-orange'}`}>
            {hasCred ? <><Check size={12} />{t('accountReady')}</> : <><AlertCircle size={12} />{t('accountMissing')}</>}
          </span>
        } />
        <FieldRow
          title={t('credIdentity')}
          desc={credInfo ? `${credInfo.endpoint} · ${credInfo.addressV4}` : undefined}
          control={
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {credInfo?.unique ? (
                <span className="badge badge-green"><ShieldCheck size={12} />{t('credUnique')}</span>
              ) : (
                <span className="badge badge-orange">
                  <AlertCircle size={12} />{t(isAndroid ? 'credUnregistered' : 'credShared')}
                </span>
              )}
              {credInfo?.encrypted && (
                <span className="badge badge-green"><Lock size={12} />{t('credEncrypted')}</span>
              )}
            </div>
          }
        />
        {/* 自动注册失败时把原因摆出来：只显示「未配置」用户没法判断是没网还是被墙 */}
        {!!credInfo?.error && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', color: 'var(--warn)', fontSize: 11.5, lineHeight: 1.6 }}>
            <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{t('credAutoFail', { msg: credInfo.error })}</span>
          </div>
        )}
        <div style={{ marginTop: 10 }}>
          <textarea
            className="input"
            value={warpText}
            onChange={(e) => setWarpText(e.target.value)}
            placeholder={t('warpKeyPlaceholder')}
            rows={5}
            style={{ width: '100%' }}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10 }}>
            <button className="btn btn-primary" onClick={importWarp} disabled={!warpText.trim()}>
              <KeyRound size={14} />{t('importAccount')}
            </button>
            {warpMsg && (
              <span className="msg-line" style={{ color: warpMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
                {warpMsg.text}
              </span>
            )}
          </div>
        </div>
      </Card>

      {/* 内核更新 */}
      <Card title={<><Download size={16} />{t('cardCoreUpdate')}</>}>
        <div className="card-desc" style={{ marginBottom: 12 }}>
          {isAndroid ? t('coreUpdateAndroid') : isDesk ? t('cardCoreUpdateDesc') : t('coreUpdateDesktopOnly')}
        </div>
        {/* 安卓只有 mihomo（libclash.so）一个内核，psiphon 从未打进 APK，
            再列一行「未安装」只会让人以为漏装了组件 */}
        {(isAndroid ? (['mihomo'] as const) : (['mihomo', 'psiphon'] as const)).map((kind) => {
          const component: CoreComponentStatus | undefined = coreStatus?.[kind]
          const updated = component?.updatedAt
            ? `${t('coreUpdatedAt')}: ${new Date(component.updatedAt * 1000).toLocaleString()}`
            : ''
          const source = component ? (component.source === 'updated' ? t('coreUpdated') : t('coreBundled')) : ''
          return (
            <FieldRow
              key={kind}
              title={kind === 'mihomo' ? t('coreMihomo') : t('corePsiphon')}
              desc={[source, updated].filter(Boolean).join(' · ')}
              control={
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <span className={`badge ${component?.installed ? 'badge-green' : 'badge-orange'}`}>
                    {component?.installed ? component.version : t('coreNotInstalled')}
                  </span>
                  {/* 安卓不摆「检查并更新」：内核 .so 装在系统只读目录，系统禁止从可写目录
                      加载原生代码，本来就没有热更新通道。一个永远 disabled 的按钮在遥控器 /
                      无障碍焦点链里会被直接跳过，看着像坏了 —— 换成真正能点的「检查应用更新」，
                      跳到「关于」页走 APK 更新（在安卓上更新内核 = 更新应用）。 */}
                  {isAndroid ? (
                    <button className="btn btn-outline btn-sm" onClick={() => store.setPage('about')}>
                      <Download size={14} />{t('checkAppUpdate')}
                    </button>
                  ) : (
                    <button
                      className="btn btn-outline btn-sm"
                      disabled={!isDesk || coreBusy !== null || store.conn.connected || store.conn.connecting}
                      onClick={() => updateCore(kind)}
                    >
                      <RefreshCw size={14} />{coreBusy === kind ? t('coreUpdating') : t('coreUpdateNow')}
                    </button>
                  )}
                </div>
              }
            />
          )
        })}
        {coreMsg && (
          <div className="msg-line" style={{ marginTop: 10, color: coreMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
            {coreMsg.text}
          </div>
        )}
      </Card>

      {/* 捕获与端口 */}
      <Card title={<><Cpu size={16} />{t('cardCapture')}</>}>
        {/* Android 只有 VpnService 一条路：系统代理模式在内核里不存在，直接不给选项 */}
        {isAndroid ? (
          <FieldRow title={t('captureMode')} desc={t('captureAndroidOnlyTun')} control={
            <span className="badge badge-green"><Lock size={12} />{t('captureTun')}</span>
          } />
        ) : (
          <FieldRow stack title={t('captureMode')} control={
            <Segment value={s.captureMode} onChange={(v) => store.setSetting('captureMode', v)}
              options={[{ value: 'proxy', label: t('captureProxy') }, { value: 'tun', label: t('captureTun') }]} />
          } />
        )}
        <FieldRow title={t('mixedPort')} control={
          <input className="input" type="number" value={s.mixedPort} onChange={(e) => num('mixedPort', e.target.value)} style={{ width: 100 }} />
        } />
        <FieldRow title={t('apiPort')} control={
          <input className="input" type="number" value={s.apiPort} onChange={(e) => num('apiPort', e.target.value)} style={{ width: 100 }} />
        } />
        <FieldRow title={t('allowLan')} desc={t('allowLanDesc')} control={
          <Toggle checked={s.allowLan} onChange={(v) => store.setSetting('allowLan', v)} />
        } />
        <FieldRow stack title={t('ipFamily')} control={
          <Segment value={s.ipFamily} onChange={(v) => store.setSetting('ipFamily', v)}
            options={[{ value: 'v4', label: 'IPv4' }, { value: 'v6', label: 'IPv6' }, { value: 'dual', label: 'Dual' }]} />
        } />
        <FieldRow title={t('mtu')} control={
          <input className="input" type="number" value={s.mtu} onChange={(e) => num('mtu', e.target.value)} style={{ width: 100 }} />
        } />
      </Card>

      {/* 路由与分流 */}
      <Card title={<><Route size={16} />{t('cardRouting')}</>}>
        <FieldRow stack title={t('proxyMode')} control={
          <Segment value={s.proxyMode} onChange={(v) => store.setSetting('proxyMode', v)}
            options={[
              { value: 'custom', label: t('proxyModeCustom') },
              { value: 'bypass-mainland', label: t('proxyModeBypass') },
              { value: 'global', label: t('proxyModeGlobal') },
            ]} />
        } />
        <FieldRow stack title={t('endpointRank')} control={
          <Segment value={s.endpointRank} onChange={(v) => store.setSetting('endpointRank', v)}
            options={[
              { value: 'ping', label: t('rankPing') },
              { value: 'loss', label: t('rankLoss') },
              { value: 'colo', label: t('rankColo') },
            ]} />
        } />
        <FieldRow stack title={t(warpInPlay ? 'protocol' : 'protocolLocked')} desc={warpInPlay ? undefined : t('protoNodeExitHint')} control={
          <ProtocolPicker
            value={s.proto}
            onChange={(p) => store.setSetting('proto', p)}
            disabled={!warpInPlay}
            valueText={subNode ? subNode.nodeType.toUpperCase() : undefined}
            lockLabel={t('subExitTag')}
          />
        } />
        <FieldRow title={t('rescan')} desc={t('rescanDesc')} control={
          <Toggle checked={s.rescan} onChange={(v) => store.setSetting('rescan', v)} />
        } />
      </Card>

      {/* 启动与行为 */}
      <Card title={<><Rocket size={16} />{t('cardStartup')}</>}>
        <FieldRow title={t('autostart')} desc={t('autostartDesc')} control={
          <Toggle checked={s.autoStart} onChange={setAutoStart} />
        } />
        <FieldRow title={t('autoConnect')} desc={t('autoConnectDesc')} control={
          <Toggle checked={s.autoConnect} onChange={(v) => store.setSetting('autoConnect', v)} />
        } />
        <FieldRow title={t('autoRepair')} desc={t('autoRepairDesc')} control={
          <Toggle checked={s.autoRepair} onChange={(v) => store.setSetting('autoRepair', v)} />
        } />
        <FieldRow title={t('rememberPage')} control={
          <Toggle checked={s.rememberPage} onChange={(v) => store.setSetting('rememberPage', v)} />
        } />
        <FieldRow title={t('timeout')} control={
          <input className="input" type="number" value={s.timeoutSec} onChange={(e) => num('timeoutSec', e.target.value)} style={{ width: 80 }} />
        } />
      </Card>

      {/* DNS 与出口 */}
      <Card title={<><Database size={16} />{t('cardDns')}</>}>
        <FieldRow stack title={t('dnsMode')} control={
          <Segment value={s.dnsMode} onChange={(v) => store.setSetting('dnsMode', v)}
            options={[
              { value: 'preset', label: t('dnsPreset') },
              { value: 'custom', label: t('dnsCustom') },
              { value: 'off', label: t('dnsOff') },
            ]} />
        } />
        {s.dnsMode === 'custom' && (
          <FieldRow stack title={t('dnsCustom')} control={
            <input className="input" value={s.dnsCustom} onChange={(e) => store.setSetting('dnsCustom', e.target.value)}
              placeholder="8.8.8.8, 1.1.1.1" style={{ width: 200 }} />
          } />
        )}
        {/* 内网 DNS：公网 DoH 对 nas.lan 只会回 NXDOMAIN，连上 VPN 后内网设备就打不开。
            DNS 禁用时不接管解析，这一项留着没有意义，直接不渲染。 */}
        {s.dnsMode !== 'off' && (
          <>
            <FieldRow stack title={t('lanDns')} desc={t('lanDnsDesc')} control={
              <input className="input" value={s.lanDns} onChange={(e) => store.setSetting('lanDns', e.target.value)}
                placeholder="192.168.1.1" style={{ width: 200 }} />
            } />
            {s.lanDns.trim() !== '' && (
              <FieldRow stack title={t('lanDnsSuffix')} desc={t('lanDnsSuffixDesc')} control={
                <input className="input" value={s.lanDnsSuffix} onChange={(e) => store.setSetting('lanDnsSuffix', e.target.value)}
                  placeholder="lan, home, internal" style={{ width: 240 }} />
              } />
            )}
          </>
        )}
        <FieldRow title={t('dnsLeak')} desc={t('dnsLeakDesc')} control={
          <Toggle checked={s.dnsLeak} onChange={(v) => store.setSetting('dnsLeak', v)} />
        } />
        {/* 安卓版从没内置 Psiphon（tunnel-core 需随 APK 编译，见 CoreConfig 的 Unsupported），
            这一行留着只会让人以为能开，实际一连就报错 —— 整块不渲染。 */}
        {!isAndroid && (
          <>
            <FieldRow
              title={t('psiphon')}
              disabled={s.connMode === 'subscription' || psiphonBusy}
              desc={
                s.connMode === 'subscription' ? t('psiphonSubOnly')
                  : psiphonBusy ? t('psiphonSwitching')
                    : store.conn.connected ? t('psiphonDescConnected')
                      : store.conn.connecting ? t('psiphonSwitchNow')
                        : t('psiphonDesc')
              }
              control={
                <Toggle
                  checked={s.psiphon}
                  disabled={s.connMode === 'subscription' || psiphonBusy}
                  title={s.connMode === 'subscription' ? t('psiphonSubOnly') : undefined}
                  onChange={(v) => void togglePsiphon(v)}
                />
              }
            />
            {s.psiphon && (
              <>
                <FieldRow
                  stack
                  title={t('regionExit')}
                  desc={regionChainDisabled ? t('regionChainDisabled') : undefined}
                  control={
                    <select
                      className="select"
                      disabled={regionChainDisabled}
                      value={s.psiphonRegion}
                      onChange={(e) => changeRegion(e.target.value.toUpperCase())}
                    >
                      {regionOptions.map((r) => {
                        const name = s.lang === 'zh' ? r.nameZh : r.nameEn
                        return <option key={r.code || 'auto'} value={r.code}>{r.code ? `${name} · ${r.code}${r.live ? ' ●' : ''}` : name}</option>
                      })}
                    </select>
                  }
                />
                {regionMsg && (
                  <div className="msg-line" style={{ marginTop: 4, color: regionMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
                    {regionMsg.text}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </Card>

      {/* 本地存储：订阅与节点链接的密文落盘状态 + 明文残留清理入口 */}
      <Card title={<><Lock size={16} />{t('cardStorage')}</>}>
        <div className="card-desc" style={{ marginBottom: 12 }}>{t('storageDesc')}</div>
        {restoredKeys > 0 && (
          <div className="msg-line" style={{ marginBottom: 8, color: 'var(--success)' }}>
            {t('scrubRestored', { n: restoredKeys })}
          </div>
        )}
        <FieldRow
          title={t('scrubTitle')}
          desc={scrubCan ? t('scrubDesc') : t('scrubUnsupported')}
          control={
            <button
              className="btn btn-outline btn-sm"
              disabled={!scrubCan || scrubBusy || store.conn.connected || store.conn.connecting}
              onClick={async () => {
                setScrubBusy(true)
                setScrubMsg(null)
                try {
                  await runStorageScrub()
                  setScrubMsg({ ok: true, text: t('scrubOk') })
                } catch (e) {
                  setScrubMsg({ ok: false, text: t('scrubFail', { msg: e instanceof Error ? e.message : String(e) }) })
                } finally {
                  setScrubBusy(false)
                }
              }}
            >
              <Lock size={14} />{scrubBusy ? t('scrubBusy') : t('scrubBtn')}
            </button>
          }
        />
        {scrubMsg && (
          <div className="msg-line" style={{ marginTop: 8, color: scrubMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
            {scrubMsg.text}
          </div>
        )}
      </Card>

      {/* 网络诊断 */}
      <Card title={<><Activity size={16} />{t('diagTitle')}</>} sub={t('diagDesc')}>
        <div className="diag-actions">
          <button
            className="btn btn-outline btn-sm"
            disabled={!isDesk || !store.conn.connected || diagBusy !== null}
            onClick={() => runDiag('dns')}
          >
            <ShieldCheck size={14} />{diagBusy === 'dns' ? t('diagRunning') : t('diagDns')}
          </button>
          <button
            className="btn btn-outline btn-sm"
            disabled={!isDesk || !store.conn.connected || diagBusy !== null}
            onClick={() => runDiag('ai')}
          >
            <Activity size={14} />{diagBusy === 'ai' ? t('diagRunning') : t('diagAi')}
          </button>
          {!store.conn.connected && (
            <span className="muted diag-hint">{t('diagNeedConn')}</span>
          )}
        </div>

        {diag && (
          <div className="diag-result">
            <div
              className="diag-summary"
              style={{ color: diag.ok ? 'var(--success)' : 'var(--danger)' }}
            >
              {diag.ok ? <Check size={15} style={{ flex: 'none', marginTop: 2 }} /> : <AlertCircle size={15} style={{ flex: 'none', marginTop: 2 }} />}
              <span>{diag.summary}</span>
            </div>
            {(diag.exitIp || diag.resolverIp) && (
              <div className="muted diag-meta">
                {diag.exitIp && <span>{t('diagExit')}: <span className="mono">{diag.exitIp}</span> {regionName(diag.exitCountry, s.lang)}</span>}
                {diag.resolverIp && <span>{t('diagResolver')}: <span className="mono">{diag.resolverIp}</span> {regionName(diag.resolverGeo, s.lang)}</span>}
              </div>
            )}
            {diag.items.length > 0 && (
              <div className="diag-list">
                {diag.items.map((it) => (
                  <div key={it.name} className="diag-item">
                    <span
                      className="diag-dot"
                      style={{ background: it.ok ? 'var(--success)' : 'var(--danger)' }}
                    />
                    <span className="diag-name">{it.name}</span>
                    <span className="muted">{it.detail}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Card>

      {/* 备份与同步 */}
      <Card title={<><Share2 size={16} />{t('backupTitle')}</>} sub={t('backupDesc')}>
        <div className="backup-counts">
          {t('backupSummary', {
            s: store.subscriptions.length,
            n: store.subNodes.length,
            f: store.savedNodes.length,
            r: store.rules.filter((x) => !x.builtin).length,
          })}
        </div>

        <FieldRow
          title={t('backupExport')}
          desc={t('backupExportDesc')}
          control={
            <div className="backup-actions">
              <button className="btn btn-outline btn-sm" disabled={!isDesk || backupBusy !== null} onClick={() => void doExportFile()}>
                <Download size={14} />{t('backupSaveFile')}
              </button>
              <button className="btn btn-ghost btn-sm" disabled={backupBusy !== null} onClick={() => void doCopyBackup()}>
                <Copy size={14} />{t('backupCopyText')}
              </button>
            </div>
          }
        />
        {exported && (
          <div className="backup-note">
            <span className="mono backup-path" title={exported.path}>{exported.path}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => void (window as any).AnTunDesktop?.revealPath?.(exported.path)}>
              <FolderOpen size={13} />{t('backupReveal')}
            </button>
          </div>
        )}

        {/* 局域网同步：发送 / 接收 × 生成码 / 扫码，四条组合都成立。
            电视端走「接收 → 生成二维码」，手机扫码推过来，全程不用在电视上打字。 */}
        <div className="sync-block">
          <div className="sync-head">
            <span className="sync-title"><Wifi size={14} />{t('syncTitle')}</span>
            <Segment
              value={syncRole}
              onChange={(v) => { roleTouched.current = true; setSyncRole(v); setBackupMsg(null) }}
              options={[
                { value: 'send' as const, label: t('syncRoleSend') },
                { value: 'recv' as const, label: t('syncRoleRecv') },
              ]}
            />
          </div>
          <div className="backup-hint muted" style={{ marginTop: 0 }}>
            {t(syncRole === 'send' ? 'syncSendHint' : 'syncRecvHint')}
          </div>
          <div className="backup-actions" style={{ justifyContent: 'flex-start', marginTop: 10 }}>
            {share ? (
              <button className="btn btn-outline btn-sm" onClick={() => void stopShare()}>
                <QrCode size={14} />{t(share.mode === 'recv' ? 'syncStopRecv' : 'syncStop')}
              </button>
            ) : (
              <button className="btn btn-primary btn-sm" disabled={!isDesk || backupBusy !== null} onClick={() => void startListen(syncRole)}>
                <QrCode size={14} />{t('syncGenQr')}
              </button>
            )}
            {/* 电视没有摄像头，扫码入口在 TV 上只会打开一个黑框，直接不显示 */}
            {store.platform !== 'tv' && (
              <button className="btn btn-outline btn-sm" disabled={!isDesk || backupBusy !== null} onClick={() => setScanOpen(true)}>
                <ScanLine size={14} />{t('syncScanQr')}
              </button>
            )}
          </div>

          {share && (
            <div className="qr-panel">
              <div className="qr-box">
                <QRCodeSVG
                  value={share.url}
                  size={share.mode === 'recv' ? 216 : 168}
                  level="M"
                  bgColor="#ffffff"
                  fgColor="#101114"
                />
              </div>
              <div className="qr-meta">
                <div className="qr-line" style={{ fontWeight: 600 }}>
                  {t(share.mode === 'recv' ? 'syncRecvWaiting' : 'syncSendWaiting')}
                </div>
                <div className="mono qr-url">{share.url}</div>
                <div className="qr-line muted">
                  {t('syncRemain', { t: `${Math.floor(shareLeft / 60)}:${String(shareLeft % 60).padStart(2, '0')}` })}
                  {' · '}{t(share.mode === 'recv' ? 'syncWaitCount' : 'syncHits', { n: share.hits })}
                  {share.mode === 'send' && <>{' · '}{formatBytes(share.bytes)}</>}
                </div>
                <div className="backup-actions">
                  <button className="btn btn-ghost btn-sm" onClick={() => void copyLink(share.url)}>
                    <Copy size={13} />{t('syncCopyLink')}
                  </button>
                </div>
                {(share.ips.length === 0 || share.ips[0].startsWith('127.')) && (
                  <div className="qr-line" style={{ color: 'var(--danger)' }}>{t('syncIpWarn')}</div>
                )}
              </div>
            </div>
          )}

          {/* 收到配置：推送和拉取都落在这里，绝不自动应用 */}
          {incoming && (
            <div className="incoming-panel">
              <div className="incoming-head">
                <Check size={14} />
                <span>{t('syncIncoming', { from: incoming.from, kb: (incoming.bytes / 1024).toFixed(1) })}</span>
              </div>
              <div className="backup-hint muted">{t('syncIncomingHint')}</div>
              <div className="backup-actions" style={{ justifyContent: 'flex-start', marginTop: 8 }}>
                <button className="btn btn-primary btn-sm" disabled={backupBusy !== null} onClick={() => void doImport(incoming.text, 'merge')}>
                  {t('syncApplyMerge')}
                </button>
                <button className="btn btn-outline btn-sm" disabled={backupBusy !== null} onClick={() => void doImport(incoming.text, 'replace')}>
                  {t('syncApplyReplace')}
                </button>
                <button className="btn btn-ghost btn-sm" disabled={backupBusy !== null} onClick={() => setIncoming(null)}>
                  {t('syncIgnore')}
                </button>
              </div>
            </div>
          )}

          {!share && <div className="backup-hint muted">{t('syncSameLan')}</div>}
        </div>

        <div className="backup-import">
          <div className="backup-import-head">
            <span className="backup-import-title"><Upload size={14} />{t('backupImport')}</span>
            <Segment
              value={importMode}
              onChange={(v) => setImportMode(v)}
              options={[
                { value: 'merge' as ImportMode, label: t('backupModeMerge') },
                { value: 'replace' as ImportMode, label: t('backupModeReplace') },
              ]}
            />
          </div>
          <div className="backup-hint muted">
            {t(importMode === 'merge' ? 'backupModeMergeHint' : 'backupModeReplaceHint')}
          </div>
          <textarea
            className="input backup-textarea"
            value={backupPaste}
            spellCheck={false}
            placeholder={t('backupPaste')}
            onChange={(e) => setBackupPaste(e.target.value)}
          />
          <div className="backup-actions">
            <button className="btn btn-primary btn-sm" disabled={backupBusy !== null} onClick={() => void doImport()}>
              {backupBusy === 'import' ? t('backupImporting') : t('backupDoImport')}
            </button>
            <button className="btn btn-ghost btn-sm" disabled={backupBusy !== null} onClick={() => void loadFiles()}>
              <FolderOpen size={14} />{t('backupPickFile')}
            </button>
          </div>
          {files && files.length > 0 && (
            <div className="backup-files">
              {files.map((f) => (
                <button key={f.path} className="backup-file" title={f.path} onClick={() => void importFromFile(f.path)}>
                  <FileJson size={13} />
                  <span className="mono backup-file-name">{f.name}</span>
                  <span className="muted">{formatBytes(f.size)}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {backupMsg && (
          <div className="backup-msg" style={{ color: backupMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
            {backupMsg.ok ? <Check size={14} /> : <AlertCircle size={14} />}
            <span>{backupMsg.text}</span>
          </div>
        )}
        <div className="backup-hint muted">{t('backupLocalOnly')}</div>
        {scanOpen && <QrScanDialog onClose={() => setScanOpen(false)} onResult={onScanResult} />}
      </Card>

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button className="btn btn-outline" onClick={() => { store.resetSettings(); store.log('INFO', 'settings reset') }}>
          <RotateCcw size={15} />{t('reset')}
        </button>
      </div>
    </div>
  )
}
