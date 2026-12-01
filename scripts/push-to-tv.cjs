/**
 * 用「手机端」的协议把一份备份推给电视上的接收服务。
 *
 * 走的是 LanSync 服务端真实路径：POST /r/<token>，Content-Type: application/json。
 * 与前端 syncPush() 发出的请求完全一致，只是发起方换成了这台电脑
 * （模拟器 NAT 网络，先用 adb forward 把电视端口映射到本机）。
 *
 * 用法：node scripts/push-to-tv.cjs <token> [port] [mode]
 *   mode=merge（默认）推一份干净的 3 条订阅；mode=garbage 推坏包验拒绝；
 *   mode=bad-token 用错 token 验鉴权。
 */
const http = require('http')

const token = process.argv[2]
const port = Number(process.argv[3] || 44375)
const mode = process.argv[4] || 'merge'
if (!token) {
  console.error('用法: node scripts/push-to-tv.cjs <token> [port] [mode]')
  process.exit(2)
}

const SUBS = [
  'https://sub-a.example.com/api/v1/client/subscribe?token=aaa111',
  'https://sub-b.example.com/api/v1/client/subscribe?token=bbb222',
  'https://sub-c.example.com/api/v1/client/subscribe?token=ccc333',
]

const good = {
  app: 'AnTun',
  kind: 'antun-settings-backup',
  version: 1,
  appVersion: '1.9.19',
  createdAt: Date.now(),
  summary: { subscriptions: SUBS.length, subNodes: 0, savedNodes: 0, rules: 0 },
  data: {
    settings: { lang: 'zh', mixedPort: 7890 },
    rules: [],
    subscriptions: SUBS.map((url, i) => ({ id: `tv${i}`, name: `电视推送订阅 ${i + 1}`, url, enabled: true })),
    subNodes: [],
    savedNodes: [],
    nodeStats: {},
    coloLog: {},
    allowedCountries: [],
  },
}

const body = mode === 'garbage' ? '{"not":"a backup"}' : JSON.stringify(good)
const path = mode === 'bad-token' ? `/r/0000000000000000000000000000dead` : `/r/${token}`

const req = http.request(
  {
    host: '127.0.0.1',
    port,
    path,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    timeout: 15000,
  },
  (res) => {
    let data = ''
    res.on('data', (c) => (data += c))
    res.on('end', () => {
      console.log('HTTP', res.statusCode)
      console.log('body:', data.slice(0, 300))
      process.exit(res.statusCode === 200 ? 0 : 1)
    })
  },
)
req.on('error', (e) => {
  console.error('请求失败:', e.message)
  process.exit(1)
})
req.on('timeout', () => req.destroy(new Error('timeout')))
req.write(body)
req.end()
