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
 * 注意：目标目录只覆盖、**只清理过期的入口产物**。
 * 早期的「逐文件 unlink + rmdir」在受管控环境里会触发批量删除保护，
 * 中途失败反而把目录删掉，导致后续 cpSync 报 ENOENT。
 * 但完全不清理也有代价：每次构建的 index-<hash>.js / style-<hash>.css 都会留在
 * assets/www/assets 里（1.9.24 时已囤了 3 个 JS + 1 个 CSS，约 1.1 MB 死重量，
 * 而且随版本线性增长）。折中方案见 pruneStaleEntry()：只删「上一条构建的入口
 * 产物」——数量恒为个位数，不会触发批量删除保护，也不碰字体/图片这类被 CSS
 * 引用的资源（它们不在匹配的命名模式里）。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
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
  const pruned = pruneStaleEntry(target)
  console.log(`[android-assets] ok: dist → assets/www (${mb} MiB), bridge ${bridgeKb} KiB` +
    (pruned.length ? `, 清掉过期入口 ${pruned.length} 个` : ''))
}

/**
 * 删掉上一版遗留的入口产物（index-<hash>.js / style-<hash>.css）。
 *
 * 只认 index.html 里没被引用的 `(index|style)-<hash>.(js|css)`：
 *  - 数量恒为个位数，不会触发受管控环境的批量删除保护；
 *  - 不匹配字体/图片（`url(...)` 里引用的那些），删不到它们；
 *  - 单个文件删不掉就跳过，绝不因为清理失败让整个构建挂掉。
 */
function pruneStaleEntry(target) {
  const assetDir = join(target, 'assets')
  if (!existsSync(assetDir)) return []
  const html = readFileSyncSafe(join(target, 'index.html'))
  if (!html) return []
  const removed = []
  for (const name of readdirSync(assetDir)) {
    if (!/^(index|style)-[\w-]+\.(js|css)$/.test(name)) continue
    if (html.includes(name)) continue
    try {
      unlinkSync(join(assetDir, name))
      removed.push(name)
    } catch {
      /* 删不掉就留着，不影响运行 */
    }
  }
  return removed
}

function readFileSyncSafe(p) {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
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
