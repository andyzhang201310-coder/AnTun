import { useCallback, useEffect } from 'react'
import { useStore, useLive, flushPersist } from '../store'
import { createAdapter, defaultEndpoints } from './adapters'
import { autoCandidates as autoCandidatesPure, rankEndpoints as rankEndpointsPure } from './endpointPick'
import { initDesktopBridge } from '../desktop'
import type { EngineAdapter, ConnectOptions, ConnState, Endpoint, NodeStat, SubNode, SavedNode } from '../types'
import { tr } from '../i18n'

// ============ 全局单例引擎 ============
// 适配器与连接动作放在模块级：任何页面发起的连接、健康检查、断线重连
// 都操作同一个适配器实例，避免多个 useEngine 实例各自持有一份状态而互相打架。
let engineAdapter: EngineAdapter | null = null

// 连接流程的互斥与取消：
// 取消后 UI 会立刻回到「未连接」，但 Rust 侧那条连接还要几百毫秒才收尾。
// 若此时允许再点一次，就会出现两个 core_connect 并发抢同一个核心与 Psiphon。
// 所以用模块级的 in-flight 标记挡住重入，等真正的 Promise 结束才放开。
let connectInFlight = false
let cancelRequested = false
/** 出口信息补探的互斥：连接时探测失败后由健康检查补一次，避免反复发起 */
let exitRefreshing = false

/**
 * 安卓版从未内置 Psiphon（APK 里没有 psiphon.exe，也没有对应的 tunnel-core .so）。
 * 界面已经把开关隐藏了，但设置可能来自桌面备份导入或升级前的残留，
 * 这里再兜一层：安卓上一律按「未开启」下发，避免后端直接抛 Unsupported 让连接失败。
 */
const ON_ANDROID = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

function ensureAdapter(): EngineAdapter {
  const s = useStore.getState()
  if (!engineAdapter) {
    // 桌面壳里平台一定是 windows；浏览器预览保持原判断
    const platform = s.platform === 'web' ? 'windows' : s.platform
    engineAdapter = createAdapter(platform, s.settings.apiPort, s.settings.mixedPort)
    s.log('INFO', `${tr('diagPlatform', s.settings.lang)}: ${platform} · ${engineAdapter.name}`)
  }
  return engineAdapter
}

// ============ 隧道失效处理（全局单例） ============
// 之前每个 useEngine 实例各绑一份监听，页面切换后监听被回收，
// 而适配器里的健康检查定时器还在跑，失效事件无人处理。
// 现在只在模块级绑定一次，多个实例共享，且离开首页后仍能自动重连。
const repairLog: number[] = []

/**
 * 主动断开正在进行。
 *
 * 安卓侧断开时会先让系统拆隧道，这个过程有可能触发 onRevoke 广播；
 * 如果那条广播被当成「隧道掉了」，就会在用户刚点了断开之后又自动连回去。
 */
let disconnectInFlight = false

const CLEARED_CONN: Partial<ConnState> = {
  connected: false, connecting: false, startedAt: null,
  exitIp: '', country: '', colo: '', city: '', latency: 0,
  // 出口归属与轮换标记也要清：之前漏了它们，断开后「国家 / 机房」那格还会
  // 挂着一个 Cloudflare / 出口轮换，看起来像没断干净。
  isp: '', rotating: false, split: false, exitSamples: [],
  up: 0, down: 0, upRate: 0, downRate: 0, session: '',
}

/**
 * 断开连接并还原系统代理。
 * 导出给「关于 → 应用更新」用：安装包覆盖安装前必须先把隧道拆掉，
 * 否则 %APPDATA% 里的代理快照不会被还原，装完系统代理还指着一个已经没了的端口。
 */
export async function engineDisconnect(): Promise<void> {
  const s = useStore.getState()
  s.log('INFO', 'disconnect -> restore proxy snapshot')
  disconnectInFlight = true
  const adapter = engineAdapter
  if (adapter) {
    try { await adapter.disconnect() } catch { /* 核心可能已退出 */ }
  }
  useStore.getState().setConn(CLEARED_CONN)
  useLive.getState().resetLive()
  useStore.getState().setLastError('')
  ;(window as any)._antunSyncTray?.()
  s.log('INFO', 'disconnected')
  s.addHistory('disconnected')
  // 断开完成后迟到的 revoke 广播也不该再触发重连
  window.setTimeout(() => { disconnectInFlight = false }, 1500)
}

/**
 * 原生侧已经主动拆掉隧道时，把界面状态同步复位。
 *
 * 自更新下载完成后，桌面端 Rust 会自己停核心并还原系统代理（安装器要杀进程，
 * 走不到退出钩子）。这时前端并不知道，界面还停在「已连接」，所以由进度事件触发一次。
 * 不能复用 `engineDisconnect()`：那会再向适配器发一次停止命令，而核心已经没了。
 */
export function engineMarkDisconnected(reason: string): void {
  const s = useStore.getState()
  if (!s.conn.connected && !s.conn.connecting) return
  s.log('INFO', `disconnected by native: ${reason}`)
  s.setConn(CLEARED_CONN)
  useLive.getState().resetLive()
  ;(window as any)._antunSyncTray?.()
}

/**
 * 按设置里的排序偏好排列候选端点。
 * WARP 端点是 anycast，"colo 优先"没有意义，退化为按地址排序便于人工核对。
 *
 * 择优与排序的实现在 `endpointPick.ts`（纯函数，可离机验证）：这里只做转发，
 * 免得再出现「未测速时取前三个全落在同一死块上」这类只靠肉眼发现不了的问题。
 */
const rankEndpoints = rankEndpointsPure
const autoCandidates = autoCandidatesPure

/** 一次连接尝试：端点（warp 模式换这个）+ 前置节点（订阅模式换这个） */
interface AttemptPlan {
  ep: Endpoint | null
  node?: SubNode | SavedNode
  /**
   * 这一次尝试把 WARP 从链路里摘掉，直接以节点出口。
   * 只用于「承载节点扛不住 WARP」的降级（见 catch 分支），不写回用户设置。
   */
  nodeExit?: boolean
}

async function engineConnect(optsOverride?: Partial<ConnectOptions>): Promise<boolean> {
  const s = useStore.getState()
  if (connectInFlight) {
    // 上一次连接刚被取消、Rust 还在收尾：明确告诉用户而不是静默无反应
    s.log('WARN', 'connect ignored: 上一次连接仍在收尾，请稍候再试')
    return false
  }
  if (s.conn.connected) return false
  connectInFlight = true
  cancelRequested = false
  s.setCancelling(false)
  s.setConn({ connecting: true, session: '' })
  s.log('INFO', `connect -> protocol=${s.settings.proto}`)
  // 打点到 logcat（安卓壳把 [antun] 前缀转成 AnTunWeb 日志）：
  // 「点了连接就断网」这类问题必须能对上「哪一步发起、哪一步失败」。
  console.info(`[antun] connect start proto=${s.settings.proto} mode=${s.settings.connMode}`)
  s.addHistory(`connect ${s.settings.proto}`)
  try {
    const adapter = ensureAdapter()
    // TUN 全局模式要建虚拟网卡、改路由表：非提权时核心会静默失败（只打一行日志，
    // 混合端口照常监听，出口探测照样通），所以这里先判权限，不做「看起来连上了」的假成功。
    if (s.settings.captureMode === 'tun') {
      const desk = (window as any).AnTunDesktop
      if (desk?.isDesktop) {
        const elevated = await desk.isElevated?.().catch(() => false)
        if (!elevated) {
          throw new Error('TUN 全局模式需要管理员权限：请点首页「以管理员身份重启」后再连接，或关闭 TUN 改回仅系统代理')
        }
      }
    }
    const pinned = s.endpoints.find((e) => e.id === s.pinnedId) || null
    // 收藏节点也能作为前置：订阅刷新后 subNodes 会整体替换，收藏项必须独立兜底
    const frontNode = s.settings.connMode === 'subscription'
      ? (s.subNodes.find((n) => n.id === s.settings.frontNodeId)
        ?? s.savedNodes.find((n) => n.id === s.settings.frontNodeId))
      : undefined
    if (s.settings.connMode === 'subscription' && !frontNode) {
      throw new Error('订阅模式尚未选择前置节点：请到「模式」页导入订阅并选一个节点')
    }
    // 一次尝试 = 端点 + 前置节点。两种模式共用一份计划：
    //   warp   模式换端点（同一个前置节点）；subscription 模式换前置节点。
    // 每次尝试的等待窗口不长，失败立刻换下一个 —— 不再让后端把窗口硬抬到 30/60 秒。
    const plan: AttemptPlan[] = pinned
      ? [{ ep: pinned }]
      : (() => {
        // 没扫描过就没有候选：用内置端点表兜底，否则只剩「凭证自带端点试一次」，
        // 那个端点一旦落在不可达的地址块上就必然失败（见 defaultEndpoints 注释）。
        const pool = s.endpoints.length ? s.endpoints : defaultEndpoints(s.settings.proto)
        // 订阅模式换的是节点不是端点，这条日志只对 WARP 模式有意义
        if (!s.endpoints.length && !frontNode) {
          s.log('INFO', `endpoints 未扫描，使用内置候选池（${pool.length} 个，${s.settings.proto}）`)
        }
        const list = autoCandidates(pool, s.settings.endpointRank)
        const eps: AttemptPlan[] = list.length ? list.map((ep) => ({ ep })) : [{ ep: null }]
        if (!frontNode) return eps
        // 订阅模式：端点换不换都是同一条节点链路（节点才是出口），
        // 真正该换的是节点本身。取订阅里的其他节点作备用，最多再试 2 个。
        const backups = s.subNodes.filter((n) => n.id !== frontNode.id).slice(0, 2)
        return [{ ep: null, node: frontNode }, ...backups.map((n) => ({ ep: null, node: n }))]
      })()
    s.addHistory('render config -> start core')
    s.addHistory('probe endpoint -> verify exit')

    let lastErr = '连接失败'
    // 这次连接里 WARP 是否参与：订阅模式选「节点出口」且不承载 WARP 时，WARP 完全不参与
    const warpInPlay = !(s.settings.connMode === 'subscription' && s.settings.subExit === 'node' && !s.settings.subViaWarp)
    let fallbackTried = false
    for (let i = 0; i < plan.length; i++) {
      // 已取消：不要换下一个端点继续试（那会重新起一次完整连接）
      if (cancelRequested) break
      const attempt = plan[i]
      const ep = attempt.ep
      const node = attempt.node ?? frontNode
      // 有备用候选时每次只给 12 秒：快速判定、快速换下一个（3 个候选最坏 36 秒，
      // 原来是单节点干等 60 秒）。只有唯一候选时才用用户设置的完整超时。
      const timeoutSec = plan.length > 1 ? Math.min(12, s.settings.timeoutSec) : s.settings.timeoutSec
      const opts: ConnectOptions = {
        protocol: s.settings.proto,
        endpoint: ep,
        frontConfig: node?.config,
        frontType: node?.nodeType,
        captureMode: s.settings.captureMode,
        psiphon: !ON_ANDROID && s.settings.psiphon && s.settings.connMode === 'warp',
        settings: {
          ...s.settings,
          timeoutSec,
          // 降级尝试：把 WARP 摘掉，节点直接出站
          ...(attempt.nodeExit ? { subExit: 'node' as const, subViaWarp: false } : {}),
        },
        rules: s.rules,
        ...optsOverride,
      }
      try {
        const state = await adapter.connect(opts)
        useStore.getState().setConn({ ...state, connecting: false, upRate: 0, downRate: 0 })
        // 记下「这个端点实际落到了哪个机房」：anycast 出口无法指定，
        // 唯一能手动干预的办法就是换端点，所以要把实测结果沉淀下来。
        //
        // 必须在拿到真实归属之后才记：安卓端连接回报里不再带出口信息
        // （改由后台 antun-exit-info 补），此时 colo 只是兜底的 'WARP' 占位，
        // 记进去会污染这张学习表；那一段由下面的 exit-info 处理器负责记。
        if (state.endpoint && state.country) {
          useStore.getState().recordColo({
            id: `${state.endpoint.host}:${state.endpoint.port}`,
            host: state.endpoint.host,
            port: state.endpoint.port,
            country: state.country,
            colo: state.colo,
            city: state.city,
          })
        }
        useLive.getState().resetLive()
        useStore.getState().setLastError('')
        ;(window as any)._antunSyncTray?.()
        adapter.probe((p) => {
          useLive.getState().pushLatency(p)
          // 连接时那一次出口探测若刚好失败（trace 被限速、节点抖动），
          // 首页会一直显示「出口 IP —」直到下次重连。这里补探，成功即回填。
          const cur = useStore.getState()
          if (!exitRefreshing && cur.conn.connected && !cur.conn.exitIp) {
            exitRefreshing = true
            adapter.status()
              .then((r) => {
                if (!r.exitIp) return
                useStore.getState().setConn({
                  exitIp: r.exitIp,
                  country: r.country || cur.conn.country,
                  colo: r.colo,
                  city: r.city,
                  isp: r.isp || cur.conn.isp,
                  rotating: !!r.rotating,
                  split: !!r.split,
                  exitSamples: r.exitSamples || [],
                })
              })
              .catch(() => { /* 下一次健康检查再试 */ })
              .finally(() => { exitRefreshing = false })
          }
        })
        if (ep) {
          s.log('INFO', `${pinned ? 'pinned' : 'auto select'} endpoint -> ${ep.host}:${ep.port}${ep.latency ? ` (${ep.latency}ms)` : ''}`)
        }
        // 换了备用节点才连上：把「当前节点」跟着改过来，否则界面显示 A、
        // 实际跑的是 B，用户下次手动切换会觉得状态对不上。
        if (node && node.id !== s.settings.frontNodeId) {
          s.log('INFO', `session node switched -> ${node.name}`)
          useStore.getState().setSettings({ frontNodeId: node.id })
        }
        // 出口 IP 现在是后台补的，这一刻可能还没有，别在日志里打出空的 exit=/colo=
        const exitPart = [
          state.exitIp ? `exit=${state.exitIp}` : '',
          state.colo ? `colo=${state.colo}` : '',
        ].filter(Boolean).join(' ')
        s.log('INFO', `connected${exitPart ? `: ${exitPart}` : ''} ${state.latency}ms`)
        s.addHistory(`connected ${state.session}`)
        return true
      } catch (e: any) {
        lastErr = e.message
        // 取消引起的 reject 不算「这个端点失败」，不要刷成 WARN 让用户以为节点有问题
        if (cancelRequested) break
        const label = node ? node.name : (ep ? `${ep.host}:${ep.port}` : 'default')
        s.log('WARN', `${node ? 'node' : 'endpoint'} ${label} failed: ${e.message}`)
        // 底层网络被系统撤掉（电视上以太网会被标成「未连接」）：重试只会
        // 再建一次隧道、再把底层网络踩一遍，必须停手让用户去恢复网络。
        // 注意：「节点不通」不再直接停手 —— 那正是换下一个备用节点该做的事。
        const msg = String(e.message || '')
        if (/系统撤掉了底层网络/.test(msg)) break
        // WARP 经节点承载时，承载节点若只支持 TCP（vless / vmess + ws 这类走 Pages
        // Worker 的节点），WARP 的 UDP 握手会被服务端直接关掉，内核日志是：
        //   [WG](WARP) read packet: ws closed: 1008 握手超时：协议头不完整或认证失败
        // 而节点本身是通的（单独跑内核实测 204 @0.7s）。这种组合永远连不上，
        // 与其报「外网连通性检查失败（HTTP 000）」让人以为节点坏了，不如当场降级成
        // 节点出口重试一次。只降级这一次：用户设置不动，下次连接仍按原设置试。
        if (!fallbackTried && node && !attempt.nodeExit && warpInPlay && /1008|协议头不完整/.test(msg)) {
          fallbackTried = true
          s.log('WARN', 'node 扛不住 WARP（服务端 1008：协议头不完整），改用节点出口重试')
          s.addHistory('fallback: WARP 出口 -> 节点出口', false)
          plan.splice(i + 1, 0, { ep: null, node, nodeExit: true })
          continue
        }
        if (i < plan.length - 1) {
          const next = plan[i + 1]
          const nextLabel = next.node ? next.node.name : (next.ep ? `${next.ep.host}:${next.ep.port}` : '—')
          s.addHistory(`switch ${next.node ? 'node' : 'endpoint'}: ${label} -> ${nextLabel}`, false)
        }
      }
    }
    throw new Error(lastErr)
  } catch (e: any) {
    const wasCancelled = cancelRequested
    useStore.getState().setConn({ connecting: false, connected: false })
    useLive.getState().resetLive()
    ;(window as any)._antunSyncTray?.()
    if (wasCancelled) {
      s.log('INFO', 'connect cancelled by user')
      s.addHistory('connect cancelled', false)
      useStore.getState().setLastError('')
    } else {
      s.log('ERROR', `connect failed: ${e.message}`)
      s.addHistory(`connect failed: ${e.message}`, false)
      console.info(`[antun] connect failed: ${e.message}`)
      // 留在首页提示区：用户不必翻日志才知道为什么没连上
      useStore.getState().setLastError(String(e.message || '连接失败'))
    }
    return false
  } finally {
    connectInFlight = false
    cancelRequested = false
    useStore.getState().setCancelling(false)
  }
}

/**
 * 取消正在进行的连接。
 *
 * 只置标记是不够的：Rust 侧可能正卡在「等 Psiphon 隧道」或「出口探测」里，
 * 所以要它把 Psiphon 进程和核心一起掐掉，那条链路才会在几百毫秒内退出来。
 * 真正的状态复位由 engineConnect 的 catch/finally 完成，这里只负责「已受理」。
 */
async function engineCancel(): Promise<void> {
  const s = useStore.getState()
  if (!connectInFlight || cancelRequested) return
  cancelRequested = true
  s.setCancelling(true)
  s.log('INFO', 'cancel connect -> 用户取消')
  s.addHistory('cancel connect', false)
  try {
    await engineAdapter?.cancel?.()
  } catch (e: any) {
    s.log('WARN', `cancel failed: ${e.message}`)
  }
}

/**
 * 等上一次连接流程真正退出。
 *
 * 「取消」只让 UI 立刻回到未连接，Rust 侧那条链路还要几百毫秒收尾；
 * 这期间直接再发起连接会被 in-flight 锁挡掉，表现出来就是「点了没反应」。
 * 切换 Psiphon 时的「取消 → 立即重连」必须等这一步，否则新连接会被吞掉。
 */
export async function waitForConnectIdle(timeoutMs = 5000): Promise<boolean> {
  const t0 = Date.now()
  while (connectInFlight && Date.now() - t0 < timeoutMs) {
    await new Promise((r) => window.setTimeout(r, 80))
  }
  return !connectInFlight
}

async function handleTunnelLost(detail: string) {
  const s = useStore.getState()
  // 用户主动断开、或者已经断了：这类事件是断开过程的副产品，不能拿来重连
  if (disconnectInFlight || !s.conn.connected) {
    s.log('INFO', `tunnel lost ignored (${disconnectInFlight ? 'disconnect in flight' : 'already offline'}): ${detail}`)
    return
  }
  s.log('WARN', `tunnel lost: ${detail}`)
  console.info(`[antun] tunnel lost: ${detail}`)
  s.addHistory('tunnel lost', false)
  s.setConn(CLEARED_CONN)
  useLive.getState().resetLive()
  ;(window as any)._antunSyncTray?.()

  if (!s.settings.autoRepair) {
    s.log('WARN', 'auto repair disabled, stay disconnected')
    return
  }
  // 10 分钟内最多自动重连 3 次，避免节点本身不可用时无限重试
  const now = Date.now()
  const recent = repairLog.filter((t) => now - t < 10 * 60_000)
  repairLog.length = 0
  repairLog.push(...recent)
  if (recent.length >= 3) {
    s.log('ERROR', 'auto repair: 10 分钟内已重连 3 次，停止自动修复')
    return
  }
  repairLog.push(now)
  s.log('INFO', 'auto repair: 隧道失效，按当前节点自动重连')
  s.addHistory('auto repair: reconnect')
  // 先确保核心与系统代理被清理，再按当前设置重连
  await engineDisconnect()
  const ok = await engineConnect()
  if (!ok) useStore.getState().log('ERROR', 'auto repair failed')
}

function bindTunnelWatcher() {
  if (typeof window === 'undefined') return
  if ((window as any).__antunTunnelWatcher) return
  ;(window as any).__antunTunnelWatcher = true
  window.addEventListener('antun-tunnel-lost', (e) => {
    const detail = (e as CustomEvent).detail || '隧道探测失败'
    void handleTunnelLost(String(detail))
  })
  // 从通知栏点了「断开」：这是用户自己的决定，只复位，不要自动重连
  window.addEventListener('antun-vpn-stopped', (e) => {
    const s = useStore.getState()
    if (!s.conn.connected) return
    const detail = String((e as CustomEvent).detail || '已从通知栏断开')
    s.log('INFO', `disconnected from notification: ${detail}`)
    engineAdapter?.stopProbe?.()
    s.setConn(CLEARED_CONN)
    useLive.getState().resetLive()
    s.addHistory('disconnected (notification)')
  })
  // 安卓壳 onResume 时调用：后台期间 WebView 的定时器被 pauseTimers 停掉，
  // 隧道可能在这段时间被系统撤销/回收。回到前台立即校准一次，
  // 不能让用户继续盯着一个后台期间的旧「已连接」。
  ;(window as any).__antunRecheck = () => {
    if (!useStore.getState().conn.connected) return
    engineAdapter?.checkNow?.()
  }
  // 凭证事件：首次启动注册独享身份 / 连接时因凭证失效回退内置凭证
  window.addEventListener('antun-credential', (e) => {
    const d = ((e as CustomEvent).detail || {}) as { kind?: string; ok?: boolean; source?: string; error?: string }
    const s = useStore.getState()
    if (d.kind === 'fallback') {
      s.log('WARN', `credential fallback: 当前凭证不可用，已回退内置共享凭证（${d.error || '未知原因'}）`)
      s.addHistory('credential fallback -> builtin')
    } else if (d.kind === 'registered') {
      if (d.ok) s.log('INFO', `credential: 已为本机注册独享 WARP 身份（${d.source || 'auto'}）`)
      else s.log('WARN', `credential: 独享身份注册失败，继续使用内置凭证（${d.error || '未知原因'}）`)
    }
  })
  /**
   * 连接成功后补上来的出口详情。
   *
   * 「连上」的判据只有一次 204 探测，出口 IP / 国家 / 机房 / 轮换标记是后台
   * 采完再推过来的。所以这里要：
   * 1. 只在它确实属于当前这次连接时合并（用户可能已经断开或换了节点）；
   * 2. 顺便补记「这个端点落到哪个机房」——连接的那一刻这些字段还是空的。
   */
  window.addEventListener('antun-exit-info', (e) => {
    const d = ((e as CustomEvent).detail || {}) as {
      connectedAtMs?: number
      exitIp?: string; country?: string; city?: string; colo?: string; isp?: string
      rotating?: boolean; split?: boolean; samples?: string[]
    }
    const s = useStore.getState()
    if (!d.exitIp || !s.conn.connected) return
    // 时间戳对不上 = 这是上一次连接的采样结果，丢掉，别贴到新连接上
    if (d.connectedAtMs && s.conn.startedAt && Math.abs(s.conn.startedAt - d.connectedAtMs) > 2000) return
    s.setConn({
      exitIp: d.exitIp,
      country: d.country || s.conn.country,
      // 第一段（快速填值）和 第二段（完整补齐）是两次上报，缺什么就保留上一次的，
      // 不要用空字符串把这些字段洗掉 —— 那会让国旗/城市闪一下再消失。
      city: d.city || s.conn.city,
      colo: d.colo || '',
      isp: d.isp || s.conn.isp,
      rotating: !!d.rotating,
      split: !!d.split,
      exitSamples: d.samples || [],
    })
    const ep = s.conn.endpoint
    // 只有第二段上报带 rotating/split（完整结论），第一段只是即时填值。
    // 拿第一段也记一次会让「端点 → 机房」的命中次数虚高一倍。
    if (ep && d.rotating !== undefined && (d.country || d.colo)) {
      s.recordColo({
        id: `${ep.host}:${ep.port}`,
        host: ep.host,
        port: ep.port,
        country: d.country || '',
        colo: d.colo || '',
        city: d.city || '',
      })
    }
    s.log('INFO', `exit: ${d.exitIp}${d.country ? ` ${d.country}` : ''}${d.colo ? ` ${d.colo}` : ''}`)
  })
}

// 模块加载即注册：即使从「设置」页启动（首页未挂载）也能自动重连
bindTunnelWatcher()

// ============ 实时速率（全局单例） ============
// 原来这段在 useEngine 内部：每个页面挂载都起一份 1s 定时器，
// 连接后每个页面都在轮询核心 /traffic 并 setState（还会触发持久化写盘），
// 切菜单时主线程被占住，表现为明显卡顿。
// 现在模块级只跑一份，结果写进独立的 useLive store，其他页面不订阅就不重渲染。
const trafficRef = { up: 0, down: 0, t: Date.now(), initialized: false }
const rateRef = { up: 0, down: 0 }
let trafficBusy = false
let trafficTimer: number | null = null

function resetTraffic() {
  trafficRef.up = 0
  trafficRef.down = 0
  trafficRef.t = Date.now()
  trafficRef.initialized = false
  rateRef.up = 0
  rateRef.down = 0
  useLive.getState().resetLive()
}

async function pollTraffic() {
  if (trafficBusy) return
  const s = useStore.getState()
  if (!s.conn.connected) return
  trafficBusy = true
  try {
    const adapter = engineAdapter
    let up = trafficRef.up
    let down = trafficRef.down
    let directUpRate: number | undefined
    let directDownRate: number | undefined
    if (adapter?.traffic) {
      const r = await adapter.traffic()
      up = r.up
      down = r.down
      if (typeof r.upRate === 'number' && typeof r.downRate === 'number') {
        directUpRate = r.upRate
        directDownRate = r.downRate
      }
    } else {
      // 纯前端演示环境保留轻量模拟，仅用于界面预览
      up += Math.floor(Math.random() * 9000)
      down += Math.floor(Math.random() * 60000)
    }
    // 时间戳必须取「数据到达」的时刻，不能取发请求的时刻：
    // 核心 /traffic 是长连接流，每次读到下一拍要等 0~1 秒，延迟抖动很大。
    // 用发请求的时刻做分母，会把「读得慢的那一次」算成 2 秒间隔，
    // 而分子其实只有 1 秒的字节数 —— 速率被腰斩（实测 4.0 MB/s 显示 1.8 MB/s）。
    const now = Date.now()
    const prev = trafficRef
    let rateUp = rateRef.up
    let rateDown = rateRef.down
    if (!prev.initialized) {
      // 首帧只记基线：累计值本身是历史总量，直接当速率会显示一个天文数字
      trafficRef.up = up
      trafficRef.down = down
      trafficRef.t = now
      trafficRef.initialized = true
      rateRef.up = 0
      rateRef.down = 0
      useLive.getState().setTraffic({ up, down, upRate: 0, downRate: 0 })
      return
    }
    // 用累计字节数除以真实间隔，而不是直接采用核心每秒推的增量：
    // 采样是「每秒新开一条连接读一行」，慢帧时会漏掉整拍（那一拍只能显示 0），
    // 累计差 / 实际间隔既不漏字节也不会凭空补字节。
    // 之前这里是 0.35/0.65 的指数平滑，实测把 1.3 MB/s 的突发压到 0.36 MB/s，
    // 停流后还要 8 秒才归零，看起来像「速率不准」。
    const advanced = up >= prev.up && down >= prev.down && (up > prev.up || down > prev.down)
    if (advanced) {
      const elapsed = Math.min(5, Math.max(0.4, (now - prev.t) / 1000))
      rateUp = (up - prev.up) / elapsed
      rateDown = (down - prev.down) / elapsed
    } else if (directUpRate !== undefined && directDownRate !== undefined) {
      // 累计值回退（核心重启）时退回核心给的速率
      rateUp = directUpRate
      rateDown = directDownRate
    } else {
      rateUp = 0
      rateDown = 0
    }
    rateRef.up = rateUp
    rateRef.down = rateDown
    trafficRef.up = up
    trafficRef.down = down
    trafficRef.t = now
    trafficRef.initialized = true
    useLive.getState().setTraffic({
      up, down,
      upRate: Math.round(rateUp),
      downRate: Math.round(rateDown),
    })
  } catch {
    /* 单次读取失败保持上一次数值，下一轮再试 */
  } finally {
    trafficBusy = false
    useLive.getState().bumpTick()
  }
}

function startTrafficLoop() {
  if (typeof window === 'undefined' || trafficTimer !== null) return
  trafficTimer = window.setInterval(() => { void pollTraffic() }, 1000)
}

// ============ 连接列表（首页「连接设备」） ============
// /connections 比 /traffic 重（核心要把整张连接表序列化），
// 所以单独用 2 秒节奏：流量曲线要每秒一帧，连接列表不需要。
let connsBusy = false
let connsTimer: number | null = null

async function pollConnections() {
  if (connsBusy) return
  if (!useStore.getState().conn.connected) return
  const adapter = engineAdapter
  if (!adapter?.connections) return
  connsBusy = true
  try {
    const r = await adapter.connections()
    useLive.getState().setConns(r.connections)
  } catch {
    /* 单次读取失败保留上一帧，下一轮再试 */
  } finally {
    connsBusy = false
  }
}

function startConnsLoop() {
  if (typeof window === 'undefined' || connsTimer !== null) return
  connsTimer = window.setInterval(() => { void pollConnections() }, 2000)
}

/**
 * 订阅节点延迟测试（模块级单例，供页面按钮与自动测速共用）。
 *
 * 走的是独立的测速核心（node_test_start / node_test_delay），
 * 它的监听端口与 API 端口都是现分配的，和正在连接的核心互不干扰，
 * 所以桌面端「已连接状态下测速」不会把现有隧道踢掉
 * （安卓只有一个进程内内核，调用方需先断开）。
 * 结果写进 nodeStats，首页下拉据此把订阅节点按延迟升序排列。
 * 返回测通数量。
 */
async function probeSubNodesImpl(): Promise<number> {
  const s = useStore.getState()
  const desk = (window as any).AnTunDesktop
  if (!desk?.isDesktop) {
    s.log('WARN', 'node probe skipped: 需要桌面客户端')
    return 0
  }
  if (s.nodeTesting) return 0
  if (!s.subNodes.length) {
    s.log('WARN', 'node probe skipped: 没有订阅节点')
    return 0
  }
  s.setNodeTesting(true)
  s.log('INFO', `probe subscription nodes: ${s.subNodes.length}`)
  s.addHistory(`node probe: ${s.subNodes.length} nodes`)
  try {
    const start = await desk.nodeTestStart(s.subNodes)
    if (start?.skipped?.length) {
      s.mergeNodeStats(start.skipped.map((id: string) => ({
        id, delay: -1, speed: 0, bytes: 0, error: tr('nodeCfgRejected', s.settings.lang),
      })))
    }
    const delays: NodeStat[] = await desk.nodeTestDelay()
    useStore.getState().mergeNodeStats(delays || [])
    const ok = (delays || []).filter((d) => d.delay > 0).length
    const total = (delays || []).length
    s.log('INFO', `node probe ok: ${ok}/${total} reachable`)
    s.addHistory(`node probe ok: ${ok}/${total}`)
    return ok
  } catch (e: any) {
    s.log('ERROR', `node probe failed: ${e?.message || e}`)
    s.addHistory('node probe failed', false)
    return 0
  } finally {
    try { await desk.nodeTestStop() } catch { /* 核心可能已退出 */ }
    useStore.getState().setNodeTesting(false)
  }
}

// ============ 自动测速选优（全局单例） ============
/**
 * 每隔 `autoProbeMin` 分钟测一轮订阅节点，把延迟最低的设为前置节点。
 *
 * 行为约定：
 * 1. **测速不打断连接**：桌面端测速走独立内核（端口现分配），现有隧道照常跑；
 *    只有安卓因为内核进程内独占，必须先停隧道才能测。
 * 2. 测完再决定是否切换：最优节点就是当前节点时完全不动，省掉一次无意义的断流。
 * 3. 切换带看门狗：新节点在 `autoSwitchWaitSec` 秒内没连上，按延迟顺序换下一个
 *    优选节点，最多试 `AUTO_SWITCH_CANDIDATES` 个；全失败则回退原节点再连一次。
 * 4. 未连接时只更新首选节点，不擅自建链。
 */
const AUTO_PROBE_TICK_MS = 20_000
/** 切换失败时最多往下试几个优选节点（含首选） */
const AUTO_SWITCH_CANDIDATES = 3
/**
 * 切换时连不上的节点，冷却 10 分钟不再作为切换目标。
 * 否则每个测速周期都会为了让「延迟最低」而断开去试同一个连不上的节点，
 * 每轮白等一个 timeout，用户看到的就是「每隔几分钟断一次」。
 * 测速仍会测它（数据照常展示），只是排序时跳过。
 */
const SWITCH_COOL_DOWN_MS = 10 * 60_000
const switchCoolDown = new Map<string, number>()
let autoProbeTimer: number | null = null
let autoProbeBusy = false
/** 上次自动测速时间；循环启动时置为当前时刻，保证首次运行在一个完整间隔之后 */
let autoProbeLastAt = 0

function startAutoProbeLoop() {
  if (typeof window === 'undefined' || autoProbeTimer !== null) return
  autoProbeLastAt = Date.now()
  autoProbeTimer = window.setInterval(() => { void autoProbeTick(false) }, AUTO_PROBE_TICK_MS)
}

/** 本轮测通的节点，按延迟升序（延迟相同看上次测速更快者），取前 limit 个作切换候选 */
function rankedFastNodes(limit = AUTO_SWITCH_CANDIDATES): SubNode[] {
  const s = useStore.getState()
  const now = Date.now()
  const scored: { node: SubNode; delay: number; speed: number }[] = []
  for (const n of s.subNodes) {
    const st = s.nodeStats[n.id]
    const delay = st?.delay ?? -1
    if (delay <= 0) continue
    const cooledUntil = switchCoolDown.get(n.id)
    if (cooledUntil && cooledUntil > now) continue
    scored.push({ node: n, delay, speed: st?.speed ?? 0 })
  }
  scored.sort((a, b) => a.delay - b.delay || b.speed - a.speed)
  return scored.slice(0, limit).map((x) => x.node)
}

/** 切换等待时间，夹到 5–180 秒，避免旧配置里存着 0 或离谱数值 */
function switchWaitSec(): number {
  const raw = Number(useStore.getState().settings.autoSwitchWaitSec)
  if (!Number.isFinite(raw) || raw <= 0) return 30
  return Math.min(180, Math.max(5, Math.round(raw)))
}

/**
 * 切到指定节点并在 `waitSec` 秒内确认连通。
 *
 * engineConnect 自己是「一次连不上就报错」，这里要的是「等不起就换人」，
 * 所以用竞速取超时：超时后必须显式取消，否则那条链路还占着 in-flight 锁，
 * 下一次连接会被直接吞掉（表现为「切了但没反应」）。
 */
async function connectNodeWithin(node: SubNode, waitSec: number): Promise<boolean> {
  const s = useStore.getState()
  s.setSetting('frontNodeId', node.id)
  if (useStore.getState().conn.connected) await engineDisconnect()
  let timer: number | undefined
  const guarded = new Promise<boolean>((resolve) => {
    timer = window.setTimeout(() => resolve(false), waitSec * 1000)
  })
  const attempt = engineConnect().catch(() => false)
  const ok = await Promise.race([attempt, guarded])
  if (timer !== undefined) window.clearTimeout(timer)
  if (ok) {
    switchCoolDown.delete(node.id)
    return true
  }
  const st = useStore.getState()
  switchCoolDown.set(node.id, Date.now() + SWITCH_COOL_DOWN_MS)
  st.log('WARN', `auto switch: ${node.name} 在 ${waitSec}s 内未连通，冷却 ${Math.round(SWITCH_COOL_DOWN_MS / 60000)} 分钟并换下一个优选节点`)
  st.addHistory(`switch timeout: ${node.name}`, false)
  await engineCancel()
  await waitForConnectIdle(8000)
  return useStore.getState().conn.connected
}

/**
 * 按候选顺序逐个尝试，连上第一个能用的就停。
 * 全部候选都失败时退回原来的节点再连一次，至少别让用户彻底断网。
 */
async function switchToBestNode(candidates: SubNode[], waitSec: number): Promise<SubNode | null> {
  const prevId = useStore.getState().settings.frontNodeId
  for (const node of candidates) {
    if (await connectNodeWithin(node, waitSec)) return node
  }
  const s = useStore.getState()
  const prev = s.subNodes.find((n) => n.id === prevId)
  if (prev && !candidates.some((n) => n.id === prev.id)) {
    s.log('WARN', `auto switch: ${candidates.length} 个优选节点均未连通，回退原节点 ${prev.name}`)
    s.addHistory(`switch fallback -> ${prev.name}`, false)
    if (await connectNodeWithin(prev, waitSec)) return prev
  }
  return null
}

async function autoProbeTick(force: boolean): Promise<number> {
  if (autoProbeBusy) return 0
  const s = useStore.getState()
  if (!force && !s.settings.autoProbe) return 0
  if (s.settings.connMode !== 'subscription' || !s.subNodes.length) return 0
  if (s.conn.connecting || s.nodeTesting) return 0
  const mins = Math.max(1, Math.round(Number(s.settings.autoProbeMin) || 5))
  if (!force && Date.now() - autoProbeLastAt < mins * 60_000) return 0

  autoProbeBusy = true
  autoProbeLastAt = Date.now()
  const isAndroid = /Android/i.test(navigator.userAgent)
  const wasConnected = s.conn.connected
  const prevId = s.settings.frontNodeId
  const waitSec = switchWaitSec()
  let ok = 0
  try {
    // 安卓内核进程内独占：测速必须让出内核，只能先停隧道（桌面端测速核心独立，不碰现有链路）
    if (wasConnected && isAndroid) {
      s.log('INFO', 'auto probe: 安卓测速需独占内核，临时停隧道，测完按最优节点连回')
      await engineDisconnect()
      resetTraffic()
    }
    ok = await probeSubNodesImpl()
    const ranked = rankedFastNodes()
    if (!ranked.length) {
      // 分清「一个都没测通」和「测通了但都在冷却期」：后者不该重复断开去试
      if (ok > 0) s.log('WARN', 'auto probe: 优选节点均在切换冷却期，保持当前连接')
      else s.log('WARN', 'auto probe: 全部节点未测通，保持当前选择')
      // 刚才为测速停掉的隧道要连回去，否则「测速完就断网」
      if (wasConnected && isAndroid) await engineConnect()
      return ok
    }
    const st = useStore.getState()
    if (!wasConnected) {
      // 未连接：只更新首选节点，不擅自建链
      const best = ranked[0]
      if (best.id !== prevId) {
        st.setSetting('frontNodeId', best.id)
        st.log('INFO', `auto probe: 首选节点更新为 ${best.name}（${st.nodeStats[best.id]?.delay ?? 0}ms）`)
      }
      return ok
    }
    const bestDelay = st.nodeStats[ranked[0].id]?.delay ?? 0
    // 最优就是当前节点且隧道还在：什么都不做，避免每轮都断流一次
    if (ranked[0].id === prevId && st.conn.connected) {
      st.log('INFO', `auto probe: 当前节点仍是最优（${bestDelay}ms），保持连接`)
      return ok
    }
    st.log('INFO', `auto probe: 最优 ${ranked[0].name}（${bestDelay}ms），开始切换，最多等 ${waitSec}s`)
    st.addHistory(`auto switch -> ${ranked[0].name} ${bestDelay}ms`)
    const chosen = await switchToBestNode(ranked, waitSec)
    const final = useStore.getState()
    if (chosen) {
      final.log('INFO', `auto switch: 已连上 ${chosen.name}（${final.nodeStats[chosen.id]?.delay ?? 0}ms）`)
      final.addHistory(`auto switch ok: ${chosen.name}`)
    } else {
      final.log('ERROR', `auto switch: ${ranked.length} 个优选节点均未在 ${waitSec}s 内连通`)
      final.addHistory('auto switch failed', false)
    }
  } catch (e: any) {
    s.log('ERROR', `auto probe failed: ${e?.message || e}`)
  } finally {
    autoProbeBusy = false
  }
  return ok
}

/** 供设置页「立即测速一次」使用：忽略间隔限制，仍然遵守连接/测速互斥 */
export const runAutoProbeNow = () => autoProbeTick(true)

/** 连接引擎控制器：把适配器与全局状态桥接，页面只需调用这里的动作。 */
export function useEngine() {
  // 平台检测 & 适配器创建
  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    let tries = 0

    const boot = () => {
      if (cancelled) return
      // Tauri 的 IPC 注入可能晚于首帧，重新尝试注入桥接，避免误判为纯 Web 环境
      if (!(window as any).AnTunDesktop) initDesktopBridge()
      const ua = navigator.userAgent
      let platform: 'android' | 'windows' | 'tv' | 'web' = 'web'
      // 与 App.tsx 保持同一套判定：AnTunTV 标记由原生侧按 Leanback/UI_MODE 追加，最权威
      if (/AnTunTV/i.test(ua)) platform = 'tv'
      else if (/Android/i.test(ua)) platform = 'android'
      else if (/Windows/i.test(ua)) platform = 'windows'
      else if (/TV|SmartTV|HbbTV/i.test(ua)) platform = 'tv'
      // 桌面壳环境（Tauri）：平台固定为 windows，并暴露原生能力
      const desk = (window as any).AnTunDesktop
      // Android 的 WebView 桥接提供的是**同一套 AnTunDesktop 能力面**（isDesktop 是
      // "原生能力可用"的标志位），但平台必须保持 android/tv，否则响应式布局会走错分支
      if (desk?.isDesktop && !/Android|AnTunTV/i.test(ua)) platform = 'windows'
      if (platform === 'web' && tries < 6) {
        tries++
        timer = window.setTimeout(boot, 250)
        return
      }
      const s = useStore.getState()
      // Android 内核只接了 WireGuard / AWG 两条建链路径：历史设置里若存着
      // GOOL / MASQUE，界面已经不再列出它们，连接前必须收敛掉，否则每次连都报「不支持」
      if (/Android/i.test(ua) && !['wg', 'awg'].includes(s.settings.proto)) {
        s.log('WARN', `protocol ${s.settings.proto} 在 Android 版不可用，已切回 AWG`)
        s.setSetting('proto', 'awg')
      }
      // Android 只有 VpnService 一条接管路径，本身就是全量 TUN：把设置拉正，
      // 首页那个开关才不会显示成「关闭」而实际全量走隧道（也避免连接时报「需要管理员」）。
      if (/Android/i.test(ua) && s.settings.captureMode !== 'tun') {
        s.setSetting('captureMode', 'tun')
      }
      s.setPlatform(platform)
      ensureAdapter()
      startTrafficLoop()
      startConnsLoop()
      startAutoProbeLoop()
      // 托盘状态同步
      ;(window as any)._antunSyncTray = () => desk?.notifyStatus?.(useStore.getState().conn.connected)
    }

    boot()
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
    // 仅在挂载时检测一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const scan = useCallback(async () => {
    const s = useStore.getState()
    s.setScanning(true)
    s.log('INFO', tr('scanning', s.settings.lang))
    s.addHistory(tr('scanning', s.settings.lang))
    try {
      const adapter = ensureAdapter()
      let endpoints = await adapter.scan({ protocol: s.settings.proto })
      // 排序偏好：未探测的端点一律排在已测通的后面
      endpoints = rankEndpoints(endpoints, s.settings.endpointRank)
      // 国家过滤
      const allowed = s.allowedCountries
      const filtered = allowed.length ? endpoints.filter((e) => allowed.includes(e.country)) : endpoints
      const finalList = filtered.length ? filtered : endpoints
      s.setEndpoints(finalList)
      // 探测是否真的跑了：桥接层探测失败（已连接、无凭证、内核不可用）时
      // 只会返回一份「未探测」的列表，界面数字不变，用户会以为按钮坏了。
      // 这里把原因捞出来写日志 + 在手机上直接弹一条提示。
      const isMasque = s.settings.proto.startsWith('masque')
      const note = (adapter as any).lastScanNote as string | undefined
      const reachable = finalList.filter((e) => e.latency > 0).length
      if (note) {
        s.log('WARN', `endpoint probe skipped: ${note}`)
        s.addHistory(`scan: ${note}`, false)
        if (/Android/i.test(navigator.userAgent)) (window as any).AnTunDesktop?.toast?.(note)
      } else if (!isMasque) {
        s.log('INFO', `scan ok: ${finalList.length} endpoints, ${reachable} reachable`)
        s.addHistory(`scan ok: ${reachable}/${finalList.length} reachable`)
        if (!reachable && /Android/i.test(navigator.userAgent)) {
          const why = '扫描完成，但没有端点通过握手：本机网络可能拦了 WARP 的 UDP'
          s.log('WARN', why)
          ;(window as any).AnTunDesktop?.toast?.(why)
        }
      } else {
        s.log('INFO', `scan ok: ${finalList.length} endpoints (masque)`)
        s.addHistory(`scan ok: ${finalList.length} endpoints`)
      }
      return finalList
    } catch (e: any) {
      s.log('ERROR', `scan failed: ${e.message}`)
      s.addHistory(`scan failed: ${e.message}`, false)
      return []
    } finally {
      useStore.getState().setScanning(false)
    }
  }, [])

  const probeSubNodes = useCallback(async (): Promise<number> => probeSubNodesImpl(), [])

  const connect = useCallback(async (optsOverride?: Partial<ConnectOptions>) => {
    resetTraffic()
    await engineConnect(optsOverride)
  }, [])

  // 启动即连接：等适配器与平台状态就绪后再触发，避免首帧竞态
  useEffect(() => {
    const s = useStore.getState()
    if (!s.settings.autoConnect || s.conn.connected || s.conn.connecting) return
    const timer = window.setTimeout(() => { void connect() }, 800)
    return () => window.clearTimeout(timer)
  }, [connect])

  const disconnect = useCallback(async () => {
    await engineDisconnect()
    resetTraffic()
  }, [])

  // 桌面壳退出：断开连接、还原代理后再通知主进程退出
  useEffect(() => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.isDesktop) return
    const handler = async () => {
      if (useStore.getState().conn.connected) await disconnect()
      flushPersist()
      desk.quit?.()
    }
    desk.onQuitRequest?.(handler)
  }, [disconnect])

  const cancel = useCallback(async () => {
    await engineCancel()
  }, [])

  return { scan, probeSubNodes, connect, disconnect, cancel }
}
