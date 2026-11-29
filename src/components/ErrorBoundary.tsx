import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * 渲染异常兜底。
 *
 * 之前任意一个页面在渲染期抛错（最典型的是本地存档结构不对，比如 `subNodes` 是 null），
 * React 会卸载整棵树，用户看到的就是一个纯白窗口——没有任何信息可以反馈。
 * 这里把异常收在应用根部，给一张能看懂的卡片：错误摘要、重新加载、重置本地设置。
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 保留在控制台，方便远程调试时直接看组件栈
    console.error('[AnTun] render error:', error, info.componentStack)
  }

  reset = () => {
    try {
      localStorage.removeItem('antun-prefs')
    } catch {
      /* 存储不可用时直接重启 */
    }
    location.reload()
  }

  render() {
    const err = this.state.error
    if (!err) return this.props.children
    const detail = [
      err.message,
      '',
      navigator.userAgent,
      location.href,
      '',
      err.stack || '',
    ].join('\n')
    return (
      <div style={{
        minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: '#f5f7fb', color: '#1b2340', padding: 28,
        font: '14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif',
      }}>
        <div style={{
          maxWidth: 720, width: '100%', background: '#fff', border: '1px solid #e6e9f2',
          borderRadius: 16, padding: 24, boxShadow: '0 12px 40px rgba(24,39,75,.12)',
        }}>
          <div style={{ fontSize: 18, fontWeight: 800, marginBottom: 6 }}>界面渲染出错</div>
          <div style={{ color: '#5b6480', marginBottom: 14 }}>
            应用已停在安全状态，没有影响隧道进程。可以先重新加载；如果反复出现，重置本地设置通常能解决。
          </div>
          <pre style={{
            whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: '#f8f9fd',
            border: '1px solid #e6e9f2', borderRadius: 10, padding: 12,
            fontSize: 12, color: '#5b6480', maxHeight: 240, overflow: 'auto', margin: '0 0 16px',
          }}>{detail}</pre>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button
              onClick={() => location.reload()}
              style={{ background: '#5b6ef5', color: '#fff', border: 0, borderRadius: 10, padding: '10px 18px', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
            >重新加载</button>
            <button
              onClick={this.reset}
              style={{ background: '#fdecef', color: '#ef4d5a', border: 0, borderRadius: 10, padding: '10px 18px', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
            >重置本地设置后重启</button>
            <button
              onClick={() => { void navigator.clipboard?.writeText(detail).catch(() => {}) }}
              style={{ background: '#eef1f7', color: '#5b6480', border: 0, borderRadius: 10, padding: '10px 18px', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
            >复制错误信息</button>
          </div>
        </div>
      </div>
    )
  }
}
