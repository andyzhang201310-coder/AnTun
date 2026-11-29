#!/usr/bin/env node
/**
 * 桥接层冒烟测试（不依赖设备）。
 *
 * 用 node:vm 造一个假 window + 假 AnTunNative，按 Kotlin 侧的真实回包协议
 * （异步 __antunBridgeResult(cbId, ok, payloadJson)）验证：
 *   1) Promise 能正常 resolve
 *   2) 不支持的能力 reject 且 err.unsupported === true
 *   3) 并发调用不会串号（cbId 匹配正确）
 *
 * 运行：node android/scripts/smoke-bridge.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const code = await readFile(join(here, '../bridge/antun-bridge.js'), 'utf8')

// 假原生层：延迟 5ms 回包，模拟跨线程
const calls = []
const sandbox = {
  console,
  Promise,
  JSON,
  Error,
  String,
  setTimeout,
  CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail } },
  dispatchEvent() {},
}
sandbox.window = sandbox
sandbox.window.AnTunNative = {
  call(method, argsJson, cbId) {
    const args = JSON.parse(argsJson)
    calls.push({ method, args })
    setTimeout(() => {
      let ok = true
      let payload
      if (method === 'appInfo') {
        payload = JSON.stringify({ version: '1.8.8', dataDir: '/data/user/0/com.antun.app/files' })
      } else if (method === 'saveCredential') {
        payload = 'null'
      } else {
        ok = false
        payload = JSON.stringify({ message: `Android 版尚未接入：${method}`, unsupported: true })
      }
      sandbox.window.__antunBridgeResult(cbId, ok, payload)
    }, 5)
  },
}
sandbox.window.evaluateJavascript = () => {}

vm.createContext(sandbox)
vm.runInContext(code, sandbox)

const api = sandbox.window.AnTunDesktop
const fail = []

function check(name, cond, extra = '') {
  if (cond) {
    console.log(`  ✓ ${name}`)
  } else {
    console.log(`  ✗ ${name} ${extra}`)
    fail.push(name)
  }
}

console.log('bridge smoke:')
check('注入 window.AnTunDesktop', !!api)
check('isDesktop 标志为 true（前端据此判定原生可用）', api?.isDesktop === true)
check('platform 标记为 android', api?.platform === 'android')

const info = await api.appInfo()
check('appInfo 解析正确', info?.version === '1.8.8', JSON.stringify(info))

let err = null
try {
  await api.coreConnect({}, 'awg', 2408, 9090, 1280, 15, false, null, {}, null)
} catch (e) {
  err = e
}
check('未接入能力 reject', !!err)
check('reject 带 unsupported 标志', err?.unsupported === true, String(err?.message))

// 并发：3 个调用交错返回，结果不能串
const [a, b, c] = await Promise.all([api.appInfo(), api.appInfo(), api.saveCredential({ x: 1 })])
check('并发调用不串号', a?.version === '1.8.8' && b?.version === '1.8.8' && c === null)
check('coreConnect 的 net/endpoint 被原样透传', calls.some((x) => x.method === 'coreConnect' && x.args.net && 'endpoint' in x.args))

console.log(fail.length ? `\n失败 ${fail.length} 项` : '\n全部通过')
process.exit(fail.length ? 1 : 0)
