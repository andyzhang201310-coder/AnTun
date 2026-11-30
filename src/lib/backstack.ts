import { useEffect, useRef } from 'react'

/**
 * 返回键处理栈。
 *
 * 安卓物理返回键 / 电视遥控器返回键由原生调 `window.__antunBack()`，
 * 但「谁该吃掉这次返回」是界面层的问题：打开着的弹窗、展开的下拉菜单
 * 都应该先关掉，而不是直接退页面、甚至退出应用。
 *
 * 用一个后进先出的栈表达这件事：谁最后打开，谁先消费返回键。
 * 弹窗卸载时自动出栈（useBackHandler 的 cleanup），不会留下野指针。
 */
const stack: Array<() => void> = []

export function pushBackHandler(fn: () => void): () => void {
  stack.push(fn)
  return () => {
    const i = stack.lastIndexOf(fn)
    if (i >= 0) stack.splice(i, 1)
  }
}

/** 有处理者就消费掉并返回 true；栈空返回 false，交回给上层逻辑 */
export function runBackHandler(): boolean {
  const fn = stack[stack.length - 1]
  if (!fn) return false
  try {
    fn()
  } catch {
    /* 处理者自己抛错不该把返回键卡死 */
  }
  return true
}

/**
 * 把 `fn` 注册为「当前最上层」的返回键处理者。
 * 用 ref 存函数：调用方每次渲染传新闭包也不会反复出栈入栈。
 */
export function useBackHandler(fn: () => void) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    return pushBackHandler(() => ref.current())
  }, [])
}
