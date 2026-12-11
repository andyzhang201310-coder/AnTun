import type { Endpoint, Settings } from '../types'

/**
 * 端点所属的地址块（前两段，如 `162.159` / `188.114`）。
 *
 * 为什么要按块分组：WARP 端点是 Cloudflare anycast，**同一块常常同生共死**。
 * 2026-12-11 实测：`162.159.192.1` / `162.159.193.1` / `162.159.195.1` 三个全部
 * 握手超时，唯独 `188.114.96.1` 通（336ms）。若按列表顺序取前三个当候选，
 * 三次尝试会全打在死块上，白等 30 秒后报「连接超时」。
 */
export function blockOf(host: string): string {
  const p = host.split('.')
  return p.length >= 2 ? p.slice(0, 2).join('.') : host
}

/** 端点排序：loss 优先低丢包、colo 按地址字典序（稳定、可复现）、默认按实测延迟 */
export function rankEndpoints(list: Endpoint[], rank: Settings['endpointRank']): Endpoint[] {
  const arr = [...list]
  if (rank === 'loss') {
    return arr.sort((a, b) => a.loss - b.loss || (a.latency || Number.MAX_SAFE_INTEGER) - (b.latency || Number.MAX_SAFE_INTEGER))
  }
  if (rank === 'colo') return arr.sort((a, b) => a.host.localeCompare(b.host))
  return arr.sort((a, b) => (a.latency || Number.MAX_SAFE_INTEGER) - (b.latency || Number.MAX_SAFE_INTEGER))
}

/**
 * 自动择优候选：优先用「实测可用」的端点（latency>0 且无丢包），取排名前 3 个依次尝试。
 *
 * 一个都没测过时不能直接 `slice(0,3)`：未探测的端点 latency 全是 0，稳定排序保留
 * 原列表顺序，取出来的三个会集中在同一地址块上。改为**每块先取一个**，再按顺序补齐，
 * 保证候选覆盖不同块 —— 一块整体不可达时还有一次能用的尝试。
 */
export function autoCandidates(list: Endpoint[], rank: Settings['endpointRank'], limit = 3): Endpoint[] {
  const tested = list.filter((e) => e.latency > 0 && e.loss === 0)
  if (tested.length) return rankEndpoints(tested, rank).slice(0, limit)

  const ordered = rankEndpoints(list, rank)
  const picked: Endpoint[] = []
  const seen = new Set<string>()
  for (const e of ordered) {
    const b = blockOf(e.host)
    if (seen.has(b)) continue
    seen.add(b)
    picked.push(e)
    if (picked.length >= limit) break
  }
  // 块数不足时按顺序补齐：MASQUE 只有一个端点、或端点池只有一块，
  // 不该因此把尝试次数削减到 1 次。
  for (const e of ordered) {
    if (picked.length >= limit) break
    if (!picked.includes(e)) picked.push(e)
  }
  return picked
}
