import type { SubNode } from '../types'

/**
 * 订阅解析：把 Clash YAML / base64 订阅 / 分享链接解析成 mihomo 出站节点。
 *
 * 桌面端由 Rust（src-tauri/src/subscription.rs）负责，产出格式与这里逐条对齐：
 * `config` 是两空格缩进的 YAML 列表项，节点名固定写成 `SUB-NODE`，
 * 由 CoreConfig/render_config 原样嵌进 WARP 前置出站的位置。
 *
 * 为什么 Android 要在前端解析：原生只负责「把订阅文本抓回来」（Kotlin 侧没 CORS 限制），
 * 解析逻辑放在这里可以两端共用、改一处生效，也避免在 Kotlin 里再写一遍 YAML 词法。
 */

const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

function unquote(s: string): string {
  const t = s.trim()
  if (t.length >= 2) {
    const head = t[0]
    const tail = t[t.length - 1]
    if ((head === '"' && tail === '"') || (head === "'" && tail === "'")) return t.slice(1, -1)
  }
  return t
}

function b64ToBytes(input: string): Uint8Array | null {
  let clean = input.replace(/\s+/g, '')
  if (!clean) return null
  clean = clean.replace(/-/g, '+').replace(/_/g, '/')
  while (clean.length % 4 !== 0) clean += '='
  try {
    const bin = atob(clean)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function decodeB64(input: string): string | null {
  const bytes = b64ToBytes(input)
  if (!bytes) return null
  try {
    return new TextDecoder('utf-8').decode(bytes)
  } catch {
    return null
  }
}

function percentDecode(input: string): string {
  if (!input.includes('%')) return input
  try {
    return decodeURIComponent(input)
  } catch {
    // 非法 %xx（机场偶尔给半截编码）时按原样返回，别把整条链接丢掉
    return input.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
  }
}

function hostPort(input: string): { server: string; port: number } | null {
  const s = input.trim()
  let host = ''
  let portText = ''
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end < 0) return null
    host = s.slice(1, end)
    const tail = s.slice(end + 1)
    if (!tail.startsWith(':')) return null
    portText = tail.slice(1)
  } else {
    const at = s.lastIndexOf(':')
    if (at < 0) return null
    host = s.slice(0, at)
    portText = s.slice(at + 1)
  }
  const port = Number(portText)
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null
  return { server: host, port }
}

function queryValue(query: string, key: string): string {
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    if (pair.slice(0, eq).toLowerCase() === key.toLowerCase()) return percentDecode(pair.slice(eq + 1))
  }
  return ''
}

function makeNode(name: string, nodeType: string, server: string, port: number, extra: string[]): SubNode {
  const type = nodeType.toLowerCase()
  let config = `  - name: "SUB-NODE"\n    type: ${q(type)}\n    server: ${q(server)}\n    port: ${port}\n`
  for (const line of extra) config += `${line}\n`
  return {
    id: `${name}@${server}:${port}`,
    subId: '',
    name: name || `${server}:${port}`,
    nodeType: type,
    server,
    port,
    config,
  }
}

/** Clash / mihomo 配置里的 proxies 列表（只取建链必需字段，其余原样带过去） */
function parseYaml(text: string): SubNode[] {
  const lines = text.split(/\r?\n/)
  let start = -1
  let baseIndent = 0
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('proxies:')) {
      if (!trimmed.slice('proxies:'.length).trim()) {
        start = i + 1
        baseIndent = lines[i].length - trimmed.length
        break
      }
    }
  }
  if (start < 0) return []

  const blocks: string[][] = []
  let current: string[] | null = null
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trimStart()
    if (indent <= baseIndent && !trimmed.startsWith('-')) break
    if (trimmed.startsWith('- ')) {
      if (current) blocks.push(current)
      current = [trimmed.slice(2)]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) blocks.push(current)

  const nodes: SubNode[] = []
  for (const block of blocks) {
    const field = (key: string): string => {
      for (const line of block) {
        const t = line.trimStart().replace(/^-\s*/, '').trim()
        const colon = t.indexOf(':')
        if (colon <= 0) continue
        if (t.slice(0, colon).trim() === key) return unquote(t.slice(colon + 1))
      }
      return ''
    }
    const nodeType = field('type')
    const server = field('server')
    const port = Number(field('port')) || 0
    const display = field('name')
    if (!nodeType || !server || !port) continue

    let config = '  - name: "SUB-NODE"\n'
    block.forEach((line, idx) => {
      const content = idx === 0 ? line.trimStart().replace(/^-\s*/, '').trim() : line
      if (content.trimStart().startsWith('name:')) return
      const indented = idx === 0
        ? `    ${content}`
        : content.startsWith('    ')
          ? content
          : `    ${content.trimStart()}`
      config += `${indented}\n`
    })
    nodes.push({
      id: `${display}@${server}:${port}`,
      subId: '',
      name: display || `${server}:${port}`,
      nodeType: nodeType.toLowerCase(),
      server,
      port,
      config,
    })
  }
  return nodes
}

function parseSs(rest: string): SubNode | null {
  const hash = rest.indexOf('#')
  let main = hash >= 0 ? rest.slice(0, hash) : rest
  const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
  // 老式分享链接会把 method:pass@host:port 整段 base64（SIP002 只包 userinfo）
  if (!main.includes('@')) {
    const dec = decodeB64(main)
    if (!dec || !dec.includes('@')) return null
    main = dec
  }
  const at = main.lastIndexOf('@')
  if (at < 0) return null
  const userinfo = main.slice(0, at)
  const hp = hostPort(main.slice(at + 1))
  if (!hp) return null
  const credentials = decodeB64(userinfo) ?? percentDecode(userinfo)
  const colon = credentials.indexOf(':')
  if (colon < 0) return null
  const cipher = credentials.slice(0, colon)
  const password = credentials.slice(colon + 1)
  return makeNode(percentDecode(fragment), 'ss', hp.server, hp.port, [
    `    cipher: ${q(cipher)}`,
    `    password: ${q(password)}`,
    '    udp: true',
  ])
}

/**
 * 传输层选项块。mihomo 按 network 选不同的 opts 字段：
 *  ws → ws-opts(headers.Host)、grpc → grpc-opts(grpc-service-name)、
 *  h2/http → h2-opts、xhttp → xhttp-opts(path/host 是同级字段)。
 * 用错字段不会报错，但会静默退化成明文直连式的请求，表现为「能测通却上不了网」。
 */
function transportOpts(network: string, host: string, path: string, mode = '', noGrpc = false): string[] {
  const out: string[] = []
  const net = network.toLowerCase()
  if (!net) return out
  out.push(`    network: ${q(net)}`)
  if (net === 'ws') {
    if (!path && !host) return out
    out.push('    ws-opts:')
    if (path) out.push(`      path: ${q(path)}`)
    if (host) {
      out.push('      headers:')
      out.push(`        Host: ${q(host)}`)
    }
  } else if (net === 'grpc') {
    if (!path) return out
    out.push('    grpc-opts:')
    out.push(`      grpc-service-name: ${q(path)}`)
  } else if (net === 'xhttp') {
    // CF Worker 类服务端：上行默认伪装 application/grpc 会被边缘 403，
    // packet-up 不依赖全双工，所以 mode / no-grpc-header 必须透传。
    out.push('    xhttp-opts:')
    if (path) out.push(`      path: ${q(path)}`)
    if (host) out.push(`      host: ${q(host)}`)
    if (mode) out.push(`      mode: ${q(mode)}`)
    if (noGrpc) out.push('      no-grpc-header: true')
  } else if (net === 'h2' || net === 'http') {
    out.push('    h2-opts:')
    if (path) out.push(`      path: ${q(path)}`)
    if (host) {
      out.push('      host:')
      out.push(`        - ${q(host)}`)
    }
  }
  return out
}

/** extra={"noGRPCHeader":true} 里的布尔开关 */
function extraFlag(raw: string, key: string): boolean {
  if (!raw.trim()) return false
  try {
    return (JSON.parse(raw) as Record<string, unknown>)?.[key] === true
  } catch {
    return false
  }
}

/** alpn=h2,http/1.1 → mihomo 列表字段；HTTP/1.1 不能进 ALPN */
function alpnOpts(raw: string): string[] {
  const items = raw
    .split(/[,|]/)
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'http/1.1')
  if (!items.length) return []
  return [`    alpn: [${items.map((s) => q(s)).join(', ')}]`]
}

function parseVmess(rest: string): SubNode | null {
  const text = decodeB64(rest)
  if (!text) return null
  let v: any
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const get = (key: string): string => (typeof v?.[key] === 'string' ? v[key] : v?.[key] != null ? String(v[key]) : '')
  const server = get('add')
  const port = Number(v?.port) || 443
  const uuid = get('id')
  if (!server || !uuid) return null
  const network = get('net')
  const host = get('host')
  const path = get('path')
  const tls = get('tls')
  const sni = get('sni')
  const extra = [
    `    uuid: ${q(uuid)}`,
    `    alterId: ${Number(v?.aid) || 0}`,
    '    cipher: auto',
    '    udp: true',
  ]
  extra.push(...transportOpts(network, host, path))
  if (tls === 'tls' || tls === '1' || tls === 'true') {
    extra.push('    tls: true')
    if (sni || host) extra.push(`    servername: ${q(sni || host)}`)
  }
  return makeNode(get('ps'), 'vmess', server, port, extra)
}

function parseTrojan(rest: string): SubNode | null {
  const hash = rest.indexOf('#')
  let main = hash >= 0 ? rest.slice(0, hash) : rest
  const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
  const qm = main.indexOf('?')
  const query = qm >= 0 ? main.slice(qm + 1) : ''
  if (qm >= 0) main = main.slice(0, qm)
  const at = main.indexOf('@')
  if (at < 0) return null
  const password = main.slice(0, at)
  const hp = hostPort(main.slice(at + 1))
  if (!hp) return null
  const extra = [`    password: ${q(percentDecode(password))}`, '    udp: true']
  const sni = queryValue(query, 'sni')
  const host = queryValue(query, 'host')
  const path = queryValue(query, 'path')
  const network = queryValue(query, 'type')
  const mode = queryValue(query, 'mode')
  const alpn = queryValue(query, 'alpn')
  const fp = queryValue(query, 'fp')
  const noGrpc =
    extraFlag(queryValue(query, 'extra'), 'noGRPCHeader') ||
    isOn(queryValue(query, 'noGRPCHeader')) ||
    isOn(queryValue(query, 'no-grpc-header'))
  extra.push(...transportOpts(network, host, path, mode, noGrpc))
  if (sni || host) extra.push(`    sni: ${q(sni || host)}`)
  extra.push(...alpnOpts(alpn))
  if (fp) extra.push(`    client-fingerprint: ${q(fp)}`)
  if (isOn(queryValue(query, 'allowInsecure')) || isOn(queryValue(query, 'insecure'))) {
    extra.push('    skip-cert-verify: true')
  }
  return makeNode(percentDecode(fragment), 'trojan', hp.server, hp.port, extra)
}

function parseVless(rest: string): SubNode | null {
  const hash = rest.indexOf('#')
  let main = hash >= 0 ? rest.slice(0, hash) : rest
  const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
  const qm = main.indexOf('?')
  const query = qm >= 0 ? main.slice(qm + 1) : ''
  if (qm >= 0) main = main.slice(0, qm)
  const at = main.indexOf('@')
  if (at < 0) return null
  const uuid = main.slice(0, at)
  const hp = hostPort(main.slice(at + 1))
  if (!hp) return null
  const extra = [`    uuid: ${q(percentDecode(uuid))}`, '    udp: true']
  const sni = queryValue(query, 'sni')
  const host = queryValue(query, 'host')
  const path = queryValue(query, 'path')
  const network = queryValue(query, 'type')
  const security = queryValue(query, 'security')
  const mode = queryValue(query, 'mode')
  const alpn = queryValue(query, 'alpn')
  const flow = queryValue(query, 'flow')
  const noGrpc =
    extraFlag(queryValue(query, 'extra'), 'noGRPCHeader') ||
    isOn(queryValue(query, 'noGRPCHeader')) ||
    isOn(queryValue(query, 'no-grpc-header'))
  extra.push(...transportOpts(network, host, path, mode, noGrpc))
  if (flow) extra.push(`    flow: ${q(flow)}`)
  // REALITY：机场常用 security=reality + pbk/sid，少了 reality-opts 会直接握手失败
  const pbk = queryValue(query, 'pbk')
  const sid = queryValue(query, 'sid')
  const fp = queryValue(query, 'fp')
  if (security === 'reality' && pbk) {
    extra.push('    tls: true')
    if (sni || host) extra.push(`    servername: ${q(sni || host)}`)
    extra.push('    reality-opts:')
    extra.push(`      public-key: ${q(pbk)}`)
    if (sid) extra.push(`      short-id: ${q(sid)}`)
    extra.push(`    client-fingerprint: ${q(fp || 'chrome')}`)
  } else if (security && security !== 'none') {
    extra.push('    tls: true')
    if (sni || host) extra.push(`    servername: ${q(sni || host)}`)
    extra.push(...alpnOpts(alpn))
    if (fp) extra.push(`    client-fingerprint: ${q(fp)}`)
    if (isOn(queryValue(query, 'allowInsecure')) || isOn(queryValue(query, 'insecure'))) {
      extra.push('    skip-cert-verify: true')
    }
  }
  return makeNode(percentDecode(fragment), 'vless', hp.server, hp.port, extra)
}

const isOn = (v: string) => {
  const t = v.trim().toLowerCase()
  return t === '1' || t === 'true' || t === 'yes'
}

/** 逗号 / 竖线分隔的列表字段 → mihomo 的 YAML 列表 */
function listOpt(key: string, raw: string): string[] {
  const items = raw.split(/[,|]/).map((s) => s.trim()).filter(Boolean)
  if (!items.length) return []
  return [`    ${key}:`, ...items.map((i) => `      - ${q(i)}`)]
}

/** hysteria2 / hy2：password@host:port?sni=&insecure=&obfs=&obfs-password= */
function parseHysteria2(rest: string): SubNode | null {
  const hash = rest.indexOf('#')
  let main = hash >= 0 ? rest.slice(0, hash) : rest
  const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
  const qm = main.indexOf('?')
  const query = qm >= 0 ? main.slice(qm + 1) : ''
  if (qm >= 0) main = main.slice(0, qm)
  const at = main.lastIndexOf('@')
  if (at < 0) return null
  const hp = hostPort(main.slice(at + 1))
  if (!hp) return null
  const password = percentDecode(main.slice(0, at).replace(/^[^:]*:/, ''))
  if (!password) return null
  const extra = [`    password: ${q(password)}`]
  const sni = queryValue(query, 'sni') || queryValue(query, 'peer')
  if (sni) extra.push(`    sni: ${q(sni)}`)
  if (isOn(queryValue(query, 'insecure'))) extra.push('    skip-cert-verify: true')
  extra.push(...listOpt('alpn', queryValue(query, 'alpn')))
  const obfs = queryValue(query, 'obfs')
  if (obfs && obfs.toLowerCase() !== 'none') {
    extra.push(`    obfs: ${q(obfs)}`)
    const obfsPwd = queryValue(query, 'obfs-password') || queryValue(query, 'obfs_password')
    if (obfsPwd) extra.push(`    obfs-password: ${q(obfsPwd)}`)
  }
  return makeNode(percentDecode(fragment), 'hysteria2', hp.server, hp.port, extra)
}

/** tuic：uuid:password@host:port?sni=&alpn=&congestion_control=&udp_relay_mode= */
function parseTuic(rest: string): SubNode | null {
  const hash = rest.indexOf('#')
  let main = hash >= 0 ? rest.slice(0, hash) : rest
  const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
  const qm = main.indexOf('?')
  const query = qm >= 0 ? main.slice(qm + 1) : ''
  if (qm >= 0) main = main.slice(0, qm)
  const at = main.lastIndexOf('@')
  if (at < 0) return null
  const userinfo = main.slice(0, at)
  const colon = userinfo.indexOf(':')
  const uuid = percentDecode(colon >= 0 ? userinfo.slice(0, colon) : userinfo)
  const password = percentDecode(colon >= 0 ? userinfo.slice(colon + 1) : '')
  const hp = hostPort(main.slice(at + 1))
  if (!hp || !uuid) return null
  const extra = [`    uuid: ${q(uuid)}`, `    password: ${q(password)}`]
  const sni = queryValue(query, 'sni')
  if (sni) extra.push(`    sni: ${q(sni)}`)
  if (isOn(queryValue(query, 'insecure')) || isOn(queryValue(query, 'allow_insecure'))) {
    extra.push('    skip-cert-verify: true')
  }
  extra.push(...listOpt('alpn', queryValue(query, 'alpn')))
  const cc = queryValue(query, 'congestion_control') || queryValue(query, 'congestion-controller')
  if (cc) extra.push(`    congestion-controller: ${q(cc)}`)
  const urm = queryValue(query, 'udp_relay_mode') || queryValue(query, 'udp-relay-mode')
  if (urm) extra.push(`    udp-relay-mode: ${q(urm)}`)
  return makeNode(percentDecode(fragment), 'tuic', hp.server, hp.port, extra)
}

function sbStr(o: any, key: string): string {
  const v = o?.[key]
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return ''
}

/** sing-box transport → mihomo 传输层选项 */
function sbTransport(o: any): string[] {
  const tr = o?.transport
  if (!tr) return []
  const raw = sbStr(tr, 'type').toLowerCase()
  if (!raw) return []
  // httpupgrade 在 mihomo 里仍走 ws 的字段（独立 network 名会不被识别）
  const type = raw === 'httpupgrade' ? 'ws' : raw
  const headers = tr?.headers
  const host = sbStr(headers, 'Host') || sbStr(headers, 'host') || sbStr(tr, 'host')
  const path = raw === 'grpc' ? sbStr(tr, 'service_name') : sbStr(tr, 'path')
  return transportOpts(type, host, path)
}

/** sing-box 的 tls 块 → mihomo TLS 字段；sniKey 按出站类型区分（vmess/vless 用 servername） */
function sbTls(o: any, sniKey: 'sni' | 'servername'): string[] {
  const tls = o?.tls
  if (!tls || tls.enabled !== true) return []
  const out = ['    tls: true']
  const sni = sbStr(tls, 'server_name')
  if (sni) out.push(`    ${sniKey}: ${q(sni)}`)
  if (tls.insecure === true) out.push('    skip-cert-verify: true')
  const alpn = Array.isArray(tls.alpn) ? tls.alpn.filter((x: any) => typeof x === 'string') : []
  if (alpn.length) out.push('    alpn:', ...alpn.map((a: string) => `      - ${q(a)}`))
  const reality = tls.reality
  if (reality && reality.enabled === true) {
    out.push('    reality-opts:')
    const pbk = sbStr(reality, 'public_key')
    if (pbk) out.push(`      public-key: ${q(pbk)}`)
    const sid = sbStr(reality, 'short_id')
    if (sid) out.push(`      short-id: ${q(sid)}`)
    out.push(`    client-fingerprint: ${q(sbStr(tls?.utls, 'fingerprint') || 'chrome')}`)
  } else {
    const fp = sbStr(tls?.utls, 'fingerprint')
    if (fp) out.push(`    client-fingerprint: ${q(fp)}`)
  }
  return out
}

/**
 * sing-box（1.12+）订阅：只取 outbounds 里能对应到 mihomo 的真实节点。
 * selector / urltest / direct / block / dns 不是节点，直接跳过。
 */
function parseSingBox(text: string): SubNode[] {
  const body = text.trim()
  if (!body.startsWith('{') && !body.startsWith('[')) return []
  let doc: any
  try {
    doc = JSON.parse(body)
  } catch {
    return []
  }
  const list: any[] = Array.isArray(doc)
    ? doc
    : Array.isArray(doc?.outbounds)
      ? doc.outbounds
      : []
  const nodes: SubNode[] = []
  for (const o of list) {
    const type = sbStr(o, 'type').toLowerCase()
    const server = sbStr(o, 'server')
    const port = Number(o?.server_port) || 0
    const tag = sbStr(o, 'tag')
    if (!server || !port) continue
    let nodeType = ''
    let extra: string[] = []
    if (type === 'shadowsocks') {
      const method = sbStr(o, 'method')
      const password = sbStr(o, 'password')
      // 带 plugin（obfs / v2ray-plugin）的节点没法直接映射，宁可不导入也不给个连不上的
      if (!method || !password || o?.plugin) continue
      nodeType = 'ss'
      extra = [`    cipher: ${q(method)}`, `    password: ${q(password)}`, '    udp: true']
    } else if (type === 'vmess') {
      nodeType = 'vmess'
      extra = [
        `    uuid: ${q(sbStr(o, 'uuid'))}`,
        `    alterId: ${Number(o?.alter_id) || 0}`,
        `    cipher: ${q(sbStr(o, 'security') || 'auto')}`,
        '    udp: true',
      ]
      extra.push(...sbTransport(o), ...sbTls(o, 'servername'))
    } else if (type === 'vless') {
      nodeType = 'vless'
      extra = [`    uuid: ${q(sbStr(o, 'uuid'))}`, '    udp: true']
      const flow = sbStr(o, 'flow')
      if (flow) extra.push(`    flow: ${q(flow)}`)
      extra.push(...sbTransport(o), ...sbTls(o, 'servername'))
    } else if (type === 'trojan') {
      nodeType = 'trojan'
      extra = [`    password: ${q(sbStr(o, 'password'))}`, '    udp: true']
      extra.push(...sbTransport(o), ...sbTls(o, 'sni'))
    } else if (type === 'hysteria2') {
      nodeType = 'hysteria2'
      extra = [`    password: ${q(sbStr(o, 'password'))}`]
      extra.push(...sbTls(o, 'sni'))
      const obfs = o?.obfs
      const obfsType = sbStr(obfs, 'type')
      if (obfsType) {
        extra.push(`    obfs: ${q(obfsType)}`)
        const obfsPwd = sbStr(obfs, 'password')
        if (obfsPwd) extra.push(`    obfs-password: ${q(obfsPwd)}`)
      }
    } else if (type === 'tuic') {
      nodeType = 'tuic'
      extra = [`    uuid: ${q(sbStr(o, 'uuid'))}`, `    password: ${q(sbStr(o, 'password'))}`]
      extra.push(...sbTls(o, 'sni'))
      const cc = sbStr(o, 'congestion_control')
      if (cc) extra.push(`    congestion-controller: ${q(cc)}`)
      const urm = sbStr(o, 'udp_relay_mode')
      if (urm) extra.push(`    udp-relay-mode: ${q(urm)}`)
    } else if (type === 'socks' || type === 'http') {
      nodeType = type === 'socks' ? 'socks5' : 'http'
      extra = []
      const user = sbStr(o, 'username')
      if (user) extra.push(`    username: ${q(user)}`)
      const pass = sbStr(o, 'password')
      if (pass) extra.push(`    password: ${q(pass)}`)
      if (type === 'http') extra.push(...sbTls(o, 'sni'))
      extra.push('    udp: true')
    } else {
      continue
    }
    nodes.push(makeNode(tag || `${server}:${port}`, nodeType, server, port, extra))
  }
  return nodes
}

/** 机场返回的 JSON 错误（令牌失效 / 流量用尽）比「没有可识别节点」有用得多 */
function apiError(text: string): string | null {
  const body = text.trim()
  if (!body.startsWith('{')) return null
  let v: any
  try {
    v = JSON.parse(body)
  } catch {
    return null
  }
  if (!v || typeof v !== 'object' || Array.isArray(v.outbounds)) return null
  const msg = typeof v.error === 'string' ? v.error : typeof v.message === 'string' ? v.message : ''
  if (!msg) return null
  if (v.ok === false || v.success === false || v.status === 'error') return msg
  return null
}

/**
 * 通用 Base64 订阅解码（v2rayN / v2rayNG / Shadowrocket / Nekoray 的默认格式）。
 *
 * 不猜「像不像 base64」，而是把原文本和逐层解出来的文本**都当作候选**，
 * 谁能解析出节点就用谁——纯文本订阅不会被误解，少数机场 base64 外套 base64
 * 也能解到第二层。第一层是原文，所以返回顺序天然「先原文后解码」。
 */
function subscriptionCandidates(text: string): string[] {
  const out = [text]
  let cur = text
  for (let depth = 0; depth < 2; depth++) {
    const compact = cur.replace(/\s+/g, '')
    if (compact.length < 16 || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) break
    const dec = decodeB64(compact)
    if (!dec) break
    const next = dec.trim()
    if (!next || next === cur) break
    out.push(next)
    cur = next
  }
  return out
}

function parseProxyUri(line: string): SubNode | null {
  const idx = line.indexOf('://')
  if (idx <= 0) return null
  const scheme = line.slice(0, idx).toLowerCase()
  const rest = line.slice(idx + 3)
  switch (scheme) {
    case 'ss':
      return parseSs(rest)
    case 'vmess':
      return parseVmess(rest)
    case 'trojan':
      return parseTrojan(rest)
    case 'vless':
      return parseVless(rest)
    case 'hysteria2':
    case 'hy2':
      return parseHysteria2(rest)
    case 'tuic':
      return parseTuic(rest)
    case 'socks5':
    case 'socks':
    case 'http':
    case 'https': {
      const type = scheme === 'http' || scheme === 'https' ? 'http' : 'socks5'
      const hash = rest.indexOf('#')
      const main = hash >= 0 ? rest.slice(0, hash) : rest
      const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
      const at = main.lastIndexOf('@')
      const userinfo = at >= 0 ? main.slice(0, at) : ''
      const hp = hostPort(at >= 0 ? main.slice(at + 1) : main)
      if (!hp) return null
      const extra: string[] = []
      if (userinfo) {
        const colon = userinfo.indexOf(':')
        const user = colon >= 0 ? userinfo.slice(0, colon) : userinfo
        const pass = colon >= 0 ? userinfo.slice(colon + 1) : ''
        extra.push(`    username: ${q(percentDecode(user))}`)
        if (pass) extra.push(`    password: ${q(percentDecode(pass))}`)
      }
      extra.push('    udp: true')
      return makeNode(percentDecode(fragment), type, hp.server, hp.port, extra)
    }
    default:
      return null
  }
}

function parseUriLines(text: string): SubNode[] {
  const nodes: SubNode[] = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const node = parseProxyUri(t)
    if (node) nodes.push(node)
  }
  return nodes
}

/**
 * 解析订阅文本。顺序与桌面端一致：先看是不是机场的 JSON 错误，
 * 再解 Base64，然后依次试 sing-box JSON → Clash YAML → 分享链接。
 */
export function parseSubscription(text: string): SubNode[] {
  const trimmed = (text || '').trim()
  if (!trimmed) throw new Error('订阅内容为空')
  const candidates = subscriptionCandidates(trimmed)
  let apiErr: string | null = null
  for (const body of candidates) {
    const err = apiError(body)
    if (err && !apiErr) apiErr = err
    let nodes = parseSingBox(body)
    if (!nodes.length) nodes = parseYaml(body)
    if (!nodes.length) nodes = parseUriLines(body)
    if (nodes.length) return nodes
  }
  if (apiErr) throw new Error(apiErr)
  throw new Error('订阅里没有可识别的节点（支持 Clash YAML、sing-box JSON、Base64 订阅与 ss/vmess/trojan/vless/hysteria2/tuic/socks5/http 链接）')
}
