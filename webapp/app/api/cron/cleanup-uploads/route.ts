import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { LIVE_BUCKET_MARKER, isLiveStorageReady, purgeLivePair, type LivePairRef } from '@/lib/storage/gcsLive'
import { PUBLIC_SCAN_CUTOFF_HOURS, scanPublicOrphanUploads } from '@/lib/tasks/server/publicUploadScan'

// TASK-CAMERA-1 (mig 134 + 135) — ảnh chụp trực tiếp (kho chung, tiền tố task-photos/, dấu kho 'gcs-pub-live') dọn theo HAI PHA để
// không tranh chấp với lượt nộp:
//   pha 1 (trong rpc_task_photo_cleanup_claim): ảnh chưa nộp quá hạn nháp (expires_at do DB cấp lúc cấp chỗ, 24 giờ) ⇒ đánh dấu
//          discarded_at (từ lúc này không nộp được nữa; lượt nộp đang giữ khoá dòng thì bỏ qua — SKIP LOCKED);
//   pha 2: chỉ ảnh đã đánh dấu quá khoảng chờ mới được trả ra để xoá object rồi ghi deleted_at (trigger của 135 xoá dòng dấu của
//          ĐÚNG ảnh nháp đó; ảnh đã gắn kết quả không bao giờ vào nhánh này — dấu kết quả giữ theo vòng đời kết quả).
// CAM135-DEL (PM 18/12/2026): trước MỌI lệnh xoá, đọc lại dòng từ DB theo ID claim trả về, xác minh vẫn chưa gắn / đã bỏ / chưa
// xoá, rồi kiểm CẢ CẶP với task ID + file ID của dòng (livePairProblem: cùng tiền tố task-photos/<task>/<file>/, cùng phần ngẫu
// nhiên, đúng hai hậu tố). Mỗi DELETE mang ifGenerationMatch: phiên bản đã ghim lúc complete; nháp chưa complete thì phiên bản đọc
// theo đúng key. 404 = đã vắng (xong); 412 = phiên bản hiện hành khác ⇒ GIỮ để đối soát (không đánh dấu xong, không bỏ dấu, không
// bỏ dòng hàng đợi; báo `generation_mismatch_held:N`). Dữ liệu đầu vào sai (thiếu key, ID lệch, cặp trộn) ⇒ không gửi request nào,
// báo `pair_invalid:N`.
// Phần ảnh task thường (kho công khai) KHÔNG đụng các dòng này và chỉ chạy chế độ thống kê — xem TASK-UPLOAD-CLEANUP-1 ở GET bên dưới.
// Hàng đợi task_photo_purge_queue (mig 134; mig 135 thêm bucket + task_id + file_id + phiên bản ghim, CHECK khớp cặp): object key
// của dòng ảnh trực tiếp đã bị xoá khỏi DB (xoá task ⇒ CASCADE) và lượt quét cuối của ảnh chưa nộp đã dọn — phiên upload nối tiếp
// của GCS sống ~7 ngày nên một lượt tải muộn có thể tạo lại object (chỉ với nháp chưa từng complete) sau khi đã xoá; sau
// LIVE_RESWEEP_DAYS xoá lại lần cuối rồi mới bỏ dòng hàng đợi. Liên kết file ID gốc + phiên bản ghim đi theo dòng hàng đợi.
// Lỗi DB / kho của phần này được trả trong `live_photos.errors` + `errors` và làm phản hồi `ok: false` + HTTP 500 (Coolify thấy task đỏ) —
// không còn chỉ `ok: true`. "DB chưa có migration 134" (no_rpc / no_table) KHÔNG phải lỗi.
// TODO(Q-242): 24 giờ (trong DB) / 10 phút / 8 ngày chờ xác nhận thời hạn giữ ảnh trước pilot.
const LIVE_GRACE_MINUTES = 10
const LIVE_BATCH = 200
const LIVE_RESWEEP_DAYS = 8
const PURGE_BATCH = 200
/** Dòng hàng đợi bị giữ để đối soát được xét lại sau chừng này giờ (vẫn báo lỗi mỗi lần xét). */
const LIVE_PARK_HOURS = 24

type Tally = { done: number; held: number; invalid: number; error: number; live: number }
type PurgeResult = { purged: number; failed: number; held: number; invalid: number; live: number; skipped?: string; errors: string[] }
type LiveResult = { deleted: number; failed: number; held: number; invalid: number; skipped?: string; errors: string[] }

/** Mã lỗi gom theo kết quả từng cặp (không mang key / URL). */
function tallyErrors(t: Tally): string[] {
  const out: string[] = []
  if (t.error > 0) out.push(`storage_delete_failed:${t.error}`)
  if (t.held > 0) out.push(`generation_mismatch_held:${t.held}`)
  if (t.invalid > 0) out.push(`pair_invalid:${t.invalid}`)
  if (t.live > 0) out.push(`queue_file_still_live:${t.live}`)
  return out
}

type QueueRow = {
  id: string; bucket: string; task_id: string | null; file_id: string | null; path: string | null; thumbnail_path: string | null
  object_generation: string | null; thumb_generation: string | null; final: boolean
}

async function drainPurgeQueue(): Promise<PurgeResult> {
  const { data, error } = await supabaseAdmin
    .from('task_photo_purge_queue')
    .select('id, bucket, task_id, file_id, path, thumbnail_path, object_generation, thumb_generation, final')
    .eq('bucket', LIVE_BUCKET_MARKER)
    .lte('not_before', new Date().toISOString())
    .order('not_before')
    .limit(PURGE_BATCH)
  // PGRST205 / 42P01 = DB chưa có bảng (app chạy trước migration 134) ⇒ không có gì để dọn.
  if (error) {
    if (error.code === 'PGRST205' || error.code === '42P01') return { purged: 0, failed: 0, held: 0, invalid: 0, live: 0, skipped: 'no_table', errors: [] }
    console.error('[cleanup-uploads] purge queue query:', error.code ?? 'unknown')
    return { purged: 0, failed: 0, held: 0, invalid: 0, live: 0, skipped: 'query_error', errors: ['purge_queue_query_failed'] }
  }
  const rows = (data ?? []) as QueueRow[]
  if (rows.length === 0) return { purged: 0, failed: 0, held: 0, invalid: 0, live: 0, errors: [] }
  if (!isLiveStorageReady()) return { purged: 0, failed: rows.length, held: 0, invalid: 0, live: 0, skipped: 'storage_config', errors: ['live_storage_not_configured'] }

  // Đối chiếu lại với bảng ảnh (security review CAM135-DEL P1): dòng hàng đợi chỉ được xoá object khi ảnh gốc ĐÃ RỜI DB (xoá task
  // ⇒ CASCADE) hoặc là nháp đã dọn (deleted_at, chưa gắn). Ảnh gốc vẫn còn hiệu lực (đã gắn kết quả / chưa dọn) ⇒ KHÔNG xoá, giữ dòng
  // để đối soát — dù dòng hàng đợi đúng định dạng (CHECK chỉ ép định dạng, không ép tính thật).
  const fileIds = [...new Set(rows.map((r) => r.file_id).filter((v): v is string => typeof v === 'string'))]
  const stillLive = new Set<string>()
  if (fileIds.length > 0) {
    const { data: still, error: stillErr } = await supabaseAdmin
      .from('task_uploaded_files').select('id, linked_at, deleted_at').in('id', fileIds)
    if (stillErr) {
      console.error('[cleanup-uploads] purge queue files:', stillErr.code ?? 'unknown')
      return { purged: 0, failed: rows.length, held: 0, invalid: 0, live: 0, skipped: 'query_error', errors: ['purge_queue_files_query_failed'] }
    }
    for (const f of (still ?? []) as { id: string; linked_at: string | null; deleted_at: string | null }[]) {
      if (f.linked_at !== null || f.deleted_at === null) stillLive.add(f.id)
    }
  }

  const t: Tally = { done: 0, held: 0, invalid: 0, error: 0, live: 0 }
  const finals: string[] = []
  const firsts: string[] = []
  const parked: string[] = []
  for (const r of rows) {
    if (r.file_id && stillLive.has(r.file_id)) { t.live++; parked.push(r.id); continue }
    // Dòng hàng đợi đã rời khỏi DB ảnh (xoá task / đã dọn) ⇒ không còn gì gắn vào object; ID dùng để kiểm cặp là file ID GỐC
    // ghi cùng dòng, không phải ID hàng đợi.
    const out = await purgeLivePair({
      taskId: r.task_id, fileId: r.file_id, path: r.path, thumbnailPath: r.thumbnail_path,
      generation: r.object_generation, thumbGeneration: r.thumb_generation,
    })
    if (out.status === 'done') { t.done++; (r.final ? finals : firsts).push(r.id) } else {
      t[out.status]++
      if (out.status !== 'error') parked.push(r.id)
    }
  }
  const errors: string[] = []
  let dbFailed = 0
  // Dòng giữ để đối soát (412 / dữ liệu sai / ảnh gốc còn hiệu lực): KHÔNG bỏ, KHÔNG đổi final — chỉ lùi not_before
  // LIVE_PARK_HOURS để không chiếm mãi PURGE_BATCH chỗ đầu hàng đợi (security review CAM135-DEL P1); lượt sau vẫn báo lỗi.
  if (parked.length > 0) {
    const { error: parkErr } = await supabaseAdmin
      .from('task_photo_purge_queue')
      .update({ not_before: new Date(Date.now() + LIVE_PARK_HOURS * 3_600_000).toISOString() })
      .in('id', parked)
    if (parkErr) { errors.push('purge_queue_park_failed'); console.error('[cleanup-uploads] purge queue park:', parkErr.code ?? 'unknown') }
  }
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
  errors.unshift(...tallyErrors(t))
  const purged = t.done - dbFailed
  return { purged, failed: rows.length - purged, held: t.held, invalid: t.invalid, live: t.live, errors }
}

type ClaimedRow = {
  id: string; task_id: string | null; bucket: string | null; path: string | null; thumbnail_path: string | null
  object_generation: string | null; thumb_generation: string | null; linked_at: string | null; deleted_at: string | null
  discarded_at: string | null; photo_policy: string | null
}

async function cleanupLivePhotos(): Promise<LiveResult> {
  const { data, error } = await supabaseAdmin.rpc('rpc_task_photo_cleanup_claim', {
    p_grace_minutes: LIVE_GRACE_MINUTES, p_limit: LIVE_BATCH,
  })
  if (error) {
    // PGRST202 = DB chưa có hàm (app chạy trước migration 134) ⇒ không có gì để dọn, không phải lỗi.
    if (error.code === 'PGRST202') return { deleted: 0, failed: 0, held: 0, invalid: 0, skipped: 'no_rpc', errors: [] }
    console.error('[cleanup-uploads] claim:', error.code ?? 'unknown')
    return { deleted: 0, failed: 0, held: 0, invalid: 0, skipped: 'rpc_error', errors: ['claim_rpc_failed'] }
  }
  // Claim (134, không đổi) chỉ trả id / path / thumbnail_path. Chỉ lấy ID; mọi dữ liệu dùng để xoá được đọc lại từ dòng ảnh.
  const ids = [...new Set(((data ?? []) as { id: unknown }[]).map((f) => f.id).filter((v): v is string => typeof v === 'string'))]
  if (ids.length === 0) return { deleted: 0, failed: 0, held: 0, invalid: 0, errors: [] }
  if (!isLiveStorageReady()) return { deleted: 0, failed: ids.length, held: 0, invalid: 0, skipped: 'storage_config', errors: ['live_storage_not_configured'] }

  const { data: fresh, error: readErr } = await supabaseAdmin
    .from('task_uploaded_files')
    .select('id, task_id, bucket, path, thumbnail_path, object_generation, thumb_generation, linked_at, deleted_at, discarded_at, photo_policy')
    .in('id', ids)
  if (readErr) {
    console.error('[cleanup-uploads] claimed rows:', readErr.code ?? 'unknown')
    return { deleted: 0, failed: ids.length, held: 0, invalid: 0, skipped: 'query_error', errors: ['claimed_rows_query_failed'] }
  }
  // Chỉ dòng vẫn đủ điều kiện ngay lúc này: ảnh trực tiếp ở kho chung, KHÔNG gắn kết quả, đã bỏ (không nộp được nữa), chưa xoá.
  // Dòng đã biến mất (xoá task ⇒ trigger đã xếp hàng đợi) hoặc đổi trạng thái ⇒ bỏ qua, không gửi request nào.
  const rows = ((fresh ?? []) as ClaimedRow[]).filter((f) => ids.includes(f.id) && f.bucket === LIVE_BUCKET_MARKER && f.photo_policy !== null
    && f.linked_at === null && f.deleted_at === null && f.discarded_at !== null)
  if (rows.length === 0) return { deleted: 0, failed: 0, held: 0, invalid: 0, errors: [] }

  const t: Tally = { done: 0, held: 0, invalid: 0, error: 0, live: 0 }
  const doneRows: ClaimedRow[] = []
  for (const f of rows) {
    const ref: LivePairRef = {
      taskId: f.task_id, fileId: f.id, path: f.path, thumbnailPath: f.thumbnail_path,
      generation: f.object_generation, thumbGeneration: f.thumb_generation,
    }
    const out = await purgeLivePair(ref)
    if (out.status === 'done') { t.done++; doneRows.push(f) } else t[out.status]++
  }
  const errors = tallyErrors(t)
  const notDone = rows.length - doneRows.length
  if (doneRows.length > 0) {
    // Ghi lượt quét cuối TRƯỚC khi đánh dấu deleted_at: ghi hàng đợi hỏng ⇒ không đánh dấu, lượt cron sau làm lại từ đầu
    // (xoá có điều kiện lặp lại được: đã vắng ⇒ 404). Làm ngược lại sẽ có dòng đã đánh dấu mà không còn lượt quét cuối.
    // Dòng hàng đợi mang file ID gốc + phiên bản đã ghim (NULL với nháp chưa complete) để lượt cuối kiểm đúng cặp, đúng phiên bản.
    const { error: qErr } = await supabaseAdmin.from('task_photo_purge_queue').insert(doneRows.map((f) => ({
      bucket: LIVE_BUCKET_MARKER, task_id: f.task_id, file_id: f.id, path: f.path, thumbnail_path: f.thumbnail_path,
      object_generation: f.object_generation, thumb_generation: f.thumb_generation, final: true,
      not_before: new Date(Date.now() + LIVE_RESWEEP_DAYS * 86_400_000).toISOString(),
    })))
    if (qErr) {
      console.error('[cleanup-uploads] queue final sweep:', qErr.code ?? 'unknown')
      return { deleted: 0, failed: rows.length, held: t.held, invalid: t.invalid, skipped: 'queue_error', errors: [...errors, 'purge_queue_insert_failed'] }
    }
    const { error: dbErr } = await supabaseAdmin
      .from('task_uploaded_files')
      .update({ deleted_at: new Date().toISOString() })
      .in('id', doneRows.map((f) => f.id))
      .is('linked_at', null)
      .is('deleted_at', null)
    if (dbErr) {
      // Object đã xoá nhưng chưa ghi được deleted_at ⇒ lượt sau nhận lại các dòng này (xoá có điều kiện lặp lại được) — báo lỗi,
      // không tính là đã dọn.
      console.error('[cleanup-uploads] mark live deleted:', dbErr.code ?? 'unknown')
      return { deleted: 0, failed: rows.length, held: t.held, invalid: t.invalid, skipped: 'mark_deleted_error', errors: [...errors, 'mark_deleted_failed'] }
    }
  }
  return { deleted: doneRows.length, failed: notDone, held: t.held, invalid: t.invalid, errors }
}

// GET /api/cron/cleanup-uploads
// Called by Coolify Scheduled Tasks:
//   wget -qO- -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/cleanup-uploads
//
// Hai phần độc lập, phần này lỗi không chặn phần kia; lỗi của cả hai gom vào `errors` ⇒ `ok: false` + HTTP 500.
//   1. Ảnh task THƯỜNG ở kho công khai — TASK-UPLOAD-CLEANUP-1 (phương án A, PM 17/12/2026): CHẾ ĐỘ THỐNG KÊ. Không xoá
//      object, không ghi deleted_at; chỉ xét, đếm theo lý do và ghi nhật ký để đối soát (`mode` / `deleted` / `public` trong
//      phản hồi nói về phần này). Lý do và điều kiện bật lại việc xoá: lib/tasks/server/publicUploadScan.ts.
//   2. Ảnh chụp trực tiếp (TASK-CAMERA-1, tiền tố task-photos/ ở kho chung) — dọn thật theo hai pha, kết quả ở `live_photos`.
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
        deleted: livePhotos.deleted, failed: livePhotos.failed, held: livePhotos.held, invalid: livePhotos.invalid, skipped: livePhotos.skipped ?? null,
        purge_queue_done: purge.purged, purge_queue_failed: purge.failed, purge_queue_held: purge.held, purge_queue_invalid: purge.invalid, purge_queue_live: purge.live,
        purge_queue_skipped: purge.skipped ?? null,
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
