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

/**
 * Gốc URL công khai của file / video kết quả task (createUploadUrl purpose 'task_result'). PHẢI khớp hằng trong nhánh live của
 * rpc_submit_task_result (mig 134) — RPC là lớp chặn cuối; hằng này chỉ để server action báo lỗi sớm.
 */
export const TASK_RESULT_PUBLIC_BASE = 'https://storage.googleapis.com/duocsi-circa-vn'
