#!/usr/bin/env node
// 生成「国内分流」清单（直连域名 + 直连 IP 段 + 强制代理域名）。
//
// 来源：Loyalsoldier/clash-rules（GPL-3.0，与本项目同协议）
//   direct.txt  → 国内域名（约 11 万条，v2fly direct 分类，含 +. 后缀语义）
//   cncidr.txt  → 国内 CIDR（约 5400 条）
//   gfw.txt     → 被墙域名（约 4500 条，用于强制代理层）
//
// 用法：
//   node scripts/sync-cn-rules.cjs            联网抓取并重写三个 assets 文件
//   node scripts/sync-cn-rules.cjs --offline  用 .tmp-tv/src 下的缓存（无网时）
//   node scripts/sync-cn-rules.cjs --check    只校验现有文件，不写盘
//
// 产物（两端共用同一份，桌面端 include_str! 内联、安卓读 assets）：
//   android/app/src/main/assets/cn-direct-domains.txt  每行一个裸域名
//   android/app/src/main/assets/cn-ip-cidr.txt         每行一个 CIDR
//   android/app/src/main/assets/cn-proxy-domains.txt   每行一个裸域名（被墙）
//
// 注意：产物是「裸域名」，由原生侧渲染成 DOMAIN-SUFFIX / 规则集 payload 的 +.domain。
// 清单本体不带 +. 前缀，是为了让两端解析逻辑与既有清单格式保持一致。
//
// 为什么需要 cn-proxy：直连判据里有 `RULE-SET,cn-ip`（允许解析），一个被墙域名只要
// 解析落在国内 CDN 的 IP 段上，就会被 IP 判据抢先判成直连 —— 结果是打不开且不报错，
// 极难定位。强制代理层排在 cn-ip / cn-domain **之前**，把这类域名提前截走。
//
// 两个清单存在重叠（实测 36 条完全重叠 + 26 条父域重叠，如 recaptcha.net、
// bloomberg.cn），这里**刻意不剔除**：重叠项恰恰是「被墙但被 direct 清单误收」的
// 域名，靠 proxy 层在前覆盖直连误判，比剔掉更正确。

'use strict'

const fs = require('fs')
const path = require('path')
const https = require('https')

const ROOT = path.resolve(__dirname, '..')
const ASSETS = path.join(ROOT, 'android/app/src/main/assets')
const DOMAIN_OUT = path.join(ASSETS, 'cn-direct-domains.txt')
const IP_OUT = path.join(ASSETS, 'cn-ip-cidr.txt')
const PROXY_OUT = path.join(ASSETS, 'cn-proxy-domains.txt')
const CACHE_DIR = path.join(ROOT, '.tmp-tv/src')

const SRC = {
  direct: 'https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/direct.txt',
  ip: 'https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/cncidr.txt',
  gfw: 'https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/gfw.txt',
}
const MODE = process.argv.includes('--check')
  ? 'check'
  : process.argv.includes('--offline')
    ? 'offline'
    : 'fetch'

// 人工补充：gfw.txt 只列了这几个父域的**部分子域**（如 admin./api.recaptcha.net），
// 父域本身被 direct 清单误收 → 同域其他子域（www.recaptcha.net）走直连打不开。
// 按父域升级进强制代理层。清单很小，逐个注明理由，不要凭感觉往里加：
//   recaptcha.net      Google 验证码，境内不通；gfw 只列了 4 个子域
//   play-analytics.com Google Play 统计；gfw 只列了 cg. 子域
//   jiepang.com        街旁（hk./tw. 被墙）；站点已停止服务，父域升级无误伤
const EXTRA_PROXY = ['jiepang.com', 'play-analytics.com', 'recaptcha.net']

// ---------- 抓取 ----------

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest)
    const get = (u, hops = 0) => {
      if (hops > 5) return reject(new Error('重定向过多'))
      https
        .get(u, { headers: { 'user-agent': 'antun-sync-rules' } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume()
            return get(new URL(res.headers.location, u).toString(), hops + 1)
          }
          if (res.statusCode !== 200) {
            res.resume()
            return reject(new Error(`HTTP ${res.statusCode} ${u}`))
          }
          res.pipe(file)
          file.on('finish', () => file.close(() => resolve()))
        })
        .on('error', reject)
    }
    get(url)
  })
}

async function load(name) {
  const cached = path.join(CACHE_DIR, `${name}.txt`)
  if (MODE === 'fetch') {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    console.log(`下载 ${name} ...`)
    await download(SRC[name], cached)
  }
  if (!fs.existsSync(cached)) {
    throw new Error(`缺少缓存 ${cached}（先联网跑一次，或放到该路径）`)
  }
  return fs.readFileSync(cached, 'utf8')
}

// ---------- 规范化 ----------

/** YAML payload 行 → 条目值 */
function payloadItems(text) {
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s*'([^']*)'\s*$/) || line.match(/^\s*-\s*"([^"]*)"\s*$/)
    if (m) out.push(m[1].trim())
  }
  return out
}

/**
 * 域名规范化：去掉 +. / *. / 前导点，小写。
 * 单标签项一律丢弃（除 cn）—— 它们要么是内网主机名（baidu/alibaba/yun），
 * 要么是通用顶级域（wang），全后缀直连会把境外站一起放开。
 * `cn` 保留：.cn 必须国内实名备案，`+.cn` 可一次覆盖 gov.cn / edu.cn 与地方站。
 */
function normDomain(raw) {
  let d = String(raw || '').trim().toLowerCase()
  d = d.replace(/^\+\./, '').replace(/^\*\./, '').replace(/^\.+/, '')
  if (!d) return null
  if (d.length > 253) return null
  if (!/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(d)) return null
  if (!d.includes('.') && d !== 'cn') return null
  // 排除明显的反查/占位域名
  if (/^\d+\.\d+\.\d+\.\d+$/.test(d)) return null
  return d
}

function parseCidr(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/)
  if (m) {
    const oct = m.slice(1, 5).map(Number)
    const bits = Number(m[5])
    if (oct.some((o) => o > 255) || bits > 32) return null
    // /8 及更宽的段等于「大半个互联网」，误伤远大于收益，直接丢弃
    if (bits < 9) return null
    return `${oct.join('.')}/${bits}`
  }
  // IPv6：只在开启 ipv6 时参与匹配，关掉时留着也无害
  const v6 = s.match(/^([0-9a-f:]+)\/(\d{1,3})$/i)
  if (v6) {
    const bits = Number(v6[2])
    if (bits > 128 || bits < 16) return null
    return s.toLowerCase()
  }
  return null
}

/** 读现有清单里的裸域名（用于合并人工精选，避免全量替换时丢掉 direct.txt 没有的项） */
function existingDomainsFrom(file) {
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = line.trim()
    if (s && !s.startsWith('#')) {
      const d = normDomain(s)
      if (d) out.push(d)
    }
  }
  return out
}

const existingDomains = () => existingDomainsFrom(DOMAIN_OUT)
const existingProxyDomains = () => existingDomainsFrom(PROXY_OUT)

function existingCidrs() {
  if (!fs.existsSync(IP_OUT)) return []
  const out = []
  for (const line of fs.readFileSync(IP_OUT, 'utf8').split(/\r?\n/)) {
    const s = line.trim()
    if (s && !s.startsWith('#')) {
      const c = parseCidr(s)
      if (c) out.push(c)
    }
  }
  return out
}

// ---------- 输出 ----------

function header(title, source, count, extra = '') {
  return [
    `# ${title}`,
    `# 来源：${source}（GPL-3.0）`,
    `# 由 scripts/sync-cn-rules.cjs 生成，勿手工编辑；共 ${count} 条。`,
    ...(extra ? [`# ${extra}`] : []),
    '',
  ].join('\n')
}

async function main() {
  if (MODE === 'check') {
    const doms = existingDomains()
    const cidrs = existingCidrs()
    const prox = existingProxyDomains()
    const ok =
      doms.length > 1000 &&
      cidrs.length > 1000 &&
      prox.length > 500 &&
      doms.every((d) => d === d.toLowerCase() && !d.includes('*') && !d.includes(' ')) &&
      prox.every((d) => d === d.toLowerCase() && !d.includes('*') && !d.includes(' ')) &&
      cidrs.every((c) => parseCidr(c) === c) &&
      new Set(doms).size === doms.length &&
      new Set(prox).size === prox.length &&
      new Set(cidrs).size === cidrs.length
    console.log(
      `域名 ${doms.length} 条，CIDR ${cidrs.length} 条，强制代理 ${prox.length} 条，校验${ok ? '通过' : '失败'}`
    )
    process.exit(ok ? 0 : 1)
  }

  const keepDomains = existingDomains()
  const keepCidrs = existingCidrs()
  const keepProxy = existingProxyDomains()

  const rawDomain = await load('direct')
  const rawIp = await load('ip')
  const rawGfw = await load('gfw')

  const domSet = new Set(keepDomains)
  for (const it of payloadItems(rawDomain)) {
    const d = normDomain(it)
    if (d) domSet.add(d)
  }
  const cidrSet = new Set(keepCidrs)
  for (const it of payloadItems(rawIp)) {
    const c = parseCidr(it)
    if (c) cidrSet.add(c)
  }
  const proxySet = new Set(keepProxy)
  for (const it of payloadItems(rawGfw)) {
    const d = normDomain(it)
    if (d) proxySet.add(d)
  }
  for (const d of EXTRA_PROXY) {
    if (normDomain(d)) proxySet.add(d)
  }

  const doms = [...domSet].sort()
  const prox = [...proxySet].sort()
  const cidrs = [...cidrSet].sort((a, b) => {
    const [ai, ab] = a.split('/')
    const [bi, bb] = b.split('/')
    const av = ai.split('.').reduce((n, o) => n * 256 + Number(o), 0)
    const bv = bi.split('.').reduce((n, o) => n * 256 + Number(o), 0)
    return av - bv || Number(ab) - Number(bb)
  })

  fs.mkdirSync(ASSETS, { recursive: true })
  fs.writeFileSync(
    DOMAIN_OUT,
    header(
      '国内直连域名清单',
      'Loyalsoldier/clash-rules direct.txt',
      doms.length,
      '裸域名，渲染时按 DOMAIN-SUFFIX 处理；单标签项已剔除（cn 除外）。'
    ) + doms.join('\n') + '\n',
    'utf8'
  )
  fs.writeFileSync(
    IP_OUT,
    header('国内 IP 段清单', 'Loyalsoldier/clash-rules cncidr.txt', cidrs.length) +
      cidrs.join('\n') +
      '\n',
    'utf8'
  )
  fs.writeFileSync(
    PROXY_OUT,
    header(
      '强制代理域名清单（被墙）',
      'Loyalsoldier/clash-rules gfw.txt',
      prox.length,
      '裸域名，渲染时按规则集 +.后缀 处理；排在 cn-ip / cn-domain 之前，优先命中。'
    ) +
      prox.join('\n') +
      '\n',
    'utf8'
  )

  const kb = (p) => (fs.statSync(p).size / 1024).toFixed(0)
  console.log(`域名 ${doms.length} 条 → ${path.relative(ROOT, DOMAIN_OUT)} (${kb(DOMAIN_OUT)} KB)`)
  console.log(`CIDR ${cidrs.length} 条 → ${path.relative(ROOT, IP_OUT)} (${kb(IP_OUT)} KB)`)
  console.log(`强制代理 ${prox.length} 条 → ${path.relative(ROOT, PROXY_OUT)} (${kb(PROXY_OUT)} KB)`)
}

main().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
