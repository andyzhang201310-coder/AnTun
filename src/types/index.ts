// ============ AnTun 全局类型定义 ============

export type Lang = 'zh' | 'en'
export type Theme = 'light' | 'dark' | 'system'
export type Protocol = 'awg' | 'wg' | 'gool' | 'masque' | 'masque-h2' | 'masque-mm'
export type CaptureMode = 'proxy' | 'tun'
export type PageId = 'home' | 'modes' | 'nodes' | 'saved' | 'rules' | 'settings' | 'logs' | 'about'
export type ConnMode = 'warp' | 'subscription'

/** 订阅源 */
export interface Subscription {
  id: string
  name: string
  url: string
  updatedAt: number
}

/** 订阅解析出的代理节点（config 为 mihomo 出站块） */
export interface SubNode {
  id: string
  subId: string
  name: string
  nodeType: string
  server: string
  port: number
  config: string
}

/**
 * 收藏节点：完整保存分享链接（config），因此订阅刷新、订阅被删都还能用。
 * id 是收藏项自己的，与订阅节点 id 解耦，避免订阅重拉后收藏失效。
 */
export interface SavedNode {
  id: string
  name: string
  nodeType: string
  server: string
  port: number
  /** 分享链接，真正建链靠它 */
  config: string
  /** 来源，例如订阅名或「手动添加」 */
  source: string
  note?: string
  savedAt: number
  /** 最近一次测试结果，仅作展示缓存（不参与建链） */
  delay?: number
  speed?: number
  testedAt?: number
}

/** 节点测速结果 */
export interface NodeStat {
  id: string
  /** 毫秒；-1 表示未测或失败 */
  delay: number
  /** bytes/s */
  speed: number
  /** 本次实际下载字节数 */
  bytes: number
  error: string
  /** 速度阶段确实跑过（Android 用它区分「还没测」和「测了但为 0」） */
  spTried?: boolean
}

/** 扫描到的 WARP 端点 */
export interface Endpoint {
  id: string
  host: string
  port: number
  country: string
  colo: string
  city: string
  latency: number      // ms
  loss: number         // 丢包率 0-1
  protocol: Protocol
  starred?: boolean
}

/** 连接状态快照 */
export interface ConnState {
  connected: boolean
  connecting: boolean
  protocol: Protocol
  endpoint: Endpoint | null
  exitIp: string
  country: string
  colo: string
  city: string
  latency: number
  up: number           // bytes
  down: number         // bytes
  upRate: number       // bytes per second
  downRate: number     // bytes per second
  startedAt: number | null
  session: string      // 例如 "AWG" / "AWG-Psiphon"
  /** 出口网络归属（ASN + 运营商）：出口 IP 会轮换的节点，这是唯一稳定的对照项 */
  isp?: string
  /** 同一目标连问两次 IP 不同 → 出口由服务端池化分配，每次连接可能不同 */
  rotating?: boolean
  /** 不同目标看到的出口不同 → 节点按目标分流（CF 前置站点走 proxyIP 等） */
  split?: boolean
  /** 本次采样到的出口 IP（去重），rotating 时给用户看采样证据 */
  exitSamples?: string[]
}

/** 用户设置（对应原版 settings.json，全部功能项） */
export interface Settings {
  theme: Theme
  lang: Lang
  connMode: ConnMode
  subscriptionUrl: string
  frontNodeId: string
  proto: Protocol
  rescan: boolean
  psiphon: boolean
  psiphonRegion: string
  autoRepair: boolean
  captureMode: CaptureMode
  mixedPort: number
  apiPort: number
  allowLan: boolean
  ipFamily: 'v4' | 'v6' | 'dual'
  mtu: number
  endpointRank: 'ping' | 'loss' | 'colo'
  dnsMode: 'preset' | 'custom' | 'off'
  dnsCustom: string
  /** 内网 DNS（如 192.168.1.1）：填了则内网域名后缀改由它解析，公网 DoH 对 nas.lan 只会回 NXDOMAIN */
  lanDns: string
  /** 内网域名后缀（逗号分隔，留空用内置默认集合） */
  lanDnsSuffix: string
  /** DNS 防泄漏：fake-ip + DoH 经隧道解析，避免系统 DNS 明文外泄 */
  dnsLeak: boolean
  /** 订阅模式出口：warp = 节点前置、WARP 出口；node = 节点直接出站 */
  subExit: 'warp' | 'node'
  /** 节点出口时是否让 WARP 承载节点流量（前置隧道） */
  subViaWarp: boolean
  /** 订阅节点列表排序（切页后保留，避免每次回来都被重置成默认顺序） */
  subSort: 'default' | 'delay' | 'speed'
  /** 收藏节点列表排序：默认按收藏时间倒序，也可按延迟升/降序 */
  savedSort: 'default' | 'delay-asc' | 'delay-desc'
  /** 节点页的协议过滤（同上：页面是条件渲染的，组件内 state 会被重置） */
  nodeProtoFilter: Protocol | 'all'
  /** 日志页当前分栏 */
  logsTab: 'runtime' | 'history' | 'diag'
  proxyMode: 'custom' | 'bypass-mainland' | 'global'
  domainDirect: string
  domainProxy: string
  /** 广告拦截：内置广告/追踪域名一律 REJECT（改完需重连才写进核心配置） */
  adBlock: boolean
  autoConnect: boolean
  /** 自动测速选优：每隔 autoProbeMin 分钟测一轮订阅节点，自动切到延迟最低的节点 */
  autoProbe: boolean
  /** 自动测速间隔（分钟），默认 5 */
  autoProbeMin: number
  /** 自动切换节点后等待连通的时间（秒），超时即换下一个优选节点，默认 30 */
  autoSwitchWaitSec: number
  autoStart: boolean
  rememberPage: boolean
  timeoutSec: number
  controlCode: string
}

/** 规则（分流） */
export interface Rule {
  id: string
  type: 'DOMAIN-SUFFIX' | 'DOMAIN-KEYWORD' | 'IP-CIDR' | 'PROCESS-NAME' | 'GEOSITE' | 'MATCH'
  value: string
  policy: 'DIRECT' | 'WARP' | 'REJECT'
  enabled: boolean
  builtin?: boolean
}

/** 日志条目 */
export interface LogEntry {
  id: string
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG'
  time: number
  message: string
}

/** 连接历史步骤 */
export interface HistoryStep {
  id: string
  time: number
  text: string
  ok: boolean
}

/** 延迟采样点（实时图表） */
export interface LatencyPoint {
  t: number
  ms: number
}

/**
 * 一条经过隧道的连接（核心 /connections 的投影）。
 * 首页「连接设备」据此显示当前有哪些应用在走 VPN。
 */
export interface ConnEntry {
  id: string
  /** 目标域名，无域名时为对端 IP */
  host: string
  port: string
  /** tcp / udp */
  network: string
  /** 进程名，例如 chrome.exe */
  process: string
  /** 命中的分流规则 */
  rule: string
  /** 实际出口（WARP / 节点名） */
  chain: string
  upload: number
  download: number
  /** 连接建立时间（核心返回的原始字符串） */
  start: string
  sourceIp: string
}

export interface ConnSnapshot {
  connections: ConnEntry[]
  uploadTotal: number
  downloadTotal: number
}

/** 引擎适配器接口 —— 所有端（Web/Android/Windows/TV）统一实现 */
export interface EngineAdapter {
  readonly id: string
  readonly name: string
  scan(opts?: { protocol?: Protocol }): Promise<Endpoint[]>
  connect(opts: ConnectOptions): Promise<ConnState>
  /** 取消正在进行的连接：立刻收掉 Psiphon 与核心，让 connect 尽快返回 */
  cancel?(): Promise<void>
  disconnect(): Promise<void>
  status(): Promise<ConnState>
  probe(onPoint: (p: LatencyPoint) => void): void
  stopProbe(): void
  /** 立刻跑一次健康检查：App 回到前台时用它补齐后台期间被暂停的定时器 */
  checkNow?(): void
  traffic?(): Promise<{ up: number; down: number; upRate?: number; downRate?: number }>
  /** 当前经过隧道的连接（首页「连接设备」面板） */
  connections?(): Promise<ConnSnapshot>
}

export interface ConnectOptions {
  protocol: Protocol
  endpoint?: Endpoint | null
  frontConfig?: string
  /** 订阅前置节点的协议类型（vless / vmess / trojan …），仅用于会话标签 */
  frontType?: string
  captureMode: CaptureMode
  psiphon: boolean
  settings: Settings
  /** 规则页的用户自定义规则（含内置），渲染配置时只取非内置且启用的那些 */
  rules?: Rule[]
}

/** 平台信息 */
export type Platform = 'android' | 'windows' | 'tv' | 'web'
