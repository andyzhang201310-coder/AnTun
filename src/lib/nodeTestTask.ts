import { create } from 'zustand'
import { useStore } from '../store'
import { tr } from '../i18n'
import type { NodeStat, SubNode } from '../types'

/**
 * 订阅/收藏节点测速任务（模块级单例）。
 *
 * 为什么不能留在页面组件里：测速一轮要十几秒到几分钟，用户按遥控器切到别的页面时
 * 页面是条件渲染的（直接卸载），组件里的 `testing` / `progress` 会全部丢掉；
 * 更糟的是旧代码的卸载钩子会顺手 `nodeTestStop()` —— 测速内核被杀，回来看到的
 * 是「什么都没在跑」，之前测出的那几行结果还停在半路。
 *
 * 现在任务挂在模块上，页面只是订阅者：切页不影响任务，回来能接着看进度与结果。
 */

export type NodeTestScope = '' | 'sub' | 'saved'
export type NodeTestPhase = '' | 'delay' | 'speed'

export interface NodeTestMsg {
  ok: boolean
  text: string
}

interface NodeTestStore {
  running: boolean
  phase: NodeTestPhase
  done: number
  total: number
  /** 当前（或最近一次）任务的发起页面：切回来时只认自己那一摊 */
  scope: NodeTestScope
  msg: NodeTestMsg | null
  /** 是否测了速度（只测延迟时进度条分母不同） */
  withSpeed: boolean
}

export const useNodeTest = create<NodeTestStore>()(() => ({
  running: false,
  phase: '',
  done: 0,
  total: 0,
  scope: '',
  msg: null,
  withSpeed: false,
}))

/** 置位只走这一个入口，避免各处 set 出不一致的组合 */
function patch(p: Partial<NodeTestStore>) {
  useNodeTest.setState(p)
}

/** 用户点了「停止测速」：内核已被杀，在途请求必然失败，别当错误报 */
let abortRequested = false
/** 重入锁：状态更新是异步渲染的，连点两下不能起两轮 */
let inFlight = false

export function isNodeTestRunning() {
  return inFlight
}

export interface StartOptions {
  scope: Exclude<NodeTestScope, ''>
  nodes: SubNode[]
  withSpeed: boolean
  /** 速度阶段每批并发数：订阅 4 路、收藏 3 路（收藏项多为同一机场，再多互相抢带宽） */
  speedBatch: number
  /** 延迟结果落库方式：订阅进 nodeStats，收藏进 savedNodes */
  applyDelays: (stats: NodeStat[]) => void
  applySpeed: (stats: NodeStat[]) => void
  /** 测完回调（成功路径），用于写日志/历史 */
  onFinished?: (info: { reachable: number; total: number; aborted: boolean; speedReady: boolean }) => void
  /** 测速前的前置检查：安卓内核独占，已连接时不能测。返回错误文案表示不允许 */
  precheck?: () => string | null
}

/**
 * 启动一轮测速。返回时任务已结束（页面调用方不 await 也没关系）。
 */
export async function startNodeTest(opts: StartOptions): Promise<void> {
  const store = useStore.getState()
  const lang = store.settings.lang
  const t = (k: string, v?: Record<string, string | number>) => tr(k, lang, v)
  const desk = (window as any).AnTunDesktop

  if (inFlight) return
  if (!desk?.isDesktop) {
    patch({ scope: opts.scope, msg: { ok: false, text: t('desktopOnly') } })
    return
  }
  if (!opts.nodes.length) {
    patch({ scope: opts.scope, msg: { ok: false, text: t('nodeTestEmpty') } })
    return
  }
  const blocked = opts.precheck?.()
  if (blocked) {
    patch({ scope: opts.scope, msg: { ok: false, text: blocked } })
    return
  }

  inFlight = true
  abortRequested = false
  patch({
    running: true, phase: 'delay', done: 0, total: opts.nodes.length,
    scope: opts.scope, msg: null, withSpeed: opts.withSpeed,
  })

  let speedReady = true
  let reachable = 0
  try {
    const start = await desk.nodeTestStart(opts.nodes)
    if (start?.skipped?.length) {
      useStore.getState().mergeNodeStats(start.skipped.map((id: string) => ({
        id, delay: -1, speed: 0, bytes: 0, error: t('nodeCfgRejected'),
      })))
    }
    // Android 会回报 speed=false：测速内核没起来时只有延迟，不要假装在测速度
    speedReady = start?.speed !== false

    const delays: NodeStat[] = await desk.nodeTestDelay()
    opts.applyDelays(delays || [])
    patch({ done: (delays || []).length })
    const good = (delays || []).filter((d) => d.delay > 0)
    reachable = good.length
    useStore.getState().log('INFO', `node test delay: ${good.length}/${(delays || []).length} reachable`)

    if (opts.withSpeed && speedReady && !abortRequested) {
      const list = (good.length ? good : delays || []).map((d) => d.id)
      const batch = Math.max(1, opts.speedBatch)
      let done = 0
      // 速度阶段单独计数：否则进度条会一直停在「76/76」，看起来像卡死
      patch({ phase: 'speed', done: 0, total: list.length })
      for (let i = 0; i < list.length; i += batch) {
        if (abortRequested) break
        const part = list.slice(i, i + batch)
        const res: NodeStat[] = await desk.nodeTestSpeed(part, 6, part.length)
        // 速度阶段回的是 delay=-1：原样合并会把上一阶段测好的延迟抹成「—」，
        // 所以把已有延迟补回去（只补不回退）
        const prevStats = useStore.getState().nodeStats
        opts.applySpeed((res || []).map((r) => ({
          ...r,
          delay: r.delay > 0 ? r.delay : (prevStats[r.id]?.delay ?? r.delay),
        })))
        done += part.length
        patch({ done })
      }
    }

    if (abortRequested) {
      patch({ msg: { ok: true, text: t('testStopped') } })
      useStore.getState().log('INFO', 'node test aborted by user')
    } else if (opts.withSpeed && !speedReady) {
      // 内核没起来就别显示「完成」，否则用户会以为速度那列空白是节点的问题
      patch({ msg: { ok: false, text: t('speedTestUnavailable') } })
    } else {
      patch({ msg: { ok: true, text: t('nodeTestDone') } })
    }
  } catch (e: any) {
    if (abortRequested) {
      patch({ msg: { ok: true, text: t('testStopped') } })
      useStore.getState().log('INFO', 'node test aborted by user')
    } else {
      const text = e?.message || String(e)
      patch({ msg: { ok: false, text: `${t('nodeTestFailed')}: ${text}` } })
      useStore.getState().log('ERROR', `node test failed: ${text}`)
    }
  } finally {
    try { await desk?.nodeTestStop?.() } catch { /* ignore */ }
    inFlight = false
    const aborted = abortRequested
    abortRequested = false
    patch({ running: false, phase: '', done: 0 })
    try {
      opts.onFinished?.({ reachable, total: opts.nodes.length, aborted, speedReady })
    } catch { /* 回调不该影响任务收尾 */ }
  }
}

/** 停止测速：立刻给个反馈，内核可能还要等当前这一批请求返回 */
export function stopNodeTest() {
  const lang = useStore.getState().settings.lang
  if (!inFlight) {
    patch({ msg: { ok: true, text: tr('testStopped', lang) } })
    return
  }
  abortRequested = true
  patch({ msg: { ok: true, text: tr('testStopping', lang) } })
  try { void (window as any).AnTunDesktop?.nodeTestStop?.() } catch { /* ignore */ }
}

/** 清掉提示（换页面重新开始测时用） */
export function clearNodeTestMsg() {
  patch({ msg: null })
}
