import { useEffect, useState } from 'react'
import { ShieldCheck, ShieldOff, Plus, Trash2 } from 'lucide-react'
import { useStore } from '../store'
import { tr } from '../i18n'
import { Card, Segment, Toggle } from '../components/ui'
import type { Rule } from '../types'

// GEOSITE 不在列表里：本项目刻意不带 geosite 数据文件（避免首次启动下载失败），
// 用户写了这条规则内核会因缺数据加载失败，整份配置起不来。国内直连走「分流模式」。
const TYPES: Rule['type'][] = ['DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'PROCESS-NAME', 'MATCH']
const POLICIES: Rule['policy'][] = ['DIRECT', 'WARP', 'REJECT']

export function RulesPage() {
  const store = useStore()
  const { settings, rules } = store
  const t = (k: string) => tr(k, settings.lang)
  const [type, setType] = useState<Rule['type']>('DOMAIN-SUFFIX')
  const [value, setValue] = useState('')
  const [policy, setPolicy] = useState<Rule['policy']>('WARP')
  // 广告拦截清单以 Rust 侧为唯一来源，这里只取条数和样例做展示
  const [adInfo, setAdInfo] = useState<{ count: number; samples: string[] } | null>(null)
  // 国内直连清单同理：条数随包固定，取不到就显示「—」
  const [cnInfo, setCnInfo] = useState<{ count: number; proxyCount: number; samples: string[] } | null>(null)

  useEffect(() => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.adBlockInfo) return
    desk.adBlockInfo().then(setAdInfo).catch(() => setAdInfo(null))
  }, [])

  useEffect(() => {
    const desk = (window as any).AnTunDesktop
    if (!desk?.cnDirectInfo) return
    desk.cnDirectInfo().then(setCnInfo).catch(() => setCnInfo(null))
  }, [])

  const custom = rules.filter((r) => !r.builtin)

  return (
    <div className="page-wrap fade-in stack">
      {/* 广告拦截：与分流模式无关，始终在 MATCH 之前把清单域名判成 REJECT */}
      <Card
        title={<><ShieldOff size={16} />{t('adBlockTitle')}</>}
        sub={adInfo ? tr('adBlockCount', settings.lang, { n: adInfo.count }) : undefined}
      >
        {/* is-multiline：说明占了 3~4 行，开关要跟标题首行对齐，而不是浮在整段文字的垂直中间 */}
        <div className="field-row is-multiline">
          <Toggle checked={settings.adBlock} onChange={(v) => store.setSetting('adBlock', v)} />
          <div className="field-label">
            {/* 开/关状态跟标题同一行：手机上这一行只有「标题 + 开关」两个格子，
                徽标若单独作为第三列会和开关抢同一个格位叠在一起 */}
            <div className="t rule-ad-title">
              {t('adBlockOn')}
              <span className={`badge ${settings.adBlock ? 'badge-green' : 'badge-gray'}`}>
                {t(settings.adBlock ? 'on' : 'off')}
              </span>
            </div>
            <div className="d">{t('adBlockDesc')}</div>
          </div>
          {/* 手机上说明改成整行宽度（窄列里会被折成 4 行），桌面端隐藏这一份 */}
          <div className="d d-wide" aria-hidden="true">{t('adBlockDesc')}</div>
        </div>
        {adInfo && adInfo.samples.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
            {adInfo.samples.map((d) => (
              <span key={d} className="badge badge-gray mono badge-xs">{d}</span>
            ))}
          </div>
        )}
      </Card>

      <Card title={<><ShieldCheck size={16} />{t('proxyMode')}</>}>
        <Segment
          value={settings.proxyMode}
          onChange={(v) => store.setSetting('proxyMode', v)}
          options={[
            { value: 'custom', label: t('proxyModeCustom') },
            { value: 'bypass-mainland', label: t('proxyModeBypass') },
            { value: 'global', label: t('proxyModeGlobal') },
          ]}
        />
        {/* 三种模式的实际差别只有一句说明，放在分段下面比塞进选项标签里清楚 */}
        <div className="d" style={{ marginTop: 10 }}>
          {settings.proxyMode === 'bypass-mainland'
            ? tr('proxyModeBypassDesc', settings.lang, { n: cnInfo?.count ?? '—', p: cnInfo?.proxyCount ?? '—' })
            : settings.proxyMode === 'global'
              ? t('proxyModeGlobalDesc')
              : t('proxyModeCustomDesc')}
        </div>
        {settings.proxyMode === 'bypass-mainland' && cnInfo && cnInfo.samples.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
            {cnInfo.samples.map((d) => (
              <span key={d} className="badge badge-green mono badge-xs">{d}</span>
            ))}
          </div>
        )}
      </Card>

      {settings.proxyMode === 'custom' && (
        <>
          <Card title={<><Plus size={16} />{t('addRule')}</>}>
            <div className="rule-add-row">
              <select className="select" value={type} onChange={(e) => setType(e.target.value as Rule['type'])}>
                {TYPES.map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
              <input className="input" value={value} onChange={(e) => setValue(e.target.value)}
                placeholder={t('ruleValue')} style={{ flex: 1, minWidth: 160 }} />
              <select className="select" value={policy} onChange={(e) => setPolicy(e.target.value as Rule['policy'])}>
                {POLICIES.map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
              <button className="btn btn-primary" disabled={!value.trim() && type !== 'MATCH'}
                onClick={() => {
                  store.addRule({ type, value: value.trim(), policy, enabled: true })
                  setValue('')
                  store.log('INFO', `rule added: ${type},${value},${policy}`)
                }}>
                <Plus size={15} />{t('addRule')}
              </button>
            </div>
          </Card>

          {/* 规则在建连时生成进内核配置，改完要重连才生效 —— 不提示的话
              用户会以为开关拨了没反应 */}
          <Card title={t('ruleList')} sub={`${custom.length} · ${t('ruleApplyHint')}`}>
            {/* rule-scroll：手机上整行不折行，宽度超出时在列表下方出现横向滚动条，
                宁可左右划也不要「内置」被挤到第二行 */}
            <div className="rule-scroll">
              <div className="stack" style={{ gap: 0 }}>
                {rules.map((r) => (
                  <div key={r.id} className="field-row rule-row" style={{ opacity: r.enabled ? 1 : .5 }}>
                    {/* 内置规则的实际行为写死在两端 render_config 里（内网直连、MATCH），
                        这里的开关关不掉它们 —— 允许拨动只会让用户以为生效了 */}
                    <Toggle checked={r.enabled} onChange={() => store.toggleRule(r.id)} disabled={r.builtin} />
                    <div className="field-label">
                      {/* 类型徽标 + 值 + 「内置」：三者必须同一行，绝不换行 */}
                      <div className="t mono rule-title" title={r.value || undefined}>
                        <span className="badge badge-gray badge-xs">{r.type}</span>
                        <span className="rule-value">{r.value || '—'}</span>
                        {r.builtin && <span className="badge badge-blue badge-xs">{t('builtin')}</span>}
                      </div>
                    </div>
                    <span className={`badge ${r.policy === 'WARP' ? 'badge-blue' : r.policy === 'DIRECT' ? 'badge-green' : 'badge-red'}`}>{r.policy}</span>
                    {!r.builtin && <button className="btn btn-danger btn-sm" onClick={() => store.removeRule(r.id)}><Trash2 size={13} /></button>}
                  </div>
                ))}
                {!custom.length && <div className="muted" style={{ fontSize: 12, padding: '14px 0' }}>{t('noRules')}</div>}
              </div>
            </div>
          </Card>

          <Card title={t('domainDirect')}>
            <textarea className="input" rows={4} value={settings.domainDirect}
              onChange={(e) => store.setSetting('domainDirect', e.target.value)}
              placeholder={'example.com\n*.local'} style={{ width: '100%', resize: 'vertical' }} />
          </Card>
          <Card title={t('domainProxy')}>
            <textarea className="input" rows={4} value={settings.domainProxy}
              onChange={(e) => store.setSetting('domainProxy', e.target.value)}
              placeholder={'google.com\nyoutube.com'} style={{ width: '100%', resize: 'vertical' }} />
          </Card>
        </>
      )}
    </div>
  )
}
