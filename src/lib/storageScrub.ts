/**
 * 本地存储明文残留清理（1.9.26）
 *
 * 背景：1.9.17 之前 zustand 把整份应用状态（订阅地址、节点分享链接里的 UUID、
 * 收藏节点）明文写进 `localStorage['antun-prefs']`。1.9.17 之后落盘前先 AES-GCM
 * 加密，但 LevelDB 是只追加的：旧值被逻辑删除后，**物理数据块仍留在旧 `.ldb` 里**，
 * 用 `grep subscriptionUrl` 还能从磁盘上翻出来。这不是"已加密"，只是"新值加密了"。
 *
 * 唯一可靠的办法是把整个 localStorage 数据库删掉重建 —— 而 WebView 运行期间
 * 数据库文件被 Chromium 持有句柄，删了也会写进不可见的 inode。所以流程拆成两步：
 *
 *   ① 本次启动：把 localStorage 全量（已是密文）备份到原生侧的加密文件，写标记后重启
 *   ② 下次启动：原生在 WebView 创建**之前**删掉整个数据库目录，前端再把备份写回
 *
 * 备份走原生加密（桌面 DPAPI / 安卓 Keystore），因此"为了清理而多出来的那份拷贝"
 * 本身也不含明文。写回后备份留一份 `storage-scrub.done` 作人工兜底。
 */

export type ScrubStage = 'none' | 'wipe' | 'restore'

export interface ScrubStatus {
  /** 当前处于哪个阶段：none 正常 / wipe 待重启删库 / restore 已删库待恢复 */
  stage: ScrubStage
  /** 扫描到的明文特征命中数（0 表示磁盘上已无明文残留） */
  plainHits: number
  hasBackup: boolean
}

interface ScrubBridge {
  scrubStatus?: () => Promise<ScrubStatus>
  scrubBegin?: (payload: string) => Promise<void>
  scrubRestart?: () => Promise<void>
  scrubRestore?: () => Promise<Record<string, string> | null>
}

const PERSIST_KEY = 'antun-prefs'

function bridge(): ScrubBridge | null {
  const b = (window as unknown as { AnTunDesktop?: ScrubBridge }).AnTunDesktop
  return b && typeof b.scrubStatus === 'function' ? b : null
}

/** 当前平台是否接入了清理能力（设置页据此决定是否显示入口） */
export function storageScrubAvailable(): boolean {
  return !!bridge()?.scrubBegin
}

/** localStorage 全量快照（值原样保留：已经是 ENC1 密文的仍是密文） */
export function snapshotLocalStorage(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k == null) continue
      const v = localStorage.getItem(k)
      if (v != null) out[k] = v
    }
  } catch {
    /* 隐私模式 / 存储被禁：返回空快照，调用方会把它当作"没东西可备" */
  }
  return out
}

/* ───────────────────────── 恢复（在 store 的 getItem 里等） ───────────────────────── */

let restoreTask: Promise<void> | null = null
let restoredKeys = 0

function isScrubBridge(b: ScrubBridge | null | undefined): b is ScrubBridge {
  return !!b && typeof b.scrubStatus === 'function' && typeof b.scrubRestore === 'function'
}

/**
 * 等桥接就绪。
 *
 * 桌面端 `initDesktopBridge()` 在 main.tsx 的模块体里执行，而 zustand 在 import 阶段
 * 就会调 getItem —— 那一刻 `window.AnTunDesktop` 还不存在。不等待的话，删库后的第一次
 * 启动会读到空存档并永久退回默认设置（备份还在，但没人取）。安卓侧 antun-bridge.js
 * 在 bundle 之前执行，通常第一轮就能拿到。
 */
async function waitForScrubBridge(timeoutMs = 500): Promise<ScrubBridge | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const b = bridge()
    if (isScrubBridge(b)) return b
    await new Promise((r) => setTimeout(r, 20))
  }
  return bridge()
}

async function doRestore(take: () => Promise<Record<string, string> | null>): Promise<void> {
  try {
    const data = await take()
    if (!data) return
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== 'string') continue
      try {
        localStorage.setItem(k, v)
        restoredKeys++
      } catch {
        /* 配额满：跳过这一条，别让整个恢复失败 */
      }
    }
  } catch {
    /* 桥接异常按"没有备份"处理，用户最差是回到默认设置，不会卡住启动 */
  }
}

/**
 * 库被删后的第一次启动：把备份写回 localStorage。
 *
 * 只在 localStorage 里**没有** `antun-prefs` 时才走异步路径 —— 有存档说明库还在，
 * 保持原来的同步读取，避免每次启动都多一帧默认值闪烁（persist 会等 Promise 再 hydrate）。
 */
export function ensureStorageRestored(): Promise<void> | void {
  try {
    if (localStorage.getItem(PERSIST_KEY) !== null) return
  } catch {
    return
  }
  if (!restoreTask) {
    restoreTask = (async () => {
      const b = await waitForScrubBridge()
      if (!b?.scrubRestore) return
      await doRestore(b.scrubRestore)
    })()
  }
  return restoreTask
}

/** 本次启动恢复了多少个键（设置页用来给一句"已恢复 N 项"的反馈） */
export function storageRestoredKeys(): number {
  return restoredKeys
}

/* ───────────────────────── 清理（启动自检 / 设置页手动） ───────────────────────── */

/**
 * 遮罩状态：
 *  - off      不在清理
 *  - working  正在备份/重启
 *  - manual   自动重启没成功（设备挡住了后台拉起），提示用户手动重开
 */
export type ScrubUi = 'off' | 'working' | 'manual'

type UiSink = (state: ScrubUi) => void
let uiSink: UiSink | null = null
let busy = false

/** App 挂载时注册：清理期间盖一层全屏遮罩，挡住用户操作 */
export function setScrubUiSink(sink: UiSink | null) {
  uiSink = sink
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms))
}

/** 真正执行一次：备份 → 遮罩 → 重启 */
export async function runStorageScrub(): Promise<void> {
  const b = bridge()
  if (!b?.scrubBegin) throw new Error('unsupported')
  const payload = JSON.stringify(snapshotLocalStorage())
  await b.scrubBegin(payload)
  uiSink?.('working')
  // 桌面端会真的自动重启；安卓端只能结束进程（后台拉起被系统拦），
  // 所以文案要先把"需要重新打开"说清楚，再留 2.4s 让人看清
  await sleep(2400)
  await b.scrubRestart?.()
  // 重启成功的话这行永远不会执行（进程已经没了）。能走到这里说明系统拦住了
  // 后台拉起（部分 ROM 会这样），此时状态机已经停在 wipe，用户手动重开一次
  // 同样会删库 + 恢复，所以给出明确的下一步而不是干等。
  await sleep(4000)
  uiSink?.('manual')
}

/**
 * 启动自检：磁盘上确实有明文残留才动手。
 *
 * 不按"每个版本清一次"来触发，是因为绝大多数设备（1.9.17 之后才装的）压根没有
 * 明文块，白重启一次只会让人以为应用出问题了。原生侧扫描 Local Storage 目录，
 * 命中 `subscriptionUrl` / `vless://` 才算数。
 */
export async function maybeScrubLocalStorage(): Promise<void> {
  if (busy) return
  const b = bridge()
  if (!b?.scrubStatus) return
  busy = true
  try {
    const st = await b.scrubStatus()
    if (st.stage === 'wipe') {
      // 上次备份写完但没重启成功（用户手杀 / 重启失败）：这里补一刀，别再备份一次
      uiSink?.('working')
      await sleep(2400)
      await b.scrubRestart?.()
      await sleep(4000)
      uiSink?.('manual')
      return
    }
    if (st.stage === 'restore') return // 等 getItem 恢复，本次不做别的
    if (st.plainHits <= 0) return
    await runStorageScrub()
  } catch {
    /* 清理是加分项：任何失败都不该影响正常使用 */
  } finally {
    busy = false
  }
}
