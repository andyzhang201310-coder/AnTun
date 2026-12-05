import { useEffect, useMemo, useState } from 'react'
import { Power, Globe2, MapPin, Gauge, Radio, Star, RefreshCw, ArrowUpRight, ArrowDownRight, AlertCircle, Check, MonitorSmartphone, ShieldAlert, Info } from 'lucide-react'
import { useStore, useLive } from '../store'
import type { ColoRecord } from '../store'
import { useEngine, waitForConnectIdle } from '../engine/useEngine'
import { tr } from '../i18n'
import { Card, Toggle, ProtocolSelect, FlagSelect, FieldRow, Stat, LatencyChart, RateChart, formatBytes, formatRate, formatDuration } from '../components/ui'
import type { FlagOption } from '../components/ui'
import { Flag } from '../components/Flag'
import { AppIcon } from '../components/AppIcon'
import { regionName, codeFromNode, displayNodeName } from '../lib/region'
import { delayClass } from '../lib/stat'

/** 连接环半径（viewBox 0 0 100 100 坐标系），周长用于把弧长换算成角度 */
const RING_R = 47.9
const RING_C = 2 * Math.PI * RING_R

export function HomePage() {
  const store = useStore()
  const { settings, conn, endpoints, scanning, nodeTesting, pinnedId, subNodes, savedNodes, nodeStats, coloLog, cancelling, lastError } = store
  // 速率与延迟曲线来自独立的实时 store：只有首页订阅，连接时不会波及其他页面
  const { up, down, upRate, downRate, latencyPoints, ratePoints, conns } = useLive()
  const { scan, probeSubNodes, connect, disconnect, cancel } = useEngine()
  const [switching, setSwitching] = useState(false)
  /** 本次断开重连的原因（空 = 换节点），用于把提示文案说清楚 */
  const [switchNote, setSwitchNote] = useState('')
  /**
   * 握手计时：从点「连接」那一刻开始，连上后由会话时长接管。
   * 连接中红框区域本来是空的，这里补一个 100ms 刷新的已用时间（1 秒粒度看不出在动）。
   */
  const [connectStart, setConnectStart] = useState<number | null>(null)
  const [clock, setClock] = useState(() => Date.now())
  /**
   * 后端播报的连接阶段（prepare / psiphon / verify）。
   * 连接要经历几段，耗时从几百毫秒到几十秒（Psiphon 首次启动要下载列表），
   * 只给一个涨秒表看不出「在动还是在卡」，所以把当前阶段拼进那一行。
   * 监听常驻：连上那一刻的阶段事件可能早于组件 effect 的注册。
   */
  const [stage, setStage] = useState('')
  useEffect(() => {
    const on = (e: Event) => setStage(String(((e as CustomEvent).detail || {}).stage || ''))
    window.addEventListener('antun-connect-stage', on)
    return () => window.removeEventListener('antun-connect-stage', on)
  }, [])  /** 是否以管理员身份运行：只在桌面端有意义，TUN 全局模式的前提 */
  const [elevated, setElevated] = useState(true)
  /**
   * Psiphon 核心是否已安装。
   * null = 查不到（桌面端走 core_update_status 会有真实值；桥接层不支持时保持 null 不拦）。
   * false 时开关照样能点，但点了只提示「先安装」，不改设置 ——
   * 内核侧对未内置 Psiphon 的构建会直接抛 Unsupported，改完设置连一次失败一次。
   */
  const [psiphonReady, setPsiphonReady] = useState<boolean | null>(null)
  /** Psiphon 开关被拦下的原因，显示在开关下方 */
  const [psiphonNote, setPsiphonNote] = useState('')
  const t = (k: string, v?: Record<string, string | number>) => tr(k, settings.lang, v)

  /**
   * 近 30 秒平均速率：用窗口首尾的累计字节数算，不受采样抖动影响。
   * 用户拿它和 YouTube / 测速站给的码率对照，才不会把「突发下载之间的空档」
   * 当成「速率不准」——瞬时值和窗口均值本来就是两个口径。
   */
  const rateAvg = useMemo(() => {
    const cutoff = Date.now() - 30000
    const pts = ratePoints.filter((p) => p.t >= cutoff)
    if (pts.length < 3) return null
    const a = pts[0]
    const b = pts[pts.length - 1]
    const secs = (b.t - a.t) / 1000
    if (secs < 5) return null
    return {
      up: Math.max(0, (b.upTotal - a.upTotal) / secs),
      down: Math.max(0, (b.downTotal - a.downTotal) / secs),
    }
  }, [ratePoints])

  useEffect(() => {
    const d = (window as any).AnTunDesktop
    if (!d?.isDesktop || typeof d.isElevated !== 'function') return
    void d.isElevated().then((v: boolean) => setElevated(!!v)).catch(() => { /* 查不到就按已提权处理 */ })
  }, [])

  /** 探一次 Psiphon 核心是否在包内：Android 侧永远 false（未内置），桌面侧取决于热更新目录 */
  useEffect(() => {
    const d = (window as any).AnTunDesktop
    if (typeof d?.coreUpdateStatus !== 'function') return
    let alive = true
    void d.coreUpdateStatus()
      .then((s: any) => { if (alive) setPsiphonReady(!!s?.psiphon?.installed) })
      .catch(() => { if (alive) setPsiphonReady(null) })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!conn.connecting) {
      setConnectStart(null)
      return
    }
    // 断开期间 clock 的定时器是停的，它会停在上一轮的值。重连的第一帧若拿
    // 「旧 clock - 新 connectStart」就会算出负数（实测闪出过 -34.0s）。
    // 先把 clock 对齐到现在，再开始计时。
    setClock(Date.now())
    setConnectStart((v) => v ?? Date.now())
    const id = window.setInterval(() => setClock(Date.now()), 100)
    return () => window.clearInterval(id)
  }, [conn.connecting])

  // 首页也需要候选端点：挂载后延迟一次真实探测，避免和首屏渲染抢资源
  useEffect(() => {
    if (endpoints.length || scanning) return
    const timer = window.setTimeout(() => void scan(), 1500)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const pinned = endpoints.find((e) => e.id === pinnedId)
  // 选中的前置节点：先找当前订阅，再找收藏（收藏项与订阅解耦，刷新订阅不会让它失效）
  const subNode = settings.connMode === 'subscription'
    ? (subNodes.find((n) => n.id === settings.frontNodeId) ?? savedNodes.find((n) => n.id === settings.frontNodeId))
    : undefined
  // 收藏节点不在 nodeStats 里，用收藏时缓存的结果兜底，避免首页延迟一直显示空
  const subStat = subNode
    ? (nodeStats[subNode.id] ?? {
      id: subNode.id,
      delay: ('delay' in subNode ? subNode.delay : undefined) ?? -1,
      speed: ('speed' in subNode ? subNode.speed : undefined) ?? 0,
      bytes: 0,
      error: '',
    })
    : undefined
  /**
   * 订阅模式「节点出口」：隧道完全由订阅节点自己的协议承担（例如 VLESS），
   * 此时 settings.proto 只留在配置里、不参与建链，协议下拉框必须降级为只读展示，
   * 否则界面会让人误以为 GOOL / AWG 之类被选中并生效。
   * 若开启「节点流量经 WARP 承载」或订阅出口选 WARP，则 WARP 协议仍起作用。
   */
  const nodeExit = settings.connMode === 'subscription' && settings.subExit === 'node' && !settings.subViaWarp
  const subProtoLabel = subNode ? subNode.nodeType.toUpperCase() : t('followSubNode')
  // 下拉框当前值：订阅模式指向节点，WARP 模式指向锁定端点或自动择优
  const nodeValue = settings.connMode === 'subscription'
    ? (subNode ? `sub:${subNode.id}` : 'sub:none')
    : `warp:${pinnedId ?? 'auto'}`
  /**
   * 下拉的订阅组。选用的节点可能来自「收藏」（不在当前订阅列表里），
   * 若只列 subNodes，触发器会因为找不到选项而显示「未选择节点」。
   *
   * 顺序按实测延迟升序：测速（首页按钮 / 模式页）之后自动生效；
   * 未测与测不通的视为最大值排在后面，且保持订阅原始顺序（sort 稳定）。
   */
  const latencyOf = (id: string) => {
    const d = nodeStats[id]?.delay ?? 0
    return d > 0 ? d : Number.MAX_SAFE_INTEGER
  }
  /**
   * 下拉里只列「测速通过」的订阅节点。
   * 测不通（delay<=0）与从未测过的节点依然留在订阅里，但不进下拉：
   * 订阅动辄几十个节点，混着不可用的挑，选中一个连不上的只会白等一轮超时。
   * 当前已选节点即使这次没测通也要保留在列表里，否则触发器会显示「未选择节点」。
   */
  const testedNodes = subNodes.filter((n) => (nodeStats[n.id]?.delay ?? 0) > 0)
  const subOptions: FlagOption[] = [...testedNodes]
    .sort((a, b) => latencyOf(a.id) - latencyOf(b.id))
    .map((n) => ({
      value: `sub:${n.id}`,
      label: displayNodeName(n.name),
      flag: codeFromNode(n.name, n.server),
      hint: nodeStats[n.id]?.delay > 0 ? `${nodeStats[n.id].delay}ms` : '',
      hintClass: delayClass(nodeStats[n.id]?.delay ?? -1),
    }))
  if (subNode && !testedNodes.some((n) => n.id === subNode.id)) {
    subOptions.unshift({
      value: `sub:${subNode.id}`,
      label: displayNodeName(subNode.name),
      flag: codeFromNode(subNode.name, subNode.server),
      hint: `${subStat && subStat.delay > 0 ? `${subStat.delay}ms · ` : ''}${t('navSaved')}`,
      hintClass: delayClass(subStat?.delay ?? -1),
    })
  }
  if (!subOptions.length) {
    subOptions.push({
      value: 'sub:none',
      label: subNodes.length ? t('subProbeFirst') : t('noSubscription'),
      disabled: true,
    })
  }

  const latestLatency = latencyPoints.length ? latencyPoints[latencyPoints.length - 1].ms : conn.latency
  /**
   * Android 无法把连接归属到具体应用：
   * 内核以 VpnService 的 fd 收包，uid/进程名要靠 /proc/net 或 shell 权限（无 root 拿不到），
   * 所以这里不显示「应用」列，改按目标域名归并——数字与行数才不会自相矛盾。
   */
  const noAppInfo = /Android/i.test(navigator.userAgent)
  const isAndroid = noAppInfo
  /**
   * 「连接设备」的计数口径：按进程名去重（拿不到进程时退回目标域名），
   * 也就是「有几个应用正在走 VPN」。同一浏览器的十几条连接不算十几台设备。
   */
  const appKeys = new Set(conns.map((c) => (noAppInfo ? c.host : (c.process || c.host))).filter(Boolean))
  const appCount = appKeys.size
  const ringDeg = conn.connecting ? 220 : conn.connected ? 360 : 0
  // 状态弧用 SVG 圆的 dash 画（见 .connect-arc）：电视端 WebView 是 Chromium 66，
  // 不支持 conic-gradient，那条 background 会被整条丢弃，弧就永远不显示。
  const ringDash = RING_C * (1 - ringDeg / 360)
  const toggleConnect = () => {
    // 连接中点一下就是取消：以前这里直接 return，点错只能干等 Psiphon 重试跑完
    if (conn.connecting) {
      if (!cancelling) void cancel()
      return
    }
    conn.connected ? disconnect() : connect()
  }

  /**
   * 同一个按钮两种语义：
   * - 订阅模式（且有订阅节点）：给订阅节点测延迟，结果用来排序下拉
   * - WARP 模式：探测 WARP 候选端点（原行为）
   * WARP 端点扫描对订阅模式没有意义，订阅模式下测节点才是用户想要的。
   */
  const probeSub = settings.connMode === 'subscription' && subNodes.length > 0
  const probeBusy = probeSub ? nodeTesting : scanning
  const runProbe = () => {
    if (probeBusy) return
    void (probeSub ? probeSubNodes() : scan())
  }

  // 观测记录：按 host:port 归并（旧版本键里带协议前缀），命中次数多的排前面，最多展示 5 条
  const coloRecords = useMemo(() => {
    const byHost = new Map<string, ColoRecord>()
    for (const r of Object.values(coloLog)) {
      const key = `${r.host}:${r.port}`
      const prev = byHost.get(key)
      if (!prev) byHost.set(key, { ...r, id: key })
      else byHost.set(key, {
        ...(prev.ts >= r.ts ? prev : r),
        hits: Math.max(prev.hits, r.hits),
      })
    }
    return [...byHost.values()]
      .sort((a, b) => b.hits - a.hits || b.ts - a.ts)
      .slice(0, 5)
  }, [coloLog])
  const ago = (ts: number) => {
    const min = Math.floor((Date.now() - ts) / 60000)
    // 超过一小时换成「x 小时 y 分钟」：测完不重启会一直累加，
    // 2559 分钟这种读不出量级，得让人一眼看出是一天多前
    if (min >= 60) return t('hoursAgo', { h: Math.floor(min / 60), m: min % 60 })
    return min < 1 ? t('justNow') : t('minutesAgo', { n: min })
  }

  /** 写入节点选择：WARP 端点会同时退出订阅模式，订阅节点则切到订阅模式 */
  const applyNode = (kind: 'warp' | 'sub', id: string | null) => {
    if (kind === 'warp') {
      store.setSetting('connMode', 'warp')
      store.pinEndpoint(id)
    } else if (id) {
      store.setSetting('connMode', 'subscription')
      store.setSetting('frontNodeId', id)
    }
  }

  /** 已连接时切换节点：先断开（还原系统代理）再用新节点重连 */
  const reconnectIfNeeded = async (note = '') => {
    if (!conn.connected) return
    setSwitchNote(note)
    setSwitching(true)
    try {
      await disconnect()
      await connect()
    } finally {
      setSwitching(false)
      setSwitchNote('')
    }
  }

  /**
   * 切换 Psiphon 出口。
   * 出口是在连接时写进核心配置的（render_config 里 PSIPHON 出站 + outbound: PSIPHON），
   * 核心跑起来之后改设置不会影响已建的隧道，所以已连接时必须断开重连才生效。
   *
   * 连接中也允许直接切：WARP 在当前网络不可达时，用户第一反应就是打开 Psiphon，
   * 以前这个开关是灰的，必须先点圈取消、再点开关、再点圈连接 —— 三步还容易点空。
   * 现在一次点击就完成「取消当前链路 → 等它收尾 → 按新设置重连」。
   */
  /**
   * 「未安装」的提示文案。
   * Android 版的 Psiphon 是编译进 APK 的，没有「单独安装」这条路，
   * 照抄桌面端的「请去设置页安装」等于让用户走一个死胡同，所以两种措辞分开。
   */
  const psiphonBlockedMsg = () => (isAndroid ? t('psiphonNotInstalledAndroid') : t('psiphonNotInstalled'))

  const togglePsiphon = async (v: boolean) => {
    if (switching) return
    if (v && psiphonReady === false) {
      // 不隐藏开关，而是点了给明确出路：用户知道要装什么，而不是以为「点了没反应」
      const msg = psiphonBlockedMsg()
      setPsiphonNote(msg)
      store.log('WARN', 'psiphon 未安装，已拦截启用')
      const d = (window as any).AnTunDesktop
      // TV 上没有可滚动的提示区，原生 Toast 才是能被看见的那条
      if (typeof d?.toast === 'function') void Promise.resolve(d.toast(msg)).catch(() => {})
      return
    }
    setPsiphonNote('')
    store.setSetting('psiphon', v)
    store.log('INFO', `psiphon -> ${v ? 'on' : 'off'}`)
    store.addHistory(`psiphon ${v ? 'on' : 'off'}`)
    if (conn.connecting) {
      if (cancelling) return
      setSwitchNote(t('psiphonSwitching'))
      setSwitching(true)
      try {
        await cancel()
        // 取消只让 UI 复位，Rust 侧还在收尾；不等它释放会直接撞上重入锁（表现为点了没反应）
        await waitForConnectIdle()
        await connect()
      } finally {
        setSwitching(false)
        setSwitchNote('')
      }
      return
    }
    await reconnectIfNeeded(t('psiphonSwitching'))
  }

  /** 连接失败后按当前设置原样重试：超时多为端点临时不可达，重试一次常常就通 */
  const retryConnect = async () => {
    if (switching || conn.connecting) return
    store.setLastError('')
    store.log('INFO', 'retry connect with current settings')
    store.addHistory('retry connect', false)
    await connect()
  }

  /** 备选：多次重试仍失败时，用户可主动切到 Psiphon 出口重连 */
  const retryWithPsiphon = async () => {
    if (switching || conn.connecting) return
    if (psiphonReady === false) {
      const msg = psiphonBlockedMsg()
      setPsiphonNote(msg)
      store.log('WARN', 'psiphon 未安装，无法改用 Psiphon 出口重试')
      const d = (window as any).AnTunDesktop
      if (typeof d?.toast === 'function') void Promise.resolve(d.toast(msg)).catch(() => {})
      return
    }
    store.setSetting('psiphon', true)
    store.setLastError('')
    store.log('INFO', 'retry with psiphon')
    store.addHistory('retry with psiphon', false)
    await connect()
  }

  /**
   * 以管理员身份重启（TUN 全局模式的前提）。
   * 先断开并还原系统代理，再让 Rust 侧用 runas 拉起新实例并退出当前进程，
   * 否则旧实例残留的代理设置会指向一个已经关掉的核心端口。
   */
  const restartAsAdmin = async () => {
    const d = (window as any).AnTunDesktop
    if (!d?.relaunchElevated) return
    try {
      if (conn.connected || conn.connecting) await disconnect()
      store.log('INFO', 'relaunch as administrator')
      await d.relaunchElevated()
    } catch (e: any) {
      const text = e?.message || String(e)
      store.setLastError(text)
      store.log('ERROR', `elevate failed: ${text}`)
    }
  }

  const pickNode = async (value: string) => {
    if (switching) return
    // 端点 id 形如 awg:162.159.192.1:2408，不能按 ':' 全拆，只切第一段
    const sep = value.indexOf(':')
    const kind = value.slice(0, sep)
    const id = value.slice(sep + 1)
    if (kind === 'warp') {
      applyNode('warp', id === 'auto' ? null : id)
      store.log('INFO', `node switch -> warp ${id === 'auto' ? 'auto' : id}`)
    } else if (kind === 'sub' && id && id !== 'none') {
      applyNode('sub', id)
      store.log('INFO', `node switch -> subscription ${subNodes.find((n) => n.id === id)?.name ?? id}`)
    } else {
      return
    }
    await reconnectIfNeeded()
  }

  const pinWarp = async (id: string | null) => {
    if (switching) return
    applyNode('warp', id)
    await reconnectIfNeeded()
  }

  /**
   * 当前连接阶段的文案。后端只会播报这三种，未知值一律不显示 ——
   * 直接拿 stage 拼 i18n key 遇到新值会把 key 本身印到界面上。
   */
  const stageLabel = stage === 'prepare' || stage === 'psiphon' || stage === 'verify'
    ? t(`stage_${stage}`)
    : ''

  /** 圆环内副标题：会话时长 / 收尾 / 取消提示 / 空闲标语，四种状态共用一行，空间只有约 150px */
  const ringSub = conn.connected && conn.startedAt    ? `${t('sessionClock')} ${formatDuration(Date.now() - conn.startedAt)}`
    : cancelling
      ? t('cancelPending')
      : conn.connecting
        // Psiphon 出口启动时先报这一步，再拼「点此取消」会超宽被省略号截断（英文尤其明显）
        ? (settings.psiphon && settings.connMode === 'warp' ? t('psiphonStarting') : t('cancelHint'))
        : t('ringIdle')

  return (
    <div className="page-wrap fade-in stack">
      {/* 连接主区：左列集中「连哪个节点」，右列是连接选项 */}
      <div className="card home-connect-card">
        <div className="home-connect-side">
          <div
            className={`connect-ring ${conn.connected ? 'connected' : ''} ${conn.connecting ? 'pulse' : ''} ${conn.connecting ? 'cancellable' : ''} ${cancelling ? 'cancelling' : ''}`}
            onClick={toggleConnect}
            role="button" tabIndex={0}
            data-tv-primary="connect"
            title={conn.connecting ? t('cancelConnect') : undefined}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleConnect() } }}
          >
            {/* 状态弧：轨道 + 进度，用 stroke-dash 表现角度（0 / 220 / 360 度） */}
            <svg className="connect-arc" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
              <g transform="rotate(-90 50 50)">
                <circle className="connect-arc-track" cx="50" cy="50" r={RING_R} />
                <circle
                  className="connect-arc-bar"
                  cx="50" cy="50" r={RING_R}
                  style={{ strokeDasharray: `${RING_C} ${RING_C}`, strokeDashoffset: ringDash }}
                />
              </g>
            </svg>
            <div className="inner">
              <div className="pwr"><Power size={34} strokeWidth={2.3} /></div>
              <div className="connect-label" style={{ marginTop: 14 }}>
                {conn.connected
                  ? t('connected')
                  : cancelling
                    ? t('cancelling')
                    : conn.connecting ? t('connecting') : t('connect')}
              </div>
              <div className="muted connect-sub" style={{ marginTop: 4 }} title={ringSub}>
                {ringSub}
              </div>
              {/* 连接过程中显示「当前阶段 + 已用时间」，连上后这一行让位给会话时长（上面那行） */}
              {conn.connecting && !cancelling && connectStart !== null && (
                <div className="mono connect-elapsed" title={t('connectElapsed')}>
                  {stageLabel ? `${stageLabel} · ` : `${t('connectElapsed')} `}
                  {((clock - connectStart) / 1000).toFixed(1)}s
                </div>
              )}
            </div>
          </div>

          {/* 已选节点：原右下角那张卡搬到这里，和连接按钮放在一起 */}
          <div className="home-node-pick">
            <div className="home-node-pick-head">
              <MapPin size={14} className="muted" />
              <span className="home-node-pick-label">{t('selectNode')}</span>
              <span className={`badge ${settings.connMode === 'subscription' ? 'badge-blue' : 'badge-gray'}`}>
                {t(settings.connMode === 'subscription' ? 'modeSubscription' : 'modeWarp')}
              </span>
              <button
                className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }}
                onClick={runProbe} disabled={probeBusy}
                title={probeSub ? t('probeSubHint') : undefined}
              >
                <RefreshCw size={13} className={probeBusy ? 'spin' : ''} />
                {t(probeBusy ? (probeSub ? 'testing' : 'scanning') : (probeSub ? 'probeSubNodes' : 'scan'))}
              </button>
            </div>
            <FlagSelect
              lang={settings.lang}
              value={nodeValue}
              disabled={switching}
              placeholder={t('noNodeSelected')}
              empty={t('noSubscription')}
              onChange={(v) => void pickNode(v)}
              groups={[
                {
                  label: t('modeWarp'),
                  options: [
                    { value: 'warp:auto', label: t('autoSelect'), globe: false },
                    ...endpoints.map((e) => ({
                      value: `warp:${e.id}`,
                      label: `${e.host}:${e.port}`,
                      globe: false,
                      hint: e.latency > 0 ? `${e.latency}ms` : t('probeUntested'),
                      hintClass: delayClass(e.latency),
                    })),
                  ],
                },
                {
                  label: t('subscriptionNodes'),
                  options: subOptions,
                },
              ]}
            />
            {settings.connMode === 'subscription' && subNodes.length > 0 && (
              <div className="home-node-pick-sub">
                {t('subTestedOnly', { ok: testedNodes.length, total: subNodes.length })}
              </div>
            )}
            {settings.connMode === 'subscription' && !subNode && subNodes.length > 0 && (
              <div className="home-node-pick-warn">{t('noNodeSelected')}</div>
            )}
            <div className="muted home-node-pick-hint">
              {switching ? (switchNote || t('switching'))
                : conn.connected ? t('switchReconnect')
                  : settings.connMode === 'subscription'
                    ? (subNode ? t('subNodeActive') : t('modeSubscriptionDesc'))
                    : t('warpSelectHint')}
            </div>
            {/* 上次连接失败的原因：留在首页而不是只写日志页，用户才知道下一步该做什么 */}
            {!conn.connected && !conn.connecting && !!lastError && (
              <div className="home-last-error">
                <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ wordBreak: 'break-word' }}>{lastError}</div>
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 4 }}>
                    <button
                      className="btn btn-ghost btn-sm"
                      style={{ paddingLeft: 0 }}
                      disabled={switching}
                      onClick={() => void retryConnect()}
                    >
                      {t('retryConnect')}
                    </button>
                    {settings.connMode === 'warp' && !settings.psiphon && (
                      <button
                        className="btn btn-ghost btn-sm"
                        style={{ paddingLeft: 0 }}
                        disabled={switching}
                        onClick={() => void retryWithPsiphon()}
                      >
                        {t('tryPsiphon')}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
            {/* 提示语一行，「去导入」「改用 WARP」各占一整行且水平居中：
                挤在同一行时窄卡片里提示语会被按钮压得只剩半句，
                电视上更会把「去导入」折成竖排。两个按钮并成一组，
                免得下面还有一个孤零零靠右的「改用 WARP」。 */}
            {settings.connMode === 'subscription' && !subNodes.length && (
              <div className="sub-missing">
                <span className="sub-missing-line">
                  <AlertCircle size={13} /><span>{t('subMissing')}</span>
                </span>
                <div className="sub-missing-actions">
                  <button className="btn btn-ghost btn-sm" onClick={() => store.setPage('modes')}>{t('goImportSub')}</button>
                  <button className="btn btn-ghost btn-sm" disabled={switching} onClick={() => void pinWarp(null)}>
                    {t('switchToWarp')}
                  </button>
                </div>
              </div>
            )}
            {/* 已经导入了节点但还没选（比如刚切到订阅模式）：卡片底部给一个出口，
                直接切回 WARP 自动选点。一个节点都没有时上面那块里已经有「改用 WARP」，
                这里不再重复渲染。 */}
            {settings.connMode === 'subscription' && !subNode && subNodes.length > 0 && (
              <div className="home-node-pick-foot">
                <button className="btn btn-ghost btn-sm" disabled={switching} onClick={() => void pinWarp(null)}>
                  {t('switchToWarp')}
                </button>
              </div>
            )}
            {/* 信息行拆成「主行（图标 + 名称）」和「次行（协议/地址 + 操作）」两组：
                桌面端两组仍排在同一行；电视上名称 26px 一行放不下，会自动折成两行，
                否则名称和地址会各自抢占剩余的横向空间，看起来忽大忽小。 */}
            {subNode && (
              <div className="home-node-pick-active">
                <div className="hnpa-info">
                  <span className="hnpa-main">
                    <Star size={13} fill="var(--brand)" color="var(--brand)" />
                    <Flag code={codeFromNode(subNode.name, subNode.server)} lang={settings.lang} size={15} />
                    <span className="mono">{displayNodeName(subNode.name)}</span>
                  </span>
                  <span className="hnpa-tail">
                    <span className="muted">{subNode.nodeType.toUpperCase()} · {subNode.server}:{subNode.port}{subStat && subStat.delay > 0 ? ` · ${subStat.delay}ms` : ''}</span>
                  </span>
                </div>
                {/* 动作按钮单独一行、用分割线隔开：挤在名称同一行时，名称一长就把按钮顶到
                    第二行，或者按钮把地址串压成两行（「183ms」孤零零掉下去）。 */}
                <div className="hnpa-actions">
                  <button className="btn btn-ghost btn-sm" disabled={switching} onClick={() => void pinWarp(null)}>{t('switchToWarp')}</button>
                </div>
              </div>
            )}
            {!subNode && pinned && (
              <div className="home-node-pick-active">
                <div className="hnpa-info">
                  <span className="hnpa-main">
                    <Star size={13} fill="var(--brand)" color="var(--brand)" />
                    <span className="mono">{pinned.host}:{pinned.port}</span>
                  </span>
                  <span className="hnpa-tail">
                    <span className="muted">{pinned.latency > 0 ? `${pinned.latency}ms` : t('probeUntested')} · {pinned.protocol.toUpperCase()}</span>
                  </span>
                </div>
                <div className="hnpa-actions">
                  <button className="btn btn-ghost btn-sm" onClick={() => store.pinEndpoint(null)}>{t('unlock')}</button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="stack home-options">
          <ProtocolSelect
            value={settings.proto}
            onChange={(p) => store.setSetting('proto', p)}
            label={t(nodeExit ? 'protocolLocked' : 'protocol')}
            availableLabel={t('available')}
            disabled={nodeExit}
            valueText={nodeExit ? subProtoLabel : undefined}
            lockLabel={nodeExit ? t('subExitTag') : undefined}
            hint={nodeExit ? t('protoNodeExitHint') : undefined}
          />
          <div>
            <div className="connect-options-title" style={{ fontWeight: 700, marginBottom: 8 }}>{t('connectOptions')}</div>
            <Card style={{ padding: '6px 16px' }}>
              <FieldRow title={t('tunMode')}
                disabled={isAndroid}
                desc={isAndroid
                  ? t('tunModeAndroid')
                  : settings.captureMode === 'tun' && !elevated ? t('tunNeedAdmin') : t('tunModeDesc')}
                control={
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {!isAndroid && settings.captureMode === 'tun' && !elevated && (
                      <button className="btn btn-primary btn-sm" onClick={() => void restartAsAdmin()}>
                        <ShieldAlert size={13} />{t('restartAdmin')}
                      </button>
                    )}
                    <Toggle
                      checked={isAndroid || settings.captureMode === 'tun'}
                      disabled={isAndroid}
                      title={isAndroid ? t('tunModeAndroid') : undefined}
                      onChange={(v) => store.setSetting('captureMode', v ? 'tun' : 'proxy')}
                    />
                  </div>
                } />
              <FieldRow title={t('rescan')} desc={t('rescanDesc')}
                control={<Toggle checked={settings.rescan} onChange={(v) => store.setSetting('rescan', v)} />} />
            {/* 安卓版从未内置 Psiphon，开关留在首页只会点了报错；与设置页一致，整行不渲染 */}
            {!isAndroid && (
              <>
                <FieldRow
                  title={t('psiphon')}
                  disabled={settings.connMode === 'subscription' || switching}
                  desc={
                    psiphonReady === false
                      ? t('psiphonDescMissing')
                      : settings.connMode === 'subscription'
                        ? t('psiphonSubOnly')
                        : switching
                          ? t('psiphonSwitching')
                          : conn.connecting
                            ? t('psiphonSwitchNow')
                            : conn.connected
                              ? t('psiphonDescConnected')
                              : t('psiphonDesc')
                  }
                  control={
                    <Toggle
                      checked={settings.psiphon}
                      disabled={settings.connMode === 'subscription' || switching}
                      title={settings.connMode === 'subscription' ? t('psiphonSubOnly') : undefined}
                      onChange={(v) => void togglePsiphon(v)}
                    />
                  }
                />
                {!!psiphonNote && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', color: 'var(--warn)', fontSize: 11.5, lineHeight: 1.6, padding: '4px 0 10px' }}>
                    <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{psiphonNote}</span>
                  </div>
                )}
              </>
            )}
            </Card>
          </div>
        </div>
      </div>

      {/* 出口信息 + 当前连接设备 */}
      <div className="grid-3">
        <Stat label={t('exitIp')} value={
          <span className="with-flag">
            <Flag code={conn.country} lang={settings.lang} globe={false} />
            {/* 连上了但后台采样还没回来：明确告诉用户「在识别」，
                比一个像坏掉的破折号更像在做事（这中间通常只有几百毫秒） */}
            <span className={conn.connected && !conn.exitIp ? 'identifying' : undefined}>
              {conn.exitIp || (conn.connected ? t('identifying') : '—')}
            </span>
          </span>
        } sub={t('sessionClock') + ': ' + (conn.session || '—')} color="var(--brand)" />
        <Stat label={t('country') + ' / ' + t('colo')} value={
          conn.country ? (
            <span className="with-flag">
              <Flag code={conn.country} lang={settings.lang} globe={false} />
              <span>
                {[
                  regionName(conn.country, settings.lang),
                  // 出口在轮换/分流时没有稳定的机房，标出来比写死一个 LAX 更诚实
                  conn.colo || (conn.rotating ? t('exitRotating') : ''),
                ].filter(Boolean).join(' · ')}
              </span>
            </span>
          ) : '—'
        } sub={[conn.city, shortIsp(conn.isp)].filter(Boolean).join(' · ')} title={conn.isp} />
        <Stat
          label={t(noAppInfo ? 'vpnTargets' : 'vpnDevices')}
          value={conn.connected ? String(appCount) : '—'}
          sub={conn.connected ? t('connCount', { n: conns.length }) : t('vpnDevicesSub')}
          color={conn.connected ? 'var(--success)' : undefined}
        />
      </div>

      {/* 出口说明：这类节点（CF Worker + WARP 出口池 / proxyIP 分流）本来就做不到
          和测速站给出同一个 IP，与其让人以为探测错了，不如把采样摆出来 */}
      {conn.connected && (conn.rotating || conn.split) && (
        <div className="exit-rotate-note" title={conn.isp || undefined}>
          <Info size={13} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            {t(
              conn.rotating && conn.split ? 'exitRotateNoteBoth'
                : conn.rotating ? 'exitRotateNoteRotate'
                  : 'exitRotateNoteSplit',
              { list: (conn.exitSamples || []).join(' / ') || '—' },
            )}
          </span>
        </div>
      )}

      {/* 连接明细：全宽表格，五列（应用 / 目标 / 规则 / 出口 / 流量）才放得下。
          Android 拿不到进程归属，少一列并把宽度让给「目标」 */}
      <Card title={<><MonitorSmartphone size={16} />{t('connDetail')}</>}
        sub={conns.length ? t(noAppInfo ? 'connSummaryTargets' : 'connSummary', { a: appCount, c: conns.length }) : t('vpnDevicesSub')}>
        {conns.length ? (
          <div className={`conn-table ${noAppInfo ? 'no-app' : ''}`}>
            <div className="conn-head">
              {!noAppInfo && <span>{t('connApp')}</span>}
              <span>{t('connHost')}</span>
              <span className="hide-sm">{t('connRule')}</span>
              <span className="hide-sm">{t('connChain')}</span>
              <span style={{ textAlign: 'right' }}>{t('connTraffic')}</span>
            </div>
            <div className="conn-body">
              {conns.slice(0, 30).map((c) => (
                <div className="conn-row" key={c.id} title={`${c.process || c.sourceIp || ''} · ${c.host}:${c.port}`}>
                  {!noAppInfo && (
                    <span className="cell conn-app">
                      <AppIcon name={c.process} size={15} />
                      <span>{c.process || t('connUnknownApp')}</span>
                    </span>
                  )}
                  <span className="cell mono" title={`${c.host}:${c.port}`}>{c.host}{c.port ? `:${c.port}` : ''}</span>
                  <span className="cell hide-sm muted">{c.rule || '—'}</span>
                  <span className="cell hide-sm">{c.chain || '—'}</span>
                  <span className="cell mono" style={{ textAlign: 'right' }}>
                    ↑{formatBytes(c.upload)} ↓{formatBytes(c.download)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="muted" style={{ fontSize: 12, padding: '26px 12px', textAlign: 'center', lineHeight: 1.6 }}>
            {conn.connected ? t('connEmpty') : t('connIdle')}
          </div>
        )}
      </Card>

      {/* 端点 → 机房观测记录（出口国家/机房已在上面统计卡里，这里不再重复展示，只留可反选的记录） + 实时延迟 */}
      <div className="grid-2">
        <Card title={<><Globe2 size={16} />{t('coloLogTitle')}</>} sub={t('exitColoDesc')}>
          <div className="muted" style={{ fontSize: 11.5, lineHeight: 1.6 }}>{t('exitColoHint')}</div>

          {coloRecords.length ? (
            <div style={{ marginTop: 12 }}>
              <div className="colo-head">
                <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={store.clearColoLog}>{t('clear')}</button>
              </div>
              {coloRecords.map((r) => {
                // 机房只跟端点地址有关，按 host:port 在当前协议列表里找对应端点
                const cur = endpoints.find((e) => e.host === r.host && e.port === r.port)
                const usable = !!cur
                const active = !!cur && pinnedId === cur.id && settings.connMode !== 'subscription'
                return (
                  <div
                    key={r.id}
                    className={`colo-row ${usable ? '' : 'disabled'} ${active ? 'selected' : ''}`}
                    onClick={() => { if (cur && !active) void pinWarp(cur.id) }}
                    role="button" tabIndex={usable ? 0 : -1}
                    title={usable ? t('coloPinHint') : t('coloUnavailable')}
                    onKeyDown={(ev) => { if (ev.key === 'Enter' && cur && !active) void pinWarp(cur.id) }}
                  >
                    <span className="cell mono strong">{r.host}:{r.port}</span>
                    <span className="cell" style={{ color: 'var(--brand)', fontWeight: 700 }}>{r.colo || '—'}</span>
                    <span className="cell muted with-flag">
                      <Flag code={r.country} lang={settings.lang} size={14} globe={false} />
                      <span>{r.country ? `${regionName(r.country, settings.lang)} · ${ago(r.ts)}` : `— · ${ago(r.ts)}`}</span>
                    </span>
                    <span className="cell" style={{ textAlign: 'right' }}>
                      {active ? <Check size={14} color="var(--brand)" /> : usable ? <Star size={14} className="muted" /> : <span className="muted" style={{ fontSize: 10.5 }}>{t('na')}</span>}
                    </span>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="muted" style={{ fontSize: 11.5, marginTop: 12, lineHeight: 1.6 }}>{t('coloEmpty')}</div>
          )}
        </Card>
        <Card title={<><Radio size={16} />{t('liveLatency')}</>}
          sub={latestLatency ? t('latencySample', { v: latestLatency, n: latencyPoints.length }) : t('latencyEmpty')}>
          <LatencyChart points={latencyPoints} color={conn.connected ? 'var(--success)' : 'var(--brand)'} />
        </Card>
      </div>

      {/* 实时速率 + 波形 */}
      <Card title={<><Gauge size={16} />{t('throughput')}</>}
        sub={ratePoints.length ? t('rateWindow', { n: ratePoints.length }) : t('rateEmpty')}>
        <div className="rate-row">
          <div className="rate-cols">
            <div className="rate-col">
              <div className="muted" style={{ fontSize: 11 }}><ArrowUpRight size={12} style={{ verticalAlign: 'middle' }} /> {t('upRate')}</div>
              <div className="strong mono rate-value">{formatRate(upRate)}</div>
              <div className="muted mono" style={{ fontSize: 10, marginTop: 2 }}>{t('cumulative')} {formatBytes(up)}</div>
            </div>
            <div className="rate-col">
              <div className="muted" style={{ fontSize: 11 }}><ArrowDownRight size={12} style={{ verticalAlign: 'middle' }} /> {t('downRate')}</div>
              <div className="strong mono rate-value" style={{ color: 'var(--brand)' }}>{formatRate(downRate)}</div>
              <div className="muted mono" style={{ fontSize: 10, marginTop: 2 }}>{t('cumulative')} {formatBytes(down)}</div>
              {rateAvg && <div className="muted mono" style={{ fontSize: 10, marginTop: 2 }} title={t('avg30Hint')}>{t('avg30')} {formatRate(Math.round(rateAvg.down))}</div>}
            </div>
          </div>
          <div className="rate-legend">
            <span><i style={{ background: 'var(--brand)' }} />{t('downRate')}</span>
            <span><i style={{ background: 'var(--warn)' }} />{t('upRate')}</span>
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <RateChart points={ratePoints} />
        </div>
      </Card>
    </div>
  )
}

/**
 * "AS13335 Cloudflare, Inc." → "Cloudflare"
 * 卡片副标题只放得下运营商名，ASN 留在 title 里给需要核对的人。
 */
function shortIsp(isp?: string): string {
  if (!isp) return ''
  return isp
    .replace(/^AS\d+\s*/i, '')
    .replace(/,?\s*(Inc\.?|LLC|Ltd\.?|Limited|Corp\.?|GmbH|S\.A\.)$/i, '')
    .trim()
}
