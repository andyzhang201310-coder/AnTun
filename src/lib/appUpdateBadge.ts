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
  /** 是否已经查过：查过就不再自动重试，避免每次切页都发请求 */
  checked: boolean
  available: boolean
  latestVersion: string
}

export const useAppUpdateBadge = create<AppUpdateBadgeStore>()(() => ({
  checked: false,
  available: false,
  latestVersion: '',
}))

let inFlight = false

/** 手动检查（关于页）成功后回写，让侧栏红点立刻跟上 */
export function setAppUpdateBadge(info: AppUpdateInfo | null): void {
  useAppUpdateBadge.setState({
    checked: true,
    available: !!info?.available,
    latestVersion: info?.latestVersion || '',
  })
}

/**
 * 静默检查：失败不弹任何提示（没网/被墙是常态），只标记「查过了」。
 * 桌面端与安卓桥都提供 appUpdateCheck；纯浏览器预览里没有桥，直接跳过。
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
    useAppUpdateBadge.setState({ checked: true })
  } finally {
    inFlight = false
  }
}
