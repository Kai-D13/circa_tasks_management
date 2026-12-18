// TASK-CAMERA-1 (PM 16/12/2026, Q-242 — phạm vi r2.1 đã rút gọn) — luật THUẦN của ảnh chụp trực tiếp có giờ + vị trí THIẾT BỊ.
// Dùng chung cho trình duyệt (xem trước) và server (kiểm lại). Không import gì của Next / Supabase / DOM ở đây.
// KHÔNG có mốc toạ độ nhà thuốc, khoảng cách, bán kính hay nhãn gần / xa (operator bỏ 16/12/2026): dấu trên ảnh chỉ ghi giờ
// chụp, vị trí + sai số do máy báo và nhà thuốc ĐƯỢC GIAO của task — không xác nhận người chụp có mặt tại đó.

export const PHOTO_POLICIES = ['standard', 'live_geo_v1'] as const
export type PhotoPolicy = (typeof PHOTO_POLICIES)[number]

export function isPhotoPolicy(v: unknown): v is PhotoPolicy {
  return typeof v === 'string' && (PHOTO_POLICIES as readonly string[]).includes(v)
}
/** Giá trị lạ / thiếu ⇒ `standard` (dữ liệu cũ, cột chưa có). KHÔNG dùng để hạ yêu cầu của task đã ghim `live_geo_v1`. */
export function normalizePhotoPolicy(v: unknown): PhotoPolicy {
  return isPhotoPolicy(v) ? v : 'standard'
}
export function isLivePhotoPolicy(v: unknown): boolean {
  return v === 'live_geo_v1'
}

/**
 * Phiên bản bộ quy tắc ghi vào metadata từng ảnh — đổi ngưỡng / nội dung dấu ⇒ tăng phiên bản. r2 = không còn đối chiếu nhà thuốc.
 * r3 (PM 18/12, mig 135) = ảnh tải lên là khung hình SẠCH ở kho chung; dấu lưu trong DB và chỉ ghép khi xem / tải qua app.
 * rpc_task_photo_reserve (135) chỉ nhận đúng giá trị này.
 */
export const LIVE_GEO_RULE_VERSION = 'live_geo_v1.r3'

/**
 * Phiên bản LUỒNG chụp của trình duyệt (PM 18/12 §2.2). Client gửi kèm ở cấp chỗ, mở phiên upload và xác nhận; server từ chối
 * giá trị khác / thiếu TRƯỚC khi cấp URL PUT vào kho chung ⇒ một bản trình duyệt cũ (đã in dấu vào ảnh) không ghi được object nào.
 */
export const LIVE_PHOTO_FLOW = 'pub-clean-1'
export const LIVE_FLOW_RELOAD_VI = 'Ứng dụng vừa được cập nhật — vui lòng tải lại trang rồi chụp lại'

/** Cảnh báo hiển thị trước khi tải ảnh lên (PM 18/12 §1) — ảnh nằm ở kho công khai. */
export const PUBLIC_PHOTO_NOTICE_VI =
  'Ảnh lưu công khai. Vị trí chỉ hiện trong ứng dụng cho người có quyền. Tránh chụp người, toa thuốc hoặc thông tin khách hàng.'

export const LIVE_GEO = {
  /** Mẫu vị trí cũ hơn mức này tại lúc BẤM CHỤP ⇒ chưa lấy được vị trí (đúng 30 giây vẫn hợp lệ). */
  maxSampleAgeMs: 30_000,
  /** Tuỳ chọn Geolocation. */
  geoTimeoutMs: 12_000,
  /** Server nhận xác nhận "Dùng ảnh" muộn nhất bao lâu sau giờ chụp (xem trước, mất mạng rồi thử lại). */
  maxConfirmDelayMs: 10 * 60_000,
  /** Giờ chụp được phép "đi trước" giờ server tối đa (sai số đồng bộ). */
  maxFutureSkewMs: 60_000,
  /** `pos.timestamp` được phép đi trước đồng hồ máy tối đa (làm tròn mốc giờ của trình duyệt); quá mức ⇒ không đối chiếu được. */
  maxNegativeLagMs: 1_000,
  /** Đồng hồ máy và đồng hồ đơn điệu lệch nhau quá mức này kể từ lúc nhận mẫu ⇒ bỏ mẫu, lấy lại. */
  clockDriftToleranceMs: 2_000,
  maxPhotos: 50,
  /** Hạn ảnh nháp. NGUỒN SỰ THẬT là expires_at do DB cấp (rpc_task_photo_reserve); số này chỉ để hiển thị. TODO(Q-242): chờ xác nhận. */
  draftTtlMs: 24 * 3600_000,
} as const

export interface GeoPoint { latitude: number; longitude: number }

/** Mẫu vị trí của MỘT ảnh, đã cố định tại lúc bấm chụp. `ageMs` = tuổi THỰC của mẫu tại lúc bấm (không phải lúc upload). */
export interface LocationSample extends GeoPoint {
  accuracyM: number
  ageMs: number
}

export type SampleProblem = 'MISSING' | 'NOT_FINITE' | 'OUT_OF_RANGE' | 'BAD_ACCURACY' | 'BAD_AGE' | 'STALE' | 'CLOCK'

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

/** null = mẫu dùng được. Thứ tự xét cố định để client và server báo cùng một lý do. */
export function sampleProblem(s: Partial<LocationSample> | null | undefined): SampleProblem | null {
  if (!s) return 'MISSING'
  if (!fin(s.latitude) || !fin(s.longitude) || !fin(s.accuracyM) || !fin(s.ageMs)) return 'NOT_FINITE'
  if (s.latitude < -90 || s.latitude > 90 || s.longitude < -180 || s.longitude > 180) return 'OUT_OF_RANGE'
  if (!(s.accuracyM > 0)) return 'BAD_ACCURACY'
  if (s.ageMs < 0) return 'BAD_AGE'
  if (s.ageMs > LIVE_GEO.maxSampleAgeMs) return 'STALE'
  return null
}

export const SAMPLE_PROBLEM_VI: Record<SampleProblem, string> = {
  MISSING: 'Chưa lấy được vị trí',
  NOT_FINITE: 'Vị trí thiết bị trả về không hợp lệ',
  OUT_OF_RANGE: 'Vị trí thiết bị trả về không hợp lệ',
  BAD_ACCURACY: 'Thiết bị không báo được sai số vị trí',
  BAD_AGE: 'Vị trí thiết bị trả về không hợp lệ',
  STALE: 'Vị trí đã quá 30 giây — cần lấy lại',
  CLOCK: 'Không đối chiếu được thời điểm lấy vị trí — kiểm tra máy đang đặt ngày giờ tự động rồi lấy lại vị trí',
}

// ── Tuổi của mẫu vị trí (CAM-04) ─────────────────────────────────────────────────────────────────────────────
// Trình duyệt có thể trả callback TRỄ so với lúc thiết bị thực sự lấy vị trí (kể cả khi maximumAge = 0). Tuổi mẫu tại lúc bấm
// chụp = (độ trễ nhận mẫu) + (thời gian trôi từ lúc nhận tới lúc bấm):
//   - độ trễ nhận mẫu = đồng hồ MÁY lúc callback − pos.timestamp: hai mốc cùng hệ quy chiếu (đồng hồ máy) nên máy lệch giờ so
//     với máy chủ không ảnh hưởng;
//   - thời gian trôi sau đó đo bằng đồng hồ ĐƠN ĐIỆU (performance.now) — người dùng chỉnh giờ máy không đổi được.

/**
 * Độ trễ nhận mẫu (ms) tại lúc callback. `null` = không đối chiếu được (mốc giờ không hữu hạn, hoặc mẫu "đến từ tương lai" quá
 * dung sai — đồng hồ máy vừa bị chỉnh / nguồn giờ của mẫu khác đồng hồ máy) ⇒ phải lấy mẫu mới.
 */
export function sampleReceiptLagMs(posTimestampMs: unknown, deviceNowMs: unknown): number | null {
  if (!fin(posTimestampMs) || !fin(deviceNowMs) || posTimestampMs <= 0) return null
  const lag = deviceNowMs - posTimestampMs
  if (lag < -LIVE_GEO.maxNegativeLagMs) return null
  return Math.max(0, lag)
}

/** Mẫu đã nhận: độ trễ lúc nhận + hai mốc đồng hồ (đơn điệu và đồng hồ máy) tại lúc nhận. */
export interface SampleTiming { lagMs: number; perfMs: number; wallMs: number }

/** Tuổi thực của mẫu tại `perfNowMs`. */
export function sampleAgeMs(t: Pick<SampleTiming, 'lagMs' | 'perfMs'>, perfNowMs: number): number {
  return t.lagMs + (perfNowMs - t.perfMs)
}

/**
 * true = từ lúc nhận mẫu, đồng hồ máy và đồng hồ đơn điệu đã lệch nhau quá dung sai (máy vừa ngủ / ứng dụng vừa phục hồi làm
 * đồng hồ đơn điệu dừng, hoặc giờ máy bị chỉnh) ⇒ không tin được tuổi mẫu, phải lấy mẫu mới và đồng bộ lại giờ máy chủ.
 */
export function clocksDiverged(t: Pick<SampleTiming, 'perfMs' | 'wallMs'>, perfNowMs: number, wallNowMs: number): boolean {
  if (!fin(perfNowMs) || !fin(wallNowMs)) return true
  const perfElapsed = perfNowMs - t.perfMs, wallElapsed = wallNowMs - t.wallMs
  if (perfElapsed < 0) return true
  return Math.abs(wallElapsed - perfElapsed) > LIVE_GEO.clockDriftToleranceMs
}

// ── Giờ ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Đồng hồ theo giờ SERVER: một mốc đồng bộ + thời gian trôi đơn điệu (performance.now) — không phụ thuộc đồng hồ máy. */
export interface ServerClock { serverMs: number; perfMs: number }

/** `requestPerfMs` / `responsePerfMs` = performance.now() trước / sau lần gọi lấy giờ; bù nửa vòng mạng. */
export function makeServerClock(serverNowMs: number, requestPerfMs: number, responsePerfMs: number): ServerClock | null {
  if (!fin(serverNowMs) || !fin(requestPerfMs) || !fin(responsePerfMs) || responsePerfMs < requestPerfMs) return null
  return { serverMs: serverNowMs + (responsePerfMs - requestPerfMs) / 2, perfMs: responsePerfMs }
}

export function serverNowAt(clock: ServerClock, perfMs: number): number {
  return Math.round(clock.serverMs + (perfMs - clock.perfMs))
}

export type CaptureTimeProblem = 'BAD_TIME' | 'FUTURE' | 'TOO_OLD'

/** Server kiểm giờ chụp client khai so với giờ server lúc nhận xác nhận. */
export function captureTimeProblem(capturedAtMs: unknown, serverNowMs: number): CaptureTimeProblem | null {
  if (!fin(capturedAtMs) || !Number.isInteger(capturedAtMs) || capturedAtMs <= 0) return 'BAD_TIME'
  if (capturedAtMs - serverNowMs > LIVE_GEO.maxFutureSkewMs) return 'FUTURE'
  if (serverNowMs - capturedAtMs > LIVE_GEO.maxConfirmDelayMs) return 'TOO_OLD'
  return null
}

const p2 = (n: number) => String(n).padStart(2, '0')

/** "16/12/2026  08:42:15  (GMT+7)" — Việt Nam cố định UTC+7, không DST ⇒ tính tay, không phụ thuộc Intl / múi giờ máy. */
export function formatStampTime(utcMs: number): string {
  const d = new Date(utcMs + 7 * 3600_000)
  return `${p2(d.getUTCDate())}/${p2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}  ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}  (GMT+7)`
}

// ── Dấu in lên ảnh ───────────────────────────────────────────────────────────────────────────────────────────

/** Sai số làm tròn LÊN (không in "±0 m", không báo đẹp hơn thực tế). */
export function formatAccuracy(m: number): string {
  return `±${Math.max(1, Math.ceil(m))} m`
}

export function formatCoords(p: GeoPoint): string {
  return `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`
}

export interface StampInput {
  capturedAtMs: number
  sample: GeoPoint & { accuracyM: number }
  storeCode: string | null
  storeName: string | null
}

export type StampLines = readonly [string, string, string]

/**
 * Ba dòng của dấu, đúng mẫu work order r2.1: giờ Việt Nam · vị trí + sai số do MÁY báo · nhà thuốc task ĐƯỢC GIAO.
 * Dòng 1–2 không được cắt; dòng 3 (tên nhà thuốc) được ngắt khi dài.
 */
export function stampLines(i: StampInput): [string, string, string] {
  return stampLinesFromStored({
    capturedAtMs: i.capturedAtMs, locationText: formatCoords(i.sample), accuracyM: i.sample.accuracyM,
    storeLabel: storeStampLabel(i.storeCode, i.storeName),
  })
}

/** Nhãn nhà thuốc của dấu: "<mã> · <tên>", gộp khoảng trắng; trống ⇒ '—'. Cùng luật với rpc_task_photo_reserve (mig 135). */
export function storeStampLabel(code: string | null | undefined, name: string | null | undefined): string {
  return [code, name].map((x) => (x ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · ') || '—'
}

/** Dữ liệu dấu đã lưu trong DB (task_photo_stamps + task_uploaded_files) — server dựng lại đúng ba dòng khi trả ảnh. */
export interface StoredStamp {
  capturedAtMs: number
  /** "10.12345, 106.12345" — DB định dạng từ mẫu đã kiểm (5 chữ số thập phân), không nhận chuỗi tự do. */
  locationText: string
  accuracyM: number
  storeLabel: string
}

export function stampLinesFromStored(i: StoredStamp): [string, string, string] {
  return [
    formatStampTime(i.capturedAtMs),
    `Vị trí máy  ${i.locationText}  ·  ${formatAccuracy(i.accuracyM)}`,
    `Task giao tại ${i.storeLabel || '—'}`,
  ]
}

/** Ngắt một dòng theo từ cho vừa `maxWidth`; từ đơn dài hơn cả dòng thì cắt theo ký tự. `measure` = ctx.measureText(s).width. */
export function wrapLine(text: string, maxWidth: number, measure: (s: string) => number): string[] {
  const words = text.split(' ').filter((w) => w.length > 0)
  const out: string[] = []
  let cur = ''
  const pushLong = (w: string) => {
    let part = ''
    for (const ch of Array.from(w)) {
      if (part && measure(part + ch) > maxWidth) { out.push(part); part = ch } else part += ch
    }
    return part
  }
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w
    if (measure(next) <= maxWidth) { cur = next; continue }
    if (cur) out.push(cur)
    cur = measure(w) <= maxWidth ? w : pushLong(w)
  }
  if (cur) out.push(cur)
  return out.length ? out : ['']
}

export interface StampLayout {
  fontPx: number
  lineHeight: number
  padding: number
  /** Chiều cao dải nền tối ở đáy ảnh. */
  bandHeight: number
  lines: string[]
}

/**
 * Bố cục dải dấu ở đáy ảnh. Cỡ chữ theo cạnh NGẮN (ảnh dọc và ngang đọc như nhau), giảm dần tới khi các dòng không được
 * cắt (giờ, vị trí máy) vừa một dòng; dòng tên nhà thuốc được ngắt tối đa `maxStoreLines` dòng.
 */
export function layoutStamp(
  width: number,
  height: number,
  lines: StampLines,
  measureAt: (fontPx: number, s: string) => number,
  maxStoreLines = 3,
): StampLayout {
  const shortEdge = Math.min(width, height)
  const minFont = 11
  let fontPx = Math.max(minFont, Math.round(shortEdge * 0.034))
  let padding = Math.round(fontPx * 0.7)
  const fits = () => [lines[0], lines[1]].every((l) => measureAt(fontPx, l) <= width - 2 * padding)
  while (fontPx > minFont && !fits()) { fontPx -= 1; padding = Math.round(fontPx * 0.7) }
  const maxW = Math.max(1, width - 2 * padding)
  const m = (s: string) => measureAt(fontPx, s)
  let store = wrapLine(lines[2], maxW, m)
  if (store.length > maxStoreLines) {
    store = store.slice(0, maxStoreLines)
    let last = store[maxStoreLines - 1]
    while (last.length > 1 && m(`${last}…`) > maxW) last = last.slice(0, -1)
    store[maxStoreLines - 1] = `${last}…`
  }
  // Hai dòng bắt buộc giữ nguyên văn khi vừa khung; chỉ ở ảnh rất hẹp mới ngắt theo từ (không cắt mất nội dung).
  const keep = (l: string) => (m(l) <= maxW ? [l] : wrapLine(l, maxW, m))
  const all = [...keep(lines[0]), ...keep(lines[1]), ...store]
  const lineHeight = Math.round(fontPx * 1.32)
  return { fontPx, lineHeight, padding, bandHeight: all.length * lineHeight + 2 * padding, lines: all }
}

/** Kích thước xuất: cạnh dài tối đa `maxEdge`, giữ tỉ lệ, không phóng to. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 }
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

// ── Ghim yêu cầu ảnh cho một lượt sinh task (lịch × ngày chạy) — CAM-01 ──────────────────────────────────────────

export type RunPhotoPin =
  | { policy: 'standard' }
  | { policy: 'live_geo_v1' }
  /** Lịch đang yêu cầu chụp trực tiếp nhưng cấu hình mâu thuẫn ⇒ báo lỗi của RIÊNG lịch đó, KHÔNG sinh task thường thay thế. */
  | { policy: 'config_error'; message: string }

export const PHOTO_CONFIG_ERROR_PREFIX = 'PHOTO_POLICY_CONFIG'
export const PHOTO_CONFIG_ERROR_NO_IMAGE =
  'PHOTO_POLICY_CONFIG: lịch đang yêu cầu chụp ảnh trực tiếp nhưng mẫu không còn kết quả Ảnh — không sinh task; bổ sung kết quả Ảnh hoặc tắt yêu cầu trên lịch'

/**
 * Một lịch × ngày chạy chỉ có MỘT giá trị, áp cho cả task cấp cửa hàng, task cha và task con:
 *   - lượt CHẠY LẠI (`pinned` ≠ null): dùng đúng giá trị đã ghim trên lượt, KHÔNG đọc lại cấu hình lịch và KHÔNG phụ thuộc cờ
 *     (đổi cờ theo cả hai chiều giữa chừng không được làm cùng một lượt vừa có task trực tiếp vừa có task thường). Cột trống =
 *     lượt tạo khi cờ tắt / trước migration ⇒ standard. Lượt đã ghim `live_geo_v1` mà mẫu không còn output Ảnh ⇒ `config_error`
 *     (không sinh task trực tiếp thiếu ô Ảnh, cũng không hạ xuống task thường);
 *   - lượt MỚI khi cờ TẮT: standard (cờ tắt = ngưng sinh yêu cầu mới);
 *   - lượt MỚI khi cờ BẬT và lịch đang yêu cầu: `live_geo_v1`; nếu mẫu không còn output Ảnh ⇒ `config_error` (không hạ ngầm).
 */
export function resolveRunPhotoPin(input: {
  flagOn: boolean
  pinned: { photoPolicy: string | null | undefined } | null
  schedulePolicy: string | null | undefined
  templateOutputs: readonly string[] | null | undefined
}): RunPhotoPin {
  const hasImage = (input.templateOutputs ?? []).includes('image')
  const live = (): RunPhotoPin => (hasImage ? { policy: 'live_geo_v1' } : { policy: 'config_error', message: PHOTO_CONFIG_ERROR_NO_IMAGE })
  if (input.pinned) return isLivePhotoPolicy(input.pinned.photoPolicy) ? live() : { policy: 'standard' }
  if (!input.flagOn || !isLivePhotoPolicy(input.schedulePolicy)) return { policy: 'standard' }
  return live()
}

/** Lịch chỉ được yêu cầu ảnh trực tiếp khi có output Ảnh. */
export function photoPolicyConfigError(policy: PhotoPolicy, requiredOutputs: readonly string[]): string | null {
  if (policy === 'live_geo_v1' && !requiredOutputs.includes('image')) return 'Yêu cầu chụp trực tiếp chỉ áp dụng cho lịch có kết quả Ảnh'
  return null
}

// ── Đủ đầu ra khi nộp task chụp trực tiếp (CAM-05) ───────────────────────────────────────────────────────────────
// Bản soi của nhánh live trong rpc_submit_task_result (mig 134) để báo lỗi sớm + rõ ở server action; RPC là lớp chặn cuối.

const OUTPUT_LABEL_VN: Record<string, string> = { text: 'Ghi chú văn bản', image: 'Ảnh', video: 'Video', file: 'File đính kèm' }
const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|heic|heif|bmp|avif|tiff?|svg)$/i
const REF_NAME_RE = /^[0-9]{10,}_[0-9a-f]{8}_[^/?#]+$/
const BLANK_RE = /^[\s ​﻿]*$/

/** Tiền tố tham chiếu do createUploadUrl cấp cho file / video của MỘT task (`<kho công khai>/tasks/<task>/<loại>/`). */
export function taskResultRefPrefix(publicBase: string, taskId: string, kind: 'file' | 'video'): string {
  return `${publicBase.replace(/\/+$/, '')}/tasks/${taskId}/${kind}/`
}

/** null = đủ và đúng. Chỉ nhận đúng output của task; ghi chú có nội dung; file / video đúng tham chiếu của task + loại, không phải ảnh. */
export function liveOutputProblem(
  requiredOutputs: readonly string[],
  outputData: Record<string, unknown> | null | undefined,
  taskId: string,
  publicBase: string,
): string | null {
  if (!outputData || typeof outputData !== 'object' || Array.isArray(outputData)) return 'Dữ liệu kết quả không hợp lệ'
  const req = new Set(requiredOutputs)
  for (const k of Object.keys(outputData)) {
    if (k !== 'image' && !req.has(k)) return 'Kết quả có mục không thuộc yêu cầu của task — vui lòng tải lại trang rồi nộp lại'
  }
  for (const k of requiredOutputs) {
    if (k === 'image') continue
    if (k !== 'text' && k !== 'file' && k !== 'video') return 'Task có loại kết quả chưa được hỗ trợ khi yêu cầu ảnh chụp trực tiếp'
    const v = outputData[k]
    if (typeof v !== 'string' || BLANK_RE.test(v)) return `Vui lòng nộp đủ: ${OUTPUT_LABEL_VN[k]}`
    if (k === 'text') continue
    const prefix = taskResultRefPrefix(publicBase, taskId, k)
    if (!v.startsWith(prefix) || !REF_NAME_RE.test(v.slice(prefix.length)) || IMAGE_EXT_RE.test(v)) {
      return `${OUTPUT_LABEL_VN[k]} không hợp lệ — vui lòng tải lại tệp trong ứng dụng rồi nộp lại`
    }
  }
  const image = outputData.image
  if (!Array.isArray(image) || image.length < 1) return 'Vui lòng chụp ít nhất 1 ảnh'
  if (image.length > LIVE_GEO.maxPhotos) return `Tối đa ${LIVE_GEO.maxPhotos} ảnh cho một lần nộp`
  return null
}
