/**
 * 生成应用自更新清单 update.json。
 *
 * 用法：
 *   node scripts/generate-update-manifest.cjs <version> <setup.exe> [notes-file] [output.json]
 *
 *   version     形如 1.8.7，会拼成 tag v1.8.7 和 GitHub Release 下载链接
 *   setup.exe   本地构建出来的 NSIS 安装包路径
 *   notes-file  可选，更新说明文本文件（一般复用 Release 说明）
 *   output.json 可选，默认写到仓库根目录 update.json
 *
 * 生成后把 update.json 作为同名资产上传到对应 Release，客户端即可检查到新版本。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const REPO = 'andyzhang201310-coder/AnTun'

const [, , versionArg, setupArg, notesArg, outputArg] = process.argv
if (!versionArg || !setupArg) {
  console.error('用法: node scripts/generate-update-manifest.cjs <version> <setup.exe> [notes-file] [output.json]')
  process.exit(1)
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

const bytes = fs.readFileSync(setupPath)
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
const notes = notesArg ? fs.readFileSync(path.resolve(notesArg), 'utf8').trim() : ''
const outputPath = path.resolve(outputArg || 'update.json')

const manifest = {
  version,
  notes,
  publishedAt: Math.floor(Date.now() / 1000),
  asset: {
    name: basename,
    url: `https://github.com/${REPO}/releases/download/v${version}/${basename}`,
    sha256,
    size: bytes.length,
  },
}

fs.writeFileSync(outputPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log(`已生成 ${outputPath}`)
console.log(`version=${version} size=${bytes.length} sha256=${sha256}`)
console.log(`url=${manifest.asset.url}`)
