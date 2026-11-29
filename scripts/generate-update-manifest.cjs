/**
 * 生成应用自更新清单 update.json。
 *
 * 用法：
 *   node scripts/generate-update-manifest.cjs <version> <setup.exe> [notes-file] [output.json] \
 *     [--arm64 <apk>] [--v7a <apk>]
 *
 *   version     形如 1.8.7，会拼成 tag v1.8.7 和 GitHub Release 下载链接
 *   setup.exe   本地构建出来的 NSIS 安装包路径
 *   notes-file  可选，更新说明文本文件（一般复用 Release 说明）
 *   output.json 可选，默认写到仓库根目录 update.json
 *   --arm64     可选，arm64-v8a APK；--v7a 可选，armeabi-v7a APK
 *
 * 两个 APK 都给出来时才会写入 android 段；安卓客户端凭它按 ABI 选包。
 * 生成后把 update.json 作为同名资产上传到对应 Release，客户端即可检查到新版本。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const REPO = 'andyzhang201310-coder/AnTun'

const args = process.argv.slice(2)
const versionArg = args[0]
const setupArg = args[1]
if (!versionArg || !setupArg) {
  console.error('用法: node scripts/generate-update-manifest.cjs <version> <setup.exe> [notes-file] [output.json] [--arm64 <apk>] [--v7a <apk>]')
  process.exit(1)
}

// 旧调用方式是位置参数；新参数用 --flag 追加，混用也不会错位。
const flags = {}
const positional = []
for (let i = 2; i < args.length; i++) {
  const a = args[i]
  if (a === '--arm64' || a === '--v7a' || a === '--notes' || a === '--out') {
    flags[a.slice(2)] = args[++i]
  } else {
    positional.push(a)
  }
}

const version = versionArg.replace(/^v/, '')
const setupPath = path.resolve(setupArg)
if (!fs.existsSync(setupPath)) {
  console.error(`安装包不存在: ${setupPath}`)
  process.exit(1)
}

const basename = path.basename(setupPath)
if (!basename.toLowerCase().endsWith('-setup.exe')) {
  console.error(`文件名看起来不是 AnTun NSIS 安装包: ${basename}`)
  process.exit(1)
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function describeApk(file) {
  if (!file) return null
  const p = path.resolve(file)
  if (!fs.existsSync(p)) throw new Error(`APK 不存在: ${p}`)
  if (!p.toLowerCase().endsWith('.apk')) throw new Error(`不是 APK 文件: ${p}`)
  const bytes = fs.readFileSync(p)
  return {
    name: path.basename(p),
    url: `https://github.com/${REPO}/releases/download/v${version}/${path.basename(p)}`,
    sha256: sha256(bytes),
    size: bytes.length,
  }
}

const setupBytes = fs.readFileSync(setupPath)
const notesArg = flags.notes || positional[0]
const notes = notesArg ? fs.readFileSync(path.resolve(notesArg), 'utf8').trim() : ''
const outputPath = path.resolve(flags.out || positional[1] || 'update.json')

const manifest = {
  version,
  notes,
  publishedAt: Math.floor(Date.now() / 1000),
  asset: {
    name: basename,
    url: `https://github.com/${REPO}/releases/download/v${version}/${basename}`,
    sha256: sha256(setupBytes),
    size: setupBytes.length,
  },
}

const arm64 = describeApk(flags.arm64)
const v7a = describeApk(flags.v7a)
if (arm64 || v7a) {
  manifest.android = { version, notes }
  if (arm64) manifest.android['arm64-v8a'] = arm64
  if (v7a) manifest.android['armeabi-v7a'] = v7a
}

fs.writeFileSync(outputPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log(`已生成 ${outputPath}`)
console.log(`version=${version} size=${setupBytes.length} sha256=${manifest.asset.sha256}`)
console.log(`url=${manifest.asset.url}`)
if (manifest.android) {
  for (const key of ['arm64-v8a', 'armeabi-v7a']) {
    const a = manifest.android[key]
    if (a) console.log(`android.${key} size=${a.size} sha256=${a.sha256}`)
  }
}
