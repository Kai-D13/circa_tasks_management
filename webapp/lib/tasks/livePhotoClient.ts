// TASK-CAMERA-1 (Q-242; PM 18/12/2026) — phần CHỈ chạy trên trình duyệt của ảnh chụp trực tiếp: lấy khung hình, vẽ bản xem trước
// có dấu, xuất JPEG, thông báo lỗi camera / vị trí. Luật (giờ, mẫu vị trí, nội dung + bố cục dấu) nằm ở lib/tasks/photoPolicy.ts.
//
// HAI LOẠI ẢNH, không bao giờ lẫn:
//   - ẢNH TẢI LÊN (encodeClean): mã hoá lại từ CHÍNH khung hình sạch (canvas grabFrame) — không dấu, không EXIF. Kho là bucket
//     công khai nên mọi byte PUT lên đều coi như công khai.
//   - BẢN XEM TRƯỚC CÓ DẤU (renderStamped / encodePreview): chỉ nằm trong bộ nhớ trình duyệt (canvas / blob URL), KHÔNG được truyền
//     cho api.upload. Bản có dấu thật do server ghép khi người có quyền xem / tải (/api/tasks/photos/<id>).
import { fitWithin, layoutStamp, type StampLines } from '@/lib/tasks/photoPolicy'
import type { ReserveTaskPhotoInput, ReservedTaskPhoto, CompleteTaskPhotoInput } from '@/app/actions/taskPhotos'
import type { CreateUploadUrlInput } from '@/app/actions/uploads'

export const LIVE_ORIGINAL_EDGE = 1920
export const LIVE_THUMB_EDGE = 400
export const LIVE_JPEG_QUALITY = 0.82
const MAX_BYTES = 5 * 1024 * 1024

type Fail = { error: string; code: string }

/**
 * Các lời gọi server của luồng chụp. Component nhận qua prop để fixture / test thay bằng bản giả (0 request ghi); mặc định là
 * server action thật (components/tasks/livePhotoApi.ts).
 */
/** Ảnh JPEG SẠCH để tải lên — kiểu riêng để không truyền nhầm bản xem trước có dấu vào api.upload. */
export type CleanJpeg = Blob & { readonly __clean: true }

export interface LivePhotoApi {
  clock(): Promise<{ serverNowMs: number } | Fail>
  reserve(input: ReserveTaskPhotoInput): Promise<ReservedTaskPhoto | Fail>
  upload(blob: CleanJpeg, input: Pick<CreateUploadUrlInput, 'fileId' | 'variant'>, signal?: AbortSignal): Promise<{ ok: true } | { error: string }>
  complete(input: CompleteTaskPhotoInput): Promise<{ fileId: string } | Fail>
  discard(fileId: string): Promise<{ success: true } | Fail>
}

const STAMP_FONT = (px: number) => `600 ${px}px system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`

/** Khung hình HIỆN TẠI của video, thu về cạnh dài tối đa 1.920 px. Ném lỗi nếu video chưa có khung hình thật. */
export function grabFrame(video: HTMLVideoElement): HTMLCanvasElement {
  const vw = video.videoWidth, vh = video.videoHeight
  if (!(vw > 0 && vh > 0) || video.readyState < 2) throw new Error('Camera chưa có hình')
  const { width, height } = fitWithin(vw, vh, LIVE_ORIGINAL_EDGE)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Trình duyệt không vẽ được ảnh')
  ctx.drawImage(video, 0, 0, width, height)
  return canvas
}

/**
 * BẢN XEM TRƯỚC: vẽ `frame` + dải dấu ba dòng (nền tối, chữ sáng) vào `target` (mặc định canvas mới). Không sửa `frame` — khung
 * sạch giữ nguyên để mã hoá ảnh tải lên. Kết quả chỉ dùng để hiển thị trong máy, không bao giờ tải lên.
 */
export function renderStamped(frame: HTMLCanvasElement, lines: StampLines, target?: HTMLCanvasElement): HTMLCanvasElement {
  const out = target ?? document.createElement('canvas')
  out.width = frame.width
  out.height = frame.height
  const ctx = out.getContext('2d')
  if (!ctx) throw new Error('Trình duyệt không vẽ được ảnh')
  ctx.drawImage(frame, 0, 0)
  const layout = layoutStamp(out.width, out.height, lines, (px, s) => { ctx.font = STAMP_FONT(px); return ctx.measureText(s).width })
  const band = Math.min(layout.bandHeight, out.height)
  ctx.fillStyle = 'rgba(0, 0, 0, 0.66)'
  ctx.fillRect(0, out.height - band, out.width, band)
  ctx.font = STAMP_FONT(layout.fontPx)
  ctx.fillStyle = '#ffffff'
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  const top = out.height - band + layout.padding + Math.round((layout.lineHeight - layout.fontPx) / 2)
  layout.lines.forEach((l, i) => ctx.fillText(l, layout.padding, top + i * layout.lineHeight))
  return out
}

function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Không xuất được ảnh JPEG'))), 'image/jpeg', quality)
  })
}

function scaledCopy(src: HTMLCanvasElement, maxEdge: number): HTMLCanvasElement {
  const t = fitWithin(src.width, src.height, maxEdge)
  const c = document.createElement('canvas')
  c.width = t.width
  c.height = t.height
  const ctx = c.getContext('2d')
  if (!ctx) throw new Error('Trình duyệt không vẽ được ảnh')
  ctx.drawImage(src, 0, 0, t.width, t.height)
  return c
}

/**
 * ẢNH TẢI LÊN: JPEG của khung hình SẠCH (không dấu; Canvas không ghi EXIF / GPS) + thumbnail 400 px vẽ từ CHÍNH khung sạch đó.
 * Ảnh dọc / ngang giữ nguyên hướng của khung; chụp lại tạo khung mới. Không nhận canvas đã vẽ dấu.
 */
export async function encodeClean(frame: HTMLCanvasElement): Promise<{ blob: CleanJpeg; thumbBlob: CleanJpeg; width: number; height: number }> {
  let blob = await toJpeg(frame, LIVE_JPEG_QUALITY)
  for (const q of [0.7, 0.6, 0.5]) {
    if (blob.size <= MAX_BYTES) break
    blob = await toJpeg(frame, q)
  }
  if (blob.size > MAX_BYTES) throw new Error('Ảnh vượt giới hạn dung lượng')
  const thumbBlob = await toJpeg(scaledCopy(frame, LIVE_THUMB_EDGE), LIVE_JPEG_QUALITY)
  return { blob: blob as CleanJpeg, thumbBlob: thumbBlob as CleanJpeg, width: frame.width, height: frame.height }
}

/** BẢN XEM TRƯỚC thu nhỏ có dấu cho hàng ảnh chờ nộp — chỉ để hiển thị trong máy (blob URL), không tải lên. */
export async function encodePreview(stamped: HTMLCanvasElement): Promise<Blob> {
  return toJpeg(scaledCopy(stamped, LIVE_THUMB_EDGE), LIVE_JPEG_QUALITY)
}

// ── Thông báo lỗi ──────────────────────────────────────────────────────────────────────────────────

export const OPEN_IN_BROWSER_HINT = 'Hãy mở duocsi.circa.vn bằng Safari (iPhone) hoặc Chrome (Android) rồi thử lại.'

/** null = trình duyệt đủ điều kiện chụp trực tiếp. */
export function liveCaptureUnsupported(): string | null {
  if (typeof window === 'undefined') return null
  if (!window.isSecureContext) return 'Camera chỉ dùng được khi mở trang qua HTTPS.'
  if (!navigator.mediaDevices?.getUserMedia) return `Trình duyệt này không hỗ trợ camera trong ứng dụng. ${OPEN_IN_BROWSER_HINT}`
  if (!('geolocation' in navigator)) return `Trình duyệt này không hỗ trợ lấy vị trí. ${OPEN_IN_BROWSER_HINT}`
  return null
}

export function cameraErrorMessage(e: unknown): string {
  const name = (e as { name?: string } | null)?.name ?? ''
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return 'Chưa được cấp quyền camera. Vào cài đặt của trình duyệt, cho phép Camera với trang này rồi bấm “Thử lại”.'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return 'Không tìm thấy camera trên thiết bị này. Có thể đổi sang điện thoại khác và đăng nhập đúng tài khoản.'
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return 'Camera đang bận (ứng dụng khác đang dùng). Đóng ứng dụng đó rồi bấm “Thử lại”.'
  }
  if (name === 'TimeoutError') return 'Camera không phản hồi. Bấm “Thử lại”; nếu vẫn lỗi hãy đóng bớt ứng dụng đang dùng camera.'
  return `Không mở được camera. Bấm “Thử lại”. ${OPEN_IN_BROWSER_HINT}`
}

export function geolocationErrorMessage(e: { code?: number } | null | undefined): string {
  if (e?.code === 1) return 'Chưa được cấp quyền vị trí. Bật Dịch vụ vị trí của máy và cho phép trang này dùng vị trí, rồi bấm “Lấy lại vị trí”.'
  if (e?.code === 3) return 'Lấy vị trí quá lâu. Ra chỗ thoáng hơn hoặc bật Wi-Fi / GPS rồi bấm “Lấy lại vị trí”.'
  return 'Chưa lấy được vị trí. Kiểm tra Dịch vụ vị trí của máy rồi bấm “Lấy lại vị trí”.'
}
