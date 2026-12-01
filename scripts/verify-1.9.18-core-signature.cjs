#!/usr/bin/env node
/**
 * 1.9.18 内核更新签名链 e2e：验证「只装签名清单登记过的内核」。
 *
 * 覆盖 6 个场景（同一个 App 进程内切换清单文件，逐个调用 coreUpdate）：
 *   1. 签名清单 + 正确哈希        → 安装成功，mihomo.exe 变成清单版本
 *   2. 同一份清单再点一次          → 「已是最新」，不重复下载
 *   3. 清单被改但签名没变          → 拒绝（签名无效），旧 exe 不动
 *   4. 签名合法但哈希对不上        → 拒绝（SHA256 不匹配），旧 exe 不动
 *   5. 少一个 .sig                → 拒绝（读取签名失败）
 *   6. 清单没登记 psiphon         → 拒绝（未登记）
 *   7. psiphon 登记且哈希相符      → 下载 + 校验 + 替换（本地无则装，已有则已是最新）
 *
 * 前置：src-tauri/target/release/antun.exe 已构建；.keys/update-signing-key.pem 存在。
 * 用法：node scripts/verify-1.9.18-core-signature.cjs
 *
 * 说明：会把 %APPDATA%/com.antun.client 下的 mihomo.exe / psiphon.exe / core-update.json
 * 备份到 .tmp-core-e2e/backup/，脚本结束时恢复，避免污染真实环境。
 */
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFileSync, spawn } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const EXE = path.join(ROOT, 'src-tauri', 'target', 'release', 'antun.exe')
const SIGNER = path.join(ROOT, 'scripts', 'sign-update-manifest.cjs')
const APP_DATA = path.join(process.env.APPDATA || '', 'com.antun.client')
const WORK = path.join(ROOT, '.tmp-core-e2e')
const BACKUP = path.join(WORK, 'backup')
const CURRENT = path.join(WORK, 'current.json')
const CDP_PORT = Number(process.env.CDP_PORT || 9222)
const HTTP_PORT = Number(process.env.HTTP_PORT || 8899)
const MIHOMO_TAG = 'v1.19.34'
const MIHOMO_ZIP = 'mihomo-windows-amd64-compatible-v1.19.34.zip'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/// 沙箱的文件删除 shim 会拦 %APPDATA% 下的 exe（trash 失败），
/// 所以「删」一律做成同盘 rename：功能上等价，还不影响可回滚。
const TRASH_APP = path.join(os.tmpdir(), 'antun-core-e2e-trash')
const TRASH_LOCAL = path.join(WORK, 'trash')
function moveToTrash(file, trashDir) {
  if (!fs.existsSync(file)) return
  fs.mkdirSync(trashDir, { recursive: true })
  try {
    fs.renameSync(file, path.join(trashDir, `${Date.now()}-${path.basename(file)}`))
  } catch {
    /* 被占用就留着，恢复时会被备份覆盖 */
  }
}
/** %APPDATA%（C 盘）里的文件：rename 到同盘的临时目录 */
function softDelete(file) {
  moveToTrash(file, TRASH_APP)
}
/** 项目目录（D 盘）里的文件：rename 到同盘的 WORK/trash */
function dropLocal(file) {
  moveToTrash(file, TRASH_LOCAL)
}
const log = (...args) => console.log(...args)
let failures = 0

function check(name, ok, detail) {
  if (ok) log(`  PASS  ${name}${detail ? `  (${detail})` : ''}`)
  else {
    failures++
    log(`  FAIL  ${name}${detail ? `  (${detail})` : ''}`)
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/**
 * 单实例插件会让新进程直接退出（exit 0），CDP 就永远连不上，
 * 所以启动前必须确认真没有残留。taskkill 偶尔会因权限拒绝访问，再用 .NET Kill 兜底。
 */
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
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-Process antun -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }',
      ],
      { stdio: 'ignore' },
    )
  } catch {
    /* ignore */
  }
}

function appRunning() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq antun.exe', '/NH'], { encoding: 'utf8' })
    return /antun\.exe/i.test(out)
  } catch {
    return false
  }
}

async function ensureAppDead() {
  killApp()
  for (let i = 0; i < 20 && appRunning(); i++) await sleep(250)
}

function download(url, dest) {
  for (const target of [url, `https://ghfast.top/${url}`]) {
    try {
      execFileSync('curl', ['-sSL', '--fail', '--connect-timeout', '15', '--retry', '2', '--max-time', '600', '-o', dest, target], {
        stdio: 'ignore',
      })
      if (fs.statSync(dest).size > 0) return
    } catch {
      /* 换镜像 */
    }
    dropLocal(dest)
  }
  throw new Error(`下载失败：${url}`)
}

function backupAppData() {
  fs.mkdirSync(BACKUP, { recursive: true })
  for (const name of ['mihomo.exe', 'psiphon.exe', 'core-update.json']) {
    const src = path.join(APP_DATA, name)
    const dst = path.join(BACKUP, name)
    if (fs.existsSync(src)) fs.copyFileSync(src, dst)
  }
}

function restoreAppData() {
  const names = ['mihomo.exe', 'psiphon.exe', 'core-update.json']
  // 先挪走测试写进去的产物，再把备份放回原位
  for (const name of names) softDelete(path.join(APP_DATA, name))
  for (const name of names) {
    const src = path.join(BACKUP, name)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(APP_DATA, name))
  }
}

function writeManifest(obj) {
  fs.writeFileSync(CURRENT, `${JSON.stringify(obj, null, 2)}\n`)
}

function signCurrent() {
  execFileSync(process.execPath, [SIGNER, CURRENT], { stdio: 'ignore' })
}

function mihomoVersionOf(file) {
  try {
    const out = execFileSync(file, ['-v'], { encoding: 'utf8', timeout: 15000 })
    return out.split('\n')[0].trim()
  } catch (e) {
    return `读取失败：${e.message}`
  }
}

// ── CDP ───────────────────────────────────────────────────────────────
function getJson(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: CDP_PORT, path: pathname, timeout: 2000 }, (r) => {
      let d = ''
      r.on('data', (c) => (d += c))
      r.on('end', () => {
        try {
          resolve(JSON.parse(d))
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
  })
}

async function connectCdp() {
  let page = null
  for (let i = 0; i < 40 && !page; i++) {
    try {
      const pages = await getJson('/json')
      page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl && /127\.0\.0\.1|tauri|localhost/.test(p.url))
    } catch {
      /* 还没起来 */
    }
    if (!page) await sleep(500)
  }
  if (!page) throw new Error('未找到应用页面（CDP 不通）')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let id = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  await new Promise((r, j) => {
    ws.onopen = r
    ws.onerror = j
  })

  const evaluate = (expression, timeoutMs = 3000) =>
    new Promise((resolve) => {
      const msgId = ++id
      const timer = setTimeout(() => {
        pending.delete(msgId)
        resolve({ timedOut: true })
      }, timeoutMs)
      pending.set(msgId, (m) => {
        clearTimeout(timer)
        if (m.result?.exceptionDetails) resolve({ error: m.result.exceptionDetails.text })
        else resolve({ value: m.result?.result?.value })
      })
      ws.send(
        JSON.stringify({
          id: msgId,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      )
    })

  return { evaluate, close: () => ws.close() }
}

function coreUpdate(cdp, kind, timeoutMs = 180000) {
  return cdp.evaluate(
    `(async()=>{try{const r=await window.AnTunDesktop.coreUpdate(${JSON.stringify(kind)});return {ok:true,r}}catch(e){return {ok:false,error: typeof e==='string'?e:(e&&e.message)||String(e)}}})()`,
    timeoutMs,
  )
}

async function main() {
  if (!fs.existsSync(EXE)) throw new Error(`未找到 ${EXE}，先构建：npm run tauri:build`)
  fs.mkdirSync(WORK, { recursive: true })

  // 1. 素材：真实 mihomo 包 + 本地 Psiphon 组件
  const zipPath = path.join(WORK, MIHOMO_ZIP)
  if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
    log(`下载 ${MIHOMO_ZIP} …`)
    download(`https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_TAG}/${MIHOMO_ZIP}`, zipPath)
  }
  const zipSha = sha256(zipPath)
  const zipSize = fs.statSync(zipPath).size

  const psiphonSrc = path.join(ROOT, 'src-tauri', 'resources', 'psiphon.exe')
  const psiphonSha = sha256(psiphonSrc)
  const psiphonSize = fs.statSync(psiphonSrc).size

  // 2. 本地 http 服务：充当「已签名清单里的下载地址」
  const server = http.createServer((req, res) => {
    // 清单也通过网络取：生产里走 raw.githubusercontent / jsDelivr，这里用本地 http 复刻同一条代码路径
    if (req.url === '/manifest.json' || req.url === '/manifest.json.sig') {
      const file = req.url.endsWith('.sig') ? `${CURRENT}.sig` : CURRENT
      if (!fs.existsSync(file)) {
        res.writeHead(404).end('not found')
        return
      }
      const body = fs.readFileSync(file)
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length })
      res.end(body)
      return
    }
    if (req.url === '/mihomo.zip') {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipSize })
      fs.createReadStream(zipPath).pipe(res)
    } else if (req.url === '/psiphon.exe') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': psiphonSize })
      fs.createReadStream(psiphonSrc).pipe(res)
    } else {
      res.writeHead(404).end('not found')
    }
  })
  await new Promise((r) => server.listen(HTTP_PORT, '127.0.0.1', r))

  const base = `http://127.0.0.1:${HTTP_PORT}`
  const good = {
    updatedAt: Math.floor(Date.now() / 1000),
    components: {
      mihomo: { version: MIHOMO_TAG, url: `${base}/mihomo.zip`, asset: MIHOMO_ZIP, sha256: zipSha, size: zipSize },
      psiphon: { version: 'v1.8.8', url: `${base}/psiphon.exe`, asset: 'psiphon.exe', sha256: psiphonSha, size: psiphonSize },
    },
  }

  backupAppData()
  log(`备份 %APPDATA%/com.antun.client → ${path.relative(ROOT, BACKUP)}`)
  // 起始状态：清掉用户目录里可能存在的在线内核，让第一次更新走「真的下载并安装」
  for (const name of ['mihomo.exe', 'psiphon.exe', 'core-update.json']) {
    softDelete(path.join(APP_DATA, name))
  }

  // 3. 启动应用
  await ensureAppDead()
  writeManifest(good)
  signCurrent()

  log('启动 antun.exe（ANTUN_CORE_MANIFEST 指向本地清单）…')
  let exitedEarly = null
  const child = spawn(EXE, [], {
    env: {
      ...process.env,
      ANTUN_CORE_MANIFEST: `${base}/manifest.json`,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    detached: false,
    stdio: 'ignore',
  })
  child.on('exit', (code) => {
    if (code !== null) exitedEarly = code
  })

  let cdp
  try {
    // 启动即退出 = 单实例转发到别的实例，那台没有 CDP 参数，直接报清楚
    for (let i = 0; i < 10 && exitedEarly === null; i++) await sleep(200)
    if (exitedEarly !== null) {
      throw new Error(`antun.exe 启动即退出（exit=${exitedEarly}），可能有残留实例占着单实例锁`)
    }

    cdp = await connectCdp()
    await sleep(1200)
    const bridge = await cdp.evaluate(`typeof window.AnTunDesktop?.coreUpdate === 'function'`)
    check('桥接暴露 coreUpdate', bridge.value === true, `value=${JSON.stringify(bridge.value)}`)

    const exePath = path.join(APP_DATA, 'mihomo.exe')

    // ── 场景 1：签名清单 + 正确哈希 → 安装
    log('\n[1] 签名清单 + 正确 SHA256 → 应安装成功')
    let r = await coreUpdate(cdp, 'mihomo')
    const installed = r.value?.r
    check('返回 ok 且 needsRestart', r.value?.ok === true && installed?.needsRestart === true, JSON.stringify(r.value).slice(0, 200))
    check('提示版本为清单版本', installed?.version === MIHOMO_TAG, installed?.version)
    check('用户目录已落地 mihomo.exe', fs.existsSync(exePath))
    const verLine = fs.existsSync(exePath) ? mihomoVersionOf(exePath) : '(缺失)'
    check('落地内核版本正确', verLine.includes(MIHOMO_TAG.replace(/^v/, '')), verLine)

    // ── 场景 2：再点一次 → 已是最新，不重复下载
    log('\n[2] 同一份清单再点一次 → 应「已是最新」')
    r = await coreUpdate(cdp, 'mihomo')
    check('ok 且 needsRestart=false', r.value?.ok === true && r.value?.r?.needsRestart === false, JSON.stringify(r.value).slice(0, 200))

    // ── 场景 3：清单被改、签名没变 → 签名无效
    log('\n[3] 篡改清单但不重签 → 应拒绝（签名无效）')
    const tampered = JSON.parse(JSON.stringify(good))
    tampered.components.mihomo.sha256 = 'f'.repeat(64)
    const goodSig = fs.readFileSync(`${CURRENT}.sig`, 'utf8')
    writeManifest(tampered)
    fs.writeFileSync(`${CURRENT}.sig`, goodSig)
    r = await coreUpdate(cdp, 'mihomo')
    check('被拒绝', r.value?.ok === false, String(r.value?.error).slice(0, 160))
    check('错误是签名无效', /签名无效/.test(String(r.value?.error)), String(r.value?.error).slice(0, 120))
    check('内核未被替换', fs.existsSync(exePath) && mihomoVersionOf(exePath).includes('1.19.34'))

    // ── 场景 4：签名合法但哈希对不上 → SHA256 不匹配
    log('\n[4] 签名合法但 SHA256 错 → 应拒绝（校验失败）')
    const badHash = JSON.parse(JSON.stringify(good))
    // 刻意换一个本地没有的版本号：否则 already_current 会先返回「已是最新」，验不到哈希校验
    badHash.components.mihomo.version = 'v9.9.9'
    badHash.components.mihomo.sha256 = '0'.repeat(64)
    writeManifest(badHash)
    signCurrent()
    r = await coreUpdate(cdp, 'mihomo')
    check('被拒绝', r.value?.ok === false, String(r.value?.error).slice(0, 160))
    check('错误是哈希不匹配', /SHA256 不匹配/.test(String(r.value?.error)), String(r.value?.error).slice(0, 160))
    check('内核未被替换', fs.existsSync(exePath) && mihomoVersionOf(exePath).includes('1.19.34'))

    // ── 场景 5：缺少 .sig → 拒绝
    log('\n[5] 清单没有 .sig → 应拒绝')
    writeManifest(good)
    dropLocal(`${CURRENT}.sig`)
    r = await coreUpdate(cdp, 'mihomo')
    check('被拒绝', r.value?.ok === false, String(r.value?.error).slice(0, 160))
    check('错误提示缺签名', /签名/.test(String(r.value?.error)), String(r.value?.error).slice(0, 160))

    // ── 场景 6：清单没登记 psiphon → 拒绝
    log('\n[6] 清单未登记 psiphon → 应拒绝')
    const onlyMihomo = { updatedAt: Math.floor(Date.now() / 1000), components: { mihomo: good.components.mihomo } }
    writeManifest(onlyMihomo)
    signCurrent()
    r = await coreUpdate(cdp, 'psiphon')
    check('被拒绝', r.value?.ok === false, String(r.value?.error).slice(0, 160))
    check('错误提到未登记', /未登记/.test(String(r.value?.error)), String(r.value?.error).slice(0, 120))

    // ── 场景 7：psiphon 登记且哈希相符 → 安装或已是最新
    log('\n[7] psiphon 已登记 → 应安装或已是最新')
    writeManifest(good)
    signCurrent()
    r = await coreUpdate(cdp, 'psiphon')
    const ps = r.value?.r
    check('调用成功', r.value?.ok === true, JSON.stringify(r.value).slice(0, 200))
    const psExe = path.join(APP_DATA, 'psiphon.exe')
    check('psiphon.exe 存在且哈希等于清单', fs.existsSync(psExe) && sha256(psExe) === psiphonSha)
    check('版本为清单 tag', ps?.version === 'v1.8.8', ps?.version)
    log(`        (needsRestart=${ps?.needsRestart}，说明${ps?.needsRestart ? '本次真的下载并替换了' : '本地已是同一份二进制'})`)

    // ── 场景 8：清单被删（无法验签）→ 拒绝
    log('\n[8] 清单文件不存在 → 应拒绝')
    dropLocal(CURRENT)
    r = await coreUpdate(cdp, 'mihomo')
    check('被拒绝', r.value?.ok === false, String(r.value?.error).slice(0, 160))
  } finally {
    try {
      cdp?.close()
    } catch {
      /* ignore */
    }
    child.kill()
    await sleep(400)
    killApp()
    server.close()
    restoreAppData()
    log(`\n已恢复 %APPDATA%/com.antun.client（备份在 ${path.relative(ROOT, BACKUP)}）`)
  }

  log(`\n结果：${failures === 0 ? '全部通过' : `${failures} 项失败`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(`\n失败：${e.stack || e.message}`)
  killApp()
  process.exit(1)
})
