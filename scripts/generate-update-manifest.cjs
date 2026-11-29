/**
 * 生成应用自更新清单 update.json。
 *
 * 用法：
 *   node scripts/generate-update-manifest.cjs <version> <setup.exe> [notes-file] [output.json] \
 *     [--arm64 <apk>] [--v7a <apk>]
 *
 *   version     形如 1.8.7，会拼成 tag v1.8.7 和 GitHub Release 下载链接
 *   setup.exe   本地构建出来的 NSIS 安装包路径；只发安卓包时传 `-` 占位
 *   notes-file  可选，更新说明文本文件（一般复用 Release 说明）
 *   output.json 可选，默认写到仓库根目录 update.json
 *   --arm64     可选，arm64-v8a APK；--v7a 可选，armeabi-v7a APK
 *   --keep-desktop <旧 update.json>
 *               可选，只发安卓包时使用：桌面段（version/notes/asset）整段沿用旧清单。
 *               桌面端按 `releases/latest/download/update.json` 取清单，latest 一旦切到
 *               只含 APK 的新 tag，桌面端就会因为找不到安装包而报错；沿用旧的 version
 *               才能让桌面端正确判定「无更新」。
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
  console.error('用法: node scripts/generate-update-manifest.cjs <version> <setup.exe|-> [notes-file] [output.json] [--arm64 <apk>] [--v7a <apk>] [--keep-desktop <update.json>]')
  process.exit(1)
}

// 旧调用方式是位置参数；新参数用 --flag 追加，混用也不会错位。
const flags = {}
const positional = []
for (let i = 2; i < args.length; i++) {
  const a = args[i]
  if (a === '--arm64' || a === '--v7a' || a === '--notes' || a === '--out' || a === '--keep-desktop') {
    flags[a.slice(2)] = args[++i]
  } else {
    positional.push(a)
  }
}

const version = versionArg.replace(/^v/, '')

// setup.exe 传 `-` 表示「本轮没有桌面安装包」，此时必须用 --keep-desktop 指定旧清单。
const keepDesktopPath = setupArg === '-' ? path.resolve(flags['keep-desktop'] || '') : null
let setupPath = null
if (setupArg === '-') {
  if (!flags['keep-desktop']) {
    console.error('setup.exe 传 `-` 时必须同时给 --keep-desktop <旧 update.json>')
    process.exit(1)
  }
  if (!fs.existsSync(keepDesktopPath)) {
    console.error(`旧清单不存在: ${keepDesktopPath}`)
    process.exit(1)
  }
} else {
  setupPath = path.resolve(setupArg)
  if (!fs.existsSync(setupPath)) {
    console.error(`安装包不存在: ${setupPath}`)
    process.exit(1)
  }
  const basename = path.basename(setupPath)
  if (!basename.toLowerCase().endsWith('-setup.exe')) {
    console.error(`文件名看起来不是 AnTun NSIS 安装包: ${basename}`)
    process.exit(1)
  }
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

const notesArg = flags.notes || positional[0]
const notes = notesArg ? fs.readFileSync(path.resolve(notesArg), 'utf8').trim() : ''
const outputPath = path.resolve(flags.out || positional[1] || 'update.json')

let manifest
if (keepDesktopPath) {
  // 只发安卓包：桌面段整段沿用旧清单。桌面端拿 latest/download/update.json 做版本比较，
  // 若这里写成新版本却没有对应 setup.exe，用户点「立即更新」会下载失败。
  const prev = JSON.parse(fs.readFileSync(keepDesktopPath, 'utf8'))
  if (!prev.asset || !prev.version) {
    throw new Error(`${keepDesktopPath} 缺少 asset/version，不能作为桌面段基底`)
  }
  manifest = {
    version: prev.version,
    notes: prev.notes || '',
    publishedAt: Math.floor(Date.now() / 1000),
    asset: prev.asset,
  }
} else {
  const setupBytes = fs.readFileSync(setupPath)
  const setupName = path.basename(setupPath)
  manifest = {
    version,
    notes,
    publishedAt: Math.floor(Date.now() / 1000),
    asset: {
      name: setupName,
      url: `https://github.com/${REPO}/releases/download/v${version}/${setupName}`,
      sha256: sha256(setupBytes),
      size: setupBytes.length,
    },
  }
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
console.log(`desktop version=${manifest.version} size=${manifest.asset.size} sha256=${manifest.asset.sha256}`)
console.log(`desktop url=${manifest.asset.url}`)
if (manifest.android) {
  for (const key of ['arm64-v8a', 'armeabi-v7a']) {
    const a = manifest.android[key]
    if (a) console.log(`android.${key} size=${a.size} sha256=${a.sha256}`)
  }
}
