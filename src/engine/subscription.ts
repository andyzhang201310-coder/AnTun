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
  const main = hash >= 0 ? rest.slice(0, hash) : rest
  const fragment = hash >= 0 ? rest.slice(hash + 1) : ''
  const at = main.indexOf('@')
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
function transportOpts(network: string, host: string, path: string): string[] {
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
    out.push('    xhttp-opts:')
    if (path) out.push(`      path: ${q(path)}`)
    if (host) out.push(`      host: ${q(host)}`)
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
    if (sni || host) extra.push(`    server-name: ${q(sni || host)}`)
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
  if (sni) extra.push(`    sni: ${q(sni)}`)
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
  extra.push(...transportOpts(network, host, path))
  // REALITY：机场常用 security=reality + pbk/sid，少了 reality-opts 会直接握手失败
  const pbk = queryValue(query, 'pbk')
  const sid = queryValue(query, 'sid')
  const fp = queryValue(query, 'fp')
  if (security === 'reality' && pbk) {
    extra.push('    tls: true')
    if (sni) extra.push(`    servername: ${q(sni)}`)
    extra.push('    reality-opts:')
    extra.push(`      public-key: ${q(pbk)}`)
    if (sid) extra.push(`      short-id: ${q(sid)}`)
    extra.push(`    client-fingerprint: ${q(fp || 'chrome')}`)
  } else if (security && security !== 'none') {
    extra.push('    tls: true')
    if (sni) extra.push(`    server-name: ${q(sni)}`)
    if (fp) extra.push(`    client-fingerprint: ${q(fp)}`)
  }
  return makeNode(percentDecode(fragment), 'vless', hp.server, hp.port, extra)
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
 * 解析订阅文本。顺序与桌面端一致：先按时长判断是不是 base64，
 * 再依次试 Clash YAML → 分享链接。都解析不出来才算失败。
 */
export function parseSubscription(text: string): SubNode[] {
  const trimmed = (text || '').trim()
  if (!trimmed) throw new Error('订阅内容为空')
  let decoded = trimmed
  const looksLikeLinks = trimmed.split(/\r?\n/).some((l) => l.toLowerCase().includes('://'))
  if (!trimmed.includes('proxies:') && !looksLikeLinks) {
    const b = decodeB64(trimmed)
    if (b) decoded = b
  }
  let nodes = parseYaml(decoded)
  if (!nodes.length) nodes = parseUriLines(decoded)
  if (!nodes.length) {
    throw new Error('订阅里没有可识别的节点（支持 Clash YAML、ss/vmess/trojan/vless/socks5/http 链接）')
  }
  return nodes
}
