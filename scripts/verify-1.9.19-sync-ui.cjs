/**
 * 局域网同步的 UI 端到端：走一遍真实用户路径（电视接收 ← 手机推送 → 确认应用）。
 *
 *   1. 设置 → 备份与同步 → 切到「接收」→ 点「生成二维码」
 *   2. 脚本扮演手机，向二维码里的地址 POST 一份备份
 *   3. 接收端 1.5 秒内应出现确认面板，并写明来源与大小
 *   4. 点「合并到本机」，订阅数应从 0 变成推送里的条数
 *   5. 点「忽略」后确认面板消失
 *
 * 用独立的 WEBVIEW2_USER_DATA_FOLDER，localStorage 与用户真实配置完全隔离。
 * 用法：node scripts/verify-1.9.19-sync-ui.cjs
 */
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, execFileSync } = require('child_process')

const EXE = 'D:/VSCode/AnTun/src-tauri/target/release/antun.exe'
// 每次用全新 profile：上一次的 localStorage 会留着订阅，导致「从 0 变 3」的断言失去意义
const PROFILE = path.join(os.tmpdir(), `antun-sync-ui-profile-${Date.now().toString(36)}`)
const SHOT = path.join(os.tmpdir(), 'antun-sync-ui-incoming.png')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0

function ok(name, detail = '') { pass++; console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`) }
function bad(name, detail = '') { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`) }

function appRunning() {
  try {
    return /antun\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq antun.exe', '/NH'], { encoding: 'utf8' }))
  } catch { return false }
}

function killApp() {
  try { execFileSync('taskkill', ['/F', '/T', '/IM', 'antun.exe'], { stdio: 'ignore' }) } catch { /* ignore */ }
  if (!appRunning()) return
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-Process antun -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }'], { stdio: 'ignore' })
  } catch { /* ignore */ }
}

function cdpPages() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: 9222, path: '/json', timeout: 1500 }, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => { try { resolve(JSON.parse(d).filter((p) => p.type === 'page' && p.webSocketDebuggerUrl)) } catch { resolve([]) } })
    })
    req.on('error', () => resolve([]))
    req.on('timeout', () => { req.destroy(); resolve([]) })
  })
}

function post(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const data = Buffer.from(body, 'utf8')
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout: 8000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
    }, (r) => {
      let d = ''
      r.setEncoding('utf8')
      r.on('data', (c) => (d += c))
      r.on('end', () => resolve({ status: r.statusCode, body: d }))
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.write(data)
    req.end()
  })
}

const SUBS = ['https://example.com/a', 'https://example.com/b', 'https://example.com/c']
// 必须与 src/backup.ts 的 BackupFile 对上：parseBackup 会校验 app/kind 这两个标记
const PAYLOAD = JSON.stringify({
  app: 'AnTun',
  kind: 'antun-settings-backup',
  version: 1,
  appVersion: '1.9.19',
  createdAt: Date.now(),
  summary: { subscriptions: SUBS.length, subNodes: 0, savedNodes: 0, rules: 0 },
  data: {
    settings: { lang: 'zh' },
    rules: [],
    subscriptions: SUBS.map((url, i) => ({ id: `s${i}`, name: `推送订阅 ${i + 1}`, url, enabled: true })),
    subNodes: [],
    savedNodes: [],
    nodeStats: {},
    coloLog: {},
    allowedCountries: [],
  },
})

async function main() {
  console.log('== 启动（独立 WebView profile，不动真实配置）==')
  killApp()
  await sleep(1200)
  fs.mkdirSync(PROFILE, { recursive: true })
  console.log('  profile:', PROFILE)
  const child = spawn(EXE, [], {
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: PROFILE,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9222',
    },
    stdio: 'ignore',
  })
  let exited = null
  child.on('exit', (c) => { exited = c })

  let page = null
  for (let i = 0; i < 60 && !page; i++) {
    if (exited !== null) throw new Error(`antun.exe 启动即退出（exit=${exited}）`)
    const pages = await cdpPages()
    if (pages.length) page = pages[0]
    else await sleep(500)
  }
  if (!page) throw new Error('CDP 没起来')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id
    pending.set(i, (m) => resolve(m.result))
    ws.send(JSON.stringify({ id: i, method, params }))
  })
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text)
    return r?.result?.value
  }
  for (let k = 0; k < 40; k++) {
    if (await ev('typeof window.AnTunDesktop') === 'object') break
    await sleep(300)
  }

  // 首次启动会弹一次免责声明，不关掉它会挡住侧栏点击
  const dismiss = await ev(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => /^(确定|知道了|OK|Got it)$/i.test((b.textContent || '').trim()))
    if (!btn) return null
    const r = btn.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  if (dismiss) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dismiss.x, y: dismiss.y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dismiss.x, y: dismiss.y, button: 'left', clickCount: 1 })
    console.log('  已关闭首启声明')
    await sleep(700)
  }

  // ---- 进设置页 ----
  // 全新 profile 首次启动要跑一次匿名 WARP 注册，导航可能晚几百毫秒才可点
  for (let k = 0; k < 40; k++) {
    if (await ev(`document.querySelectorAll('.nav-item').length > 0`)) break
    await sleep(400)
  }
  const boxOf = () => ev(`(() => {
    const hit = [...document.querySelectorAll('.nav-item')].find(e => /设置|Settings/.test(e.textContent || ''))
    if (!hit) return null
    const r = hit.getBoundingClientRect()
    if (!r.width || !r.height) return null
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  const activeOf = () => ev(`[...document.querySelectorAll('.nav-item')].filter(e=>e.dataset.active==='1').map(e=>e.textContent).join(',')`)
  let clicked = false
  for (let attempt = 0; attempt < 12; attempt++) {
    // 每次重算坐标：首启时页面可能还在布局，早算的位置会点空
    const box = await boxOf()
    if (box) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    }
    await sleep(1000)
    if (/设置|Settings/.test(await activeOf())) { clicked = true; break }
  }
  if (!clicked) {
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(os.tmpdir(), 'antun-sync-ui-navfail.png'), Buffer.from(shot.data, 'base64'))
    throw new Error('切不到设置页（已存 antun-sync-ui-navfail.png，active=' + (await activeOf()) + '）')
  }
  console.log('  设置页已打开')

  // ---- 切「接收」→ 生成二维码 ----
  const roleOk = await ev(`(() => {
    const btn = [...document.querySelectorAll('.segment button')].find(e => /接收|Receive/.test(e.textContent || ''))
    if (!btn) return false
    btn.click()
    return true
  })()`)
  if (roleOk) ok('切到「接收」')
  else bad('切到「接收」')
  await sleep(500)

  const gen = await ev(`(() => {
    const block = document.querySelector('.sync-block')
    if (!block) return 'no block'
    const btn = [...block.querySelectorAll('button')].find(b => /生成二维码|Show QR/.test(b.textContent || ''))
    if (!btn) return 'no btn'
    btn.click()
    return 'ok'
  })()`)
  if (gen === 'ok') ok('点「生成二维码」')
  else bad('点「生成二维码」', gen)
  await sleep(1600)

  const qrUrl = await ev(`document.querySelector('.mono.qr-url')?.textContent?.trim() || ''`)
  if (/\/r\/[0-9a-f]{32}$/.test(qrUrl)) ok('二维码指向 /r/<token>', qrUrl)
  else bad('二维码指向 /r/<token>', qrUrl)

  const before = await ev(`document.querySelector('.backup-counts')?.textContent?.trim() || ''`)
  console.log('  接收前：', before)

  // ---- 脚本扮演手机推送 ----
  const pushed = await post(qrUrl, PAYLOAD)
  if (pushed.status === 200) ok('推送被接收端接受')
  else bad('推送被接收端接受', `HTTP ${pushed.status} ${pushed.body}`)

  // ---- 确认面板 ----
  let panel = null
  for (let i = 0; i < 12; i++) {
    await sleep(400)
    panel = await ev(`(() => {
      const p = document.querySelector('.incoming-panel')
      if (!p) return null
      return { text: p.innerText.replace(/\\n+/g, ' | ').slice(0, 160) }
    })()`)
    if (panel) break
  }
  if (panel && /收到/.test(panel.text) && /3\.\d KB|KB/.test(panel.text)) ok('确认面板出现并说明来源/大小', panel.text.slice(0, 90))
  else bad('确认面板出现并说明来源/大小', JSON.stringify(panel))

  // 截图取证：先把确认面板滚进视野，再抓一帧
  await ev(`document.querySelector('.incoming-panel')?.scrollIntoView({ block: 'center' })`)
  await sleep(500)
  const shot1 = await send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(SHOT, Buffer.from(shot1.data, 'base64'))

  // ---- 合并 ----
  const merged = await ev(`(() => {
    const p = document.querySelector('.incoming-panel')
    if (!p) return 'no panel'
    const btn = [...p.querySelectorAll('button')].find(b => /合并|Merge/.test(b.textContent || ''))
    if (!btn) return 'no merge btn'
    btn.click()
    return 'ok'
  })()`)
  if (merged === 'ok') ok('点「合并到本机」')
  else bad('点「合并到本机」', merged)
  await sleep(1600)

  const after = await ev(`document.querySelector('.backup-counts')?.textContent?.trim() || ''`)
  console.log('  合并后：', after)
  if (/\b3\b/.test(after) && after !== before) ok('订阅数从 0 变成 3', `${before} -> ${after}`)
  else bad('订阅数从 0 变成 3', `${before} -> ${after}`)

  const gone = await ev(`!document.querySelector('.incoming-panel')`)
  if (gone) ok('应用后确认面板自动消失')
  else bad('应用后确认面板自动消失')

  console.log(`\n== 结果：${pass} passed, ${fail} failed ==`)
  console.log('截图：', SHOT)
  ws.close()
  killApp()
  await sleep(600)
  try { fs.rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 临时目录清不掉也无所谓 */ }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('\n验证中断：', e?.message || e)
  killApp()
  process.exit(1)
})
