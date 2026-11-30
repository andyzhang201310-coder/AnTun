/**
 * 实测「下载进度 → SHA256 校验 → 静默安装」整条链路（不换网络环境，用本机托管的安装包）。
 *
 * 前置：
 *   ANTUN_UPDATE_MANIFEST=<fake-manifest.json，asset 指向 http://127.0.0.1:8899/...>
 *   python -m http.server 8899（在 nsis 产物目录）
 *   exe 带 --remote-debugging-port=9222 启动
 *
 * 期望：进度条出现递增百分比与字节数 → 「正在安装，应用即将重启」 → 进程退出 → NSIS /R 重新拉起。
 */
const http = require('http')

const PORT = process.env.CDP_PORT || 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function getJson(path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path, timeout: 2000 }, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => { try { resolve(JSON.parse(d)) } catch (e) { reject(e) } })
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(new Error('timeout')) })
  })
}

async function main() {
  const pages = await getJson('/json')
  const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl)
  if (!page) throw new Error('未找到应用页面')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  await new Promise((r) => (ws.onopen = r))

  const ev = (expression, timeoutMs = 2000) => new Promise((resolve) => {
    const msgId = ++id
    const timer = setTimeout(() => { pending.delete(msgId); resolve(null) }, timeoutMs)
    pending.set(msgId, (m) => {
      clearTimeout(timer)
      if (m.result?.exceptionDetails) resolve(null)
      else resolve(m.result?.result?.value)
    })
    try {
      ws.send(JSON.stringify({ id: msgId, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    } catch { clearTimeout(timer); resolve(null) }
  })

  // 进「关于」页
  await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='关于');if(b)b.click();return !!b})()`)
  await sleep(1200)

  const before = await ev(`(()=>{
    const b=[...document.querySelectorAll('button')].find(x=>/下载并安装|断开并更新/.test(x.innerText));
    return JSON.stringify({ text: b?b.innerText.trim():null, disabled: b?b.disabled:null })
  })()`)

  const clicked = await ev(`(()=>{
    const b=[...document.querySelectorAll('button')].find(x=>/下载并安装|断开并更新/.test(x.innerText));
    if(!b) return 'missing'; if(b.disabled) return 'disabled'; b.click(); return 'clicked'
  })()`)

  // 采样进度：百分比 / 提示语 / 字节
  const samples = []
  let exited = false
  for (let i = 0; i < 90; i++) {
    await sleep(400)
    const s = await ev(`(()=>{
      const pct=document.querySelector('.update-progress .pct')?.innerText||'';
      const meta=document.querySelector('.bar-meta')?.innerText.replace(/\\n/g,' ')||'';
      return JSON.stringify({pct, meta})
    })()`, 1200)
    if (s === null) { exited = true; break }
    const val = JSON.parse(s)
    if (samples.length === 0 || samples[samples.length - 1].pct !== val.pct) samples.push(val)
  }

  console.log(JSON.stringify({ before: JSON.parse(before), clicked, exitedDuringWatch: exited, samples: samples.slice(0, 40) }, null, 2))
  try { ws.close() } catch {}
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1) })
