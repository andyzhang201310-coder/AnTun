import type { EngineAdapter, ConnectOptions, ConnState, Endpoint, LatencyPoint, Protocol, Platform, ConnSnapshot } from '../types'
import { newId } from '../store'
import type { CoreResult, WarpCredential } from '../desktop'
import { buildUserRules } from './userRules'

/**
 * Cloudflare WARP 真实端点池：从 engage.cloudflareclient.com 解析出的官方 anycast 地址段。
 * 这些都是 anycast，具体落到哪个 PoP 由运营商到该地址的路由决定，
 * 因此不能像普通节点那样标注"US/SG/JP"国家，只能用实测延迟排序。
 */
const WARP_ENDPOINT_HOSTS = [
  '162.159.192.1', '162.159.192.7',
  '162.159.193.1', '162.159.193.7',
  '162.159.195.1', '162.159.195.7',
  '188.114.96.1', '188.114.96.7',
  '188.114.97.1', '188.114.98.1',
  '188.114.99.1', '188.114.99.7',
]
/** MASQUE 端点与 SNI 由 Cloudflare 固定下发，不参与择优 */
const MASQUE_ENDPOINT = { host: '162.159.198.1', port: 500 }
const WARP_PORT = 2408

function makeEndpoints(protocol: Protocol, probes?: Map<string, number>): Endpoint[] {
  if (protocol.startsWith('masque')) {
    const { host, port } = MASQUE_ENDPOINT
    return [{
      id: `${protocol}:${host}:${port}`,
      host, port,
      country: '', colo: '', city: '',
      latency: 0, loss: 0, protocol,
    }]
  }
  const list = WARP_ENDPOINT_HOSTS.map((host) => {
    const rtt = probes?.get(host)
    const latency = rtt !== undefined && rtt > 0 ? rtt : 0
    return {
      id: `${protocol}:${host}:${WARP_PORT}`,
      host,
      port: WARP_PORT,
      country: '',
      colo: '',
      city: '',
      latency,
      // 未探测 = 0（未知）；探测过但握手失败 = 1（不可用）
      loss: rtt === undefined ? 0 : rtt > 0 ? 0 : 1,
      protocol,
    }
  })
  // 已测通的按实测延迟升序，未测/失败的排后面（不丢弃，用户仍可手动锁）
  return list.sort((a, b) => (a.latency || Number.MAX_SAFE_INTEGER) - (b.latency || Number.MAX_SAFE_INTEGER))
}

/**
 * 内置端点表（未测速，latency 全为 0）。
 *
 * 「扫描」是手动动作，store 里的 `endpoints` 初值是空数组；不扫描就连接时，
 * 自动择优拿不到任何候选，只能退化成「用凭证自带端点试一次」。而凭证端点落在
 * `162.159.192.x` 这族，一旦该族在当前网络不可达（2026-12-11 实测三个全超时），
 * 连接就必失败，表现为「外网连通性检查失败（HTTP 000）」。
 * 所以连接前没有候选时，用它兜底把候选池补出来。
 */
export function defaultEndpoints(protocol: Protocol): Endpoint[] {
  return makeEndpoints(protocol)
}

/**
 * Web 适配器：纯浏览器环境仅用于 UI 演示。
 * 明确不产生"已连接"的假状态——connect 会抛错，提示需要桌面端/桥接。
 */
export class WebAdapter implements EngineAdapter {
  readonly id = 'web'
  readonly name = 'Web Preview'
  private probeTimer: ReturnType<typeof setInterval> | null = null

  async scan(opts?: { protocol?: Protocol }): Promise<Endpoint[]> {
    await new Promise((r) => setTimeout(r, 400))
    return makeEndpoints(opts?.protocol || 'awg')
  }

  async connect(_opts: ConnectOptions): Promise<ConnState> {
    throw new Error('浏览器环境无法建立真实隧道，请下载 AnTun 桌面版')
  }

  async disconnect(): Promise<void> {
    this.stopProbe()
  }

  async status(): Promise<ConnState> {
    throw new Error('not implemented in web adapter')
  }

  probe(onPoint: (p: LatencyPoint) => void): void {
    this.stopProbe()
    this.probeTimer = setInterval(() => {
      // 纯预览环境不伪造延迟数据
      void onPoint
    }, 2000)
  }

  stopProbe(): void {
    if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null }
  }
}

/**
 * 桌面适配器：真实链路。
 * 连接成功与否完全由 Rust 侧的真实出口探测结果决定。
 */
export class DesktopAdapter implements EngineAdapter {
  readonly id = 'desktop'
  readonly name = 'AnTun Core'
  private probeTimer: ReturnType<typeof setInterval> | null = null
  private probeOnPoint: ((p: LatencyPoint) => void) | null = null
  private port: number
  private apiPort: number
  private connected = false
  private fails = 0
  private probing = false
  /**
   * 上一次 scan 里端点探测失败/跳过的原因（空 = 探测正常或无需探测）。
   * 探测失败时仍然返回一份「未探测」的端点列表（不至于让列表空掉），
   * 但调用方需要知道「这次其实没测」——否则用户看到按钮转了一圈、数字没变，
   * 会以为是按钮坏了。
   */
  lastScanNote = ''

  constructor(port: number, apiPort: number) {
    this.port = port
    this.apiPort = apiPort
  }

  private get desk() {
    const d = (window as any).AnTunDesktop
    if (!d?.isDesktop) throw new Error('桌面桥接不可用')
    return d
  }

  async scan(opts?: { protocol?: Protocol }): Promise<Endpoint[]> {
    const protocol = opts?.protocol || 'awg'
    const base = makeEndpoints(protocol)
    this.lastScanNote = ''
    // MASQUE 端点固定，没有可择优的候选
    if (protocol.startsWith('masque')) return base

    let cred: WarpCredential | null = null
    try {
      cred = await this.desk.loadCredential() as WarpCredential | null
    } catch (e: any) {
      this.lastScanNote = `读取 WARP 凭证失败：${e?.message || e}`
      return base
    }
    if (!cred?.privateKey || !cred?.peerPublicKey) {
      this.lastScanNote = '尚未配置 WARP 凭证'
      return base
    }

    // 桥接层用真实凭证逐端点握手测速：不可达的端点会返回 rtt=-1
    try {
      const probes = await this.desk.probeEndpoints(cred, base.map((e) => e.host), WARP_PORT, 0)
      const map = new Map<string, number>()
      for (const p of probes) map.set(p.host, p.ok ? p.rtt : -1)
      if (!map.size) {
        this.lastScanNote = '端点探测没有返回任何结果'
        return base
      }
      return makeEndpoints(protocol, map)
    } catch (e: any) {
      // 已连接时安卓端会明确拒绝（不能为了探测把在用隧道顶掉），
      // 把这个原因带出去给用户看，而不是静默返回一份没测过的列表。
      this.lastScanNote = e?.message || String(e)
      return base
    }
  }

  async connect(opts: ConnectOptions): Promise<ConnState> {
    const cred = await this.desk.loadCredential() as WarpCredential | null
    if (!cred) {
      throw new Error('尚未配置 WARP 凭证：请先导入 WARP 账户（设置页），否则无法建立真实连接')
    }

    // 选定端点只对 WireGuard 系生效（MASQUE 的 server/SNI 固定）
    const picked = opts.endpoint && !opts.protocol.startsWith('masque')
      ? { host: opts.endpoint.host, port: opts.endpoint.port }
      : null

    const result = await this.desk.coreConnect(
      cred,
      opts.protocol,
      opts.settings.mixedPort,
      opts.settings.apiPort,
      opts.settings.mtu,
      opts.settings.timeoutSec,
      opts.settings.allowLan,
      opts.frontConfig,
      {
        dnsMode: opts.settings.dnsMode,
        dnsCustom: opts.settings.dnsCustom,
        lanDns: opts.settings.lanDns ?? '',
        lanDnsSuffix: opts.settings.lanDnsSuffix ?? '',
        dnsGuard: opts.settings.dnsLeak,
        ipFamily: opts.settings.ipFamily,
        subExit: opts.settings.subExit ?? 'warp',
        subViaWarp: opts.settings.subViaWarp ?? false,
        psiphon: opts.psiphon ?? false,
        psiphonRegion: opts.settings.psiphonRegion ?? '',
        captureMode: opts.settings.captureMode,
        adBlock: opts.settings.adBlock,
        proxyMode: opts.settings.proxyMode,
        rules: buildUserRules(opts.settings, opts.rules ?? []),
      },
      picked,
    ) as CoreResult

    if (!result.ok) {
      throw new Error(result.error || '连接失败')
    }

    // 当前凭证建立不了隧道、已自动回退内置共享凭证：如实告知用户
    if (result.fallback) {
      window.dispatchEvent(new CustomEvent('antun-credential', {
        detail: { kind: 'fallback', ok: true, source: result.credentialSource || 'builtin', error: result.fallbackReason || '' },
      }))
    }

    // 用核心回报的端点校正展示：配置里写的是哪个，界面就显示哪个
    const used: Endpoint | null = result.endpointHost
      ? {
        id: `warp:${result.endpointHost}:${result.endpointPort || WARP_PORT}`,
        host: result.endpointHost,
        port: result.endpointPort || WARP_PORT,
        country: '', colo: '', city: '',
        latency: result.latency,
        loss: 0,
        protocol: opts.protocol,
      }
      : opts.endpoint ?? null

    this.connected = true
    return {
      connected: true,
      connecting: false,
      protocol: opts.protocol,
      endpoint: used,
      exitIp: result.exitIp,
      country: result.country,
      // 机房代码来自 Cloudflare 边缘；订阅节点（frontConfig）在「出口复核」判定出
      // 分叉后会把它清空（边缘 LAX 配香港落地会自相矛盾），这里不能再兜底成 WARP
      colo: result.colo || (opts.frontConfig ? '' : 'WARP'),
      city: result.city,
      isp: result.isp || '',
      rotating: !!result.rotating,
      split: !!result.split,
      exitSamples: result.samples || [],
      latency: result.latency,
      up: 0,
      down: 0,
      upRate: 0,
      downRate: 0,
      // 用后端回报的连接时刻而不是本地 Date.now()：出口详情会晚一步到，
      // 两边用同一个时间戳才能确认「这条信息属于这一次连接」。
      startedAt: result.connectedAtMs || Date.now(),
      session: (() => {
        // Psiphon 作为最终出口时，WARP / 节点都不参与，标签必须如实反映
        if (opts.psiphon) return 'Psiphon · 出口'
        if (!opts.frontConfig) return `${opts.protocol.toUpperCase()} · WARP`
        const type = (opts.frontType || 'NODE').toUpperCase()
        // 节点直接出口时 WARP 不参与（除非开启经 WARP 承载），会话标签不能写协议名
        if (opts.settings.subExit === 'node') {
          return opts.settings.subViaWarp ? `${type} · 经 WARP 承载` : `${type} · 节点出口`
        }
        return `${opts.protocol.toUpperCase()} · 订阅前置`
      })(),
    }
  }

  async cancel(): Promise<void> {
    // 让 Rust 侧立刻掐掉 Psiphon 与核心：否则那一轮出口探测还要跑到超时，
    // 用户点了取消却要再等十几秒。cancel 之后 connect 的 Promise 会尽快 reject。
    await this.desk.coreCancelConnect()
  }

  async disconnect(): Promise<void> {
    this.stopProbe()
    this.connected = false
    await this.desk.coreStop()
  }

  async status(): Promise<ConnState> {
    const r = await this.desk.probeStatus(this.port) as CoreResult
    if (!r.ok) throw new Error(r.error)
    return {
      connected: true,
      connecting: false,
      protocol: 'awg',
      endpoint: null,
      exitIp: r.exitIp,
      country: r.country,
      colo: r.colo,
      city: r.city,
      isp: r.isp || '',
      rotating: !!r.rotating,
      split: !!r.split,
      exitSamples: r.samples || [],
      latency: r.latency,
      up: 0, down: 0, upRate: 0, downRate: 0, startedAt: null, session: 'WARP',
    }
  }

  /**
   * 定时健康检查：每 4 秒一次轻量 204 探测。
   *
   * 以前是 6 秒一次、连续 3 次才判失效 —— 最坏要 18 秒用户才知道断线。
   * 现在探测失败当场补一次复探（0.8 秒后）：抖动通常复探就通了，
   * 真的断了则两次紧邻探测都失败，连续 2 轮（约 9 秒）出结论。
   * 常态请求量只从「6 秒 1 次」变成「4 秒 1 次」，没有成倍放大。
   */
  probe(onPoint: (p: LatencyPoint) => void): void {
    this.stopProbe()
    this.probeOnPoint = onPoint
    this.probeTimer = setInterval(() => { void this.tick() }, 4000)
  }

  /**
   * 立刻跑一轮健康检查。
   *
   * 安卓壳在 onPause 里 pauseTimers，回到前台之前定时器完全不跑；
   * resumeTimers 之后还要再等 6 秒才有第一次探测，这段时间界面显示的是
   * 后台期间的旧状态。回到前台时主动补一次，用户看到的才是真实状态。
   */
  checkNow(): void {
    void this.tick()
  }

  private async tick(): Promise<void> {
    const onPoint = this.probeOnPoint
    if (!onPoint || !this.connected || this.probing) return
    this.probing = true
    try {
      const r = await this.desk.probeStatus(this.port, true) as CoreResult
      // 隧道是否还在系统里，与「能不能上网」是两件事：
      // 隧道被撤销后流量直连照样出得去，probeStatus 仍是 ok=true，
      // 但状态栏的 VPN 钥匙图标已经没了 —— 只看 ok 会让界面一直假装已连接。
      if (r.tunActive === false) {
        this.fails = 0
        console.info(`[antun] probe: tunActive=false ok=${r.ok} err=${r.error || ''}`)
        window.dispatchEvent(new CustomEvent('antun-tunnel-lost', {
          detail: 'VPN 隧道已被系统关闭（状态栏 VPN 图标消失）',
        }))
      } else if (r.ok) {
        this.fails = 0
        onPoint({ t: Date.now(), ms: r.latency })
      } else if (r.fatal) {
        // 核心进程已退出：没有重试价值，立即通知上层
        this.fails = 0
        console.info(`[antun] probe fatal: ${r.error}`)
        window.dispatchEvent(new CustomEvent('antun-tunnel-lost', { detail: r.error }))
      } else {
        // 单次抖动（限速 / 丢包 / 系统休眠唤醒）不当作断线。
        // 失败当下立刻复探一次，而不是赔上整个 4 秒周期：复探通说明只是抖动，直接清零；
        // 复探也失败才计入，连续 2 轮都出不去即判定失效（最坏约 9 秒，原方案 18 秒）。
        console.info(`[antun] probe fail, recheck in 800ms: ${r.error || 'no exit'}`)
        await new Promise((ok) => setTimeout(ok, 800))
        let again: CoreResult | null = null
        try {
          again = await this.desk.probeStatus(this.port, true) as CoreResult
        } catch { /* 复探本身异常按失败处理，交给下面的计数器 */ }
        if (again && again.tunActive === false) {
          this.fails = 0
          window.dispatchEvent(new CustomEvent('antun-tunnel-lost', {
            detail: 'VPN 隧道已被系统关闭（状态栏 VPN 图标消失）',
          }))
          return
        }
        if (again?.ok) {
          this.fails = 0
          console.info('[antun] probe recovered on recheck（瞬时抖动，不判定断线）')
          onPoint({ t: Date.now(), ms: again.latency })
          return
        }
        this.fails += 1
        console.info(`[antun] probe fail ${this.fails}/2: ${again?.error || r.error || 'no exit'}`)
        if (this.fails >= 2) {
          this.fails = 0
          window.dispatchEvent(new CustomEvent('antun-tunnel-lost', { detail: again?.error || r.error }))
        }
      }
    } catch { /* 探测异常时保留状态，下轮再试 */ }
    finally { this.probing = false }
  }

  async traffic(): Promise<{ up: number; down: number; upRate: number; downRate: number }> {
    const r = await this.desk.coreTraffic(this.apiPort)
    return {
      up: Number(r.upTotal) || 0,
      down: Number(r.downTotal) || 0,
      upRate: Number(r.up) || 0,
      downRate: Number(r.down) || 0,
    }
  }

  /** 当前经过隧道的连接：首页「连接设备」用 */
  async connections(): Promise<ConnSnapshot> {
    const r = await this.desk.coreConnections(this.apiPort) as ConnSnapshot
    return {
      connections: Array.isArray(r?.connections) ? r.connections : [],
      uploadTotal: Number(r?.uploadTotal) || 0,
      downloadTotal: Number(r?.downloadTotal) || 0,
    }
  }

  stopProbe(): void {
    if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null }
    this.probeOnPoint = null
    this.fails = 0
    this.probing = false
  }
}

/**
 * Android 适配器骨架：真机 WebView 通过 JS Bridge 调用 VpnService。
 */
export class AndroidAdapter implements EngineAdapter {
  readonly id = 'android'
  readonly name = 'Android VpnService'
  private bridge: any
  private probeTimer: ReturnType<typeof setInterval> | null = null
  constructor() {
    this.bridge = (window as any).AnTunBridge
  }
  get available() { return !!this.bridge }
  async scan(opts?: { protocol?: Protocol }): Promise<Endpoint[]> {
    if (!this.bridge) return new WebAdapter().scan(opts)
    return this.bridge.scan(JSON.stringify(opts || {})).then((s: string) => JSON.parse(s))
  }
  async connect(opts: ConnectOptions): Promise<ConnState> {
    if (!this.bridge) throw new Error('Android VpnService 桥接不可用')
    const s = await this.bridge.connect(JSON.stringify(opts))
    const state = typeof s === 'string' ? JSON.parse(s) : s
    return { ...state, upRate: state.upRate ?? 0, downRate: state.downRate ?? 0 }
  }
  async disconnect() { this.stopProbe(); if (this.bridge) await this.bridge.disconnect() }
  async status(): Promise<ConnState> {
    if (!this.bridge) throw new Error('no bridge')
    const s = await this.bridge.status()
    const state = typeof s === 'string' ? JSON.parse(s) : s
    return { ...state, upRate: state.upRate ?? 0, downRate: state.downRate ?? 0 }
  }
  probe(onPoint: (p: LatencyPoint) => void) {
    this.stopProbe()
    this.probeTimer = setInterval(async () => {
      try {
        const s = await this.status()
        onPoint({ t: Date.now(), ms: s.latency })
      } catch { /* ignore */ }
    }, 5000)
  }
  stopProbe() { if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null } }
}

export function createAdapter(platform: Platform, apiPort: number, mixedPort = 7890): EngineAdapter {
  const desk = (window as any).AnTunDesktop
  // 原生桥接（Tauri 桌面壳 / Android WebView）都实现了同一套 AnTunDesktop 接口，
  // 优先走它：DesktopAdapter 里已经包含真实的出口校验、4 秒健康检查与失败即复探，
  // 比 AndroidAdapter 骨架完整。没有桥接的浏览器环境才退回后面的分支。
  if (desk?.isDesktop) return new DesktopAdapter(mixedPort, apiPort)
  if (platform === 'android') return new AndroidAdapter()
  if (platform === 'windows' || platform === 'tv') {
    return new CoreRestAdapter(platform, apiPort, mixedPort)
  }
  return new WebAdapter()
}

/**
 * 非 Tauri 的桌面/TV 环境：通过本地核心 REST API 对接（核心需单独部署）。
 * 不再伪造连接状态，探测失败即抛错。
 */
export class CoreRestAdapter implements EngineAdapter {
  readonly id: string
  readonly name: string
  private apiPort: number
  private mixedPort: number
  private probeTimer: ReturnType<typeof setInterval> | null = null
  constructor(platform: Platform, apiPort: number, mixedPort: number) {
    this.id = platform
    this.name = platform === 'windows' ? 'Windows Core' : 'TV Core'
    this.apiPort = apiPort
    this.mixedPort = mixedPort
  }
  private async api(path: string): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.apiPort}${path}`)
    if (!res.ok) throw new Error(`核心 API ${res.status}`)
    return res.json()
  }
  async scan(opts?: { protocol?: Protocol }): Promise<Endpoint[]> {
    return makeEndpoints(opts?.protocol || 'awg')
  }
  async connect(_opts: ConnectOptions): Promise<ConnState> {
    // 核心需已由外部启动；这里只做真实出口探测
    const res = await fetch('https://ip-api.com/json/?fields=status,country,countryCode,city,query', {
      headers: { 'X-AnTun-Proxy': `http://127.0.0.1:${this.mixedPort}` },
    }).catch(() => null)
    if (!res) throw new Error('本地核心不可达，请先启动核心服务')
    const data = await res.json()
    if (data.status !== 'success') throw new Error('出口探测失败')
    return {
      connected: true, connecting: false, protocol: 'awg', endpoint: null,
      // 统一存 2 字母代码：界面据此显示「中国台湾 / 中国香港 / 中国澳门」，
      // 直接存英文国名（Taiwan / Hong Kong）会在同一块地区出现两种写法。
      exitIp: data.query, country: data.countryCode || data.country, colo: 'WARP', city: data.city,
      latency: 0, up: 0, down: 0, upRate: 0, downRate: 0, startedAt: Date.now(), session: 'WARP',
    }
  }
  async disconnect() { this.stopProbe(); try { await this.api('/configs') } catch { /* noop */ } }
  async status(): Promise<ConnState> { return this.api('/status') }
  async traffic(): Promise<{ up: number; down: number; upRate: number; downRate: number }> {
    const d = await this.api('/traffic')
    return {
      up: Number(d.upTotal ?? d.up) || 0,
      down: Number(d.downTotal ?? d.down) || 0,
      upRate: Number(d.up) || 0,
      downRate: Number(d.down) || 0,
    }
  }
  probe(onPoint: (p: LatencyPoint) => void) {
    this.stopProbe()
    this.probeTimer = setInterval(async () => {
      try {
        const d = await this.api('/proxies/WARP')
        const ms = d?.history?.[0]?.delay || 0
        if (ms) onPoint({ t: Date.now(), ms })
      } catch { /* ignore */ }
    }, 5000)
  }
  stopProbe() { if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null } }
}

export { newId }
