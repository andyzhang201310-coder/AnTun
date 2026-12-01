/**
 * localStorage 敏感数据加密
 *
 * 现状：zustand 把整份应用状态（含订阅地址、节点分享链接里的 UUID、收藏节点）
 * 明文写进 `localStorage['antun-prefs']`。桌面端这些数据落在 WebView2 用户目录，
 * 安卓端落在 `files/app_webview/Local Storage` —— 备份、误传的日志、root 设备都能带走。
 *
 * 做法：AES-256-GCM（WebCrypto），密钥由原生侧保管：
 *  - 桌面：`storage_key` 命令，密钥文件用 DPAPI 加密（`vault.rs`）；
 *  - 安卓：`getStorageKey` 桥接，密钥文件用 AndroidKeyStore 加密（`SecretStore.kt`）。
 * 密文格式 `ENC1:<base64 iv>.<base64 ciphertext+tag>`，与原生侧同名格式便于排查。
 *
 * 降级：没有 `crypto.subtle`（极老内核）、拿不到密钥、解密失败 —— 一律退回明文读写，
 * 行为与升级前完全一致，绝不让应用因为"加密不可用"而起不来。
 */

const PREFIX = 'ENC1:'
const KEY_CACHE = { value: null as Promise<CryptoKey | null> | null }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function fromBase64(text: string): Uint8Array {
  const bin = atob(text)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function subtleAvailable(): boolean {
  return typeof crypto !== 'undefined' && !!crypto.subtle && typeof crypto.getRandomValues === 'function'
}

/**
 * 等原生桥接就绪。
 *
 * ES 模块会先跑完所有 import 再执行模块体，而 `initDesktopBridge()` 在 main.tsx 的模块体里，
 * 所以 zustand persist 在 import 阶段触发的那一次读写，桥接可能还没挂上。
 * 这里最多等 400ms（每 20ms 探一次），拿到就继续，拿不到再按"不支持加密"降级。
 */
async function waitForBridge(): Promise<{ getStorageKey?: () => Promise<string> } | null> {
  const deadline = Date.now() + 400
  while (Date.now() < deadline) {
    const bridge = window.AnTunDesktop
    if (bridge?.getStorageKey) return bridge
    await new Promise((r) => setTimeout(r, 20))
  }
  return window.AnTunDesktop ?? null
}

async function loadKey(): Promise<CryptoKey | null> {
  if (!subtleAvailable()) return null
  if (KEY_CACHE.value) return KEY_CACHE.value
  const pending = (async () => {
    try {
      const bridge = await waitForBridge()
      if (!bridge?.getStorageKey) return null
      const b64 = await bridge.getStorageKey()
      if (!b64) return null
      const raw = fromBase64(b64)
      if (raw.length !== 32) return null
      return await crypto.subtle.importKey('raw', raw as unknown as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt'])
    } catch {
      return null
    }
  })()
  KEY_CACHE.value = pending
  const key = await pending
  // 失败不能缓存：首轮可能赶在桥接注入之前，缓存成 null 会让之后所有写入永久退回明文
  if (!key) KEY_CACHE.value = null
  return key
}

/** 明文 → 密文；加密不可用时原样返回（不带前缀，读回时按明文处理） */
export async function sealText(plain: string): Promise<string> {
  const key = await loadKey()
  if (!key) return plain
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plain))
    return `${PREFIX}${toBase64(iv)}.${toBase64(new Uint8Array(body))}`
  } catch {
    return plain
  }
}

/** 密文 → 明文；不是密文或解不开时返回 null（调用方按"没有存档"处理） */
export async function openText(sealed: string): Promise<string | null> {
  if (!sealed.startsWith(PREFIX)) return sealed
  const key = await loadKey()
  if (!key) return null
  try {
    const [ivPart, bodyPart] = sealed.slice(PREFIX.length).split('.')
    if (!ivPart || !bodyPart) return null
    const iv = fromBase64(ivPart)
    const body = fromBase64(bodyPart)
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      body as unknown as BufferSource,
    )
    return decoder.decode(plain)
  } catch {
    return null
  }
}

/** 加密能力是否可用（设置页用于显示"本地数据已加密"状态） */
export function storageEncryptionAvailable(): boolean {
  return subtleAvailable() && !!window.AnTunDesktop?.getStorageKey
}

/** 密钥前缀标记，供外部判断一条存档是否为密文 */
export function isSealed(value: string): boolean {
  return value.startsWith(PREFIX)
}
