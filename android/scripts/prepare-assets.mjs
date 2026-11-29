#!/usr/bin/env node
/**
 * 把前端产物装进 Android 工程。
 *
 * 做三件事：
 *  1. 复制 dist/ → android/app/src/main/assets/www/
 *  2. 复制桥接层 android/bridge/antun-bridge.js 进产物
 *  3. 在 index.html 里插入桥接脚本
 *
 * 为什么要在构建时插脚本：桥接必须在 React bundle 执行**之前**就位，
 * 否则 useEngine 首帧读 window.AnTunDesktop 读到 undefined，会误判成纯 Web 环境。
 * 只靠 WebView 的 onPageStarted 注入不可靠（时机可能晚于模块脚本）。
 *
 * 注意：目标目录只覆盖、不清空。
 * 早期的「逐文件 unlink + rmdir」在受管控环境里会触发批量删除保护，
 * 中途失败反而把目录删掉，导致后续 cpSync 报 ENOENT。旧 hash 文件留在 APK 里
 * 不影响运行（index.html 只引用当前产物），比让构建挂掉强。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

export async function prepareAssets() {
  const dist = join(root, 'dist')
  const target = join(root, 'android/app/src/main/assets/www')
  const bridgeSrc = join(root, 'android/bridge/antun-bridge.js')

  if (!existsSync(dist)) throw new Error('找不到 dist/，请先运行 npm run build')
  if (!existsSync(bridgeSrc)) throw new Error('找不到 android/bridge/antun-bridge.js')

  // 不再清空：受管控环境下批量 unlink 会被拦，半途失败连目录都没了。
  // force 覆盖同名文件；旧 hash 产物留着只是多占一点体积。
  mkdirSync(target, { recursive: true })
  cpSync(dist, target, { recursive: true, force: true })
  cpSync(bridgeSrc, join(target, 'antun-bridge.js'))

  const indexPath = join(target, 'index.html')
  let html = await readFile(indexPath, 'utf8')
  const TAG = '<script src="./antun-bridge.js"></script>'

  if (!html.includes(TAG)) {
    // 优先插在 vite 注入的 module script 之前；没有 module 就落到 </head> 前。
    // module script 虽是 defer（一定晚于经典脚本执行），但显式排在前面更不容易
    // 被后续构建方式变化打破。
    const mod = html.indexOf('<script type="module"')
    const at = mod >= 0 ? mod : html.indexOf('</head>')
    if (at < 0) throw new Error('index.html 结构异常：既无 module script 也无 </head>')
    html = html.slice(0, at) + TAG + html.slice(at)
    await writeFile(indexPath, html, 'utf8')
  }

  const mb = (dirSize(target) / 1048576).toFixed(2)
  const bridgeKb = (statSync(join(target, 'antun-bridge.js')).size / 1024).toFixed(1)
  console.log(`[android-assets] ok: dist → assets/www (${mb} MiB), bridge ${bridgeKb} KiB`)
}

function dirSize(dir) {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    total += e.isDirectory() ? dirSize(p) : statSync(p).size
  }
  return total
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareAssets().catch((e) => {
    console.error(`\x1b[31m[android-assets] ${e.message}\x1b[0m`)
    process.exit(1)
  })
}
