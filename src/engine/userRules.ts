import type { Rule, Settings } from '../types'

/**
 * 传给原生内核的规则（与桌面 `core.rs::UserRule`、安卓 `CoreConfig` 的解析口径一致）。
 *
 * 只做「用户显式配置」这一件事：内置规则（内网直连、DOMAIN-SUFFIX local 等）
 * 由两端 render_config 硬编码，不进这里 —— 否则会和硬编码的那几条重复，
 * 用户关掉内置开关也拦不住（原生那份是兜底，关了就断内网）。
 */
export interface WireRule {
  type: string
  value: string
  policy: string
}

// 不含 GEOSITE：本项目刻意不带 geosite 数据文件，写了会让内核规则加载失败
const RULE_TYPES = ['DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'PROCESS-NAME', 'MATCH']
const RULE_POLICIES = ['DIRECT', 'WARP', 'REJECT']

/**
 * 把一行域名清洗成 DOMAIN-SUFFIX 的取值。
 * 用户习惯从别处粘贴 `https://example.com/`、`*.example.com`、`example.com # 注释`，
 * 直接写进配置会让整份 YAML 解析失败或规则永不命中，这里统一削掉。
 * 削完仍含 `,` `:` `#` 的一律丢弃：这些字符会破坏 rules 段的分隔与注释。
 */
function cleanDomain(raw: string): string {
  let d = raw.trim()
  if (!d || d.startsWith('#')) return ''
  // 行尾注释
  const hash = d.indexOf('#')
  if (hash >= 0) d = d.slice(0, hash).trim()
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '') // https://
  d = d.replace(/^\*\./, '')                    // *.example.com -> example.com
  d = d.replace(/^\.+/, '').replace(/\/.*$/, '') // 前导点、路径
  d = d.toLowerCase()                            // 域名不区分大小写，内核按字面匹配
  if (!d || /[,:#\s]/.test(d)) return ''
  return d
}

/** 单条规则合法化：类型/策略白名单 + 取值清洗。返回 null 表示丢弃。 */
function normalize(type: string, value: string, policy: string): WireRule | null {
  if (!RULE_TYPES.includes(type) || !RULE_POLICIES.includes(policy)) return null
  const v = value.trim()
  if (type === 'MATCH') {
    // MATCH 不吃取值，多写一段会变成 `MATCH,xxx,WARP` 这种内核解析失败的非法行
    return { type, value: '', policy }
  }
  if (!v || /[\n\r]/.test(v)) return null
  // 取值里再出现逗号会多拆出一段、`#` 之后会被 YAML 当注释，整行都会失效
  if (v.includes(',') || v.includes('#')) return null
  return { type, value: v, policy }
}

/**
 * 生成最终下发给内核的用户规则。
 *
 * 只在「自定义规则」模式下生效：全局代理与绕过大陆都由原生按模式注入固定规则，
 * 这时候再把用户规则插进去，会和模式语义打架（用户以为切了全局、实际被旧规则截走）。
 *
 * 顺序即优先级：规则列表（用户逐条添加，顺序就是界面上看到的顺序）
 * → 直连域名 → 代理域名。原生会把这一串整体放在广告拦截与 MATCH 之前。
 */
export function buildUserRules(settings: Settings, rules: Rule[]): WireRule[] {
  if (settings.proxyMode !== 'custom') return []

  const out: WireRule[] = []
  for (const r of rules) {
    if (r.builtin || !r.enabled) continue
    const n = normalize(r.type, r.value, r.policy)
    if (n) out.push(n)
  }

  // 只按换行切分：UI 写的是「每行一个」。按逗号切会把 `a.com,b.com` 拆成两个
  // 合法域名、把 `bad,comma` 拆成 `bad` 和 `comma` 两条错误规则 —— 用户看着自己的
  // 一行输入变成两条莫名其妙的规则，比直接丢掉更难排查。
  for (const line of settings.domainDirect.split('\n')) {
    const d = cleanDomain(line)
    if (d) out.push({ type: 'DOMAIN-SUFFIX', value: d, policy: 'DIRECT' })
  }
  for (const line of settings.domainProxy.split('\n')) {
    const d = cleanDomain(line)
    if (d) out.push({ type: 'DOMAIN-SUFFIX', value: d, policy: 'WARP' })
  }
  return out
}
