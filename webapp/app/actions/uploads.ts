'use server'

import { headers } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { createResumableUploadSession, publicUrlForKey, isGcsEnabled } from '@/lib/storage/gcs'
import { safeStorageName } from '@/lib/storage'
import { isSuperAdminEmail } from '@/lib/authz'
import { FS_PHOTO_BOXES } from '@/lib/fs/constants'
import { canCreateTask } from '@/lib/tasks/smScope'
import { isCareEnabled } from '@/lib/care/flags'
import { carePeriodOf } from '@/lib/care/time'
import { CARE_PROOF_MAX_BYTES, CARE_PROOF_PUBLIC_BASE, careProofKey, careStaffTaskBlock, isCareProofMime } from '@/lib/care/my'
import { getCareStaffAccess } from '@/lib/care/server/my'
import { isCareQaActive } from '@/lib/care/server/qaUi'
import { LIVE_BUCKET_MARKER, createLiveUploadSession, isLiveStorageReady } from '@/lib/storage/gcsLive'
import { LIVE_FLOW_RELOAD_VI, LIVE_GEO_RULE_VERSION, LIVE_PHOTO_FLOW, isLivePhotoPolicy } from '@/lib/tasks/photoPolicy'
import { LIVE_PHOTO_MAX_BYTES, LIVE_PHOTO_MIME, LIVE_THUMB_MAX_BYTES, UUID_RE, livePhotoUrl } from '@/lib/tasks/server/livePhoto'

// Authorized upload-URL minting for direct-to-GCS uploads. THIS IS THE SECURITY
// BOUNDARY that replaces Supabase Storage RLS for GCS uploads — it must mirror
// the CURRENT storage.objects task_uploads_insert policy (migration 039):
//   tasks/<taskId>/...        → the task's direct assignee, OR ANY staff/
//                               store_manager of a store-level task. Not archived.
//   task-inputs/<uploadId>/...→ admin only.
//   prescriptions/<storeId>/..→ staff/store_manager of that store.
//   task-photos/<taskId>/<fileId>/… (purpose 'task_live_photo', TASK-CAMERA-1, mig 135) → kho chung, ảnh SẠCH: chỉ người đã
//                               được reserveTaskPhoto cấp chỗ, đúng phiên bản luồng; key lấy từ DB, không nhận từ client. Đường
//                               trả về cho app là route có kiểm quyền (dấu ghép trên server), không phải URL công khai.
//                               Mọi purpose khác KHÔNG bao giờ cấp key dưới task-photos/ (gcs.ts chặn thêm một lớp).
// Returns a resumable session URL the browser PUTs the file to, plus the final
// public URL to persist (same DB shape as the Supabase public URL).

const MAX_IMAGE = 5  * 1024 * 1024
const MAX_AUDIO = 15 * 1024 * 1024
const MAX_VIDEO = 50 * 1024 * 1024  // matches the Supabase bucket cap (no video regression)
const MAX_DOC   = 10 * 1024 * 1024

type UploadPurpose = 'task_result' | 'task_input' | 'prescription' | 'prescription_care' | 'announcement_asset' | 'fs_product' | 'care_proof' | 'task_live_photo'

export interface CreateUploadUrlInput {
  purpose:      UploadPurpose
  filename:     string
  contentType:  string
  size:         number
  taskId?:      string  // task_result · care_proof (care_tasks.id)
  outputType?:  string  // task_result: image | video | file
  uploadId?:    string  // task_input — the per-form upload id (e.g. 'import/<tmpId>' for Excel)
  storeId?:     string  // prescription
  submissionId?: string // prescription
  announcementId?: string // announcement_asset — real id (edit) or a client temp id (create)
  itemId?:      string  // fs_product — the fs_session_items id
  boxKey?:      number  // fs_product — 1..5
  fileId?:      string  // task_live_photo — ID do reserveTaskPhoto cấp
  variant?:     'orig' | 'thumb' // task_live_photo — ảnh lớn hoặc thumbnail của cùng ID
  liveFlow?:    string  // task_live_photo — phiên bản luồng chụp của trình duyệt (LIVE_PHOTO_FLOW); khác / thiếu ⇒ từ chối
}

type Result = { error: string } | { sessionUrl: string; publicUrl: string; key: string }

export async function createUploadUrl(input: CreateUploadUrlInput): Promise<Result> {
  // TASK-CAMERA-1: ảnh chụp trực tiếp chỉ đi GCS (kho chung, tiền tố task-photos/) — không có đường Supabase.
  if (input.purpose === 'task_live_photo') return createLivePhotoUploadUrl(input)

  // When GCS is off, the client keeps its existing Supabase upload path.
  if (!isGcsEnabled()) return { error: 'GCS_DISABLED' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Chưa đăng nhập' }

  // Size/type guard (mirrors the client limits; server is the real gate).
  const ct = input.contentType || ''
  const size = Number(input.size) || 0
  const limit = ct.startsWith('image/') ? MAX_IMAGE
    : ct.startsWith('audio/') ? MAX_AUDIO
    : ct.startsWith('video/') ? MAX_VIDEO
    : MAX_DOC
  if (size <= 0) return { error: 'File rỗng' }
  if (size > limit) return { error: 'File vượt giới hạn dung lượng' }

  const safe  = safeStorageName(input.filename || 'file')
  const uniq  = `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`
  let key: string

  if (input.purpose === 'task_result') {
    if (!input.taskId) return { error: 'Thiếu taskId' }
    const outputType = ['image', 'video', 'file'].includes(input.outputType ?? '') ? input.outputType! : 'file'
    // select('*'): cột photo_policy chỉ có sau migration 134 — bản app này phải chạy được cả trước 134 (deploy cờ tắt trước).
    const { data: task } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', input.taskId).maybeSingle()
    if (!task || task.archived_at) return { error: 'Task không hợp lệ' }
    // Server quyết định nơi lưu từ task: task yêu cầu ảnh trực tiếp không nhận ảnh qua đường công khai này.
    // Task ảnh trực tiếp: không nhận ảnh có sẵn ở BẤT KỲ ô nào (kể cả gửi ảnh qua ô "File") — ảnh chỉ đi đường chụp trong app.
    if (isLivePhotoPolicy(task.photo_policy) && (outputType === 'image' || ct.startsWith('image/'))) {
      return { error: 'Task này chỉ nhận ảnh chụp trực tiếp trong ứng dụng' }
    }
    const { data: me } = await supabase.from('users').select('role, store_id').eq('id', user.id).single()
    const isAssignee = task.assigned_to === user.id
    // Store-level task (assignment_mode='store', unassigned): ANY staff OR
    // store_manager of the task's store may submit/upload — migration 039 widened
    // this from store_manager-only. Mirror it exactly.
    const isStoreLevelSubmitter =
      task.assigned_to === null &&
      task.assignment_mode === 'store' &&
      !!task.store_id &&
      task.store_id === me?.store_id &&
      (me?.role === 'staff' || me?.role === 'store_manager')
    if (!isAssignee && !isStoreLevelSubmitter) return { error: 'Không có quyền upload cho task này' }
    key = `tasks/${input.taskId}/${outputType}/${uniq}_${safe}`

  } else if (input.purpose === 'task_input') {
    // Mig 108: SM cũng tạo được task phát sinh nên phải đính kèm được tệp
    // hướng dẫn. Không nới thêm gì khác — vẫn cùng validate tên/MIME/kích
    // thước/đường dẫn, và tệp chỉ có ý nghĩa khi được gắn vào một broadcast đã
    // qua validate phạm vi ở createBroadcastTask.
    const { data: me } = await supabase.from('users').select('role').eq('id', user.id).single()
    if (!canCreateTask(me?.role)) return { error: 'Bạn không có quyền tải tệp hướng dẫn' }
    // 'import/<tmpId>' là vùng file Excel của luồng chia task hàng loạt — luồng
    // đó vẫn admin-only. UI đã ẩn với SM, nhưng UI ẩn KHÔNG phải ràng buộc:
    // chặn ở đây, và storage policy (108) chặn thêm một lớp ở tầng DB.
    if (me?.role !== 'admin' && input.uploadId?.startsWith('import/')) {
      return { error: 'Chỉ admin được tải tệp import' }
    }
    // uploadId is a per-form uuid OR 'import/<tmpId>' (Excel) — reject anything
    // else (no traversal, no empty, no stray slashes).
    if (!input.uploadId || !/^(import\/)?[A-Za-z0-9_-]{1,100}$/.test(input.uploadId)) {
      return { error: 'uploadId không hợp lệ' }
    }
    key = `task-inputs/${input.uploadId}/${uniq}_${safe}`

  } else if (input.purpose === 'prescription') {
    if (!input.storeId) return { error: 'Thiếu store' }
    if (!input.submissionId || !/^[A-Za-z0-9_-]{1,100}$/.test(input.submissionId)) {
      return { error: 'submissionId không hợp lệ' }
    }
    // Only staff submit prescriptions (submitPrescription gates role='staff'), so
    // narrow the upload to staff too — avoids store_manager minting orphan objects.
    const { data: me } = await supabase.from('users').select('role, store_id').eq('id', user.id).single()
    const ok = me?.role === 'staff' && me?.store_id === input.storeId
    if (!ok) return { error: 'Không có quyền upload cho cửa hàng này' }
    key = `prescriptions/${input.storeId}/${input.submissionId}/${uniq}_${safe}`

  } else if (input.purpose === 'prescription_care') {
    // Chronic-care evidence photos. Match submitPrescriptionCare's rule (locked
    // 2026-07-04): a STAFF may upload only for a prescription they submitted; a
    // STORE MANAGER for any in their store. Verified against the submission row.
    if (!input.submissionId || !/^[A-Za-z0-9_-]{1,100}$/.test(input.submissionId)) {
      return { error: 'submissionId không hợp lệ' }
    }
    if (!ct.startsWith('image/')) return { error: 'Chỉ chấp nhận ảnh' }
    const { data: me } = await supabase.from('users').select('role, store_id').eq('id', user.id).single()
    // Read the submission via the service client so the check doesn't depend on
    // the caller's own read-RLS (which would already hide non-owned rows).
    const { data: sub } = await supabaseAdmin
      .from('prescription_submissions')
      .select('store_id, submitted_by')
      .eq('id', input.submissionId)
      .maybeSingle()
    if (!sub) return { error: 'Không tìm thấy toa thuốc' }
    const ok =
      (me?.role === 'store_manager' && me?.store_id === sub.store_id) ||
      (me?.role === 'staff' && sub.submitted_by === user.id)
    if (!ok) return { error: 'Không có quyền chăm sóc toa thuốc này' }
    key = `prescription-care/${input.submissionId}/${uniq}_${safe}`

  } else if (input.purpose === 'announcement_asset') {
    // Cover/carousel images for an announcement — admin only (mirrors ann_insert).
    // announcementId is the real id (edit) or a client temp uuid (create); the GCS
    // key is arbitrary, the DB row links the real announcement id.
    const { data: me } = await supabase.from('users').select('role').eq('id', user.id).single()
    if (me?.role !== 'admin') return { error: 'Chỉ admin được tải ảnh thông báo' }
    if (!input.announcementId || !/^[A-Za-z0-9_-]{1,100}$/.test(input.announcementId)) {
      return { error: 'announcementId không hợp lệ' }
    }
    if (!ct.startsWith('image/')) return { error: 'Chỉ chấp nhận ảnh' }
    // Editing an EXISTING announcement → only its creator or a super admin may
    // upload (mirrors ann_update). A create-time temp UUID isn't in the table yet
    // → any admin may upload. (UUID-shaped check avoids an invalid-uuid query.)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.announcementId)
    if (isUuid) {
      const { data: existing } = await supabase.from('announcements').select('created_by').eq('id', input.announcementId).maybeSingle()
      if (existing && existing.created_by !== user.id && !isSuperAdminEmail(user.email)) {
        return { error: 'Không có quyền sửa thông báo này' }
      }
    }
    key = `announcement_assets/${input.announcementId}/${uniq}_${safe}`

  } else if (input.purpose === 'fs_product') {
    // FS product photo. GCS-only (no Supabase fallback). Only the CLAIMER of an
    // ACTIVE session (a staff/store_manager of its FS store) may upload, for a
    // pending/redo item of that session. Box 1..5. The object is renamed to the
    // standardised <product_id>_<box-slug>_<uniq>.<ext> (no raw client filename).
    if (!ct.startsWith('image/')) return { error: 'Chỉ chấp nhận ảnh' }
    if (ct === 'image/svg+xml') return { error: 'Không hỗ trợ ảnh SVG' }
    if (!input.itemId || !/^[0-9a-f-]{36}$/i.test(input.itemId)) return { error: 'itemId không hợp lệ' }
    const box = FS_PHOTO_BOXES.find((b) => b.key === input.boxKey)
    if (!box) return { error: 'Box ảnh không hợp lệ' }
    const { data: item } = await supabaseAdmin
      .from('fs_session_items')
      .select('id, product_id, session_id, status, fs_sessions!inner(store_id, status, claimed_by)')
      .eq('id', input.itemId).is('removed_at', null).maybeSingle()
    const sess = item ? (Array.isArray(item.fs_sessions) ? item.fs_sessions[0] : item.fs_sessions) as { store_id: string; status: string; claimed_by: string | null } : null
    if (!item || !sess) return { error: 'Sản phẩm không tồn tại' }
    if (sess.status !== 'active') return { error: 'Phiên không ở trạng thái đang xử lý' }
    if (sess.claimed_by !== user.id) return { error: 'Bạn chưa nhận phiên này' }
    // pending/redo = processing; done = self-correction (r4). Any is uploadable by
    // the claimer while the session is active.
    if (!['pending', 'redo', 'done'].includes(item.status as string)) return { error: 'Trạng thái sản phẩm không hợp lệ' }
    const { data: me } = await supabase.from('users').select('role, store_id').eq('id', user.id).single()
    // FS module is staff-only (F5) — the claimer is a 'staff' of the FS store.
    const ok = me?.role === 'staff' && me?.store_id === sess.store_id
    if (!ok) return { error: 'Không có quyền upload cho phiên này' }
    const EXT: Record<string, string> = {
      'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png',
      'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
    }
    const ext = EXT[ct] ?? 'jpg'
    key = `fs-products/${item.session_id}/${input.itemId}/${item.product_id}_${box.slug}_${uniq}.${ext}`

  } else if (input.purpose === 'care_proof') {
    // CRM-CSKH B4 — ảnh minh chứng lượt chăm sóc (TÙY CHỌN). Chỉ khi CARE_ENABLED, chỉ
    // dược sĩ OS đang là assignee của task OPEN kỳ hiện tại (đọc task bằng SESSION — RLS
    // 114). Key OPAQUE theo task, không có tên file gốc; RPC care_record_interaction kiểm
    // lại đúng base + prefix task (không tin URL client gõ). Không dùng purpose task_result.
    if (!isCareEnabled()) return { error: 'Chức năng chưa được bật' }
    // B6-qa-ui: QA local trỏ DB prod không tạo object GCS (lượt QA ghi proof []).
    if (isCareQaActive()) return { error: 'Chế độ QA không nhận ảnh minh chứng' }
    if (!isCareProofMime(ct)) return { error: 'Chỉ chấp nhận ảnh JPG/PNG/WebP/HEIC' }
    if (size > CARE_PROOF_MAX_BYTES) return { error: 'Ảnh vượt giới hạn dung lượng' }
    if (!input.taskId || !/^[0-9a-f-]{36}$/i.test(input.taskId)) return { error: 'taskId không hợp lệ' }
    if ((process.env.GCS_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '') !== CARE_PROOF_PUBLIC_BASE) {
      return { error: 'Cấu hình kho ảnh khác với CRM — báo quản trị' }
    }
    const access = await getCareStaffAccess()
    if (access.kind !== 'ok' || access.userId !== user.id) return { error: 'Chỉ dược sĩ được giao mới tải ảnh' }
    const { data: ct0 } = await supabase.from('care_tasks')
      .select('id, assignee_id, store_id, status, period_month').eq('id', input.taskId).maybeSingle()
    // Q-82: assignee + còn ở ĐÚNG store của task (store OS đang hoạt động) — cùng điều kiện RPC 114.
    const block = careStaffTaskBlock(ct0, access, carePeriodOf(new Date()))
    if (block === 'TASK_NOT_FOUND' || block === 'NOT_ASSIGNEE') return { error: 'Khách này không được giao cho bạn' }
    if (block) return { error: 'Khách đã hoàn thành hoặc đã qua kỳ' }
    const k = careProofKey(input.taskId, ct, Date.now(), crypto.randomUUID().replace(/-/g, '').slice(0, 8))
    if (!k) return { error: 'Không tạo được tên ảnh' }
    key = k

  } else {
    return { error: 'purpose không hợp lệ' }
  }

  // Origin the browser will send on its cross-origin PUT (must match bucket CORS).
  const origin = (await headers()).get('origin') || process.env.NEXT_PUBLIC_APP_URL || 'https://duocsi.circa.vn'

  try {
    const sessionUrl = await createResumableUploadSession(key, ct, origin, size)
    return { sessionUrl, publicUrl: publicUrlForKey(key), key }
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Không tạo được phiên upload' }
  }
}

// TASK-CAMERA-1 (Q-242, PM 18/12 — mig 135) — phiên upload vào kho chung cho một ảnh đã được reserveTaskPhoto cấp chỗ. Kiểm phiên
// bản luồng TRƯỚC khi cấp URL PUT (trình duyệt bản cũ — in dấu vào ảnh — không ghi được object nào). Server lấy object key từ dòng
// task_uploaded_files (client chỉ gửi ID + loại ảnh), ràng cỡ + MIME vào phiên, GCS từ chối ghi đè (ifGenerationMatch=0).
// `publicUrl` trả về là đường đọc CÓ KIỂM QUYỀN của app (/api/tasks/photos/<id>); không trả object key.
async function createLivePhotoUploadUrl(input: CreateUploadUrlInput): Promise<Result> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Chưa đăng nhập' }
  if (input.liveFlow !== LIVE_PHOTO_FLOW) return { error: LIVE_FLOW_RELOAD_VI }
  if (!input.fileId || !UUID_RE.test(input.fileId)) return { error: 'Ảnh không hợp lệ' }
  const variant = input.variant === 'thumb' ? 'thumb' : input.variant === 'orig' ? 'orig' : null
  if (!variant) return { error: 'Ảnh không hợp lệ' }
  if (input.contentType !== LIVE_PHOTO_MIME) return { error: 'Chỉ nhận ảnh JPEG chụp trong ứng dụng' }
  const size = Number(input.size) || 0
  if (size <= 0) return { error: 'File rỗng' }
  if (size > (variant === 'orig' ? LIVE_PHOTO_MAX_BYTES : LIVE_THUMB_MAX_BYTES)) return { error: 'File vượt giới hạn dung lượng' }
  if (!isLiveStorageReady()) return { error: 'Kho ảnh chưa được cấu hình — vui lòng báo quản trị' }

  const { data: row } = await supabaseAdmin
    .from('task_uploaded_files')
    .select('id, path, thumbnail_path, uploaded_by, photo_policy, bucket, rule_version, capture_status, discarded_at, linked_at, expires_at')
    .eq('id', input.fileId).maybeSingle()
  if (!row || row.uploaded_by !== user.id || !isLivePhotoPolicy(row.photo_policy) || row.bucket !== LIVE_BUCKET_MARKER) {
    return { error: 'Không tìm thấy ảnh' }
  }
  if (row.rule_version !== LIVE_GEO_RULE_VERSION) return { error: LIVE_FLOW_RELOAD_VI }
  if (row.discarded_at || row.linked_at || row.capture_status !== 'reserved') return { error: 'Ảnh không còn nhận tải lên — vui lòng chụp lại' }
  // CAM-03: quá hạn nháp ⇒ không mở phiên upload mới, kể cả khi cron chưa kịp đánh dấu.
  if (!(Date.parse(String(row.expires_at)) > Date.now())) return { error: 'Ảnh đã quá hạn 24 giờ — vui lòng chụp lại' }
  const key = variant === 'orig' ? row.path : row.thumbnail_path
  if (!key) return { error: 'Không tìm thấy ảnh' }

  const origin = (await headers()).get('origin') || process.env.NEXT_PUBLIC_APP_URL || 'https://duocsi.circa.vn'
  try {
    const sessionUrl = await createLiveUploadSession(key, LIVE_PHOTO_MIME, origin, size)
    return { sessionUrl, publicUrl: livePhotoUrl(input.fileId, variant), key: '' }
  } catch (e) {
    console.error('[task-photo upload-url]', e instanceof Error ? e.message : 'lỗi')
    return { error: 'Không tạo được phiên tải ảnh — vui lòng thử lại' }
  }
}
