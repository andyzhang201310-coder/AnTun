/**
 * AnTun 桌面环境桥接
 *
 * Tauri 环境下注入统一的 window.AnTunDesktop 桌面接口，
 * 让 useEngine / 设置页等现有代码无需区分运行环境。
 * Web 环境下本模块不注入任何对象，行为与纯前端版完全一致。
 */
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { SubNode, ConnSnapshot } from './types'
import type { ScrubStatus } from './lib/storageScrub'

export interface WarpCredential {
  privateKey: string
  peerPublicKey: string
  addressV4: string
  addressV6: string
  endpointHost: string
  endpointPort: number
  /** 嵌套协议所需的内层 WARP 凭证（GOOL） */
  innerPrivateKey?: string
  innerEndpointHost?: string
  innerEndpointPort?: number
  /** MASQUE 协议的 ECDSA 密钥（base64，MASQUE H3/H2/in-MASQUE） */
  masquePrivateKey?: string
  masquePublicKey?: string
  /** 凭证来源：user / auto / 空（内置共享） */
  source?: string
}

export interface AppInfo {
  version: string
  exePath: string
  resourceDir: string
  dataDir: string
}

export interface CoreResult {
  ok: boolean
  exitIp: string
  country: string
  city: string
  colo: string
  latency: number
  error: string
  /** 致命错误（核心进程已退出），前端应立即断开而不是继续重试 */
  fatal?: boolean
  /**
   * 系统层面 VPN 隧道是否还在（仅安卓返回）。
   * 出口探测走的是默认网络：隧道一旦被系统撤销，流量直连照样能出去，
   * 只看 ok 会把「隧道没了但网还能上」误判成健康，必须靠这个字段区分。
   */
  tunActive?: boolean
  /** 本次连接实际使用的凭证来源：user / auto / builtin */
  credentialSource?: string
  /** 是否发生了"凭证失败 → 回退内置凭证"的降级 */
  fallback?: boolean
  /** 降级前那次失败的原因 */
  fallbackReason?: string
  /** 本次连接实际写入配置的出口端点 */
  endpointHost?: string
  endpointPort?: number
  /** 出口网络归属（ASN + 运营商），如 "AS13335 Cloudflare, Inc." */
  isp?: string
  /** 同一目标连问两次 IP 不同 → 出口池在轮换 */
  rotating?: boolean
  /** 不同目标看到的出口不同 → 节点按目标分流 */
  split?: boolean
  /** 本次采样到的出口 IP（去重，最多 3 个） */
  samples?: string[]
  /**
   * 连接成功时刻（毫秒，Rust 侧时间）。
   * 出口详情是后台补上来的，靠它把结果和具体某一次连接对上：
   * 断开重连后旧隧道的采样不会贴到新连接上。
   */
  connectedAtMs?: number
}

/** 单个 WARP 端点的真实探测结果 */
export interface EndpointProbe {
  host: string
  port: number
  /** 端到端毫秒；-1 表示不可用 */
  rtt: number
  ok: boolean
  error: string
}

/** 当前凭证身份（设置页展示"独享 / 共享"） */
export interface CredentialInfo {
  source: 'user' | 'auto' | 'builtin' | string
  unique: boolean
  addressV4: string
  addressV6: string
  endpoint: string
  /** 凭证文件是否已加密落盘（桌面 DPAPI / 安卓 Keystore） */
  encrypted?: boolean
  /** 自动注册失败的原始原因（Android 版会带；空串表示没有错误） */
  error?: string
}

export interface CoreComponentStatus {
  installed: boolean
  version: string
  updatedAt: number | null
  source: 'bundled' | 'updated'
  size: number
}

export interface CoreUpdateStatus {
  mihomo: CoreComponentStatus
  psiphon: CoreComponentStatus
}

export interface NodeStat {
  id: string
  /** 毫秒；-1 表示未测或失败 */
  delay: number
  /** bytes/s */
  speed: number
  bytes: number
  error: string
  /** 速度阶段确实跑过（Android 用它区分「还没测」和「测了但为 0」） */
  spTried?: boolean
}

export interface NodeTestStart {
  tested: number
  skipped: string[]
  /** 速度阶段是否可用；Android 复用同一内核，起不来时只有延迟 */
  speed?: boolean
}

export interface CoreUpdateResult {
  ok: boolean
  component: string
  version: string
  message: string
  needsRestart: boolean
}

/** 应用整包自更新：GitHub Release 上的 update.json 清单 */
export interface AppUpdateInfo {
  currentVersion: string
  latestVersion: string
  notes: string
  available: boolean
  /** 安装包字节数，0 表示清单未提供 */
  size: number
  publishedAt: number
  assetName: string
}

export interface AppUpdateProgress {
  /** preparing 是原生在安装包下载校验完成后拆隧道、还原系统代理的阶段 */
  phase: 'preparing' | 'downloading' | 'installing'
  downloaded: number
  total: number
  message: string
}

export interface RegionOption {
  code: string
  nameZh: string
  nameEn: string
  live: boolean
}

/** 连接时的网络策略（DNS / 出口 / 地址族） */
export interface NetOptions {
  dnsMode: 'preset' | 'custom' | 'off'
  dnsCustom: string
  /** 内网 DNS（如 192.168.1.1）：填了则内网域名后缀改由它解析 */
  lanDns?: string
  /** 内网域名后缀（逗号分隔，空用内置默认集合） */
  lanDnsSuffix?: string
  dnsGuard: boolean
  ipFamily: 'v4' | 'v6' | 'dual'
  subExit: 'warp' | 'node'
  subViaWarp: boolean
  /** Psiphon 作为最终出口（替代 WARP，基础协议不参与） */
  psiphon?: boolean
  /** Psiphon 出口地区，空为自动 */
  psiphonRegion?: string
  /** 捕获模式：tun 会在核心配置里加 TUN 虚拟网卡（整机全局，需管理员权限） */
  captureMode?: 'proxy' | 'tun'
  /** 广告拦截：内置广告/追踪域名直接 REJECT */
  adBlock?: boolean
  /** 代理模式：custom 全部走代理 / bypass-mainland 国内域名直连 / global */
  proxyMode?: 'custom' | 'bypass-mainland' | 'global'
  /**
   * 用户自定义规则（仅 proxyMode=custom 时有内容）。
   * 由 `engine/userRules.ts::buildUserRules` 生成，原生侧会再按白名单校验一遍，
   * 拼在广告拦截与 MATCH 之前。
   */
  rules?: { type: string; value: string; policy: string }[]
}

/** 局域网共享状态（二维码内容就是这个 url） */
export interface ReceivedInfo {
  bytes: number
  /** 收到时间（Unix 秒） */
  at: number
  peer: string
}

export interface ShareInfo {
  url: string
  token: string
  port: number
  ips: string[]
  /** 过期时间（Unix 秒） */
  expiresAt: number
  bytes: number
  /** send：供对方拉取；recv：等对方推送 */
  mode: 'send' | 'recv'
  /** 被访问次数（下载页 + JSON 都算） */
  hits: number
  /** 服务是否仍在监听（收到推送后会自动停止） */
  listening: boolean
  /** 已收到的推送摘要；正文用 syncListenTake 取 */
  received: ReceivedInfo | null
}

export interface ExportInfo {
  path: string
  size: number
}

export interface BackupFileInfo {
  name: string
  path: string
  size: number
  /** 修改时间（Unix 秒） */
  modified: number
}

export interface DiagItem {
  name: string
  ok: boolean
  status: number
  detail: string
}

export interface DiagReport {
  ok: boolean
  kind: 'dns' | 'ai' | string
  summary: string
  exitIp: string
  exitCountry: string
  resolverIp: string
  resolverGeo: string
  leak: boolean
  items: DiagItem[]
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown
    AnTunDesktop?: {
      isDesktop: boolean
      isTauri: boolean
      platform: string
      setAutoStart: (enabled: boolean) => Promise<boolean>
      getAutoStart: () => Promise<boolean>
      appInfo: () => Promise<AppInfo>
      /** 抓取订阅。proxy 传本地混合端口：机场域名直连常被阻断，需要借隧道拉取 */
      subscriptionFetch: (url: string, proxy?: string) => Promise<SubNode[]>
      subscriptionParse: (content: string) => Promise<SubNode[]>
      notifyStatus: (connected: boolean) => Promise<void>
      adBlockInfo: () => Promise<{ count: number; samples: string[] }>
      /** 国内直连清单的条数（规则页展示用，与广告清单同一套口径） */
      cnDirectInfo: () => Promise<{ count: number; ipCount: number; proxyCount: number; samples: string[] }>
      /** 进程图标：从 exe 里抽出来转成 PNG data URL，取不到返回 null */
      appIcon: (process: string) => Promise<string | null>
      quit: () => Promise<void>
      onQuitRequest: (cb: () => void) => void
      // 真实连接核心
      coreConnect: (cred: WarpCredential, protocol: string, port: number, apiPort: number, mtu: number, timeoutSec: number, allowLan: boolean, frontConfig?: string, net?: NetOptions, endpoint?: { host: string; port: number } | null) => Promise<CoreResult>
      coreStop: () => Promise<void>
      coreCancelConnect: () => Promise<void>
      coreStatus: () => Promise<boolean>
      coreTraffic: (apiPort: number) => Promise<{ up: number; down: number; upTotal: number; downTotal: number }>
      coreConnections: (apiPort: number) => Promise<ConnSnapshot>
      saveCredential: (cred: WarpCredential) => Promise<void>
      loadCredential: () => Promise<WarpCredential>
      credentialInfo: () => Promise<CredentialInfo>
      /** localStorage 加密密钥（Base64 的 32 字节，原生侧用 DPAPI 保护） */
      getStorageKey: () => Promise<string>
      probeStatus: (port: number, lite?: boolean) => Promise<CoreResult>
      probeEndpoints: (cred: WarpCredential, hosts: string[], port: number, mtu: number) => Promise<EndpointProbe[]>
      coreUpdateStatus: () => Promise<CoreUpdateStatus>
      /** 轻提示：Android 走原生 Toast（TV 上只有这条能被看见）；桌面端无此命令，调用会 reject */
      toast?: (text: string) => Promise<void>
      coreUpdate: (kind: 'mihomo' | 'psiphon') => Promise<CoreUpdateResult>
      appUpdateCheck: () => Promise<AppUpdateInfo>
      appUpdateInstall: () => Promise<AppUpdateInfo>
      onAppUpdateProgress: (cb: (p: AppUpdateProgress) => void) => void
      psiphonRegions: () => Promise<RegionOption[]>
      setPsiphonRegion: (code: string) => Promise<void>
      netDiagnose: (port: number, kind: 'dns' | 'ai') => Promise<DiagReport>
      nodeTestStart: (nodes: SubNode[]) => Promise<NodeTestStart>
      nodeTestDelay: () => Promise<NodeStat[]>
      nodeTestSpeed: (ids: string[], seconds?: number, concurrency?: number) => Promise<NodeStat[]>
      nodeTestStop: () => Promise<void>
      // 备份与局域网同步（Karing 式四格：发送/接收 × 生成码/扫码）
      syncListenStart: (mode: 'send' | 'recv', payload: string | null, ttlSecs?: number) => Promise<ShareInfo>
      syncListenStop: () => Promise<void>
      syncListenStatus: () => Promise<ShareInfo | null>
      /** 取走对方推过来的备份正文（一次性）；没有则返回 null */
      syncListenTake: () => Promise<string | null>
      /** 把本机备份推给对端的接收服务，返回推送字节数 */
      syncPush: (url: string, payload: string) => Promise<number>
      syncFetchUrl: (url: string) => Promise<string>
      backupExport: (payload: string) => Promise<ExportInfo>
      backupList: () => Promise<BackupFileInfo[]>
      backupRead: (path: string) => Promise<string>
      revealPath: (path: string) => Promise<void>
      /** 当前是否以管理员身份运行（TUN 全局模式的前提） */
      isElevated: () => Promise<boolean>
      /** 以管理员身份重启本应用（会退出当前实例） */
      relaunchElevated: () => Promise<void>
      /** 本地存储明文残留清理：状态 / 备份并标记 / 重启 / 取回备份（1.9.26） */
      scrubStatus: () => Promise<ScrubStatus>
      scrubBegin: (payload: string) => Promise<void>
      scrubRestart: () => Promise<void>
      scrubRestore: () => Promise<Record<string, string> | null>
    }
    _antunSyncTray?: () => void
  }
}

export function initDesktopBridge() {
  if (typeof window === 'undefined') return
  if (!('__TAURI_INTERNALS__' in window)) return
  if (window.AnTunDesktop) return

  let quitCallback: (() => void) | null = null
  void listen('antun-quit-request', () => {
    quitCallback?.()
  })

  // 凭证相关事件（首次启动注册独享身份、连接失败回退内置凭证）
  // 统一转成 window 事件，前端各处沿用同一个监听入口
  void listen('antun-credential', (e) => {
    window.dispatchEvent(new CustomEvent('antun-credential', { detail: e.payload }))
  })

  void listen('app-update-progress', (e) => {
    window.dispatchEvent(new CustomEvent('antun-update-progress', { detail: e.payload }))
  })

  // 连接阶段播报（准备 / Psiphon / 起内核完成 → 验证出口）
  void listen('antun-connect-stage', (e) => {
    window.dispatchEvent(new CustomEvent('antun-connect-stage', { detail: e.payload }))
  })

  // 连接成功后后台补齐的出口详情（IP / 国家 / 城市 / ASN / 轮换标记）。
  // 连接判定只看一次 204，这些展示用信息是事后补上来的，所以单独走事件，
  // 让界面先显示「已连接」再自己把 IP 填进去。
  void listen('antun-exit-info', (e) => {
    window.dispatchEvent(new CustomEvent('antun-exit-info', { detail: e.payload }))
  })

  window.AnTunDesktop = {
    // 桌面环境标识，供 useEngine 检测
    isDesktop: true,
    isTauri: true,
    platform: 'windows',
    setAutoStart: (enabled) => invoke<boolean>('set_autostart', { enabled }),
    getAutoStart: () => invoke<boolean>('get_autostart'),
    appInfo: () => invoke<AppInfo>('app_info'),
    // proxy 显式传 null 而不是省略：Tauri 侧 Option<String> 收到 null 就是 None
    subscriptionFetch: (url, proxy) => invoke<SubNode[]>('subscription_fetch', { url, proxy: proxy ?? null }),
    subscriptionParse: (content) => invoke<SubNode[]>('subscription_parse', { content }),
    notifyStatus: (connected) => invoke<void>('notify_status', { connected }),
    // 广告拦截清单信息（条数 + 样例），规则页展示用；以 Rust 里的清单为唯一来源
    adBlockInfo: () => invoke<{ count: number; samples: string[] }>('ad_block_info'),
    cnDirectInfo: () => invoke<{ count: number; ipCount: number; proxyCount: number; samples: string[] }>('cn_direct_info'),
    // 连接明细里的应用图标：Rust 侧从进程 exe 抽图标并编码成 PNG data URL
    appIcon: (process) => invoke<string | null>('app_icon', { process }),
    // 前端完成断连后通知 Rust 主进程退出
    quit: () => invoke<void>('quit_ready'),
    onQuitRequest: (cb) => {
      quitCallback = cb
    },
    // 真实核心链路
    coreConnect: (cred, protocol, port, apiPort, mtu, timeoutSec, allowLan, frontConfig, net, endpoint) =>
      invoke<CoreResult>('core_connect', {
        cred, protocol, port, apiPort, mtu, timeoutSec, allowLan, frontConfig,
        endpointHost: endpoint?.host ?? null,
        endpointPort: endpoint?.port ?? null,
        dnsMode: net?.dnsMode ?? 'preset',
        dnsCustom: net?.dnsCustom ?? '',
        lanDns: net?.lanDns ?? '',
        lanDnsSuffix: net?.lanDnsSuffix ?? '',
        dnsGuard: net?.dnsGuard ?? true,
        ipFamily: net?.ipFamily ?? 'v4',
        subExit: net?.subExit ?? 'warp',
        subViaWarp: net?.subViaWarp ?? false,
        psiphon: net?.psiphon ?? false,
        psiphonRegion: net?.psiphonRegion ?? '',
        captureMode: net?.captureMode ?? 'proxy',
        adBlock: net?.adBlock ?? false,
        proxyMode: net?.proxyMode ?? 'custom',
        rules: net?.rules ?? [],
      }),
    coreStop: () => invoke<void>('core_stop'),
    coreCancelConnect: () => invoke<void>('core_cancel_connect'),
    coreStatus: () => invoke<boolean>('core_status'),
    coreTraffic: (apiPort) => invoke<{ up: number; down: number; upTotal: number; downTotal: number }>('core_traffic', { apiPort }),
    coreConnections: (apiPort) => invoke<ConnSnapshot>('core_connections', { apiPort }),
    saveCredential: (cred) => invoke<void>('save_credential', { cred }),
    loadCredential: () => invoke<WarpCredential>('load_credential'),
    credentialInfo: () => invoke<CredentialInfo>('credential_info'),
    getStorageKey: () => invoke<string>('storage_key'),
    probeStatus: (port, lite) => invoke<CoreResult>('probe_status', { port, lite: !!lite }),
    probeEndpoints: (cred, hosts, port, mtu) => invoke<EndpointProbe[]>('endpoint_probe', { cred, hosts, port, mtu }),
    coreUpdateStatus: () => invoke<CoreUpdateStatus>('core_update_status'),
    toast: (text) => invoke<void>('toast', { text }),
    coreUpdate: (kind) => invoke<CoreUpdateResult>('core_update', { kind }),
    appUpdateCheck: () => invoke<AppUpdateInfo>('app_update_check'),
    appUpdateInstall: () => invoke<AppUpdateInfo>('app_update_install'),
    onAppUpdateProgress: (cb) => {
      window.addEventListener('antun-update-progress', (e) => cb((e as CustomEvent<AppUpdateProgress>).detail))
    },
    psiphonRegions: () => invoke<RegionOption[]>('psiphon_regions'),
    setPsiphonRegion: (code) => invoke<void>('set_psiphon_region', { region: code }),
    netDiagnose: (port, kind) => invoke<DiagReport>('net_diagnose', { port, kind }),
    nodeTestStart: (nodes) => invoke<NodeTestStart>('node_test_start', { nodes }),
    nodeTestDelay: () => invoke<NodeStat[]>('node_test_delay'),
    nodeTestSpeed: (ids, seconds, concurrency) =>
      invoke<NodeStat[]>('node_test_speed', { ids, seconds, concurrency }),
    nodeTestStop: () => invoke<void>('node_test_stop'),
    syncListenStart: (mode, payload, ttlSecs) =>
      invoke<ShareInfo>('sync_listen_start', { mode, payload, ttlSecs }),
    syncListenStop: () => invoke<void>('sync_listen_stop'),
    syncListenStatus: () => invoke<ShareInfo | null>('sync_listen_status'),
    syncListenTake: () => invoke<string | null>('sync_listen_take'),
    syncPush: (url, payload) => invoke<number>('sync_push', { url, payload }),
    syncFetchUrl: (url) => invoke<string>('sync_fetch_url', { url }),
    backupExport: (payload) => invoke<ExportInfo>('backup_export', { payload }),
    backupList: () => invoke<BackupFileInfo[]>('backup_list'),
    backupRead: (path) => invoke<string>('backup_read', { path }),
    revealPath: (path) => invoke<void>('reveal_path', { path }),
    isElevated: () => invoke<boolean>('elevated_status'),
    relaunchElevated: () => invoke<void>('relaunch_elevated'),
    scrubStatus: () => invoke<ScrubStatus>('scrub_status'),
    scrubBegin: (payload) => invoke<void>('scrub_begin', { payload }),
    scrubRestart: () => invoke<void>('scrub_restart'),
    scrubRestore: () => invoke<Record<string, string> | null>('scrub_restore'),
  }
}
