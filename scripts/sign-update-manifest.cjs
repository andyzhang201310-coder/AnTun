#!/usr/bin/env node
/**
 * 给 update.json 生成 / 校验签名。
 *
 * 为什么要签：更新清单决定了客户端去下载哪个安装包、校验哪个 SHA256。
 * 只靠 HTTPS 与 GitHub 账号，一旦账号或 Release 被篡改，客户端会把攻击者的
 * 安装包当成新版本装上去。签名把「发行权」从「谁能写 Release」收紧到
 * 「谁持有私钥」——私钥不在仓库里、也不在 CI 上，只在本机 .keys/ 下。
 *
 * 算法：ECDSA P-256 + SHA-256，签名文件为 DER 编码的 base64 单行。
 * 三种语言都能直接验：
 *   Rust   ring::signature::ECDSA_P256_SHA256_ASN1
 *   Java   Signature.getInstance("SHA256withECDSA")
 *   Node   crypto.verify('sha256', data, pub, sig)
 *
 * 用法：
 *   node scripts/sign-update-manifest.cjs --init
 *       生成密钥对到 .keys/update-signing-key.pem，并打印内嵌用的公钥
 *
 *   node scripts/sign-update-manifest.cjs <update.json> [update.json.sig]
 *       用私钥给清单签名（不传输出路径时写 <manifest>.sig）
 *
 *   node scripts/sign-update-manifest.cjs --verify <update.json> [update.json.sig]
 *       用公钥自校验，发版前跑一遍
 *
 * 私钥路径可用 ANTUN_SIGNING_KEY 覆盖（例如放到离线机器上）。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const ROOT = path.resolve(__dirname, '..')
const DEFAULT_KEY = process.env.ANTUN_SIGNING_KEY || path.join(ROOT, '.keys', 'update-signing-key.pem')

function loadPrivateKey() {
  if (!fs.existsSync(DEFAULT_KEY)) {
    throw new Error(`私钥不存在：${DEFAULT_KEY}\n先运行 node scripts/sign-update-manifest.cjs --init`)
  }
  return crypto.createPrivateKey(fs.readFileSync(DEFAULT_KEY))
}

function publicKeyBase64(privateKey) {
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  return spki.toString('base64')
}

function init() {
  if (fs.existsSync(DEFAULT_KEY)) {
    console.error(`私钥已存在，拒绝覆盖：${DEFAULT_KEY}`)
    console.error('确实要换密钥的话，先手动移走旧文件（换密钥后旧版本客户端会拒绝新清单）。')
    process.exit(1)
  }
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  fs.mkdirSync(path.dirname(DEFAULT_KEY), { recursive: true })
  // 私钥只给当前用户读写：这是唯一能签发包的凭据
  fs.writeFileSync(DEFAULT_KEY, pem, { mode: 0o600 })
  try {
    fs.chmodSync(DEFAULT_KEY, 0o600)
  } catch {
    /* Windows 上 chmod 基本无效，靠目录权限兜底 */
  }
  console.log(`私钥已生成：${DEFAULT_KEY}`)
  console.log('请立刻备份到离线介质；丢失后无法给老客户端发新版本（公钥内嵌在客户端里，换钥要发版）。')
  console.log('')
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  console.log('公钥 raw（0x04||X||Y，65 字节）—— Rust 用 ring::UnparsedPublicKey：')
  console.log(spki.subarray(spki.length - 65).toString('base64'))
  console.log('')
  console.log('公钥 SPKI DER —— 安卓 KeyFactory / Node 用：')
  console.log(spki.toString('base64'))
}

function signManifest(manifestPath, sigPath) {
  const data = fs.readFileSync(manifestPath)
  // 先确认是合法 JSON：签一段坏清单比不签更糟（客户端会直接报解析失败）
  try {
    JSON.parse(data.toString('utf8'))
  } catch (e) {
    throw new Error(`清单不是合法 JSON：${e.message}`)
  }
  const sig = crypto.sign('sha256', data, loadPrivateKey())
  fs.writeFileSync(sigPath, sig.toString('base64'))
  const pub = publicKeyBase64(loadPrivateKey())
  const ok = crypto.verify('sha256', data, crypto.createPublicKey(loadPrivateKey()), sig)
  if (!ok) throw new Error('自校验失败：刚生成的签名无法用对应公钥验证')
  console.log(`已签名 ${path.basename(manifestPath)} -> ${path.basename(sigPath)}`)
  console.log(`  清单 ${data.length} 字节，签名 ${sig.length} 字节（DER）`)
  console.log(`  公钥指纹 sha256=${crypto.createHash('sha256').update(pub).digest('hex').slice(0, 16)}`)
}

function verify(manifestPath, sigPath) {
  const data = fs.readFileSync(manifestPath)
  const sig = Buffer.from(fs.readFileSync(sigPath, 'utf8').trim(), 'base64')
  const ok = crypto.verify('sha256', data, crypto.createPublicKey(loadPrivateKey()), sig)
  if (!ok) {
    console.error('签名校验失败')
    process.exit(1)
  }
  console.log('签名校验通过')
}

function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--init') return init()
  if (args[0] === '--verify') {
    const manifest = args[1]
    if (!manifest) throw new Error('用法：--verify <update.json> [sig]')
    return verify(manifest, args[2] || `${manifest}.sig`)
  }
  const manifest = args[0]
  if (!manifest) {
    console.error('用法：node scripts/sign-update-manifest.cjs <update.json> [update.json.sig]')
    process.exit(1)
  }
  return signManifest(manifest, args[1] || `${manifest}.sig`)
}

try {
  main()
} catch (e) {
  console.error(`失败：${e.message}`)
  process.exit(1)
}
