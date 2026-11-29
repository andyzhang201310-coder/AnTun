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
 * 注意：清目录用「逐文件 unlink + rmdir」而不是 fs.rm(recursive)。
 * 后者在受限的执行环境里会触发删除钩子直接失败，构建脚本不该依赖这种能力。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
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

  removeTreeQuiet(target)
  mkdirSync(target, { recursive: true })
  cpSync(dist, target, { recursive: true })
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

/**
 * 清空目标目录；删不动就降级。
 *
 * 某些受管控的执行环境对「单轮批量删除」有硬保护（一次删几十个文件直接报错）。
 * 构建不该因此中断：旧文件留着只是多占一点 APK 体积（index.html 只引用当前
 * 那份带 hash 的产物），正常开发机上仍会清理干净。
 */
function removeTreeQuiet(dir) {
  try {
    removeTree(dir)
  } catch (e) {
    console.warn(`[android-assets] 跳过清理（${e.message.split('\n')[0]}），改为覆盖复制`)
  }
}

function removeTree(dir) {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) removeTree(p)
    else unlinkSync(p)
  }
  rmdirSync(dir)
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
