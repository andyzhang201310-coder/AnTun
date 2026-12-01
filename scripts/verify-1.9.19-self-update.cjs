/**
 * 真实自更新 e2e：本机装的 1.9.18 → 线上 1.9.19。
 *
 * 验的是**签名链在跨版本升级上真的生效**：客户端读 latest release 的 update.json + .sig，
 * 用内嵌公钥验签，通过才下载安装。任何一环失败都会停在界面上的错误文案。
 *
 * 做法：CDP 连页面 → 进「关于」→ 点「检查更新」→ 点「下载并安装」→ 等进程退出 →
 * 读安装目录 exe 的 ProductVersion 确认变成 1.9.19。
 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const { spawn, execFileSync } = require('child_process')

const EXE = path.join(process.env.LOCALAPPDATA, 'AnTun', 'antun.exe')
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fileVersion() {
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item '${EXE}').VersionInfo.ProductVersion`],
      { encoding: 'utf8' },
    )
    return out.trim()
  } catch {
    return '?'
  }
}

function appRunning() {
  try {
    return /antun\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq antun.exe', '/NH'], { encoding: 'utf8' }))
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
    execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process antun -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }'],
      { stdio: 'ignore' },
    )
  } catch {
    /* ignore */
  }
}

function getJson(p) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 2000 }, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => {
        try {
          resolve(JSON.parse(d))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => req.destroy(new Error('timeout')))
  })
}

async function connect() {
  for (let i = 0; i < 40; i++) {
    const pages = await getJson('/json')
    const page = (pages || []).find((p) => p.type === 'page' && p.webSocketDebuggerUrl)
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((r) => (ws.onopen = r))
      const pending = new Map()
      let id = 0
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.id && pending.has(m.id)) {
          pending.get(m.id)(m)
          pending.delete(m.id)
        }
      }
      return { ws, send: (method, params) => new Promise((resolve) => {
        const i = ++id
        pending.set(i, resolve)
        ws.send(JSON.stringify({ id: i, method, params: params || {} }))
      }) }
    }
    await sleep(500)
  }
  throw new Error('CDP 连不上')
}

let pass = 0
let fail = 0
function check(ok, label, extra) {
  if (ok) {
    pass++
    console.log('  PASS ', label, extra ? `— ${extra}` : '')
  } else {
    fail++
    console.log('  FAIL ', label, extra ? `— ${extra}` : '')
  }
}

async function main() {
  console.log('起始版本:', fileVersion())
  const before = fileVersion()
  killApp()
  await sleep(1200)

  const child = spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
    detached: false,
    stdio: 'ignore',
  })
  let exited = null
  child.on('exit', (c) => (exited = c))

  const { ws, send } = await connect()
  const ev = async (expr, ms = 4000) => {
    const r = await Promise.race([
      send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      sleep(ms).then(() => null),
    ])
    if (!r || r.result?.exceptionDetails) return null
    return r.result?.result?.value
  }

  // 首启可能有免责声明
  await sleep(2500)
  const dismiss = await ev(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /^(确定|知道了|OK|Got it)$/i.test((x.textContent||'').trim()))
    if (!b) return null
    const r = b.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }
  })()`)
  if (dismiss) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dismiss.x, y: dismiss.y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dismiss.x, y: dismiss.y, button: 'left', clickCount: 1 })
    await sleep(800)
  }

  // 进「关于」
  const boxOf = () => ev(`(() => {
    const hit = [...document.querySelectorAll('.nav-item')].find(e => /关于|About/.test(e.textContent || ''))
    if (!hit) return null
    const r = hit.getBoundingClientRect()
    if (!r.width || !r.height) return null
    return { x: r.x + r.width/2, y: r.y + r.height/2 }
  })()`)
  let onAbout = false
  for (let i = 0; i < 10; i++) {
    const b = await boxOf()
    if (b) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    }
    await sleep(900)
    if (/关于|About/.test((await ev(`document.querySelector('.page-title, h1, .topbar-title')?.textContent || document.body.innerText.slice(0, 200)`)) || '')) {
      onAbout = true
      break
    }
  }
  check(onAbout, '进到「关于」页')

  const clickByText = async (re) => {
    const b = await ev(`(() => {
      const el = [...document.querySelectorAll('button')].find(x => ${re}.test((x.textContent||'').trim()))
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width/2, y: r.y + r.height/2, t: (el.textContent||'').trim() }
    })()`)
    if (!b) return null
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    return b.t
  }

  let t1 = null
  for (let i = 0; i < 15 && !t1; i++) {
    t1 = await clickByText('/检查更新|Check for updates/')
    if (!t1) await sleep(800)
  }
  check(!!t1, '点了「检查更新」', t1 || '找不到可点的按钮')

  // 等检查结果：要么出现新版本号，要么报错
  let saw = null
  for (let i = 0; i < 40; i++) {
    await sleep(700)
    const txt = (await ev(`document.body.innerText`)) || ''
    if (/1\.9\.19/.test(txt) && /下载并安装|Download/.test(txt)) {
      saw = 'new-version'
      break
    }
    if (/签名无效|验签|清单获取失败|检查失败|网络/.test(txt) && /重试|检查更新/.test(txt)) {
      saw = 'error'
      break
    }
  }
  check(saw === 'new-version', '检查到线上 1.9.19（清单验签通过）', saw || '超时')

  if (saw !== 'new-version') {
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    if (shot?.result?.data) fs.writeFileSync(path.join(require('os').tmpdir(), 'antun-update-check.png'), Buffer.from(shot.result.data, 'base64'))
    ws.close()
    killApp()
    console.log(`\n== 结果：${pass} passed, ${fail} failed ==`)
    process.exit(1)
  }

  const t2 = await clickByText('/下载并安装|Download/')
  check(!!t2, '点了「下载并安装」', t2 || '')

  // 等进程退出（安装器会杀进程）或界面出现错误
  let installed = false
  for (let i = 0; i < 180; i++) {
    await sleep(1000)
    // 只看提示行：整页文本里含着「校验 SHA256 后静默覆盖安装」这句说明，扫全文必然误判
    const msg = await ev(`document.querySelector('.msg-line')?.textContent || ''`)
    if (msg && /失败|无效|错误|拒绝/.test(msg)) {
      console.log('  界面报错:', msg)
      break
    }
    const pct = await ev(`document.querySelector('.update-progress .pct')?.textContent || ''`)
    if (i % 10 === 0 && i > 0) console.log(`  t=${i}s 进度=${pct || '—'}`)
    if (exited !== null || !appRunning()) {
      installed = true
      break
    }
  }
  check(installed, '安装触发，进程退出', exited !== null ? `exit=${exited}` : '')

  await sleep(6000)
  const after = fileVersion()
  check(after !== before && /1\.9\.19/.test(after), '安装目录 exe 已升级', `${before} -> ${after}`)

  // 安装完成后 helper 应该把应用重新拉起
  let relaunched = false
  for (let i = 0; i < 20; i++) {
    if (appRunning()) {
      relaunched = true
      break
    }
    await sleep(1000)
  }
  check(relaunched, '安装后应用自动重启')

  try {
    ws.close()
  } catch {}
  killApp()
  console.log(`\n== 结果：${pass} passed, ${fail} failed ==`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('脚本异常:', e.message)
  killApp()
  process.exit(1)
})
