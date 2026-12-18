import 'server-only'
import { getAccessToken, loadServiceAccount, type ServiceAccount } from '@/lib/google/auth'

// TASK-CAMERA-1 (Q-242, PM 18/12/2026 — mig 135) — kho của ảnh chụp trực tiếp = bucket CÔNG KHAI hiện tại (GCS_BUCKET), dưới tiền
// tố riêng `task-photos/<task>/<file>/`. Object chỉ chứa KHUNG HÌNH SẠCH (không dấu giờ / vị trí / nhà thuốc, không EXIF) — dấu
// lưu trong DB (task_photo_stamps) và chỉ được ghép trên server khi người có quyền xem / tải qua /api/tasks/photos/<id>.
// Module tách khỏi lib/storage/gcs.ts (đường upload task thường): mọi hàm ở đây CHỈ nhận đúng mẫu key của ảnh trực tiếp
// (assertLiveKey) — không ghi / đọc / xoá được object ngoài vùng `task-photos/`, kể cả khi bị gọi nhầm với key của task thường.
// Không ghi object key, URL phiên upload hay toạ độ vào log.

const RW_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write'
const TIMEOUT_MS = 15_000
const API = 'https://storage.googleapis.com'

/** Giá trị cột `bucket` của dòng task_uploaded_files là ảnh trực tiếp ở kho chung (khớp CHECK của migration 135). */
export const LIVE_BUCKET_MARKER = 'gcs-pub-live'
/** Tiền tố object của ảnh trực tiếp — đường upload task thường (createUploadUrl) không bao giờ cấp key dưới tiền tố này. */
export const LIVE_KEY_PREFIX = 'task-photos/'
/** Đúng mẫu key do newLivePhotoKeys cấp: task-photos/<task uuid>/<file uuid>/<16 hex>_(orig|thumb).jpg */
const LIVE_KEY_RE = /^task-photos\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{16}_(orig|thumb)\.jpg$/

export class LiveStorageConfigError extends Error {}

export function isLiveKey(key: unknown): key is string {
  return typeof key === 'string' && LIVE_KEY_RE.test(key)
}
function assertLiveKey(key: string): string {
  if (!isLiveKey(key)) throw new Error('Key ngoài vùng ảnh trực tiếp')
  return key
}

function liveBucket(): string {
  const b = (process.env.GCS_BUCKET ?? '').trim()
  if (!b) throw new LiveStorageConfigError('GCS_BUCKET chưa cấu hình')
  return b
}

/** Kho sẵn sàng: đang dùng GCS (STORAGE_PROVIDER=gcs), có bucket + service account. */
export function isLiveStorageReady(): boolean {
  try {
    liveBucket()
    return process.env.STORAGE_PROVIDER === 'gcs' && !!loadServiceAccount('GCS_SA_KEY')
  } catch { return false }
}

function sa(): ServiceAccount {
  const s = loadServiceAccount('GCS_SA_KEY')
  if (!s) throw new LiveStorageConfigError('GCS_SA_KEY chưa hợp lệ')
  return s
}

const objectUrl = (key: string) => `${API}/storage/v1/b/${encodeURIComponent(liveBucket())}/o/${encodeURIComponent(assertLiveKey(key))}`

/**
 * Mở phiên upload resumable cho MỘT object mới. `ifGenerationMatch=0` ⇒ GCS từ chối (412) nếu key đã có object — không ghi đè
 * ảnh đã tải. Cỡ khai báo bị GCS ràng buộc (PUT phải đúng số byte), MIME cố định theo tham số.
 */
export async function createLiveUploadSession(key: string, contentType: string, origin: string, contentLength: number): Promise<string> {
  if (!(contentLength > 0)) throw new Error('Cỡ tệp không hợp lệ')
  assertLiveKey(key)
  const token = await getAccessToken(sa(), RW_SCOPE)
  const url = `${API}/upload/storage/v1/b/${encodeURIComponent(liveBucket())}/o`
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
    // Chỉ metadata cố định; không có tên tệp gốc, toạ độ hay nhà thuốc.
    body: JSON.stringify({ cacheControl: 'public, max-age=3600' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Không mở được phiên tải ảnh (${res.status})`)
  const session = res.headers.get('location')
  if (!session) throw new Error('Kho ảnh không trả về phiên tải')
  return session
}

export interface LiveObjectMeta {
  size: number
  contentType: string
  /** Phiên bản object (số nguyên dạng chuỗi) — ghim vào DB để đọc đúng nội dung đã xác nhận. */
  generation: string
}

/** Metadata của object; `null` khi chưa tồn tại. */
export async function getLiveObjectMeta(key: string): Promise<LiveObjectMeta | null> {
  const url = `${objectUrl(key)}?fields=size,contentType,generation`
  const token = await getAccessToken(sa(), RW_SCOPE)
  const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Không đọc được thông tin ảnh (${res.status})`)
  const j = (await res.json()) as { size?: string; contentType?: string; generation?: string }
  const size = Number(j.size)
  if (!Number.isFinite(size) || !j.generation || !/^\d{1,20}$/.test(j.generation)) throw new Error('Thông tin ảnh không hợp lệ')
  return { size, contentType: j.contentType ?? '', generation: j.generation }
}

/**
 * Tải nội dung object ĐÚNG phiên bản đã ghim (có xác thực — không đi qua URL công khai). `null` khi không còn object hoặc phiên
 * bản không khớp. `range` dùng để đọc vài byte đầu khi kiểm chữ ký JPEG.
 */
export async function fetchLiveObject(key: string, generation: string, range?: string): Promise<Response | null> {
  if (!/^\d{1,20}$/.test(generation)) return null
  const url = `${objectUrl(key)}?alt=media&generation=${encodeURIComponent(generation)}`
  const token = await getAccessToken(sa(), RW_SCOPE)
  const headers: Record<string, string> = { 'Authorization': `Bearer ${token}` }
  if (range) headers['Range'] = range
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Không tải được ảnh (${res.status})`)
  return res
}

// ── Xoá (CAM135-DEL, PM 18/12/2026) ─────────────────────────────────────────────────────────────────────────────────────
// Không còn lệnh xoá vô điều kiện: mọi DELETE mang `ifGenerationMatch` = đúng phiên bản object được phép xoá, và chỉ gửi sau
// khi cả cặp key khớp task ID + file ID của dòng (livePairProblem). 404 = object đã vắng; 412 = phiên bản hiện hành khác ⇒ GIỮ
// để đối soát (không xoá, không coi là xong).

const GENERATION_RE = /^\d{1,20}$/
const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type LiveDeleteOutcome = 'deleted' | 'absent' | 'mismatch'

/**
 * Xoá object CHỈ KHI phiên bản hiện hành đúng `generation` (điều kiện `ifGenerationMatch` của GCS, giữ kiểu chuỗi).
 * 2xx ⇒ 'deleted' · 404 ⇒ 'absent' · 412 ⇒ 'mismatch'. Mã khác ⇒ throw. Chỉ nhận key ảnh trực tiếp và phiên bản dạng số.
 */
export async function deleteLiveObjectAtGeneration(key: string, generation: string): Promise<LiveDeleteOutcome> {
  const base = objectUrl(key)
  if (typeof generation !== 'string' || !GENERATION_RE.test(generation)) throw new Error('Phiên bản object không hợp lệ')
  const token = await getAccessToken(sa(), RW_SCOPE)
  const res = await fetch(`${base}?ifGenerationMatch=${encodeURIComponent(generation)}`, {
    method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (res.ok) return 'deleted'
  if (res.status === 404) return 'absent'
  if (res.status === 412) return 'mismatch'
  throw new Error(`Không xoá được ảnh (${res.status})`)
}

/** Một ảnh trực tiếp cần dọn: ID lấy từ DB (dòng ảnh hoặc dòng hàng đợi mang file ID gốc — KHÔNG dùng ID hàng đợi). */
export interface LivePairRef {
  taskId: unknown
  fileId: unknown
  path: unknown
  thumbnailPath: unknown
  /** Phiên bản đã ghim lúc complete (cả hai cùng có hoặc cùng NULL). NULL = nháp chưa từng complete. */
  generation?: unknown
  thumbGeneration?: unknown
}

export type LivePairProblem = 'missing_key' | 'bad_id' | 'pair_mismatch' | 'bad_generation'

/**
 * Kiểm cả cặp TRƯỚC mọi DELETE: đủ hai key; task ID / file ID là UUID; ảnh lớn = task-photos/<task>/<file>/<r>_orig.jpg và
 * thumbnail = cùng tiền tố + cùng phần ngẫu nhiên <r> + _thumb.jpg; phiên bản ghim cùng có hoặc cùng vắng và là số.
 * Key đúng mẫu nhưng thuộc file / task khác, cặp trộn, sai hậu tố ⇒ không xoá.
 */
export function livePairProblem(r: LivePairRef): LivePairProblem | null {
  if (typeof r.path !== 'string' || r.path === '' || typeof r.thumbnailPath !== 'string' || r.thumbnailPath === '') return 'missing_key'
  if (typeof r.taskId !== 'string' || !LOWER_UUID_RE.test(r.taskId) || typeof r.fileId !== 'string' || !LOWER_UUID_RE.test(r.fileId)) return 'bad_id'
  const prefix = `${LIVE_KEY_PREFIX}${r.taskId}/${r.fileId}/`
  const m = r.path.startsWith(prefix) ? /^([0-9a-f]{16})_orig\.jpg$/.exec(r.path.slice(prefix.length)) : null
  if (!m || r.thumbnailPath !== `${prefix}${m[1]}_thumb.jpg` || !isLiveKey(r.path) || !isLiveKey(r.thumbnailPath)) return 'pair_mismatch'
  const g = r.generation ?? null, t = r.thumbGeneration ?? null
  if ((g === null) !== (t === null)) return 'bad_generation'
  if (g !== null && (typeof g !== 'string' || !GENERATION_RE.test(g) || typeof t !== 'string' || !GENERATION_RE.test(t))) return 'bad_generation'
  return null
}

export type LivePurgeOutcome =
  | { status: 'done' }                                   // cả hai object đã xoá hoặc đã vắng
  | { status: 'held' }                                   // ít nhất một 412: phiên bản hiện hành khác ⇒ giữ để đối soát
  | { status: 'invalid'; problem: LivePairProblem }      // dữ liệu đầu vào sai ⇒ không gửi request nào
  | { status: 'error' }                                  // lỗi kho / mạng ⇒ thử lại lượt sau

/**
 * Dọn một cặp ảnh trực tiếp. Gọi CHỈ SAU KHI người gọi đã xác minh dòng không gắn kết quả và đủ điều kiện dọn.
 *  - Có phiên bản ghim ⇒ xoá đúng phiên bản đó (không bao giờ thay bằng phiên bản đọc mới).
 *  - Nháp chưa từng complete / object đến muộn ⇒ đọc phiên bản hiện hành của ĐÚNG key do server cấp rồi xoá với phiên bản đó;
 *    object chưa có ⇒ coi là đã vắng.
 * Không ghi object key hay URL vào log.
 */
export async function purgeLivePair(ref: LivePairRef): Promise<LivePurgeOutcome> {
  const problem = livePairProblem(ref)
  if (problem) return { status: 'invalid', problem }
  const one = async (key: string, pinned: string | null): Promise<LiveDeleteOutcome> => {
    let generation = pinned
    if (generation === null) {
      const meta = await getLiveObjectMeta(key)
      if (!meta) return 'absent'
      generation = meta.generation
    }
    return deleteLiveObjectAtGeneration(key, generation)
  }
  const pinned = (v: unknown) => (typeof v === 'string' ? v : null)
  const settled = await Promise.allSettled([
    one(ref.path as string, pinned(ref.generation)), one(ref.thumbnailPath as string, pinned(ref.thumbGeneration)),
  ])
  if (settled.some((s) => s.status === 'fulfilled' && s.value === 'mismatch')) return { status: 'held' }
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected')
  if (failed) {
    console.error('[gcs-live] purge:', failed.reason instanceof Error ? failed.reason.name : 'unknown')
    return { status: 'error' }
  }
  return { status: 'done' }
}
