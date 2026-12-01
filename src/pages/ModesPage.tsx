import { useEffect, useMemo, useRef, useState } from 'react'
import { Layers, Link2, RefreshCw, Trash2, Check, AlertCircle, ArrowRight, Zap, Timer, Square, Gauge, Star } from 'lucide-react'
import { useStore, newId } from '../store'
import { tr } from '../i18n'
import { Card, Segment, Toggle, FieldRow, formatRate } from '../components/ui'
import { Flag } from '../components/Flag'
import { codeFromNode, displayNodeName } from '../lib/region'
import { parseSubscription } from '../engine/subscription'
import { delayClass, speedClass } from '../lib/stat'
import type { Subscription, SubNode, NodeStat } from '../types'

export function ModesPage() {
  const store = useStore()
  const { settings: s, subscriptions, subNodes, savedNodes, nodeStats } = store
  const t = (k: string, v?: Record<string, string | number>) => tr(k, s.lang, v)
  const [source, setSource] = useState('')
  /** 订阅显示名：导入时可改，留空则按域名/「手动导入」自动取 */
  const [subName, setSubName] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  /** 正在刷新的订阅 id：让对应那一行单独转圈，而不是所有行一起 */
  const [refreshingId, setRefreshingId] = useState<string | null>(null)
  /** 刷新结果必须显示在订阅列表卡片里 —— 原来只有页面上方的导入区有提示，
      点列表里的刷新按钮后什么都看不到，看着像「点了没反应」 */
  const [listMsg, setListMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null)
  // 排序存进设置：本页是条件渲染的，切页即卸载，组件内 state 会被重置成默认顺序
  const sortKey = s.subSort
  const setSortKey = (v: 'default' | 'delay' | 'speed') => store.setSetting('subSort', v)
  const abortRef = useRef(false)

  /** 订阅节点测速要临时占用内核（Android 只有一个嵌入内核，没有桌面那种独立进程） */
  const isAndroid = /Android/i.test(navigator.userAgent)
  const connected = useStore((st) => st.conn.connected)
  const connecting = useStore((st) => st.conn.connecting)

  const desk = (window as any).AnTunDesktop

  /**
   * 拉取订阅并解析。
   *
   * 桌面端 Rust 一次调用就返回节点数组；Android 只原生负责「把文本抓回来」
   * （WebView 里 fetch 会被 CORS 挡住，原生 HTTP 没有这个限制），解析交给
   * shared 的 parseSubscription，两端产出格式完全一致。
   *
   * 机场域名（pages.dev 之类）直连会被 SNI 阻断，实测直连 0/5 全失败，
   * 所以隧道在跑时把本地混合端口一起传给 Rust，让它先走隧道再退回直连。
   */
  const localProxy = (): string | undefined => {
    const st = useStore.getState()
    if (!st.conn.connected) return undefined
    return `http://127.0.0.1:${st.settings.mixedPort || 7890}`
  }
  const fetchNodes = async (url: string): Promise<SubNode[]> => {
    const r = await desk.subscriptionFetch(url, localProxy())
    return typeof r === 'string' ? parseSubscription(r) : (r as SubNode[])
  }
  const parseNodes = async (text: string): Promise<SubNode[]> => {
    try {
      const r = await desk.subscriptionParse(text)
      return typeof r === 'string' ? parseSubscription(r) : (r as SubNode[])
    } catch (e: any) {
      // 桥接层明确报「尚未接入」时用本地解析兜底，其它错误照常抛给用户
      if (e?.unsupported) return parseSubscription(text)
      throw e
    }
  }

  const importSource = async () => {
    const text = source.trim()
    if (!text || busy) return
    setBusy(true)
    setMsg(null)
    try {
      if (!desk?.isDesktop) throw new Error(t('desktopOnly'))
      const isUrl = /^https?:\/\//i.test(text)
      const nodes = isUrl ? await fetchNodes(text) : await parseNodes(text)
      if (!nodes?.length) throw new Error(t('subscriptionEmpty'))
      const id = newId()
      const fallback = isUrl ? new URL(text).hostname : t('pastedSource')
      const name = subName.trim() || fallback
      const sub: Subscription = { id, name, url: text, updatedAt: Date.now() }
      const scoped = nodes.map((n: any) => ({ ...n, subId: id }))
      store.addSubscription(sub)
      store.setSubNodes([...store.subNodes.filter((n) => n.subId !== id && n.subId !== text), ...scoped])
      store.setSetting('connMode', 'subscription')
      if (!store.settings.frontNodeId) store.setSetting('frontNodeId', scoped[0].id)
      store.log('INFO', `subscription imported: ${name} (${scoped.length} nodes)`)
      store.addHistory(`subscription ${name}: ${scoped.length} nodes`)
      setMsg({ ok: true, text: t('subscriptionImported', { n: scoped.length }) })
      setSource('')
      setSubName('')
    } catch (e: any) {
      setMsg({ ok: false, text: `${t('subscriptionFailed')}: ${e.message}` })
      store.log('ERROR', `subscription import failed: ${e.message}`)
    } finally {
      setBusy(false)
    }
  }

  const refresh = async (sub: Subscription) => {
    if (refreshingId) return
    setRefreshingId(sub.id)
    setListMsg(null)
    try {
      if (!desk?.isDesktop) throw new Error(t('desktopOnly'))
      const nodes = await fetchNodes(sub.url)
      if (!nodes?.length) throw new Error(t('subscriptionEmpty'))
      const scoped = nodes.map((n: any) => ({ ...n, subId: sub.id }))
      const before = useStore.getState()
      const prevId = before.settings.frontNodeId
      const prevNode = before.subNodes.find((n) => n.id === prevId)
      store.setSubNodes([...before.subNodes.filter((n) => n.subId !== sub.id), ...scoped])
      store.addSubscription({ ...sub, updatedAt: Date.now() })
      // 节点 id 由名字派生，订阅换内容后原选中项可能已经不存在；
      // 不重选的话下次连接会直接报「订阅模式尚未选择前置节点」。
      // 能按名字找回同一个出口就找回，找不到再退到第一个。
      if (!scoped.some((n) => n.id === prevId) && prevNode
        && (prevNode.subId === sub.id || prevNode.subId === sub.url)) {
        const pick = scoped.find((n) => n.name === prevNode.name) ?? scoped[0]
        store.setSetting('frontNodeId', pick.id)
        store.log('INFO', `subscription refresh: 原节点已不在列表，改选 ${pick.name}`)
      }
      const connectedNow = useStore.getState().conn.connected
      setListMsg({
        ok: true,
        text: t('subRefreshOk', { n: scoped.length }) + (connectedNow ? ` · ${t('subRefreshReconnect')}` : ''),
      })
      store.log('INFO', `subscription refreshed: ${sub.name} (${scoped.length} nodes)`)
      store.addHistory(`subscription refresh ${sub.name}: ${scoped.length} nodes`)
    } catch (e: any) {
      const text = e?.message || String(e)
      setListMsg({ ok: false, text: `${t('subRefreshFail')}${text}` })
      store.log('ERROR', `subscription refresh failed: ${sub.name} · ${text}`)
    } finally {
      setRefreshingId(null)
    }
  }

  /** 删除订阅后如果当前前置节点属于它，必须重新指一个，否则连接会报错 */
  const removeSub = (sub: Subscription) => {
    if (!window.confirm(t('deleteSubConfirm', { name: sub.name }))) return
    const before = useStore.getState().settings.frontNodeId
    store.removeSubscription(sub.id)
    const after = useStore.getState()
    const stillValid = after.subNodes.some((n) => n.id === before)
      || after.savedNodes.some((n) => n.id === before)
    if (!stillValid) store.setSetting('frontNodeId', after.subNodes[0]?.id ?? '')
    store.log('INFO', `subscription removed: ${sub.name}`)
    setListMsg(null)
  }

  // 离开页面时确保测速核心被杀掉，避免孤儿进程
  useEffect(() => () => { void desk?.nodeTestStop?.().catch(() => {}) }, [desk])

  const stopTest = () => {
    // 立刻回一句「正在停止」：测速内核可能要等当前这一批请求返回，
    // 期间按钮仍显示「停止测速」，不给反馈会被当成没点上。
    setTestMsg({ ok: true, text: t('testStopping') })
    abortRef.current = true
    void desk?.nodeTestStop?.().catch(() => {})
  }

  /** 一键测速：先并发测延迟，再按批并发测下载速度（每批 3 个，避免互相抢带宽） */
  const runTest = async (withSpeed: boolean) => {
    if (!desk?.isDesktop) {
      setTestMsg({ ok: false, text: t('desktopOnly') })
      return
    }
    if (testing) return
    if (!subNodes.length) {
      setTestMsg({ ok: false, text: t('nodeTestEmpty') })
      return
    }
    // Android 只有一个嵌入内核，测速会临时替换它的配置 —— 已连接时这么做等于直接断线
    if (isAndroid && (connected || connecting)) {
      setTestMsg({ ok: false, text: t('speedTestNeedIdle') })
      return
    }
    abortRef.current = false
    setTesting(true)
    setTestMsg(null)
    setProgress({ done: 0, total: subNodes.length })
    let speedReady = true
    try {
      const start = await desk.nodeTestStart(subNodes)
      if (start?.skipped?.length) {
        store.mergeNodeStats(start.skipped.map((id: string) => ({ id, delay: -1, speed: 0, bytes: 0, error: t('nodeCfgRejected') })))
      }
      // Android 会回报 speed=false：测速内核没起来时只有延迟，不要假装在测速度
      speedReady = start?.speed !== false
      const delays: NodeStat[] = await desk.nodeTestDelay()
      store.mergeNodeStats(delays || [])
      setProgress({ done: (delays || []).length, total: subNodes.length })
      const reachable = (delays || []).filter((d) => d.delay > 0)
      store.log('INFO', `node test delay: ${reachable.length}/${(delays || []).length} reachable`)
      if (withSpeed && speedReady && !abortRef.current) {
        const list = (reachable.length ? reachable : delays || []).map((d) => d.id)
        // 与原生侧测速线程数一致：4 路并发下载，再多就互相抢带宽反而测不准
        const batch = 4
        let done = 0
        // 速度阶段单独计数：否则进度条会一直停在「76/76」，看起来像卡死
        setProgress({ done: 0, total: list.length })
        for (let i = 0; i < list.length; i += batch) {
          if (abortRef.current) break
          const part = list.slice(i, i + batch)
          const res: NodeStat[] = await desk.nodeTestSpeed(part, 6, part.length)
          // 速度阶段回的是 delay=-1：原样合并会把上一阶段测好的延迟抹成「—」，
          // 所以这里把已有延迟补回去（只补不回退）
          const prevStats = useStore.getState().nodeStats
          store.mergeNodeStats((res || []).map((r) => ({
            ...r,
            delay: r.delay > 0 ? r.delay : (prevStats[r.id]?.delay ?? r.delay),
          })))
          done += part.length
          setProgress({ done, total: list.length })
        }
      }
      if (abortRef.current) {
        setTestMsg({ ok: true, text: t('testStopped') })
        store.log('INFO', 'node test aborted by user')
      } else if (withSpeed && !speedReady) {
        // 内核没起来就别显示「完成」，否则用户会以为速度那列空白是节点的问题
        setTestMsg({ ok: false, text: t('speedTestUnavailable') })
        store.addHistory(`node test: ${reachable.length}/${subNodes.length} reachable (delay only)`)
      } else {
        setTestMsg({ ok: true, text: t('nodeTestDone') })
        store.addHistory(`node test: ${reachable.length}/${subNodes.length} reachable`)
      }
    } catch (e: any) {
      // 用户点了「停止测速」：内核已被杀，在途的 REST 请求 / curl 必然失败。
      // 这不是错误，不能拿「测速失败：测速会话未启动」去吓用户。
      if (abortRef.current) {
        setTestMsg({ ok: true, text: t('testStopped') })
        store.log('INFO', 'node test aborted by user')
      } else {
        const text = e?.message || String(e)
        setTestMsg({ ok: false, text: `${t('nodeTestFailed')}: ${text}` })
        store.log('ERROR', `node test failed: ${text}`)
      }
    } finally {
      try { await desk?.nodeTestStop?.() } catch { /* ignore */ }
      setTesting(false)
      setProgress({ done: 0, total: 0 })
    }
  }

  const nodeList = useMemo<SubNode[]>(() => {
    if (sortKey === 'default') return subNodes
    const weight = (n: SubNode) => {
      const st = nodeStats[n.id]
      if (sortKey === 'delay') return st && st.delay > 0 ? st.delay : Number.MAX_SAFE_INTEGER
      return st && st.speed > 0 ? -st.speed : Number.MAX_SAFE_INTEGER
    }
    return [...subNodes].sort((a, b) => weight(a) - weight(b))
  }, [subNodes, nodeStats, sortKey])

  // 协议缩写：完整名（wireguard）在窄列里会被截断
  const shortType = (t2: string) => {
    const map: Record<string, string> = {
      wireguard: 'WG', ss: 'SS', shadowsocks: 'SS', vmess: 'VMess', vless: 'VLESS', trojan: 'Trojan', socks5: 'SOCKS5', http: 'HTTP',
    }
    return map[t2.toLowerCase()] || t2.toUpperCase()
  }

  /**
   * 「config → 收藏 id」索引：收藏以 config 去重（同一节点名/地址可能重复），
   * 所以判断是否已收藏不能按节点 id。
   */
  const savedByConfig = useMemo(
    () => new Map(savedNodes.map((n) => [n.config, n.id])),
    [savedNodes],
  )

  /** 行内收藏按钮：已收藏则取消，未收藏则连同当前延迟/速度一起存下来 */
  const toggleSaved = (node: SubNode) => {
    const hit = savedByConfig.get(node.config)
    if (hit) {
      store.removeSaved([hit])
      setTestMsg({ ok: true, text: t('savedRemoveDone') })
      store.log('INFO', `saved node removed: ${node.name}`)
      return
    }
    const st = nodeStats[node.id]
    // 顺手把当前测试结果带进收藏，收藏页打开就有延迟/速度可看
    const added = store.saveNodes([{
      ...node,
      source: t('savedFromSub'),
      savedAt: Date.now(),
      delay: st?.delay,
      speed: st?.speed,
    }], t('savedFromSub'))
    setTestMsg({ ok: added > 0, text: added > 0 ? t('savedAddDone') : t('savedDup') })
    if (added > 0) store.log('INFO', `saved node added: ${node.name}`)
  }

  return (
    <div className="page-wrap fade-in stack">
      <Card title={<><Layers size={16} />{t('connMode')}</>}>
        <Segment
          value={s.connMode}
          onChange={(v) => store.setSetting('connMode', v)}
          options={[
            { value: 'warp', label: t('modeWarp') },
            { value: 'subscription', label: t('modeSubscription') },
          ]}
        />
        <div className="card-desc" style={{ marginTop: 12 }}>
          {s.connMode === 'warp' ? t('modeWarpDesc') : t('modeSubscriptionDesc')}
        </div>
      </Card>

      {s.connMode === 'subscription' && (
        <>
          <Card title={<><Link2 size={16} />{t('subscriptionImport')}</>} sub={t('subscriptionHint')}>
            <textarea
              className="input"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder={t('subscriptionPlaceholder')}
              rows={3}
              style={{ width: '100%' }}
            />
            {/* 名称放在导入前：导入后列表里只剩名字，默认取域名往往一长串看不清 */}
            <div className="sub-name-field">
              <span className="muted">{t('subName')}</span>
              <input
                className="input"
                value={subName}
                maxLength={40}
                placeholder={t('subNamePlaceholder')}
                onChange={(e) => setSubName(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10 }}>
              <button className="btn btn-primary" onClick={importSource} disabled={!source.trim() || busy}>
                <Link2 size={14} />{busy ? t('scanning') : t('subscriptionImport')}
              </button>
              {msg && (
                <span className="msg-line" style={{ color: msg.ok ? 'var(--success)' : 'var(--danger)', display: 'flex', alignItems: 'center', gap: 6 }}>
                  {msg.ok ? <Check size={13} /> : <AlertCircle size={13} />}{msg.text}
                </span>
              )}
            </div>
          </Card>

          <Card
            title={<><ArrowRight size={16} />{t('subExitTitle')}</>}
            sub={s.subExit === 'node' ? t('subExitDescNode') : t('subExitDescWarp')}
          >
            <Segment
              value={s.subExit}
              onChange={(v) => store.setSetting('subExit', v)}
              options={[
                { value: 'node', label: t('subExitNode') },
                { value: 'warp', label: t('subExitWarp') },
              ]}
            />
            {s.subExit === 'node' && (
              <FieldRow title={t('subViaWarp')} desc={t('subViaWarpDesc')} control={
                <Toggle checked={s.subViaWarp} onChange={(v) => store.setSetting('subViaWarp', v)} />
              } />
            )}
            <div className="card-desc" style={{ marginTop: 10 }}>{t('subExitApply')}</div>
          </Card>

          <Card title={<><RefreshCw size={16} />{t('subscriptionList')}</>} sub={t('totalNodes', { n: subNodes.length })}>
            {subscriptions.length ? subscriptions.map((sub) => (
              /* 只留「名称 + 刷新 + 删除」：地址和节点数在手机上会把一行挤成五段竖排，
                 名称才是用户用来认订阅的那一项，其余信息归到卡片副标题里 */
              <div key={sub.id} className="sub-row">
                <span className="sub-name mono strong" title={sub.name}>{sub.name}</span>
                <button
                  className="icon-btn" onClick={() => void refresh(sub)}
                  disabled={refreshingId !== null || busy}
                  title={t('refreshSub')} aria-label={t('refreshSub')}
                >
                  <RefreshCw size={14} className={refreshingId === sub.id ? 'spin' : ''} />
                </button>
                <button
                  className="icon-btn danger" title={t('deleteSub')} aria-label={t('deleteSub')}
                  onClick={() => removeSub(sub)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            )) : (
              <div className="muted" style={{ padding: 24, textAlign: 'center', fontSize: 12 }}>{t('noSubscription')}</div>
            )}
            {listMsg && (
              <div
                className="inline-msg"
                style={{ marginTop: 10, color: listMsg.ok ? 'var(--success)' : 'var(--danger)' }}
              >
                {listMsg.ok ? <Check size={13} style={{ marginTop: 2, flexShrink: 0 }} /> : <AlertCircle size={13} style={{ marginTop: 2, flexShrink: 0 }} />}
                <span style={{ wordBreak: 'break-word' }}>{listMsg.text}</span>
              </div>
            )}
          </Card>

          <Card
            title={<><Gauge size={16} />{t('subscriptionNodes')}</>}
            sub={testing ? `${t('testing')} ${progress.done}/${progress.total}` : t('selectFrontNode')}
          >
            {/* 一行三件：测速 / 停止（测速中顶替「仅测延迟」）/ 排序。
                说明文字单独一行 —— 塞进同一行时它按 min-width:150px 撑开，
                手机上排序框必然被挤到下一行，看起来像「换行错位」。 */}
            <div className="node-toolbar">
              <button className="btn btn-primary btn-sm" onClick={() => runTest(true)} disabled={testing || !subNodes.length}>
                <Zap size={14} /><span className="btn-label">{testing ? t('testing') : t('testAll')}</span>
              </button>
              {testing ? (
                <button className="btn btn-ghost btn-sm" onClick={stopTest}>
                  <Square size={12} /><span className="btn-label">{t('testStop')}</span>
                </button>
              ) : (
                <button className="btn btn-ghost btn-sm" onClick={() => runTest(false)} disabled={!subNodes.length}>
                  <Timer size={14} /><span className="btn-label">{t('testDelayOnly')}</span>
                </button>
              )}
              <select
                className="select node-sort"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as 'default' | 'delay' | 'speed')}
                title={t('sortBy')}
              >
                <option value="default">{t('sortDefault')}</option>
                <option value="delay">{t('sortDelay')}</option>
                <option value="speed">{t('sortSpeed')}</option>
              </select>
            </div>
            <div className="node-hint muted">{t(isAndroid ? 'nodeTestHintAndroid' : 'nodeTestHint')}</div>
            {testing && progress.total > 0 && (
              <div className="test-progress"><i style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} /></div>
            )}
            {testMsg && (
              <div className="test-msg" style={{ color: testMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
                {testMsg.ok ? <Check size={13} /> : <AlertCircle size={13} />}{testMsg.text}
              </div>
            )}
            <div className="hscroll">
              <div className="sub-table">
                <div className="table-head t">
                  <span>{t('nodes')}</span>
                  <span className="hide-sm">{t('nodeType')}</span>
                  <span className="hide-sm">{t('nodeAddress')}</span>
                  <span>{t('nodeDelay')}</span>
                  <span>{t('nodeSpeed')}</span>
                  <span style={{ textAlign: 'right' }}>{t('nodeAction')}</span>
                </div>
                {nodeList.length ? nodeList.map((node) => {
                  const selected = s.frontNodeId === node.id
                  const st = nodeStats[node.id]
                  const delay = st?.delay ?? -1
                  const speed = st?.speed ?? 0
                  const failed = !!(st?.error && delay <= 0 && speed <= 0)
                  // 速度阶段跑过但没拿到数据：显示「—」而不是「· · ·」，否则看起来像还在测
                  const speedFailed = !!st?.spTried && speed <= 0
                  const isSaved = savedByConfig.has(node.config)
                  return (
                    <div key={node.id} className={`node-row t ${selected ? 'selected' : ''}`}
                      onClick={() => { store.setSetting('frontNodeId', node.id); store.setSetting('connMode', 'subscription') }} tabIndex={0}
                      onKeyDown={(e) => { if (e.key === 'Enter') { store.setSetting('frontNodeId', node.id); store.setSetting('connMode', 'subscription') } }}>
                      <span className="cell mono strong with-flag" title={node.name}>
                        <Flag code={codeFromNode(node.name, node.server)} lang={s.lang} size={14} />
                        <span>{displayNodeName(node.name)}</span>
                      </span>
                      <span className="cell hide-sm">{shortType(node.nodeType)}</span>
                      <span className="cell mono hide-sm" title={`${node.server}:${node.port}`}>{node.server}:{node.port}</span>
                      <span className={`cell node-stat ${delayClass(delay)}`} title={failed ? st?.error : undefined}>
                        {delay > 0 ? `${delay} ms` : (failed ? '—' : '· · ·')}
                      </span>
                      <span className={`cell node-stat ${speedClass(speed)}`} title={speedFailed ? st?.error : undefined}>
                        {speed > 0 ? formatRate(speed) : (failed || speedFailed ? '—' : '· · ·')}
                      </span>
                      <span className="cell node-row-actions">
                        <button
                          className={`icon-btn ${isSaved ? 'starred' : ''}`}
                          title={isSaved ? t('savedInList') : t('savedAddOne')}
                          aria-label={isSaved ? t('savedInList') : t('savedAddOne')}
                          onClick={(ev) => { ev.stopPropagation(); toggleSaved(node) }}
                          onKeyDown={(ev) => ev.stopPropagation()}
                        >
                          <Star size={14} fill={isSaved ? 'var(--brand)' : 'none'} />
                        </button>
                        {/* 状态文字不能和星标按钮一起被压缩：flex 项默认 min-width:auto
                            在 27px 字号下会把「✓ 当前选择」挤成两行，所以给它 nowrap + flex:none */}
                        <span className={`node-pick-state${selected ? ' on' : ''}`}>
                          {selected ? <><Check size={14} /> {t('frontSelected')}</> : t('select')}
                        </span>
                      </span>
                    </div>
                  )
                }) : (
                  <div className="muted" style={{ padding: 24, textAlign: 'center', fontSize: 12 }}>{t('noSubscription')}</div>
                )}
              </div>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
