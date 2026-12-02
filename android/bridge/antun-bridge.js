/**
 * AnTun Android 桥接层
 *
 * 目标：让前端**完全不知道自己在 Android 上**。
 * 做法是把 Android 原生能力伪装成桌面端的 window.AnTunDesktop（同一套 40 个方法、
 * 同一个 isDesktop 能力标志），于是 pages/* 里所有 `AnTunDesktop?.isDesktop` 判断
 * 与 DesktopAdapter 的连接链路都能原样工作，UI 一行不改。
 *
 * 底层只有一条通道：AnTunNative.call(method, argsJson, cbId) → __antunBridgeResult。
 * 新增能力 = NativeOps.kt 加一个分支 + 这里加一行映射。
 *
 * 必须在 bundle 之前执行（构建脚本会把它插到 index.html 的 <head> 顶部）。
 */
(function () {
  'use strict'

  // 桌面端（Tauri）已经注入过，别覆盖
  if (window.AnTunDesktop) return
  var native = window.AnTunNative
  if (!native) return

  var pending = {}
  var seq = 0
  var updateCb = null
  var quitCb = null

  function call(method, args) {
    return new Promise(function (resolve, reject) {
      var id = ++seq
      pending[id] = { resolve: resolve, reject: reject }
      try {
        native.call(method, JSON.stringify(args || {}), String(id))
      } catch (e) {
        delete pending[id]
        reject(e)
      }
    })
  }

  /** 原生回调入口：ok=true 时 payload 是结果的 JSON，false 时是 {message, unsupported} */
  window.__antunBridgeResult = function (id, ok, payload) {
    var p = pending[id]
    if (!p) return
    delete pending[id]
    var data = null
    try { data = payload ? JSON.parse(payload) : null } catch (e) { data = payload }
    if (ok) return p.resolve(data)
    var err = new Error((data && data.message) || String(data || '桥接调用失败'))
    err.unsupported = !!(data && data.unsupported)
    p.reject(err)
  }

  /** 原生主动事件 */
  window.__antunEmit = function (name, payload) {
    var data = null
    try { data = payload ? JSON.parse(payload) : null } catch (e) { data = payload }
    if (name === 'app-update-progress' && updateCb) return updateCb(data)
    if (name === 'quit-request' && quitCb) return quitCb()
    window.dispatchEvent(new CustomEvent('antun-' + name, { detail: data }))
  }

  window.AnTunDesktop = {
    // 语义上不是"桌面"，但它是"原生能力可用"的标志位，前端就靠它判断
    isDesktop: true,
    isNative: true,
    isTauri: false,
    platform: 'android',

    // ── 环境与生命周期 ────────────────────────────────────────
    appInfo: function () { return call('appInfo') },
    notifyStatus: function (connected) { return call('notifyStatus', { connected: !!connected }) },
    // 轻提示：走原生 Toast。电视上没有可滚动的提示区，页面内的行内提示常常在视口外，
    // 只有 Toast 是一定能被看见的。
    toast: function (text) { return call('toast', { text: String(text == null ? '' : text) }) },
    quit: function () { return call('quit') },
    // 跳到系统「应用详情」页：扫码权限被永久拒绝后，只能在这里手动打开相机权限
    openAppSettings: function () { return call('openAppSettings') },
    onQuitRequest: function (cb) { quitCb = cb },
    isElevated: function () { return call('isElevated') },
    relaunchElevated: function () { return call('relaunchElevated') },

    // ── 自启 ──────────────────────────────────────────────────
    setAutoStart: function (enabled) { return call('setAutoStart', { enabled: !!enabled }) },
    getAutoStart: function () { return call('getAutoStart') },

    // ── 凭证 ──────────────────────────────────────────────────
    saveCredential: function (cred) { return call('saveCredential', { cred: cred }) },
    loadCredential: function () { return call('loadCredential') },
    credentialInfo: function () { return call('credentialInfo') },
    /** localStorage 加密密钥（Base64 的 32 字节，由 AndroidKeyStore 保护） */
    getStorageKey: function () { return call('getStorageKey') },

    // ── 核心连接链路 ──────────────────────────────────────────
    coreConnect: function (cred, protocol, port, apiPort, mtu, timeoutSec, allowLan, frontConfig, net, endpoint) {
      return call('coreConnect', {
        cred: cred,
        protocol: protocol,
        port: port,
        apiPort: apiPort,
        mtu: mtu,
        timeoutSec: timeoutSec,
        allowLan: !!allowLan,
        frontConfig: frontConfig || null,
        net: net || null,
        endpoint: endpoint || null,
      })
    },
    coreStop: function () { return call('coreStop') },
    coreCancelConnect: function () { return call('coreCancelConnect') },
    coreStatus: function () { return call('coreStatus') },
    coreTraffic: function (apiPort) { return call('coreTraffic', { apiPort: apiPort }) },
    coreConnections: function (apiPort) { return call('coreConnections', { apiPort: apiPort }) },
    probeStatus: function (port, lite) { return call('probeStatus', { port: port, lite: !!lite }) },
    probeEndpoints: function (cred, hosts, port, mtu) {
      return call('probeEndpoints', { cred: cred, hosts: hosts, port: port, mtu: mtu })
    },

    // ── 订阅与测速 ────────────────────────────────────────────
    subscriptionFetch: function (url) { return call('subscriptionFetch', { url: url }) },
    subscriptionParse: function (content) { return call('subscriptionParse', { content: content }) },
    nodeTestStart: function (nodes) { return call('nodeTestStart', { nodes: nodes }) },
    nodeTestDelay: function () { return call('nodeTestDelay') },
    nodeTestSpeed: function (ids, seconds, concurrency) {
      return call('nodeTestSpeed', { ids: ids, seconds: seconds, concurrency: concurrency })
    },
    nodeTestStop: function () { return call('nodeTestStop') },
    netDiagnose: function (port, kind) { return call('netDiagnose', { port: port, kind: kind }) },
    adBlockInfo: function () { return call('adBlockInfo') },
    cnDirectInfo: function () { return call('cnDirectInfo') },
    appIcon: function (process) { return call('appIcon', { process: process }) },

    // ── 内核与整包更新（Android 语义不同，原生侧会明确报不支持）──
    coreUpdateStatus: function () { return call('coreUpdateStatus') },
    coreUpdate: function (kind) { return call('coreUpdate', { kind: kind }) },
    appUpdateCheck: function () { return call('appUpdateCheck') },
    appUpdateInstall: function () { return call('appUpdateInstall') },
    onAppUpdateProgress: function (cb) { updateCb = cb },

    // ── Psiphon（首发不内置）───────────────────────────────────
    psiphonRegions: function () { return call('psiphonRegions') },
    setPsiphonRegion: function (code) { return call('setPsiphonRegion', { region: code }) },

    // ── 本地存储明文残留清理（1.9.26）─────────────────────────
    scrubStatus: function () { return call('scrubStatus') },
    scrubBegin: function (payload) { return call('scrubBegin', { payload: String(payload || '') }) },
    scrubRestore: function () { return call('scrubRestore') },
    scrubRestart: function () { return call('scrubRestart') },

    // ── 备份与局域网同步 ──────────────────────────────────────
    backupExport: function (payload) { return call('backupExport', { payload: payload }) },
    backupList: function () { return call('backupList') },
    backupRead: function (path) { return call('backupRead', { path: path }) },
    revealPath: function (path) { return call('revealPath', { path: path }) },
    syncListenStart: function (mode, payload, ttlSecs) {
      return call('syncListenStart', { mode: mode, payload: payload, ttlSecs: ttlSecs })
    },
    syncListenStop: function () { return call('syncListenStop') },
    syncListenStatus: function () { return call('syncListenStatus') },
    syncListenTake: function () { return call('syncListenTake') },
    syncPush: function (url, payload) { return call('syncPush', { url: url, payload: payload }) },
    syncFetchUrl: function (url) { return call('syncFetchUrl', { url: url }) },
  }
})()
