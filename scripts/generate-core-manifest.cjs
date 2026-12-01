#!/usr/bin/env node
/**
 * 生成内核签名清单 core/core-update.json。
 *
 * 为什么要这份清单：内核更新（mihomo / Psiphon）以前是「GitHub 上谁最新就装谁」，
 * 一旦上游仓库被接管、Release 资产被替换，客户端会把攻击者的可执行文件装进
 * %APPDATA% 并运行。改成「只装签名清单里登记过的版本 + 强制校验 SHA256 之后」，
 * 攻击者没有私钥就签不出新清单，也就换不掉内核。
 *
 * 用法：
 *   node scripts/generate-core-manifest.cjs                 # mihomo 上游最新 + psiphon 最近一个带组件的 release
 *   node scripts/generate-core-manifest.cjs --mihomo v1.19.34 --psiphon v1.8.8
 *   node scripts/generate-core-manifest.cjs --psiphon none  # 不登记 Psiphon
 *   node scripts/generate-core-manifest.cjs --no-sign       # 只生成，不签名
 *
 * 默认会就地签名（写成 core/core-update.json.sig）。两个文件都要提交：
 * 签名覆盖整份 JSON，清单被改动一个字节客户端就会拒绝。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const REPO = 'andyzhang201310-coder/AnTun'
const MIHOMO_REPO = 'MetaCubeX/mihomo'
const GH_PROXY = 'https://ghfast.top/'
const SIGNER = path.join(ROOT, 'scripts', 'sign-update-manifest.cjs')

function parseArgs(argv) {
  const out = { mihomo: 'latest', psiphon: 'latest', out: path.join(ROOT, 'core', 'core-update.json'), sign: true }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--mihomo') out.mihomo = argv[++i]
    else if (arg === '--psiphon') out.psiphon = argv[++i]
    else if (arg === '--out') out.out = path.resolve(argv[++i])
    else if (arg === '--no-sign') out.sign = false
    else if (arg === '-h' || arg === '--help') {
      console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0])
      process.exit(0)
    } else throw new Error(`未知参数：${arg}`)
  }
  return out
}

function api(url) {
  const headers = ['-H', 'Accept: application/vnd.github+json']
  if (process.env.GH_TOKEN) headers.push('-H', `Authorization: Bearer ${process.env.GH_TOKEN}`)
  const text = execFileSync(
    'curl',
    ['-sSL', '--fail', '--connect-timeout', '15', '--max-time', '40', ...headers, url],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`GitHub API 返回非 JSON（${url}）：${text.slice(0, 200)}`)
  }
}

/** 只要 compatible 版（不带 v2/v3/avx 等指令集要求，兼容性最好） */
function mihomoAssetOf(release) {
  const asset = release.assets.find((a) => /^mihomo-windows-amd64-compatible-v[\d.]+\.zip$/.test(a.name))
  if (!asset) throw new Error(`${release.tag_name} 未提供 mihomo-windows-amd64-compatible-*.zip`)
  return asset
}

function pickMihomo(spec) {
  const release =
    spec === 'latest'
      ? api(`https://api.github.com/repos/${MIHOMO_REPO}/releases/latest`)
      : api(`https://api.github.com/repos/${MIHOMO_REPO}/releases/tags/${spec}`)
  return { tag: release.tag_name, asset: mihomoAssetOf(release) }
}

/**
 * Psiphon 组件从 1.8.9 起就没有再挂到新 Release 上，
 * 所以 `latest` 要往前翻到最近一个带 psiphon.exe 的 release。
 */
function pickPsiphon(spec) {
  if (spec === 'none') return null
  if (spec !== 'latest') {
    const release = api(`https://api.github.com/repos/${REPO}/releases/tags/${spec}`)
    const asset = release.assets.find((a) => a.name.toLowerCase() === 'psiphon.exe')
    if (!asset) throw new Error(`release ${spec} 里没有 psiphon.exe`)
    return { tag: release.tag_name, asset }
  }
  const releases = api(`https://api.github.com/repos/${REPO}/releases?per_page=60`)
  for (const release of releases) {
    const asset = release.assets.find((a) => a.name.toLowerCase() === 'psiphon.exe')
    if (asset) return { tag: release.tag_name, asset }
  }
  throw new Error('最近 60 个 release 里都没有 psiphon.exe（用 --psiphon none 跳过）')
}

function download(url, dest) {
  for (const target of [url, `${GH_PROXY}${url}`]) {
    try {
      execFileSync(
        'curl',
        ['-sSL', '--fail', '--connect-timeout', '15', '--retry', '2', '--max-time', '600', '-o', dest, target],
        { stdio: ['ignore', 'inherit', 'inherit'] },
      )
      const size = fs.statSync(dest).size
      if (size > 0) return size
    } catch {
      /* 换镜像 */
    }
    if (fs.existsSync(dest)) fs.unlinkSync(dest)
  }
  throw new Error(`下载失败：${url}`)
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function entry(tag, asset) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antun-core-dl-'))
  try {
    const file = path.join(tmp, asset.name)
    const size = download(asset.browser_download_url, file)
    const hash = sha256(file)
    console.log(`  ${asset.name}  ${size} 字节  sha256=${hash}`)
    return {
      version: tag,
      url: asset.browser_download_url,
      asset: asset.name,
      sha256: hash,
      size,
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const components = {}

  console.log('mihomo:')
  const mihomo = pickMihomo(args.mihomo)
  components.mihomo = entry(mihomo.tag, mihomo.asset)

  console.log('psiphon:')
  const psiphon = pickPsiphon(args.psiphon)
  if (psiphon) components.psiphon = entry(psiphon.tag, psiphon.asset)
  else console.log('  跳过（未登记）')

  const manifest = { updatedAt: Math.floor(Date.now() / 1000), components }
  fs.mkdirSync(path.dirname(args.out), { recursive: true })
  fs.writeFileSync(args.out, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`\n已写入 ${path.relative(ROOT, args.out)}`)

  if (!args.sign) {
    console.log(`未签名。签名命令：node scripts/sign-update-manifest.cjs ${path.relative(ROOT, args.out)}`)
    return
  }
  execFileSync(process.execPath, [SIGNER, args.out], { stdio: 'inherit' })
  console.log('\n提交时把 json 与 .sig 一起提交，然后推送 main：客户端走 raw/jsDelivr 拉清单。')
}

try {
  main()
} catch (e) {
  console.error(`失败：${e.message}`)
  process.exit(1)
}
