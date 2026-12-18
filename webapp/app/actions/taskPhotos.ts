'use server'

import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import {
  LIVE_BUCKET_MARKER, fetchLiveObject, getLiveObjectMeta, isLiveStorageReady, purgeLivePair,
} from '@/lib/storage/gcsLive'
import {
  LIVE_FLOW_RELOAD_VI, LIVE_GEO_RULE_VERSION, LIVE_PHOTO_FLOW, SAMPLE_PROBLEM_VI, captureTimeProblem, isLivePhotoPolicy, sampleProblem,
} from '@/lib/tasks/photoPolicy'
import {
  JPEG_HEAD_BYTES, LIVE_PHOTO_MAX_BYTES, LIVE_PHOTO_MAX_EDGE, LIVE_PHOTO_MIME, LIVE_THUMB_MAX_BYTES, UUID_RE, inspectJpegHead, type JpegHead,
  newLivePhotoKeys,
} from '@/lib/tasks/server/livePhoto'

// TASK-CAMERA-1 (Q-242; PM 18/12/2026 — mig 135) — ảnh kết quả chụp trực tiếp kèm giờ + vị trí THIẾT BỊ.
//
// Đường đi của MỘT ảnh:
//   1. reserveTaskPhoto   — người nộp bấm "Dùng ảnh": server kiểm phiên + phiên bản luồng, đọc task theo RLS, kiểm giờ chụp + mẫu
//                           vị trí (hợp lệ, tuổi ≤ 30 giây lúc chụp) bằng đúng hàm của trình duyệt, cấp ID + cặp object key rồi gọi
//                           rpc_task_photo_reserve: RPC kiểm lại quyền nộp dưới khoá task, cấp hạn nháp 24 giờ và TỰ DỰNG dấu (vị trí
//                           5 chữ số + nhà thuốc được giao) vào task_photo_stamps trong cùng giao dịch.
//   2. createUploadUrl    — purpose 'task_live_photo' (app/actions/uploads.ts): mở phiên upload vào KHO CHUNG (bucket công khai) cho
//                           đúng key đó. Trình duyệt chỉ tải KHUNG HÌNH SẠCH (không dấu, không EXIF).
//   3. completeTaskPhoto  — server tự đọc metadata hai object (tồn tại, MIME, cỡ, chữ ký JPEG, phiên bản) rồi mới đánh dấu
//                           `completed`. Chỉ ảnh `completed` còn hạn mới nộp được (rpc_submit_task_result).
// Dấu chỉ được ghép lên ảnh trên server khi người có quyền xem / tải qua /api/tasks/photos/<id>.
// KHÔNG đối chiếu với vị trí nhà thuốc: không có mốc, khoảng cách, bán kính hay nhãn gần / xa.
// Client không truyền object key hay chuỗi dấu. Toạ độ thiết bị chỉ đi tới RPC (định dạng 5 chữ số rồi lưu ở bảng dấu riêng) —
// không ghi log, không vào task_uploaded_files / output_data.
// Các RPC ghi ảnh chỉ cấp cho service_role ⇒ gọi bằng supabaseAdmin SAU khi đã xác thực phiên; RPC nhận p_user_id và tự kiểm quyền.

type Fail = { error: string; code: string }
const fail = (error: string, code: string): Fail => ({ error, code })

type RpcJson = { success?: boolean; error?: string; code?: string; [k: string]: unknown } | null

async function sessionUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return { supabase, user }
}

/** Giờ máy chủ (UTC, ms) để trình duyệt đồng bộ đồng hồ chụp. Cần phiên đăng nhập. */
export async function getTaskPhotoClock(): Promise<{ serverNowMs: number } | Fail> {
  const { user } = await sessionUser()
  if (!user) return fail('Phiên đăng nhập đã hết — vui lòng đăng nhập lại', 'NO_SESSION')
  return { serverNowMs: Date.now() }
}

export interface ReserveTaskPhotoInput {
  /** Phiên bản luồng chụp của trình duyệt (LIVE_PHOTO_FLOW) — khác / thiếu ⇒ RELOAD, không cấp chỗ. */
  flow: string
  taskId: string
  /** Giờ chụp ước tính theo đồng hồ đã đồng bộ với server (UTC ms). */
  capturedAtMs: number
  /** Thời điểm của mẫu vị trí dùng cho ảnh này, cùng hệ giờ với capturedAtMs. */
  locationAtMs: number
  latitude: number
  longitude: number
  accuracyM: number
}

export interface ReservedTaskPhoto {
  fileId: string
  accuracyM: number
  /** Nhà thuốc task ĐƯỢC GIAO (dòng cuối của dấu) — lấy từ task, không phải từ vị trí máy. */
  storeCode: string | null
  storeName: string | null
  /** Hạn của ảnh nháp do DB cấp (UTC ms) — quá hạn phải chụp lại. */
  expiresAtMs: number | null
}

export async function reserveTaskPhoto(input: ReserveTaskPhotoInput): Promise<ReservedTaskPhoto | Fail> {
  const { supabase, user } = await sessionUser()
  if (!user) return fail('Phiên đăng nhập đã hết — vui lòng đăng nhập lại', 'NO_SESSION')
  if (!input || input.flow !== LIVE_PHOTO_FLOW) return fail(LIVE_FLOW_RELOAD_VI, 'RELOAD')
  if (!UUID_RE.test(String(input.taskId))) return fail('Task không hợp lệ', 'NO_TASK')
  if (!isLiveStorageReady()) return fail('Kho ảnh chưa được cấu hình — vui lòng báo quản trị', 'STORAGE_CONFIG')
  const taskId = String(input.taskId).toLowerCase()

  const now = Date.now()
  if (captureTimeProblem(input.capturedAtMs, now)) {
    return fail('Giờ chụp không còn hiệu lực — vui lòng chụp lại', 'BAD_TIME')
  }
  if (typeof input.locationAtMs !== 'number' || !Number.isFinite(input.locationAtMs)) {
    return fail(SAMPLE_PROBLEM_VI.MISSING, 'LOCATION')
  }
  // Mẫu vị trí của MÁY: đủ, đúng miền, có sai số, và không cũ quá 30 giây tại lúc bấm chụp (CAM-04). Không có ⇒ chặn dùng ảnh.
  const problem = sampleProblem({
    latitude: input.latitude, longitude: input.longitude, accuracyM: input.accuracyM, ageMs: input.capturedAtMs - input.locationAtMs,
  })
  if (problem) return fail(SAMPLE_PROBLEM_VI[problem], 'LOCATION')

  // Đọc task bằng PHIÊN người dùng (RLS): không thấy task ⇒ không lộ nó có tồn tại / có yêu cầu gì.
  const { data: task } = await supabase.from('tasks').select('*').eq('id', taskId).maybeSingle()
  if (!task || task.archived_at) return fail('Task không hợp lệ', 'NO_TASK')
  if (!isLivePhotoPolicy(task.photo_policy)) return fail('Task này không yêu cầu ảnh chụp trực tiếp', 'NOT_LIVE')

  const { data: store } = task.store_id
    ? await supabase.from('stores').select('code, name').eq('id', task.store_id).maybeSingle()
    : { data: null }

  const fileId = crypto.randomUUID()
  const keys = newLivePhotoKeys(taskId, fileId)
  const { data, error } = await supabaseAdmin.rpc('rpc_task_photo_reserve', {
    p_user_id:         user.id,
    p_task_id:         taskId,
    p_file_id:         fileId,
    p_path:            keys.path,
    p_thumbnail_path:  keys.thumbnailPath,
    p_captured_at:     new Date(input.capturedAtMs).toISOString(),
    p_location_at:     new Date(input.locationAtMs).toISOString(),
    // Mẫu đã kiểm ở trên (sampleProblem); RPC tự định dạng thành chuỗi dấu — server không nhận chuỗi dấu từ client.
    p_latitude:        input.latitude,
    p_longitude:       input.longitude,
    p_accuracy_m:      input.accuracyM,
    p_rule_version:    LIVE_GEO_RULE_VERSION,
  })
  if (error) {
    console.error('[task-photo reserve]', error.code ?? '', error.message)
    return fail('Không ghi nhận được ảnh — vui lòng thử lại', 'RPC')
  }
  const rpc = data as RpcJson
  if (!rpc?.success) return fail(rpc?.error ?? 'Không ghi nhận được ảnh — vui lòng thử lại', rpc?.code ?? 'RPC')
  const expires = typeof rpc.expires_at === 'string' ? Date.parse(rpc.expires_at) : NaN

  return {
    fileId,
    accuracyM: input.accuracyM,
    storeCode: (store?.code as string | null) ?? null,
    storeName: (store?.name as string | null) ?? null,
    expiresAtMs: Number.isFinite(expires) ? expires : null,
  }
}


/** Phần đầu JPEG của ĐÚNG phiên bản object: chữ ký, KHÔNG có đoạn metadata (EXIF / XMP / IPTC / COM — nơi có thể chứa GPS), cỡ khung. */
async function readJpegHead(key: string, generation: string): Promise<JpegHead> {
  const res = await fetchLiveObject(key, generation, `bytes=0-${JPEG_HEAD_BYTES - 1}`)
  if (!res) return { ok: false, why: 'magic' }
  return inspectJpegHead(new Uint8Array(await res.arrayBuffer()))
}

export interface CompleteTaskPhotoInput { flow: string; fileId: string; width: number; height: number }

/** Xác nhận ảnh đã nằm trong kho đúng như đã cấp chỗ. Gọi lại nhiều lần được (idempotent theo phiên bản object). */
export async function completeTaskPhoto(input: CompleteTaskPhotoInput): Promise<{ fileId: string } | Fail> {
  const { user } = await sessionUser()
  if (!user) return fail('Phiên đăng nhập đã hết — vui lòng đăng nhập lại', 'NO_SESSION')
  if (!input || input.flow !== LIVE_PHOTO_FLOW) return fail(LIVE_FLOW_RELOAD_VI, 'RELOAD')
  if (!UUID_RE.test(String(input.fileId))) return fail('Không tìm thấy ảnh', 'NO_FILE')
  const width = Math.trunc(Number(input.width)), height = Math.trunc(Number(input.height))
  if (!(width > 0 && height > 0 && width <= LIVE_PHOTO_MAX_EDGE && height <= LIVE_PHOTO_MAX_EDGE)) {
    return fail('Kích thước ảnh không hợp lệ', 'BAD_INPUT')
  }
  if (!isLiveStorageReady()) return fail('Kho ảnh chưa được cấu hình — vui lòng báo quản trị', 'STORAGE_CONFIG')

  // Object key lấy từ dòng do server ghi lúc cấp chỗ — không nhận đường dẫn từ client.
  const { data: row } = await supabaseAdmin
    .from('task_uploaded_files')
    .select('id, task_id, path, thumbnail_path, uploaded_by, photo_policy, bucket, rule_version, discarded_at, linked_at, expires_at, object_generation, thumb_generation')
    .eq('id', input.fileId).maybeSingle()
  if (!row || row.uploaded_by !== user.id || !isLivePhotoPolicy(row.photo_policy) || row.bucket !== LIVE_BUCKET_MARKER || !row.thumbnail_path) {
    return fail('Không tìm thấy ảnh', 'NO_FILE')
  }
  if (row.rule_version !== LIVE_GEO_RULE_VERSION) return fail(LIVE_FLOW_RELOAD_VI, 'RELOAD')
  if (row.discarded_at) return fail('Ảnh đã bị bỏ hoặc hết hạn — vui lòng chụp lại', 'GONE')
  // CAM-03: hạn nháp tính theo expires_at do DB cấp, không chờ cron đánh dấu.
  if (!row.linked_at && !(Date.parse(String(row.expires_at)) > Date.now())) {
    return fail('Ảnh đã quá hạn 24 giờ — vui lòng chụp lại', 'EXPIRED')
  }

  let orig, thumb
  try {
    ;[orig, thumb] = await Promise.all([getLiveObjectMeta(row.path), getLiveObjectMeta(row.thumbnail_path)])
  } catch (e) {
    console.error('[task-photo complete] meta', e instanceof Error ? e.message : 'lỗi')
    return fail('Chưa kiểm tra được ảnh trên kho — vui lòng thử lại', 'STORAGE')
  }
  if (!orig || !thumb) return fail('Ảnh chưa tải lên xong — vui lòng thử lại', 'NOT_UPLOADED')

  let bad: string | null = null
  if (orig.contentType !== LIVE_PHOTO_MIME || thumb.contentType !== LIVE_PHOTO_MIME) bad = 'định dạng'
  else if (!(orig.size > 0 && orig.size <= LIVE_PHOTO_MAX_BYTES) || !(thumb.size > 0 && thumb.size <= LIVE_THUMB_MAX_BYTES)) bad = 'dung lượng'
  else {
    try {
      const [a, b] = await Promise.all([readJpegHead(row.path, orig.generation), readJpegHead(row.thumbnail_path, thumb.generation)])
      if (!a.ok || !b.ok) bad = (!a.ok && a.why === 'metadata') || (!b.ok && b.why === 'metadata') ? 'có metadata' : 'nội dung'
      // Ảnh lớn đúng cỡ khung đã khai; cả hai không vượt cạnh tối đa; thumbnail cùng hướng với ảnh lớn.
      else if (a.width !== width || a.height !== height) bad = 'kích thước'
      else if (Math.max(a.width, a.height) > LIVE_PHOTO_MAX_EDGE || Math.max(b.width, b.height) > LIVE_PHOTO_MAX_EDGE) bad = 'kích thước'
      else if ((a.width >= a.height) !== (b.width >= b.height)) bad = 'kích thước'
    } catch (e) {
      console.error('[task-photo complete] magic', e instanceof Error ? e.message : 'lỗi')
      return fail('Chưa kiểm tra được ảnh trên kho — vui lòng thử lại', 'STORAGE')
    }
  }
  if (bad) {
    // Tệp không phải ảnh JPEG hợp lệ: bỏ dòng (không nộp được) rồi xoá object; xoá hỏng thì cron dọn sau. CHỈ xoá object khi
    // RPC xác nhận đã bỏ được dòng — dòng đã thuộc một kết quả (LINKED) hoặc RPC lỗi thì không đụng tới object.
    // CAM135-DEL: xoá có điều kiện — đúng cặp key của dòng (task ID + file ID). Phiên bản: bản ĐÃ GHIM của dòng nếu có (không bao giờ
    // thay bằng phiên bản mới); dòng chưa complete ⇒ phiên bản VỪA kiểm (orig / thumb.generation, đọc theo đúng key do server cấp).
    // Phiên bản đã đổi ⇒ 412, giữ nguyên; lỗi ⇒ cron dọn sau (dòng đã bỏ, đọc lại phiên bản theo đúng cặp).
    const { data: dropped, error: dropErr } = await supabaseAdmin.rpc('rpc_task_photo_discard', { p_user_id: user.id, p_file_id: input.fileId })
    if (!dropErr && (dropped as RpcJson)?.success) {
      await purgeLivePair({
        taskId: row.task_id, fileId: row.id, path: row.path, thumbnailPath: row.thumbnail_path,
        ...(row.object_generation || row.thumb_generation
          ? { generation: row.object_generation, thumbGeneration: row.thumb_generation }
          : { generation: orig.generation, thumbGeneration: thumb.generation }),
      }).catch(() => null)
    }
    return fail(`Ảnh tải lên không hợp lệ (${bad}) — vui lòng chụp lại`, 'BAD_OBJECT')
  }

  const { data, error } = await supabaseAdmin.rpc('rpc_task_photo_complete', {
    p_user_id:          user.id,
    p_file_id:          input.fileId,
    p_size_bytes:       orig.size,
    p_thumb_size_bytes: thumb.size,
    p_generation:       orig.generation,
    p_thumb_generation: thumb.generation,
    p_width:            width,
    p_height:           height,
  })
  if (error) {
    console.error('[task-photo complete]', error.code ?? '', error.message)
    return fail('Không xác nhận được ảnh — vui lòng thử lại', 'RPC')
  }
  const rpc = data as RpcJson
  if (!rpc?.success) return fail(rpc?.error ?? 'Không xác nhận được ảnh — vui lòng thử lại', rpc?.code ?? 'RPC')
  return { fileId: input.fileId }
}

/**
 * Người nộp xoá ảnh khỏi hàng đợi (hoặc huỷ khi đang tải). Chỉ đánh dấu bỏ; object được cron cleanup-uploads xoá sau khoảng chờ
 * an toàn (không xoá ngay để không tranh chấp với một lượt nộp đang chạy).
 */
export async function discardTaskPhoto(fileId: string): Promise<{ success: true } | Fail> {
  const { user } = await sessionUser()
  if (!user) return fail('Phiên đăng nhập đã hết — vui lòng đăng nhập lại', 'NO_SESSION')
  if (!UUID_RE.test(String(fileId))) return fail('Không tìm thấy ảnh', 'NO_FILE')
  const { data, error } = await supabaseAdmin.rpc('rpc_task_photo_discard', { p_user_id: user.id, p_file_id: fileId })
  if (error) {
    console.error('[task-photo discard]', error.code ?? '', error.message)
    return fail('Không bỏ được ảnh — vui lòng thử lại', 'RPC')
  }
  const rpc = data as RpcJson
  if (!rpc?.success) return fail(rpc?.error ?? 'Không bỏ được ảnh', rpc?.code ?? 'RPC')
  return { success: true }
}
