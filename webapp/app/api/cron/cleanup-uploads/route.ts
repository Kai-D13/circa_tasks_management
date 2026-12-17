import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { deletePrivateObject, isPrivateStorageReady } from '@/lib/storage/gcsPrivate'
import { PUBLIC_SCAN_CUTOFF_HOURS, scanPublicOrphanUploads } from '@/lib/tasks/server/publicUploadScan'

// TASK-CAMERA-1 (mig 134) — ảnh chụp trực tiếp ở kho riêng tư dọn theo HAI PHA để không tranh chấp với lượt nộp:
//   pha 1 (trong rpc_task_photo_cleanup_claim): ảnh chưa nộp quá hạn nháp (expires_at do DB cấp lúc cấp chỗ, 24 giờ) ⇒ đánh dấu
//          discarded_at (từ lúc này không nộp được nữa; lượt nộp đang giữ khoá dòng thì bỏ qua — SKIP LOCKED);
//   pha 2: chỉ ảnh đã đánh dấu quá khoảng chờ mới được trả ra để xoá object rồi ghi deleted_at.
// Phần ảnh task thường (kho công khai) KHÔNG đụng các dòng này và chỉ chạy chế độ thống kê — xem TASK-UPLOAD-CLEANUP-1 ở GET bên dưới.
// Hàng đợi task_photo_purge_queue (mig 134): object key của dòng ảnh riêng tư đã bị xoá khỏi DB (xoá task ⇒ CASCADE) và lượt
// quét cuối của ảnh chưa nộp đã dọn — phiên upload nối tiếp của GCS sống ~7 ngày nên một lượt tải muộn có thể tạo lại object sau
// khi đã xoá; sau LIVE_RESWEEP_DAYS xoá lại lần cuối rồi mới bỏ dòng hàng đợi.
// Lỗi DB / kho của phần này được trả trong `live_photos.errors` + `errors` và làm phản hồi `ok: false` + HTTP 500 (Coolify thấy task đỏ) —
// không còn chỉ `ok: true`. "DB chưa có migration 134" (no_rpc / no_table) KHÔNG phải lỗi.
// TODO(Q-242): 24 giờ (trong DB) / 10 phút / 8 ngày chờ xác nhận thời hạn giữ ảnh trước pilot.
const LIVE_GRACE_MINUTES = 10
const LIVE_BATCH = 200
const LIVE_RESWEEP_DAYS = 8
const PURGE_BATCH = 200
const PRIVATE_KEY_PREFIX = 'task-photos/'

type PurgeResult = { purged: number; failed: number; skipped?: string; errors: string[] }
type LiveResult = { deleted: number; failed: number; skipped?: string; errors: string[] }

/** Xoá mọi key của một dòng; true khi tất cả đã mất (404 cũng tính). Key ngoài vùng ảnh trực tiếp ⇒ không xoá, coi như lỗi. */
async function deletePrivateKeys(keys: (string | null)[]): Promise<boolean> {
  const list = keys.filter((k): k is string => !!k)
  if (list.some((k) => !k.startsWith(PRIVATE_KEY_PREFIX) || k.includes('..'))) return false
  try {
    const results = await Promise.all(list.map((k) => deletePrivateObject(k)))
    return results.every(Boolean)
  } catch (e) {
    // Chỉ ghi loại lỗi: message của lỗi mạng / kho có thể chứa URL hoặc object key.
    console.error('[cleanup-uploads] private delete:', e instanceof Error ? e.name : 'unknown')
    return false
  }
}

async function drainPurgeQueue(): Promise<PurgeResult> {
  const { data, error } = await supabaseAdmin
    .from('task_photo_purge_queue')
    .select('id, path, thumbnail_path, final')
    .lte('not_before', new Date().toISOString())
    .order('not_before')
    .limit(PURGE_BATCH)
  // PGRST205 / 42P01 = DB chưa có bảng (app chạy trước migration 134) ⇒ không có gì để dọn.
  if (error) {
    if (error.code === 'PGRST205' || error.code === '42P01') return { purged: 0, failed: 0, skipped: 'no_table', errors: [] }
    console.error('[cleanup-uploads] purge queue query:', error.code ?? 'unknown')
    return { purged: 0, failed: 0, skipped: 'query_error', errors: ['purge_queue_query_failed'] }
  }
  const rows = (data ?? []) as { id: string; path: string; thumbnail_path: string | null; final: boolean }[]
  if (rows.length === 0) return { purged: 0, failed: 0, errors: [] }
  if (!isPrivateStorageReady()) return { purged: 0, failed: rows.length, skipped: 'storage_config', errors: ['private_storage_not_configured'] }
  const errors: string[] = []

  const finals: string[] = []
  const firsts: string[] = []
  for (const r of rows) {
    if (await deletePrivateKeys([r.path, r.thumbnail_path])) (r.final ? finals : firsts).push(r.id)
  }
  let dbFailed = 0
  if (finals.length > 0) {
    const { error: delErr } = await supabaseAdmin.from('task_photo_purge_queue').delete().in('id', finals)
    if (delErr) { dbFailed += finals.length; errors.push('purge_queue_delete_failed'); console.error('[cleanup-uploads] purge queue delete:', delErr.code ?? 'unknown') }
  }
  if (firsts.length > 0) {
    const { error: updErr } = await supabaseAdmin
      .from('task_photo_purge_queue')
      .update({ final: true, not_before: new Date(Date.now() + LIVE_RESWEEP_DAYS * 86_400_000).toISOString() })
      .in('id', firsts)
    if (updErr) { dbFailed += firsts.length; errors.push('purge_queue_reschedule_failed'); console.error('[cleanup-uploads] purge queue reschedule:', updErr.code ?? 'unknown') }
  }
  const storageFailed = rows.length - finals.length - firsts.length
  if (storageFailed > 0) errors.push(`storage_delete_failed:${storageFailed}`)
  const purged = finals.length + firsts.length - dbFailed
  return { purged, failed: rows.length - purged, errors }
}

async function cleanupLivePhotos(): Promise<LiveResult> {
  const { data, error } = await supabaseAdmin.rpc('rpc_task_photo_cleanup_claim', {
    p_grace_minutes: LIVE_GRACE_MINUTES, p_limit: LIVE_BATCH,
  })
  if (error) {
    // PGRST202 = DB chưa có hàm (app chạy trước migration 134) ⇒ không có gì để dọn, không phải lỗi.
    if (error.code === 'PGRST202') return { deleted: 0, failed: 0, skipped: 'no_rpc', errors: [] }
    console.error('[cleanup-uploads] claim:', error.code ?? 'unknown')
    return { deleted: 0, failed: 0, skipped: 'rpc_error', errors: ['claim_rpc_failed'] }
  }
  const rows = ((data ?? []) as { id: string; path: string | null; thumbnail_path: string | null }[]).filter((f) => !!f.path)
  if (rows.length === 0) return { deleted: 0, failed: 0, errors: [] }
  if (!isPrivateStorageReady()) return { deleted: 0, failed: rows.length, skipped: 'storage_config', errors: ['private_storage_not_configured'] }

  const doneRows: typeof rows = []
  for (const f of rows) {
    if (await deletePrivateKeys([f.path, f.thumbnail_path])) doneRows.push(f)
  }
  const errors: string[] = []
  if (doneRows.length < rows.length) errors.push(`storage_delete_failed:${rows.length - doneRows.length}`)
  if (doneRows.length > 0) {
    // Ghi lượt quét cuối TRƯỚC khi đánh dấu deleted_at: ghi hàng đợi hỏng ⇒ không đánh dấu, lượt cron sau làm lại từ đầu
    // (xoá object lặp lại được). Làm ngược lại sẽ có dòng đã đánh dấu mà không còn lượt quét cuối.
    const { error: qErr } = await supabaseAdmin.from('task_photo_purge_queue').insert(doneRows.map((f) => ({
      path: f.path, thumbnail_path: f.thumbnail_path, final: true,
      not_before: new Date(Date.now() + LIVE_RESWEEP_DAYS * 86_400_000).toISOString(),
    })))
    if (qErr) {
      console.error('[cleanup-uploads] queue final sweep:', qErr.code ?? 'unknown')
      return { deleted: 0, failed: rows.length, skipped: 'queue_error', errors: [...errors, 'purge_queue_insert_failed'] }
    }
    const { error: dbErr } = await supabaseAdmin
      .from('task_uploaded_files')
      .update({ deleted_at: new Date().toISOString() })
      .in('id', doneRows.map((f) => f.id))
      .is('linked_at', null)
    if (dbErr) {
      // Object đã xoá nhưng chưa ghi được deleted_at ⇒ lượt sau nhận lại các dòng này (xoá object lặp lại được) — báo lỗi, không tính là đã dọn.
      console.error('[cleanup-uploads] mark private deleted:', dbErr.code ?? 'unknown')
      return { deleted: 0, failed: rows.length, skipped: 'mark_deleted_error', errors: [...errors, 'mark_deleted_failed'] }
    }
  }
  return { deleted: doneRows.length, failed: rows.length - doneRows.length, errors }
}

// GET /api/cron/cleanup-uploads
// Called by Coolify Scheduled Tasks:
//   wget -qO- -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/cleanup-uploads
//
// Hai phần độc lập, phần này lỗi không chặn phần kia; lỗi của cả hai gom vào `errors` ⇒ `ok: false` + HTTP 500.
//   1. Ảnh task THƯỜNG ở kho công khai — TASK-UPLOAD-CLEANUP-1 (phương án A, PM 17/12/2026): CHẾ ĐỘ THỐNG KÊ. Không xoá
//      object, không ghi deleted_at; chỉ xét, đếm theo lý do và ghi nhật ký để đối soát (`mode` / `deleted` / `public` trong
//      phản hồi nói về phần này). Lý do và điều kiện bật lại việc xoá: lib/tasks/server/publicUploadScan.ts.
//   2. Ảnh chụp trực tiếp ở kho riêng tư (TASK-CAMERA-1) — dọn thật theo hai pha, kết quả ở `live_photos`.
export async function GET(request: NextRequest) {
  const secret = request.headers.get('authorization')?.replace('Bearer ', '')
  if (!secret || secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const errors: string[] = []
  const scan = await scanPublicOrphanUploads()
  const summary = scan.ok ? { scanned: scan.scanned, eligible: scan.eligible, skipped: scan.skipped, truncated: scan.truncated } : null
  if (!scan.ok) errors.push(scan.error)
  else if (scan.scanned > 0 || scan.truncated) {
    // Chạm trần (truncated) thì vẫn ghi để biết báo cáo chưa đầy đủ, kể cả khi trang đã quét toàn ảnh riêng tư.
    // Nhật ký chỉ mang số đếm, mã lý do và ID dòng (không có đường dẫn tệp, URL hay thông tin cá nhân).
    const { error: logErr } = await supabaseAdmin.from('task_logs').insert({
      task_id:  null,
      action:   'cleanup_orphan_uploads',
      user_id:  null,
      metadata: { mode: 'stats', deleted: 0, ...summary, held: scan.held, cutoff_hours: PUBLIC_SCAN_CUTOFF_HOURS, ran_at: new Date().toISOString() },
    })
    if (logErr) {
      console.error('[cleanup-uploads] log insert:', logErr.code ?? 'unknown')
      errors.push('log_insert_failed')
    }
  }

  const livePhotos = await cleanupLivePhotos()
  const purge = await drainPurgeQueue()
  const live = { ...livePhotos, purge }
  const liveErrors = [...livePhotos.errors, ...purge.errors]
  if (livePhotos.deleted > 0 || livePhotos.failed > 0 || purge.purged > 0 || purge.failed > 0 || liveErrors.length > 0) {
    const { error: liveLogErr } = await supabaseAdmin.from('task_logs').insert({
      task_id:  null,
      action:   'cleanup_live_photos',
      user_id:  null,
      metadata: {
        deleted: livePhotos.deleted, failed: livePhotos.failed, skipped: livePhotos.skipped ?? null,
        purge_queue_done: purge.purged, purge_queue_failed: purge.failed, purge_queue_skipped: purge.skipped ?? null,
        errors: liveErrors, grace_minutes: LIVE_GRACE_MINUTES, resweep_days: LIVE_RESWEEP_DAYS,
      },
    })
    // Mất nhật ký đối soát ⇒ báo lỗi; số trong `live_photos` vẫn phản ánh đúng việc đã làm (object đã xoá không bị tính lại).
    if (liveLogErr) {
      console.error('[cleanup-uploads] live log insert:', liveLogErr.code ?? 'unknown')
      liveErrors.push('live_log_insert_failed')
    }
  }
  errors.push(...liveErrors)

  const allOk = errors.length === 0
  return NextResponse.json(
    { ok: allOk, mode: 'stats', deleted: 0, ...(summary ? { public: summary } : {}), live_photos: live, ...(allOk ? {} : { errors }) },
    { status: allOk ? 200 : 500 },
  )
}
