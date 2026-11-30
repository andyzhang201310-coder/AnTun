import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import jsQR from 'jsqr'
import { Camera, ImagePlus, Loader, RefreshCw, X, AlertCircle, Settings } from 'lucide-react'
import { tr } from '../i18n'
import { useStore } from '../store'
import { useBackHandler } from '../lib/backstack'

/**
 * 二维码扫描弹窗。
 *
 * 桌面版没有手机那种系统扫码器，这里用 WebView2 的 getUserMedia 直接开摄像头，
 * 配合纯 JS 解码（jsQR，无原生依赖）识别对方设备「局域网同步」的二维码。
 * 没有摄像头 / 权限被拒时退回「选图片」——手机拍屏或截图后也能识别，
 * 另外支持直接 Ctrl+V 粘贴剪贴板里的截图。
 */
export function QrScanDialog({ onClose, onResult }: {
  onClose: () => void
  onResult: (text: string) => void
}) {
  const { settings } = useStore()
  const t = (k: string, vars?: Record<string, string | number>) => tr(k, settings.lang, vars)

  // 遥控器/物理返回键先关弹窗，别把整个页面退掉
  useBackHandler(onClose)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef(0)
  const lastTick = useRef(0)
  const doneRef = useRef(false)
  const [err, setErr] = useState('')
  const [starting, setStarting] = useState(true)
  const [imgName, setImgName] = useState('')
  /** 权限被拒：Android 上必须能一键跳到系统应用设置，否则用户被卡死在弹层里 */
  const [denied, setDenied] = useState(false)

  const stop = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = 0
    streamRef.current?.getTracks().forEach((tr2) => { try { tr2.stop() } catch { /* ignore */ } })
    streamRef.current = null
    const v = videoRef.current
    if (v && v.srcObject) v.srcObject = null
  }, [])

  const hit = useCallback((text: string) => {
    if (doneRef.current) return
    const value = text.trim()
    if (!value) return
    doneRef.current = true
    stop()
    onResult(value)
  }, [onResult, stop])

  /** 视频帧 → ImageData → 解码。约 8 帧/秒，避免 jsQR 吃满 CPU 把预览拖卡 */
  const tick = useCallback((ts: number) => {
    rafRef.current = requestAnimationFrame(tick)
    if (doneRef.current) return
    if (ts - lastTick.current < 120) return
    lastTick.current = ts
    const v = videoRef.current
    const c = canvasRef.current
    if (!v || !c || v.readyState < 2 || !v.videoWidth) return
    const scale = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight))
    const w = Math.round(v.videoWidth * scale)
    const h = Math.round(v.videoHeight * scale)
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
    const ctx = c.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.drawImage(v, 0, 0, w, h)
    const img = ctx.getImageData(0, 0, w, h)
    const res = jsQR(img.data, w, h, { inversionAttempts: 'attemptBoth' })
    if (res?.data) hit(res.data)
  }, [hit])

  /**
   * 打开摄像头，**优先后置**。
   *
   * Android WebView 在约束里不写 facingMode 时会取枚举到的第一个摄像头，
   * 而不少机型第一个是前置 —— 扫码要对着别人的屏幕，前置根本对不上焦。
   * Chromium 里带 exact 的约束在不支持的机型上会直接抛 OverconstrainedError，
   * 所以按 exact → ideal → 字符串 → 按设备名挑后置 → 无约束 逐级降级。
   */
  const openCamera = useCallback(async (): Promise<MediaStream> => {
    const md = navigator.mediaDevices
    if (!md?.getUserMedia) throw new Error('getUserMedia unavailable')
    const base = { width: { ideal: 1280 }, height: { ideal: 720 } }
    const tries: MediaStreamConstraints[] = [
      { video: { ...base, facingMode: { exact: 'environment' } }, audio: false },
      { video: { ...base, facingMode: { ideal: 'environment' } }, audio: false },
      { video: { ...base, facingMode: 'environment' }, audio: false },
    ]
    let lastErr: any
    for (const c of tries) {
      try {
        return await md.getUserMedia(c)
      } catch (e: any) {
        lastErr = e
        // 用户拒绝授权时换约束只会再弹一次，没有意义，直接抛给上层
        if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') throw e
      }
    }
    try {
      const cams = (await md.enumerateDevices()).filter((d) => d.kind === 'videoinput')
      const rear = cams.find((d) => /back|rear|environment|后置/i.test(d.label))
      if (rear?.deviceId) {
        return await md.getUserMedia({ video: { ...base, deviceId: { exact: rear.deviceId } }, audio: false })
      }
    } catch { /* 枚举不到就走最后的无约束分支 */ }
    try {
      return await md.getUserMedia({ video: base, audio: false })
    } catch (e) {
      throw lastErr ?? e
    }
  }, [])

  const start = useCallback(async () => {
    stop()
    doneRef.current = false
    setErr('')
    setDenied(false)
    setStarting(true)
    try {
      const stream = await openCamera()
      streamRef.current = stream
      const v = videoRef.current
      if (!v) { stream.getTracks().forEach((x) => x.stop()); return }
      v.srcObject = stream
      await v.play().catch(() => { /* 自动播放被拦时仍能出帧 */ })
      setStarting(false)
      rafRef.current = requestAnimationFrame(tick)
    } catch (e: any) {
      setStarting(false)
      const name = e?.name || ''
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setDenied(true)
        setErr(t('scanDenied'))
      }
      else if (name === 'NotFoundError' || name === 'OverconstrainedError') setErr(t('scanNoCamera'))
      else setErr(t('scanCameraFail', { msg: e?.message || String(e) }))
    }
  }, [openCamera, stop, tick, t])

  /** 图片（截图 / 拍照）识别 */
  const decodeBlob = useCallback(async (blob: Blob, label: string) => {
    setImgName(label)
    try {
      const bmp = await createImageBitmap(blob)
      const c = canvasRef.current
      if (!c) return
      const scale = Math.min(1, 1400 / Math.max(bmp.width, bmp.height))
      c.width = Math.max(1, Math.round(bmp.width * scale))
      c.height = Math.max(1, Math.round(bmp.height * scale))
      const ctx = c.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
      ctx.drawImage(bmp, 0, 0, c.width, c.height)
      const img = ctx.getImageData(0, 0, c.width, c.height)
      const res = jsQR(img.data, c.width, c.height, { inversionAttempts: 'attemptBoth' })
      bmp.close?.()
      if (res?.data) hit(res.data)
      else setImgName(`${label} · ${t('scanNoCode')}`)
    } catch (e: any) {
      setImgName(`${label} · ${e?.message || e}`)
    }
  }, [hit, t])

  useEffect(() => {
    void start()
    return stop
    // 只在挂载时开一次摄像头，重试走 start()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items || [])].find((x) => x.type.startsWith('image/'))
      const file = item?.getAsFile()
      if (file) { e.preventDefault(); void decodeBlob(file, t('scanPasted')) }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('paste', onPaste)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('paste', onPaste)
    }
  }, [onClose, decodeBlob, t])

  // 挂到 body：`.page-wrap.fade-in` 的动画会把 transform 落成 identity matrix，
  // 从而成为 position:fixed 的包含块，弹窗会被定位到整页高度里、滚出视野
  return createPortal(
    <div className="scan-mask" onClick={onClose}>
      <div className="scan-card" data-tv-scope="scan" onClick={(e) => e.stopPropagation()}>
        <div className="scan-head">
          <span className="scan-title"><Camera size={15} />{t('scanTitle')}</span>
          <button className="icon-btn" title={t('scanClose')} onClick={onClose}><X size={15} /></button>
        </div>
        <div className="scan-desc muted">{t('scanDesc')}</div>

        <div className="scan-view">
          <video ref={videoRef} muted playsInline />
          {/* 解码用的离屏画布：jsQR 只吃 ImageData，必须先经过 canvas */}
          <canvas ref={canvasRef} hidden />
          {!err && <span className="scan-frame" />}
          {starting && !err && (
            <span className="scan-overlay"><Loader size={16} className="spin" />{t('scanOpening')}</span>
          )}
          {err && (
            <span className="scan-overlay bad">
              <AlertCircle size={18} />
              <span>{err}</span>
            </span>
          )}
        </div>

        <div className="scan-foot">
          <label className="btn btn-outline btn-sm">
            <ImagePlus size={14} />{t('scanPickImage')}
            <input
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) void decodeBlob(f, f.name)
              }}
            />
          </label>
          {err && (
            <button className="btn btn-ghost btn-sm" onClick={() => void start()}>
              <RefreshCw size={13} />{t('scanRetry')}
            </button>
          )}
          {denied && typeof (window as any).AnTunDesktop?.openAppSettings === 'function' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => { void (window as any).AnTunDesktop.openAppSettings().catch(() => {}) }}
            >
              <Settings size={13} />{t('scanOpenSettings')}
            </button>
          )}
          <span className="scan-hint muted">{t('scanPasteHint')}</span>
        </div>
        {imgName && <div className="scan-name muted mono">{imgName}</div>}
      </div>
    </div>,
    document.body,
  )
}
