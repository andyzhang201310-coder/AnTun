import { create } from 'zustand'
import type { AppUpdateInfo } from '../desktop'

/**
 * 侧栏版本号前的小红点：应用启动后静默查一次更新，有新版本才亮。
 *
 * 为什么放模块级而不是 AboutPage 的 state：更新检查原本只在「关于」页做，
 * 而日常使用根本不会进那页 —— 红点永远不会亮。这里启动后自己查一次，
 * 侧栏只订阅结果；「关于」页手动检查成功也会回写，两处不会各说各话。
 */

interface AppUpdateBadgeStore {
  /** 是否已有结论：查到「无更新」或重试用尽才置 true，之后不再自动查 */
  checked: boolean
  available: boolean
  latestVersion: string
  /** 连续失败次数。失败不立刻锁死，留几次重试机会 */
  attempts: number
}

export const useAppUpdateBadge = create<AppUpdateBadgeStore>()(() => ({
  checked: false,
  available: false,
  latestVersion: '',
  attempts: 0,
}))

/** 一轮运行内最多查几次（首次 + 2 次重试） */
const MAX_ATTEMPTS = 3
/** 第 1、2 次失败后的重试间隔 */
const RETRY_DELAYS_MS = [60_000, 180_000]

let inFlight = false
let retryTimer: number | null = null

function scheduleRetry(attempt: number): void {
  if (retryTimer !== null) window.clearTimeout(retryTimer)
  const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]
  retryTimer = window.setTimeout(() => {
    retryTimer = null
    void checkAppUpdateBadge()
  }, delay)
}

/** 手动检查（关于页）成功后回写，让侧栏红点立刻跟上 */
export function setAppUpdateBadge(info: AppUpdateInfo | null): void {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer)
    retryTimer = null
  }
  useAppUpdateBadge.setState({
    checked: true,
    available: !!info?.available,
    latestVersion: info?.latestVersion || '',
    attempts: 0,
  })
}

/**
 * 静默检查：失败时界面不弹任何提示（没网/被墙是常态），但**不再一次失败就放弃**。
 *
 * 1.9.27 及以前失败会直接把 `checked` 置 true，于是「开机时网还没起来」或
 * 「github.com 暂时不通」就让红点整轮运行都不亮 —— 用户开着一天也看不到。
 * 现在失败留两次重试（1 分钟、3 分钟），三次都没成功才收手，避免无限轮询。
 */
export async function checkAppUpdateBadge(): Promise<void> {
  if (inFlight) return
  if (useAppUpdateBadge.getState().checked) return
  const desk = (window as any).AnTunDesktop
  if (!desk?.appUpdateCheck) return
  inFlight = true
  try {
    const info: AppUpdateInfo = await desk.appUpdateCheck()
    setAppUpdateBadge(info)
  } catch {
    const attempts = useAppUpdateBadge.getState().attempts + 1
    useAppUpdateBadge.setState({
      attempts,
      checked: attempts >= MAX_ATTEMPTS,
    })
    if (attempts < MAX_ATTEMPTS) scheduleRetry(attempts)
  } finally {
    inFlight = false
  }
}
