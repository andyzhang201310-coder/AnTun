/**
 * 验证「连接状态下也能更新」：按钮不再禁用，点击后先断开并还原系统代理，再下载。
 *
 * 用法（exe 需带调试端口与假清单启动）：
 *   ANTUN_UPDATE_MANIFEST=D:/VSCode/AnTun/.tmp-rel/fake-manifest.json \
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 \
 *   ./src-tauri/target/release/AnTun.exe
 *   node scripts/verify-app-update-disconnect.cjs
 *
 * 假清单的 asset 指向 127.0.0.1:1，下载必然失败，所以不会真的安装。
 */
const http = require('http')

const PORT = process.env.CDP_PORT || 9222

function getJson(path) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${PORT}${path}`, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => { try { resolve(JSON.parse(d)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function findPage() {
  for (let i = 0; i < 40; i++) {
    try {
      const pages = await getJson('/json')
      const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl)
      if (page) return page
    } catch { /* 还没起来 */ }
    await sleep(500)
  }
  throw new Error('未找到应用页面（调试端口未就绪）')
}

async function main() {
  const page = await findPage()
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  await new Promise((r) => (ws.onopen = r))

  const ev = (expression) => new Promise((resolve, reject) => {
    const msgId = ++id
    pending.set(msgId, (m) => {
      if (m.result?.exceptionDetails) reject(new Error(m.result.exceptionDetails.text))
      else resolve(m.result?.result?.value)
    })
    ws.send(JSON.stringify({ id: msgId, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })

  const click = (text) => ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.trim()===${JSON.stringify(text)});if(!b)return 'missing';b.click();return 'clicked'})()`)

  // 关掉首启提示，避免遮住按钮
  await ev(`localStorage.setItem('antun-notice-seen','1'); true`)
  await ev(`document.querySelector('.btn-block')?.click(); true`)
  await sleep(400)

  // 1) 建链：首页点「连接」，等状态翻到已连接
  await click('首页')
  await sleep(300)
  const connectClicked = await click('连接')
  let connected = false
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    const txt = await ev(`document.body.innerText`)
    if (/已连接|Connected/.test(txt) && /断开/.test(txt)) { connected = true; break }
  }

  // 2) 进「关于」页：记下按钮的禁用状态与文案
  await click('关于')
  await sleep(1200)
  const before = await ev(`(()=>{
    const btns=[...document.querySelectorAll('button')];
    const b=btns.find(x=>/下载并安装|断开并更新|Download/.test(x.innerText));
    return JSON.stringify({
      connected: document.body.innerText.includes('断开'),
      text: b ? b.innerText.trim() : null,
      disabled: b ? b.disabled : null,
      title: b ? b.getAttribute('title') : null,
      hasNewer: document.body.innerText.includes('1.9.8'),
    })
  })()`)

  // 3) 点更新：应先出现「正在断开连接并还原系统代理…」，再因为假地址失败
  const clicked = await ev(`(()=>{
    const b=[...document.querySelectorAll('button')].find(x=>/下载并安装|断开并更新/.test(x.innerText));
    if(!b) return 'missing'; if(b.disabled) return 'disabled'; b.click(); return 'clicked'
  })()`)

  const samples = []
  for (const wait of [600, 1500, 4000]) {
    await sleep(wait)
    samples.push(await ev(`(document.body.innerText.match(/正在断开连接并还原系统代理|正在下载|更新失败|已断开|下载失败[^\\n]*/g)||[]).join(' | ')`))
  }

  // 4) 断言：断开后连接状态确实被清掉（说明还原代理跑过）
  const after = await ev(`JSON.stringify({
    stillConnected: /已连接/.test(document.body.innerText) && !/未连接/.test(document.body.innerText),
    body: (document.body.innerText.match(/更新失败[^\\n]*|正在断开[^\\n]*|下载失败[^\\n]*/g)||[]).join(' | '),
  })`)

  console.log(JSON.stringify({ connectClicked, connected, before: JSON.parse(before), clicked, samples, after: JSON.parse(after) }, null, 2))
  ws.close()
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1) })
