#!/usr/bin/env node
// 生成「国内直连」清单（域名 + IP 段）。
//
// 来源：Loyalsoldier/clash-rules（GPL-3.0，与本项目同协议）
//   direct.txt  → 域名（约 11 万条，v2fly direct 分类，含 +. 后缀语义）
//   cncidr.txt  → 国内 CIDR（约 5400 条）
//
// 用法：
//   node scripts/sync-cn-rules.cjs            联网抓取并重写两个 assets 文件
//   node scripts/sync-cn-rules.cjs --offline  用 .tmp-tv/src 下的缓存（无网时）
//   node scripts/sync-cn-rules.cjs --check    只校验现有文件，不写盘
//
// 产物（两端共用同一份，桌面端 include_str! 内联、安卓读 assets）：
//   android/app/src/main/assets/cn-direct-domains.txt  每行一个裸域名
//   android/app/src/main/assets/cn-ip-cidr.txt         每行一个 CIDR
//
// 注意：产物是「裸域名」，由原生侧渲染成 DOMAIN-SUFFIX / 规则集 payload 的 +.domain。
// 清单本体不带 +. 前缀，是为了让两端解析逻辑与既有清单格式保持一致。

'use strict'

const fs = require('fs')
const path = require('path')
const https = require('https')

const ROOT = path.resolve(__dirname, '..')
const ASSETS = path.join(ROOT, 'android/app/src/main/assets')
const DOMAIN_OUT = path.join(ASSETS, 'cn-direct-domains.txt')
const IP_OUT = path.join(ASSETS, 'cn-ip-cidr.txt')
const CACHE_DIR = path.join(ROOT, '.tmp-tv/src')

const SRC = {
  domain: 'https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/direct.txt',
  ip: 'https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/cncidr.txt',
}
const MODE = process.argv.includes('--check')
  ? 'check'
  : process.argv.includes('--offline')
    ? 'offline'
    : 'fetch'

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
function existingDomains() {
  if (!fs.existsSync(DOMAIN_OUT)) return []
  const out = []
  for (const line of fs.readFileSync(DOMAIN_OUT, 'utf8').split(/\r?\n/)) {
    const s = line.trim()
    if (s && !s.startsWith('#')) {
      const d = normDomain(s)
      if (d) out.push(d)
    }
  }
  return out
}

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
    const ok =
      doms.length > 1000 &&
      cidrs.length > 1000 &&
      doms.every((d) => d === d.toLowerCase() && !d.includes('*') && !d.includes(' ')) &&
      cidrs.every((c) => parseCidr(c) === c) &&
      new Set(doms).size === doms.length &&
      new Set(cidrs).size === cidrs.length
    console.log(`域名 ${doms.length} 条，CIDR ${cidrs.length} 条，校验${ok ? '通过' : '失败'}`)
    process.exit(ok ? 0 : 1)
  }

  const keepDomains = existingDomains()
  const keepCidrs = existingCidrs()

  const rawDomain = await load('direct')
  const rawIp = await load('ip')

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

  const doms = [...domSet].sort()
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

  const kb = (p) => (fs.statSync(p).size / 1024).toFixed(0)
  console.log(`域名 ${doms.length} 条 → ${path.relative(ROOT, DOMAIN_OUT)} (${kb(DOMAIN_OUT)} KB)`)
  console.log(`CIDR ${cidrs.length} 条 → ${path.relative(ROOT, IP_OUT)} (${kb(IP_OUT)} KB)`)
}

main().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
