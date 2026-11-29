/**
 * 启动兜底：bundle 崩了也要让用户看见原因。
 *
 * 背景：2026-11-29 有用户报告 Windows 安装后「打开白屏，看不到任何内容」。
 * 白屏时 React 没渲染，用户只能看到一个空窗口，没有任何可反馈的信息。
 * 这段脚本不走 bundle、不用任何新语法，在 React 之前同步执行：
 *   1. 记录脚本错误与未处理的 Promise 拒绝；
 *   2. 6 秒后自检 #root 是否仍为空，为空就画一张诊断卡（错误文本 + 重新加载 + 重置本地数据）。
 *
 * 正常情况下它什么都看不到，也不改动任何样式。
 */
(function () {
  var errors = []
  var reported = false

  function push(msg) {
    if (!msg) return
    if (errors.length > 6) return
    for (var i = 0; i < errors.length; i++) if (errors[i] === msg) return
    errors.push(msg)
  }

  function text(v) {
    if (v === null || v === undefined) return ''
    return String(v)
  }

  function esc(s) {
    return text(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
    })
  }

  function diag() {
    var ls = ''
    try { ls = String((localStorage.getItem('antun-prefs') || '').length) + ' 字符' } catch (e) { ls = '不可读' }
    return [
      'UA: ' + navigator.userAgent,
      'URL: ' + location.href,
      '时间: ' + new Date().toISOString(),
      '本地存档: ' + ls,
      '错误:',
      errors.length ? errors.join('\n') : '（无）',
    ].join('\n')
  }

  function show(reason) {
    if (reported) return
    reported = true
    var root = document.getElementById('root')
    if (!root) {
      root = document.createElement('div')
      root.id = 'root'
      ;(document.body || document.documentElement).appendChild(root)
    }
    var box = document.createElement('div')
    box.setAttribute('data-antun-boot-guard', '1')
    box.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483647', 'overflow:auto',
      'background:#f5f7fb', 'color:#1b2340', 'padding:28px',
      'font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif',
    ].join(';')
    box.innerHTML = [
      '<div style="max-width:720px;margin:0 auto;background:#fff;border:1px solid #e6e9f2;border-radius:16px;padding:24px;box-shadow:0 12px 40px rgba(24,39,75,.12)">',
      '<div style="font-size:18px;font-weight:800;margin-bottom:6px">界面没有加载出来</div>',
      '<div style="color:#5b6480;margin-bottom:14px">' + esc(reason) + '</div>',
      '<pre id="antun-boot-detail" style="white-space:pre-wrap;word-break:break-all;background:#f8f9fd;border:1px solid #e6e9f2;border-radius:10px;padding:12px;font-size:12px;color:#5b6480;max-height:240px;overflow:auto;margin:0 0 16px">' + esc(diag()) + '</pre>',
      '<div style="display:flex;gap:10px;flex-wrap:wrap">',
      '<button id="antun-boot-reload" style="background:#5b6ef5;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-size:13px;font-weight:700;cursor:pointer">重新加载</button>',
      '<button id="antun-boot-reset" style="background:#fdecef;color:#ef4d5a;border:0;border-radius:10px;padding:10px 18px;font-size:13px;font-weight:700;cursor:pointer">重置本地设置后重启</button>',
      '<button id="antun-boot-copy" style="background:#eef1f7;color:#5b6480;border:0;border-radius:10px;padding:10px 18px;font-size:13px;font-weight:700;cursor:pointer">复制诊断信息</button>',
      '</div>',
      '<div style="color:#929bb4;font-size:12px;margin-top:12px">重置只会清掉界面设置与订阅缓存（localStorage），不会动隧道凭证文件。若重置后仍然白屏，请把上面的诊断信息发给开发者。</div>',
      '</div>',
    ].join('')
    root.appendChild(box)

    var reload = document.getElementById('antun-boot-reload')
    var reset = document.getElementById('antun-boot-reset')
    var copy = document.getElementById('antun-boot-copy')
    if (reload) reload.onclick = function () { location.reload() }
    if (reset) reset.onclick = function () {
      try { localStorage.removeItem('antun-prefs') } catch (e) {}
      location.reload()
    }
    if (copy) copy.onclick = function () {
      var t = diag()
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t)
        else {
          var ta = document.createElement('textarea')
          ta.value = t
          ;(document.body || document.documentElement).appendChild(ta)
          ta.select()
          document.execCommand('copy')
          ta.parentNode.removeChild(ta)
        }
        copy.textContent = '已复制'
      } catch (e) {
        copy.textContent = '复制失败'
      }
    }
  }

  window.addEventListener('error', function (e) {
    var t = e && e.target
    if (t && t !== window && (t.src || t.href)) {
      push('资源加载失败: ' + (t.src || t.href))
      return
    }
    push('脚本错误: ' + text(e && (e.message || (e.error && e.error.message))))
  }, true)

  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason
    push('未处理的 Promise 拒绝: ' + text((r && (r.message || r.stack)) || r))
  })

  // 自检：给出足够时间让 bundle 加载完（慢机器 + 杀软扫描可能 3~4 秒）
  function check() {
    var root = document.getElementById('root')
    var kids = root ? root.children.length : 0
    var box = document.querySelector('[data-antun-boot-guard]')
    if (kids === 0 && !box) show('React 根节点为空：脚本可能在加载或执行阶段就失败了。')
  }
  if (document.readyState === 'complete') setTimeout(check, 5000)
  else window.addEventListener('load', function () { setTimeout(check, 5000) })
})()
