// 1.9.17 本地存储加密验证：连 WebView2 CDP，检查密钥获取与密文落盘
const http = require('http')
const PORT = 9222
const getJson = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''
    r.on('data', (c) => (b += c))
    r.on('end', () => res(JSON.parse(b)))
  }).on('error', rej)
})

async function main() {
  const list = await getJson('/json')
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('no page target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('ws open timeout')), 8000)
    ws.addEventListener('open', () => { clearTimeout(timer); res() })
    ws.addEventListener('error', () => { clearTimeout(timer); rej(new Error('ws error')) })
  })
  let seq = 0
  const pend = new Map()
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) }
  })
  const send = (method, params = {}, timeoutMs = 15000) => new Promise((res, rej) => {
    const id = ++seq
    const timer = setTimeout(() => { pend.delete(id); rej(new Error(`${method} timeout`)) }, timeoutMs)
    pend.set(id, (m) => { clearTimeout(timer); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result) })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error('JS: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result?.value
  }

  console.log('url           :', page.url)
  console.log('isSecureCtx   :', await ev('window.isSecureContext'))
  console.log('subtle        :', await ev('!!(window.crypto && window.crypto.subtle)'))
  console.log('getStorageKey :', await ev('typeof window.AnTunDesktop?.getStorageKey'))
  console.log('key length    :', await ev('window.AnTunDesktop.getStorageKey().then(k => k.length).catch(e => "ERR:" + e.message)'))
  console.log('stored head   :', await ev('(localStorage.getItem("antun-prefs") || "").slice(0, 48)'))
  console.log('sealed?       :', await ev('(localStorage.getItem("antun-prefs") || "").startsWith("ENC1:")'))
  // 触发一次真实的状态写入（切换页面），验证新值同样以密文落盘
  await ev(`(async () => {
    const nav = document.querySelectorAll('nav button, .nav-item, [data-page]');
    if (nav.length > 1) nav[1].click();
    return nav.length;
  })()`)
  await new Promise((r) => setTimeout(r, 1500))
  console.log('after head    :', await ev('(localStorage.getItem("antun-prefs") || "").slice(0, 48)'))
  console.log('after sealed? :', await ev('(localStorage.getItem("antun-prefs") || "").startsWith("ENC1:")'))
  console.log('plain leak    :', await ev('(localStorage.getItem("antun-prefs") || "").includes("privateKey")'))
  ws.close()
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1) })
