/**
 * 局域网同步协议端到端验证（1.9.19）。
 *
 * 覆盖 Karing 式四格里与服务端有关的三格，以及两条安全边界：
 *   1. recv 模式：对方 POST 推过来 → 状态出现 received → take 取到原文
 *   2. recv 模式：GET 下载地址应 404（接收端不提供拉取）
 *   3. send 模式：GET 拿到本机备份，内容与下发的一致
 *   4. send 模式：POST 应 405（发送端不接受推送）
 *   5. 推送空内容 / 非 JSON → 400，且服务不被污染
 *   6. 收完即停：take 之后服务已关闭，端口不可再连
 *
 * 用法：node scripts/verify-1.9.19-lan-sync.cjs
 * 前置：`npm run tauri:build` 已产出 release 二进制。
 */
const http = require('http')
const { spawn, execFileSync } = require('child_process')

const EXE = 'D:/VSCode/AnTun/src-tauri/target/release/antun.exe'
const CDP_PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0

function ok(name, detail = '') {
  pass++
  console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`)
}
function bad(name, detail = '') {
  fail++
  console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`)
}

function appRunning() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq antun.exe', '/NH'], { encoding: 'utf8' })
    return /antun\.exe/i.test(out)
  } catch {
    return false
  }
}

function killApp() {
  try {
    execFileSync('taskkill', ['/F', '/T', '/IM', 'antun.exe'], { stdio: 'ignore' })
  } catch {
    /* 本来就没在跑 */
  }
  if (!appRunning()) return
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-Process antun -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }'], { stdio: 'ignore' })
  } catch {
    /* ignore */
  }
}

function cdpPages() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: CDP_PORT, path: '/json', timeout: 2000 }, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => {
        try {
          resolve(JSON.parse(d).filter((p) => p.type === 'page' && p.webSocketDebuggerUrl))
        } catch {
          resolve([])
        }
      })
    })
    req.on('error', () => resolve([]))
    req.on('timeout', () => { req.destroy(); resolve([]) })
  })
}

async function connectCdp() {
  for (let i = 0; i < 40; i++) {
    const pages = await cdpPages()
    if (pages.length) {
      const ws = new WebSocket(pages[0].webSocketDebuggerUrl)
      await new Promise((res, rej) => {
        ws.onopen = res
        ws.onerror = rej
      })
      let id = 0
      const pending = new Map()
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.id && pending.has(m.id)) {
          pending.get(m.id)(m)
          pending.delete(m.id)
        }
      }
      const evaluate = (expression) => new Promise((resolve, reject) => {
        const i = ++id
        pending.set(i, (m) => {
          const r = m.result
          if (r?.exceptionDetails) reject(new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '')))
          else resolve(r?.result?.value)
        })
        ws.send(JSON.stringify({
          id: i,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }))
      })
      // 等桥接挂上，否则 window.AnTunDesktop 还是 undefined
      for (let k = 0; k < 30; k++) {
        const t = await evaluate('typeof window.AnTunDesktop')
        if (t === 'object') return { ws, evaluate }
        await sleep(300)
      }
      throw new Error('页面起来了但 window.AnTunDesktop 一直是 undefined')
    }
    await sleep(500)
  }
  throw new Error('CDP 端口没起来（可能被单实例插件转发，或启动即退出）')
}

/** 直接说 HTTP：Node 侧扮演「另一台设备」 */
function request(url, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const data = body == null ? null : Buffer.from(body, 'utf8')
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      timeout: 8000,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
    }, (r) => {
      let d = ''
      r.setEncoding('utf8')
      r.on('data', (c) => (d += c))
      r.on('end', () => resolve({ status: r.statusCode, body: d }))
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    if (data) req.write(data)
    req.end()
  })
}

async function main() {
  console.log('== 启动 antun.exe（走 release 构建，CDP 驱动）==')
  killApp()
  await sleep(1000)
  const child = spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` },
    detached: false,
    stdio: 'ignore',
  })
  let exited = null
  child.on('exit', (c) => { exited = c })

  let cdp
  try {
    cdp = await connectCdp()
  } catch (e) {
    killApp()
    throw e
  }
  const ev = cdp.evaluate
  console.log('  桥接就绪')

  const call = (expr) => ev(`(async () => { ${expr} })()`)

  // ---- 场景 1：接收端，POST 推过来 ----
  console.log('\n== 1. 接收（recv）：POST 推送 ==')
  const sample = JSON.stringify({
    kind: 'antun-settings-backup',
    version: 1,
    exportedAt: Math.floor(Date.now() / 1000),
    data: { subscriptions: [{ id: 's1', url: 'https://example.com/sub?token=abc' }], subNodes: [], savedNodes: [], rules: [], settings: { lang: 'zh' } },
  })
  const recv = await call(`
    const info = await window.AnTunDesktop.syncListenStart('recv', null, 120)
    return { url: info.url, mode: info.mode, listening: info.listening }
  `)
  if (recv?.mode === 'recv' && recv.listening) ok('recv 服务已启动', recv.url)
  else bad('recv 服务已启动', JSON.stringify(recv))

  if (!/\/r\//.test(recv.url)) bad('二维码路径应为 /r/<token>', recv.url)

  // 接收端的下载地址不该存在
  const pullOnRecv = await request(recv.url.replace(/\/r\//, '/p/') + '/antun-backup.json')
  if (pullOnRecv.status === 404) ok('recv 模式不提供下载（404）')
  else bad('recv 模式不提供下载', `HTTP ${pullOnRecv.status}`)

  const pushed = await request(recv.url, { method: 'POST', body: sample })
  if (pushed.status === 200) ok('推送被接受（200）')
  else bad('推送被接受', `HTTP ${pushed.status} ${pushed.body.slice(0, 80)}`)

  await sleep(400)
  const st1 = await call(`
    const s = await window.AnTunDesktop.syncListenStatus()
    return s ? { listening: s.listening, got: s.received ? s.received.bytes : 0, peer: s.received ? s.received.peer : '' } : null
  `)
  if (st1 && st1.got === Buffer.byteLength(sample)) ok('状态里出现 received', `${st1.got} B from ${st1.peer}`)
  else bad('状态里出现 received', JSON.stringify(st1))
  if (st1 && st1.listening === false) ok('收到后自动停止监听')
  else bad('收到后自动停止监听', JSON.stringify(st1))

  const taken = await call(`
    const t = await window.AnTunDesktop.syncListenTake()
    return t
  `)
  if (taken === sample) ok('take 取到的正文与推送内容一致')
  else bad('take 取到的正文与推送内容一致', `len=${(taken || '').length} vs ${sample.length}`)

  const again = await call(`
    const t = await window.AnTunDesktop.syncListenTake()
    return t
  `)
  if (again == null) ok('重复 take 返回 null（一次性）')
  else bad('重复 take 返回 null', String(again).slice(0, 40))

  // ---- 场景 2：发送端，GET 拉取 ----
  console.log('\n== 2. 发送（send）：GET 拉取 ==')
  const send = await call(`
    const payload = ${JSON.stringify(sample)}
    const info = await window.AnTunDesktop.syncListenStart('send', payload, 120)
    return { url: info.url, mode: info.mode, bytes: info.bytes }
  `)
  if (send?.mode === 'send') ok('send 服务已启动', send.url)
  else bad('send 服务已启动', JSON.stringify(send))
  if (/\/p\//.test(send.url)) ok('二维码路径为 /p/<token>')
  else bad('二维码路径为 /p/<token>', send.url)

  const docUrl = send.url.replace(/\/$/, '') + '/antun-backup.json'
  const pulled = await request(docUrl)
  if (pulled.status === 200 && pulled.body === sample) ok('拉取内容与下发的一致', `${pulled.body.length} B`)
  else bad('拉取内容与下发的一致', `HTTP ${pulled.status} len=${pulled.body.length}`)

  const page = await request(send.url)
  if (page.status === 200 && /AnTun/.test(page.body)) ok('二维码落地页可打开（浏览器扫码兜底）')
  else bad('二维码落地页可打开', `HTTP ${page.status}`)

  // ---- 场景 3：方向错配 ----
  console.log('\n== 3. 方向错配与坏输入 ==')
  const postOnSend = await request(send.url.replace(/\/p\//, '/r/'), { method: 'POST', body: sample })
  if (postOnSend.status === 405) ok('send 模式拒绝推送（405）')
  else bad('send 模式拒绝推送', `HTTP ${postOnSend.status}`)

  const recv2 = await call(`
    const info = await window.AnTunDesktop.syncListenStart('recv', null, 120)
    return { url: info.url }
  `)
  const emptyPost = await request(recv2.url, { method: 'POST', body: '' })
  if (emptyPost.status === 400) ok('空推送被拒（400）')
  else bad('空推送被拒', `HTTP ${emptyPost.status}`)

  const htmlPost = await request(recv2.url, { method: 'POST', body: '<html>not a backup</html>' })
  if (htmlPost.status === 400) ok('非 JSON 推送被拒（400）')
  else bad('非 JSON 推送被拒', `HTTP ${htmlPost.status}`)

  const stillClean = await call(`
    const s = await window.AnTunDesktop.syncListenStatus()
    return s ? { listening: s.listening, got: s.received ? s.received.bytes : 0 } : null
  `)
  if (stillClean && stillClean.listening === true && stillClean.got === 0) ok('坏输入没有污染状态，服务继续听')
  else bad('坏输入没有污染状态', JSON.stringify(stillClean))

  const stopAll = await call(`
    await window.AnTunDesktop.syncListenStop()
    const s = await window.AnTunDesktop.syncListenStatus()
    return s
  `)
  if (stopAll == null) ok('手动停止后状态为空')
  else bad('手动停止后状态为空', JSON.stringify(stopAll))

  // ---- 场景 4：端口确实释放 ----
  console.log('\n== 4. 端口释放 ==')
  let portDead = false
  try {
    await request(recv2.url, { method: 'POST', body: sample })
  } catch {
    portDead = true
  }
  if (portDead) ok('停止后端口不可再连')
  else bad('停止后端口不可再连', '仍然连得上')

  console.log(`\n== 结果：${pass} passed, ${fail} failed ==`)
  cdp.ws.close()
  killApp()
  await sleep(600)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('\n验证中断：', e?.message || e)
  killApp()
  process.exit(1)
})
