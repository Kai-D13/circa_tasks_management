import 'server-only'
import { getAccessToken, loadServiceAccount, type ServiceAccount } from '@/lib/google/auth'

// TASK-CAMERA-1 (Q-242) — kho RIÊNG TƯ cho ảnh task có toạ độ in trên ảnh. Tách hẳn khỏi lib/storage/gcs.ts (bucket công khai):
// không có hàm nào ở đây trả URL công khai, và thiếu cấu hình thì NÉM LỖI — không rơi về bucket công khai (review PM 16/12 §4.B).
// Ảnh chỉ được đọc qua route /api/tasks/photos/[id] sau khi kiểm quyền.
//
// Env: GCS_PRIVATE_BUCKET (khác GCS_BUCKET, bật Public Access Prevention) · GCS_SA_KEY (dùng chung).
// Không ghi object key, URL phiên upload hay toạ độ vào log.

const RW_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write'
const TIMEOUT_MS = 15_000
const API = 'https://storage.googleapis.com'

/** Giá trị cột `bucket` của dòng task_uploaded_files nằm ở kho riêng tư (khớp CHECK của migration 134). */
export const PRIVATE_BUCKET_MARKER = 'gcs-private'

export class PrivateStorageConfigError extends Error {}

function privateBucket(): string {
  const b = (process.env.GCS_PRIVATE_BUCKET ?? '').trim()
  if (!b) throw new PrivateStorageConfigError('GCS_PRIVATE_BUCKET chưa cấu hình')
  // Chặn cấu hình nhầm trỏ về bucket đọc công khai.
  if (b === (process.env.GCS_BUCKET ?? '').trim()) throw new PrivateStorageConfigError('GCS_PRIVATE_BUCKET trùng bucket công khai')
  return b
}

export function isPrivateStorageReady(): boolean {
  try { privateBucket(); return !!loadServiceAccount('GCS_SA_KEY') } catch { return false }
}

function sa(): ServiceAccount {
  const s = loadServiceAccount('GCS_SA_KEY')
  if (!s) throw new PrivateStorageConfigError('GCS_SA_KEY chưa hợp lệ')
  return s
}

const objectUrl = (key: string) => `${API}/storage/v1/b/${encodeURIComponent(privateBucket())}/o/${encodeURIComponent(key)}`

/**
 * Mở phiên upload resumable cho MỘT object mới. `ifGenerationMatch=0` ⇒ GCS từ chối (412) nếu key đã có object — không ghi đè
 * ảnh đã tải. Cỡ khai báo bị GCS ràng buộc (PUT phải đúng số byte), MIME cố định theo tham số.
 */
export async function createPrivateUploadSession(key: string, contentType: string, origin: string, contentLength: number): Promise<string> {
  if (!(contentLength > 0)) throw new Error('Cỡ tệp không hợp lệ')
  const token = await getAccessToken(sa(), RW_SCOPE)
  const url = `${API}/upload/storage/v1/b/${encodeURIComponent(privateBucket())}/o`
    + `?uploadType=resumable&ifGenerationMatch=0&name=${encodeURIComponent(key)}`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization':           `Bearer ${token}`,
      'Content-Type':            'application/json; charset=UTF-8',
      'X-Upload-Content-Type':   contentType,
      'X-Upload-Content-Length': String(contentLength),
      'Origin':                  origin,
    },
    // Không cho trình duyệt / proxy trung gian lưu lại ảnh có toạ độ.
    body: JSON.stringify({ cacheControl: 'private, no-store' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Không mở được phiên tải ảnh (${res.status})`)
  const session = res.headers.get('location')
  if (!session) throw new Error('Kho ảnh không trả về phiên tải')
  return session
}

export interface PrivateObjectMeta {
  size: number
  contentType: string
  /** Phiên bản object (số nguyên dạng chuỗi) — ghim vào DB để đọc đúng nội dung đã xác nhận. */
  generation: string
}

/** Metadata của object; `null` khi chưa tồn tại. */
export async function getPrivateObjectMeta(key: string): Promise<PrivateObjectMeta | null> {
  const token = await getAccessToken(sa(), RW_SCOPE)
  const res = await fetch(`${objectUrl(key)}?fields=size,contentType,generation`, {
    headers: { 'Authorization': `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Không đọc được thông tin ảnh (${res.status})`)
  const j = (await res.json()) as { size?: string; contentType?: string; generation?: string }
  const size = Number(j.size)
  if (!Number.isFinite(size) || !j.generation || !/^\d{1,20}$/.test(j.generation)) throw new Error('Thông tin ảnh không hợp lệ')
  return { size, contentType: j.contentType ?? '', generation: j.generation }
}

/**
 * Tải nội dung object đúng phiên bản đã ghim. Trả `Response` của GCS (stream) để route chuyển tiếp; `null` khi không còn object
 * hoặc phiên bản không khớp. `range` dùng để đọc vài byte đầu khi kiểm chữ ký JPEG.
 */
export async function fetchPrivateObject(key: string, generation: string, range?: string): Promise<Response | null> {
  const token = await getAccessToken(sa(), RW_SCOPE)
  const headers: Record<string, string> = { 'Authorization': `Bearer ${token}` }
  if (range) headers['Range'] = range
  const res = await fetch(`${objectUrl(key)}?alt=media&generation=${encodeURIComponent(generation)}`, {
    headers,
    signal: AbortSignal.timeout(45_000),
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Không tải được ảnh (${res.status})`)
  return res
}

/** Xoá object (mọi phiên bản hiện hành). true khi 2xx / 404 (idempotent). */
export async function deletePrivateObject(key: string): Promise<boolean> {
  const token = await getAccessToken(sa(), RW_SCOPE)
  const res = await fetch(objectUrl(key), {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return res.ok || res.status === 404
}
