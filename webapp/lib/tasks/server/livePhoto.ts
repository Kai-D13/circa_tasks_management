import 'server-only'
import { randomBytes } from 'crypto'
// TASK-CAMERA-1 (Q-242, mig 134) — phần server dùng chung của ảnh chụp trực tiếp: giới hạn tệp, object key.
// Luật về giờ / mẫu vị trí / dấu ảnh nằm ở lib/tasks/photoPolicy.ts (dùng chung với trình duyệt). r2.1: không còn mốc nhà thuốc.

export const LIVE_PHOTO_MIME = 'image/jpeg'
/** Trần ảnh lớn = trần ảnh của createUploadUrl (5 MiB). */
export const LIVE_PHOTO_MAX_BYTES = 5 * 1024 * 1024
/** Thumbnail 400 px JPEG — thực tế vài chục KB; trần rộng để không chặn nhầm. */
export const LIVE_THUMB_MAX_BYTES = 512 * 1024
/** Cạnh dài tối đa của ảnh xuất là 1.920 px; nhận dư một chút cho sai khác làm tròn. */
export const LIVE_PHOTO_MAX_EDGE = 2048

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Đường đọc ảnh có kiểm quyền (khớp URL do rpc_submit_task_result dựng trong output_data.image[]). */
export const livePhotoUrl = (fileId: string, variant: 'orig' | 'thumb' = 'orig') =>
  `/api/tasks/photos/${fileId}${variant === 'thumb' ? '?v=thumb' : ''}`

/**
 * Cặp object key cho một ảnh. Tên ngẫu nhiên — không chứa vị trí, tên người hay tên tệp gốc. Tiền tố `task-photos/<task>/<file>/`
 * được rpc_task_photo_reserve kiểm lại.
 */
export function newLivePhotoKeys(taskId: string, fileId: string): { path: string; thumbnailPath: string } {
  const rand = randomBytes(8).toString('hex')
  const base = `task-photos/${taskId}/${fileId}/${rand}`
  return { path: `${base}_orig.jpg`, thumbnailPath: `${base}_thumb.jpg` }
}

/** Số byte đầu object đọc để kiểm phần đầu JPEG (đủ cho APP0 + bảng lượng tử / Huffman của ảnh do canvas xuất). */
export const JPEG_HEAD_BYTES = 64 * 1024

export type JpegHead =
  | { ok: true; width: number; height: number }
  | { ok: false; why: 'magic' | 'metadata' | 'truncated' | 'no_frame' }

/**
 * Kiểm phần ĐẦU một JPEG (PM 18/12 — mig 135: object nằm ở kho công khai, phải SẠCH): duyệt các đoạn marker từ SOI tới SOS.
 * Từ chối khi có APP1 (EXIF / XMP — nơi chứa GPS), APP13 (IPTC) hoặc COM; đọc cỡ khung từ SOF. Không giải mã pixel — server
 * không chứng minh được ảnh không có dấu in sẵn (rủi ro tồn dư, xem báo cáo candidate).
 */
export function inspectJpegHead(b: Uint8Array): JpegHead {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return { ok: false, why: 'magic' }
  let i = 2, frame: { width: number; height: number } | null = null
  while (true) {
    if (i + 4 > b.length) return { ok: false, why: 'truncated' }
    if (b[i] !== 0xff) return { ok: false, why: 'truncated' }
    const m = b[i + 1]
    if (m === 0xff) { i++; continue }                                     // byte đệm
    if (m === 0xda) return frame ? { ok: true, ...frame } : { ok: false, why: 'no_frame' }
    if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue }
    const len = (b[i + 2] << 8) | b[i + 3]
    if (len < 2 || i + 2 + len > b.length) return { ok: false, why: 'truncated' }
    if (m === 0xe1 || m === 0xed || m === 0xfe) return { ok: false, why: 'metadata' }
    // SOF0–SOF15 trừ DHT (C4), JPG (C8), DAC (CC).
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 7) return { ok: false, why: 'truncated' }
      frame = { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] }
    }
    i += 2 + len
  }
}

/**
 * Gốc URL công khai của file / video kết quả task (createUploadUrl purpose 'task_result'). PHẢI khớp hằng trong nhánh live của
 * rpc_submit_task_result (mig 134) — RPC là lớp chặn cuối; hằng này chỉ để server action báo lỗi sớm.
 */
export const TASK_RESULT_PUBLIC_BASE = 'https://storage.googleapis.com/duocsi-circa-vn'
