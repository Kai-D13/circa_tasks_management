'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { Camera, Loader2, LocateFixed, RefreshCw, SwitchCamera, X } from 'lucide-react'
import { StatusBadge, type StatusTone } from '@/components/ds/StatusBadge'
import {
  LIVE_GEO, LIVE_PHOTO_FLOW, PUBLIC_PHOTO_NOTICE_VI, SAMPLE_PROBLEM_VI, clocksDiverged, formatAccuracy, formatCoords, makeServerClock,
  sampleAgeMs, sampleProblem, sampleReceiptLagMs, serverNowAt, stampLines,
  type GeoPoint, type SampleTiming, type ServerClock,
} from '@/lib/tasks/photoPolicy'
import {
  cameraErrorMessage, encodeClean, encodePreview, geolocationErrorMessage, grabFrame, liveCaptureUnsupported, renderStamped,
  type CleanJpeg, type LivePhotoApi,
} from '@/lib/tasks/livePhotoClient'

// TASK-CAMERA-1 (Q-242, phạm vi r2.1; PM 18/12/2026) — màn chụp ảnh trực tiếp: xem trực tiếp camera sau, vị trí MÁY tại lúc chụp,
// bản xem trước CÓ DẤU (giờ · vị trí máy + sai số · nhà thuốc được giao) chỉ nằm trong máy, "Chụp lại" / "Dùng ảnh". Ảnh tải lên
// là khung hình SẠCH (kho chung là công khai) — cảnh báo hiển thị trước khi "Dùng ảnh". Mỗi ảnh cố định giờ + mẫu vị trí của
// riêng nó ngay lúc bấm. KHÔNG đối chiếu với vị trí nhà thuốc: không có nhãn gần / xa, không cảnh báo khoảng cách.
// Chưa có vị trí hợp lệ (bị từ chối quyền, mẫu quá 30 giây, không đối chiếu được giờ) ⇒ không chụp được, mời lấy lại vị trí.
// Camera + vị trí chỉ chạy trong lúc màn này mở: đóng, chuyển tab, rời trang hay unmount đều dừng track và bỏ callback muộn.

export interface LivePhotoContext {
  taskId: string
  /** Nhà thuốc task ĐƯỢC GIAO — in ở dòng cuối của dấu; không xác nhận người chụp có mặt tại đó. */
  storeCode: string | null
  storeName: string | null
}

export interface CapturedLivePhoto {
  fileId: string
  /** Ảnh TẢI LÊN: khung hình sạch (không dấu, không EXIF) — kho chung là công khai. */
  blob: CleanJpeg
  thumbBlob: CleanJpeg
  /** Bản xem trước thu nhỏ CÓ DẤU — chỉ hiển thị trong máy (blob URL), không bao giờ tải lên. */
  previewBlob: Blob
  width: number
  height: number
  accuracyM: number
  capturedAtMs: number
  /** Hạn nháp do máy chủ cấp (UTC ms); quá hạn phải chụp lại. */
  expiresAtMs: number | null
}

interface Props {
  context: LivePhotoContext
  api: LivePhotoApi
  /** Còn nhận thêm bao nhiêu ảnh (trần 50 / lần nộp). */
  remaining: number
  onAccept: (photo: CapturedLivePhoto) => void
  onClose: () => void
}

type CameraState = { kind: 'starting' } | { kind: 'ready' } | { kind: 'paused' } | { kind: 'error'; message: string }
/** Mẫu vị trí đã nhận: toạ độ + sai số + độ trễ lúc nhận và hai mốc đồng hồ tại lúc nhận (CAM-04). */
interface GeoSample extends GeoPoint, SampleTiming { accuracyM: number }
interface Shot {
  frame: HTMLCanvasElement
  /** Cố định tại lúc bấm chụp — thử "Dùng ảnh" lại (mất mạng) KHÔNG đổi hai mốc này. */
  capturedAtMs: number
  locationAtMs: number
  sample: GeoPoint & { accuracyM: number }
}

const FRAME_TIMEOUT_MS = 10_000
/** Mẫu cũ hơn mức này thì tự lấy lại để lúc bấm chụp không bị quá 30 giây. */
const AUTO_REFRESH_AGE_MS = 20_000

function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => { try { t.stop() } catch { /* đã dừng */ } })
}

function waitForFrame(video: HTMLVideoElement, timeoutMs: number, stillWanted: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const tick = () => {
      if (!stillWanted()) { reject(new DOMException('cancelled', 'AbortError')); return }
      if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) { resolve(); return }
      if (performance.now() - started > timeoutMs) { reject(new DOMException('no frame', 'TimeoutError')); return }
      window.setTimeout(tick, 100)
    }
    tick()
  })
}

export function TaskCameraDialog({ context, api, remaining, onAccept, onClose }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const previewRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const aliveRef = useRef(true)
  const camGenRef = useRef(0)
  const geoGenRef = useRef(0)
  const clockGenRef = useRef(0)

  const [camera, setCamera] = useState<CameraState>({ kind: 'starting' })
  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [canSwitch, setCanSwitch] = useState(false)
  const [clock, setClock] = useState<ServerClock | null>(null)
  const [clockError, setClockError] = useState<string | null>(null)
  const [sample, setSample] = useState<GeoSample | null>(null)
  const [geoLoading, setGeoLoading] = useState(false)
  const [geoError, setGeoError] = useState<string | null>(null)
  const [nowPerf, setNowPerf] = useState(() => (typeof performance !== 'undefined' ? performance.now() : 0))
  const [shot, setShot] = useState<Shot | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const [added, setAdded] = useState(0)

  // Giữ giá trị mới nhất cho callback bất đồng bộ.
  const geoLoadingRef = useRef(false)
  /** Đồng hồ máy tại lúc đồng bộ giờ máy chủ — để phát hiện đồng hồ đơn điệu bị dừng (máy ngủ) trước khi bấm chụp. */
  const clockWallRef = useRef(0)
  /** Số mẫu liên tiếp bị loại vì thời điểm không hợp lý (quá cũ lúc nhận / không đối chiếu được). */
  const badSampleRunRef = useRef(0)
  const shotRef = useRef<Shot | null>(null)
  shotRef.current = shot
  const facingRef = useRef(facing)
  facingRef.current = facing

  const syncClock = useCallback(async () => {
    const gen = ++clockGenRef.current
    setClockError(null)
    const t0 = performance.now()
    try {
      const r = await api.clock()
      if (!aliveRef.current || gen !== clockGenRef.current) return
      if ('error' in r) { setClock(null); setClockError(r.error); return }
      const c = makeServerClock(r.serverNowMs, t0, performance.now())
      clockWallRef.current = Date.now()
      setClock(c)
      if (!c) setClockError('Không đồng bộ được giờ máy chủ — bấm “Thử lại”.')
    } catch {
      if (!aliveRef.current || gen !== clockGenRef.current) return
      setClock(null)
      setClockError('Không đồng bộ được giờ máy chủ — kiểm tra mạng rồi bấm “Thử lại”.')
    }
  }, [api])

  const requestLocation = useCallback(() => {
    if (!('geolocation' in navigator)) { setGeoError(geolocationErrorMessage(null)); return }
    const gen = ++geoGenRef.current
    geoLoadingRef.current = true
    setGeoLoading(true)
    setGeoError(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!aliveRef.current || gen !== geoGenRef.current) return
        geoLoadingRef.current = false
        setGeoLoading(false)
        // CAM-04: trình duyệt có thể trả callback TRỄ so với lúc máy thực sự lấy vị trí. Độ trễ nhận mẫu = đồng hồ MÁY lúc này −
        // pos.timestamp (cùng hệ quy chiếu); từ đây tới lúc bấm chụp đo bằng đồng hồ đơn điệu. Mẫu đã quá 30 giây ngay lúc nhận,
        // hoặc không đối chiếu được thời điểm ⇒ loại NGAY, không giữ làm mẫu.
        const perfMs = performance.now(), wallMs = Date.now()
        const lagMs = sampleReceiptLagMs(pos.timestamp, wallMs)
        if (lagMs === null || lagMs > LIVE_GEO.maxSampleAgeMs) {
          badSampleRunRef.current += 1
          setSample(null)
          const base = lagMs === null ? SAMPLE_PROBLEM_VI.CLOCK : 'Thiết bị trả về vị trí cũ (quá 30 giây). Bấm “Lấy lại vị trí”.'
          setGeoError(lagMs !== null && badSampleRunRef.current >= 2
            ? `${base} Nếu vẫn lỗi, kiểm tra máy đang đặt ngày giờ tự động.`
            : base)
          return
        }
        badSampleRunRef.current = 0
        setSample({
          latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracyM: pos.coords.accuracy, lagMs, perfMs, wallMs,
        })
      },
      (err) => {
        if (!aliveRef.current || gen !== geoGenRef.current) return
        geoLoadingRef.current = false
        setGeoLoading(false)
        setGeoError(geolocationErrorMessage(err))
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: LIVE_GEO.geoTimeoutMs },
    )
  }, [])

  const startCamera = useCallback(async (mode: 'environment' | 'user') => {
    const gen = ++camGenRef.current
    stopStream(streamRef.current)
    streamRef.current = null
    const unsupported = liveCaptureUnsupported()
    if (unsupported) { setCamera({ kind: 'error', message: unsupported }); return }
    setCamera({ kind: 'starting' })
    const wanted = () => aliveRef.current && gen === camGenRef.current
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: mode }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      })
      if (!wanted()) { stopStream(stream); return }
      streamRef.current = stream
      const video = videoRef.current
      if (!video) { stopStream(stream); return }
      video.srcObject = stream
      await video.play().catch(() => { /* autoplay bị chặn: vẫn chờ khung hình bên dưới */ })
      await waitForFrame(video, FRAME_TIMEOUT_MS, wanted)
      if (!wanted()) return
      stream.getVideoTracks().forEach((t) => {
        t.onended = () => {
          if (wanted()) setCamera({ kind: 'error', message: 'Camera vừa bị ngắt. Bấm “Thử lại” để mở lại.' })
        }
      })
      setCamera({ kind: 'ready' })
      navigator.mediaDevices.enumerateDevices?.()
        .then((ds) => { if (wanted()) setCanSwitch(ds.filter((d) => d.kind === 'videoinput').length > 1) })
        .catch(() => { /* không liệt kê được ⇒ không hiện nút đổi camera */ })
      requestLocation()
    } catch (e) {
      if (!wanted()) return
      stopStream(streamRef.current)
      streamRef.current = null
      setCamera({ kind: 'error', message: cameraErrorMessage(e) })
    }
  }, [requestLocation])

  // Mở: đồng bộ giờ + mở camera. Đóng / unmount: dừng track, huỷ mọi callback muộn.
  useEffect(() => {
    aliveRef.current = true
    void syncClock()
    void startCamera(facingRef.current)
    const video = videoRef.current
    return () => {
      aliveRef.current = false
      camGenRef.current++
      geoGenRef.current++
      clockGenRef.current++
      stopStream(streamRef.current)
      streamRef.current = null
      if (video) video.srcObject = null
    }
  }, [syncClock, startCamera])

  // Chuyển tab / ra nền: tắt camera. Quay lại: đồng bộ giờ lại, bỏ mẫu vị trí cũ (đồng hồ đơn điệu có thể đã dừng), mở lại camera.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        camGenRef.current++
        geoGenRef.current++
        geoLoadingRef.current = false
        stopStream(streamRef.current)
        streamRef.current = null
        setGeoLoading(false)
        setCamera({ kind: 'paused' })
      } else {
        setSample(null)
        setClock(null)
        void syncClock()
        void startCamera(facingRef.current)
      }
    }
    const onPageHide = () => { camGenRef.current++; stopStream(streamRef.current); streamRef.current = null }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [syncClock, startCamera])

  // Khoá cuộn trang nền trong lúc mở.
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  // Nhịp 1 giây: cập nhật tuổi mẫu, tự lấy lại khi mẫu sắp quá hạn (không tự thử lại khi đang báo lỗi quyền / timeout).
  const sampleRef = useRef(sample)
  sampleRef.current = sample
  const geoErrorRef = useRef(geoError)
  geoErrorRef.current = geoError
  const cameraKindRef = useRef(camera.kind)
  cameraKindRef.current = camera.kind
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = performance.now()
      setNowPerf(now)
      const s = sampleRef.current
      if (cameraKindRef.current === 'ready' && !shotRef.current && !geoLoadingRef.current && !geoErrorRef.current
        && s && sampleAgeMs(s, now) > AUTO_REFRESH_AGE_MS) requestLocation()
    }, 1000)
    return () => window.clearInterval(id)
  }, [requestLocation])

  // Bản xem trước có dấu — đúng ba dòng người có quyền sẽ thấy khi xem / tải trong app. Chỉ vẽ trên canvas trong máy.
  useEffect(() => {
    if (!shot || !previewRef.current) return
    renderStamped(shot.frame, stampLines({
      capturedAtMs: shot.capturedAtMs, sample: shot.sample, storeCode: context.storeCode, storeName: context.storeName,
    }), previewRef.current)
  }, [shot, context.storeCode, context.storeName])

  // Mẫu hiện có còn dùng được không (tuổi THỰC = độ trễ lúc nhận + thời gian trôi theo đồng hồ đơn điệu).
  const liveProblem = sample
    ? sampleProblem({ latitude: sample.latitude, longitude: sample.longitude, accuracyM: sample.accuracyM, ageMs: Math.max(0, sampleAgeMs(sample, nowPerf)) })
    : 'MISSING' as const
  const canShoot = camera.kind === 'ready' && !!clock && liveProblem === null && remaining > 0

  function capture() {
    const video = videoRef.current
    if (!canShoot || !video || !clock || !sample) return
    const perf = performance.now(), wall = Date.now()
    // Đồng hồ đơn điệu và đồng hồ máy lệch nhau từ lúc nhận mẫu / lúc đồng bộ giờ (máy vừa ngủ, ứng dụng vừa phục hồi, giờ máy
    // vừa bị chỉnh) ⇒ không tin được tuổi mẫu lẫn giờ chụp: bỏ mẫu, đồng bộ lại giờ máy chủ, lấy mẫu mới.
    if (clocksDiverged(sample, perf, wall) || clocksDiverged({ perfMs: clock.perfMs, wallMs: clockWallRef.current }, perf, wall)) {
      setSample(null)
      setClock(null)
      void syncClock()
      requestLocation()
      toast.info('Đang lấy lại giờ và vị trí — vui lòng bấm chụp lại sau giây lát.')
      return
    }
    const frozen = { latitude: sample.latitude, longitude: sample.longitude, accuracyM: sample.accuracyM }
    // Kiểm lại tại ĐÚNG thời điểm bấm: mẫu 29 giây lúc hiển thị + chờ thêm 2 giây ⇒ đã quá 30 giây ⇒ không chụp, lấy mẫu mới.
    const ageMs = Math.max(0, sampleAgeMs(sample, perf))
    if (sampleProblem({ ...frozen, ageMs })) { requestLocation(); return }
    let frame: HTMLCanvasElement
    try { frame = grabFrame(video) } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Không lấy được khung hình')
      return
    }
    setConfirmError(null)
    const capturedAtMs = serverNowAt(clock, perf)
    setShot({ frame, capturedAtMs, locationAtMs: capturedAtMs - Math.round(ageMs), sample: frozen })
  }

  function retake() {
    if (confirming) return
    setShot(null)
    setConfirmError(null)
    // Mẫu vị trí của ảnh vừa bỏ có thể đã cũ — lấy mẫu mới cho ảnh tiếp theo.
    if (!geoLoadingRef.current) requestLocation()
  }

  async function acceptShot() {
    const s = shotRef.current
    if (!s || confirming) return
    setConfirming(true)
    setConfirmError(null)
    let reservedId: string | null = null
    try {
      const r = await api.reserve({
        flow: LIVE_PHOTO_FLOW, taskId: context.taskId, capturedAtMs: s.capturedAtMs, locationAtMs: s.locationAtMs,
        latitude: s.sample.latitude, longitude: s.sample.longitude, accuracyM: s.sample.accuracyM,
      })
      if ('error' in r) {
        if (aliveRef.current) setConfirmError(r.code === 'BAD_TIME' || r.code === 'LOCATION' ? `${r.error} Bấm “Chụp lại”.` : r.error)
        return
      }
      reservedId = r.fileId
      // Ảnh TẢI LÊN = khung hình SẠCH (s.frame không bao giờ bị vẽ dấu). Dấu thật do server dựng (lúc cấp chỗ) và ghép khi người
      // có quyền xem / tải. Bản thu nhỏ có dấu chỉ để xem trong hàng chờ — nằm trong bộ nhớ, không tải lên.
      const enc = await encodeClean(s.frame)
      const previewBlob = await encodePreview(renderStamped(s.frame, stampLines({
        capturedAtMs: s.capturedAtMs, sample: s.sample, storeCode: r.storeCode, storeName: r.storeName,
      })))
      if (!aliveRef.current) { void api.discard(r.fileId).catch(() => {}); return }
      reservedId = null
      onAccept({ fileId: r.fileId, ...enc, previewBlob, accuracyM: r.accuracyM, capturedAtMs: s.capturedAtMs, expiresAtMs: r.expiresAtMs })
      setAdded((n) => n + 1)
      setShot(null)
      if (!geoLoadingRef.current) requestLocation()
    } catch {
      if (reservedId) void api.discard(reservedId).catch(() => {})
      if (aliveRef.current) {
        setConfirmError(reservedId
          ? 'Không xử lý được ảnh — bấm “Chụp lại”.'
          : 'Mất kết nối khi ghi nhận ảnh. Kiểm tra mạng rồi bấm “Dùng ảnh” lần nữa.')
      }
    } finally {
      if (aliveRef.current) setConfirming(false)
    }
  }

  function switchCamera() {
    const next = facing === 'environment' ? 'user' : 'environment'
    setFacing(next)
    void startCamera(next)
  }

  function retryAll() {
    if (!clock) void syncClock()
    void startCamera(facing)
  }

  // ── Dòng trạng thái vị trí (xem trực tiếp) ─────────────────────────────────
  let locTone: StatusTone = 'neutral'
  let locLabel = camera.kind === 'error' ? 'Chờ camera' : 'Đang lấy vị trí…'
  let locDetail: string | null = null
  if (geoError && liveProblem !== null) {
    locTone = 'danger'; locLabel = 'Chưa lấy được vị trí'; locDetail = geoError
  } else if (sample && liveProblem === null) {
    locTone = 'success'; locLabel = 'Đã có vị trí'
    locDetail = `Vị trí máy ${formatCoords(sample)} · ${formatAccuracy(sample.accuracyM)}`
  } else if (sample && liveProblem !== null && !geoLoading) {
    locTone = 'warning'; locLabel = 'Chưa lấy được vị trí'; locDetail = `${SAMPLE_PROBLEM_VI[liveProblem]}. Bấm “Lấy lại vị trí”.`
  }
  const locState = sample && liveProblem === null ? 'ok' : geoLoading || (!sample && !geoError) ? 'loading' : 'unavailable'
  const storeLabel = [context.storeCode, context.storeName].filter(Boolean).join(' · ')

  if (typeof document === 'undefined') return null
  const btn = 'inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-lg px-3 text-[15px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-50'

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Chụp ảnh có vị trí"
      data-testid="task-camera-dialog"
      data-camera-state={camera.kind}
      data-location-state={locState}
      className="fixed inset-0 z-[70] flex flex-col bg-black text-white"
    >
      <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <button type="button" onClick={onClose} disabled={confirming} aria-label="Đóng camera" className={`${btn} bg-white/10`}>
          <X aria-hidden="true" className="size-5" />
        </button>
        <p className="min-w-0 truncate text-[13px] text-white/80">
          {storeLabel ? `Task giao tại ${storeLabel}` : 'Nhà thuốc của task'}
        </p>
        <span className="min-w-[44px] text-right text-[13px] tabular-nums text-white/80" aria-live="polite">
          {added > 0 ? `+${added} ảnh` : ''}
        </span>
      </div>

      <div className="relative min-h-0 flex-1">
        {/* Xem trực tiếp: object-contain ⇒ đúng khung sẽ xuất, không crop lệch. */}
        <video
          ref={videoRef}
          muted
          autoPlay
          playsInline
          data-testid="task-camera-video"
          className={`absolute inset-0 h-full w-full object-contain ${shot ? 'invisible' : ''}`}
        />
        <canvas
          ref={previewRef}
          data-testid="task-camera-preview"
          aria-label="Bản xem trước ảnh vừa chụp, có giờ và vị trí"
          className={`absolute inset-0 m-auto max-h-full max-w-full object-contain ${shot ? '' : 'hidden'}`}
        />

        {!shot && camera.kind === 'starting' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80">
            <Loader2 aria-hidden="true" className="size-6 animate-spin" />
            <p className="text-[14px]">Đang mở camera…</p>
          </div>
        )}
        {!shot && camera.kind === 'paused' && (
          <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-[14px] text-white/80">
            Camera đã tắt khi rời màn hình. Đang mở lại…
          </div>
        )}
        {!shot && camera.kind === 'error' && (
          <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center">
            <p className="text-[15px] leading-relaxed">{camera.message}</p>
            <button type="button" onClick={retryAll} className={`${btn} bg-white text-black`}>
              <RefreshCw aria-hidden="true" className="size-4" /> Thử lại
            </button>
          </div>
        )}
      </div>

      <div className="space-y-2 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
        {shot ? (
          <>
            <p className="text-[13px] leading-snug text-white/80" data-testid="task-camera-shot-status">
              Bản xem trước có giờ chụp, vị trí máy ({formatAccuracy(shot.sample.accuracyM)}) và nhà thuốc được giao. Muốn đổi thì bấm “Chụp lại”.
            </p>
            <p className="rounded bg-white/10 px-2 py-1.5 text-[13px] leading-snug text-white" role="note" data-testid="task-camera-public-notice">
              {PUBLIC_PHOTO_NOTICE_VI} Bấm “Dùng ảnh” là ảnh (không kèm vị trí) được tải lên.
            </p>
            {confirmError && <p role="alert" className="text-[13px] leading-snug text-status-danger">{confirmError}</p>}
            <div className="flex items-center gap-3">
              <button type="button" onClick={retake} disabled={confirming} className={`${btn} flex-1 bg-white/10`}>
                Chụp lại
              </button>
              <button type="button" onClick={() => void acceptShot()} disabled={confirming} data-testid="task-camera-use" className={`${btn} flex-1 bg-primary text-primary-foreground`}>
                {confirming ? <><Loader2 aria-hidden="true" className="size-4 animate-spin" /> Đang ghi nhận…</> : 'Dùng ảnh'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-start gap-2" aria-live="polite" data-testid="task-camera-location">
              <StatusBadge tone={locTone} className="mt-0.5 shrink-0">{locLabel}</StatusBadge>
              {locDetail && <p className="min-w-0 text-[13px] leading-snug text-white/80">{locDetail}</p>}
            </div>
            {clockError && <p role="alert" className="text-[13px] leading-snug text-status-danger">{clockError}</p>}
            {remaining <= 0 && <p className="text-[13px] text-white/80">Đã đủ {LIVE_GEO.maxPhotos} ảnh cho lần nộp này.</p>}
            <div className="grid grid-cols-3 items-center">
              <div className="justify-self-start">
                <button type="button" onClick={requestLocation} disabled={geoLoading || camera.kind !== 'ready'} data-testid="task-camera-relocate" className={`${btn} flex-col !gap-0.5 whitespace-nowrap bg-white/10 !px-2 py-1 !text-[12px]`}>
                  {geoLoading ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <LocateFixed aria-hidden="true" className="size-4" />}
                  Lấy lại vị trí
                </button>
              </div>
              <button
                type="button"
                onClick={capture}
                disabled={!canShoot}
                aria-label="Chụp ảnh"
                data-testid="task-camera-shutter"
                className="flex size-[72px] items-center justify-center justify-self-center rounded-full border-4 border-white bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-40"
              >
                <Camera aria-hidden="true" className="size-7" />
              </button>
              <div className="justify-self-end">
                {canSwitch && (
                  <button type="button" onClick={switchCamera} disabled={camera.kind === 'starting'} aria-label="Đổi camera trước / sau" className={`${btn} bg-white/10`}>
                    <SwitchCamera aria-hidden="true" className="size-5" />
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
