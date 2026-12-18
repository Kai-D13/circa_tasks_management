import { supabaseAdmin } from '@/lib/supabase/admin'

// TASK-UPLOAD-CLEANUP-1 · phương án A (PM 17/12/2026) — phần ảnh task THƯỜNG ở kho công khai của cron cleanup-uploads.
//
// CHẾ ĐỘ THỐNG KÊ: hàm này chỉ ĐỌC DB. Không xoá object, không ghi deleted_at, không gọi kho.
// Lý do: dòng task_uploaded_files do trình duyệt chèn (policy tuf_insert không ràng path / thumbnail_path / bucket /
// created_at) nên cron không được tin dòng đó; và chưa có khoá chung giữa cron với rpc_submit_task_result, nên "nộp
// đúng lúc cron xoá" chưa chứng minh được là an toàn. PM: chưa chứng minh được ⇒ chỉ thống kê, giữ nguyên dữ liệu.
// Bật lại việc xoá là một batch riêng (phương án C: ràng buộc DB + liên kết nguyên tử) — KHÔNG thêm lệnh xoá vào đây.
//
// Một dòng chỉ được đếm là "eligible" khi qua đủ các kiểm dưới; còn lại là "skipped" kèm mã lý do. "eligible" nghĩa là
// không thấy lý do phải giữ — KHÔNG phải bằng chứng người tải sở hữu object (tên đúng mẫu không chứng minh điều đó).

export const PUBLIC_SCAN_PAGE = 200
/** Trần số dòng xét mỗi lượt; vượt ⇒ `truncated`. Dòng bị bỏ qua không chặn dòng sau (quét theo trang, không dừng ở trang đầu). */
export const PUBLIC_SCAN_MAX_ROWS = 1000
export const PUBLIC_SCAN_CUTOFF_HOURS = 24
/** Trần số dòng đọc cho một task khi kiểm chéo; chạm trần ⇒ coi là chưa kiểm đủ, giữ. */
const TASK_ROWS_CAP = 1000
const HELD_CAP = 50
/**
 * Dòng ảnh chụp trực tiếp (mig 134 'gcs-private' — chưa từng phát sinh; mig 135 'gcs-pub-live' — kho chung, tiền tố task-photos/):
 * phần dọn ảnh trực tiếp của cron lo theo vòng đời riêng, không tính / không xét ở đây.
 */
const LIVE_BUCKETS = new Set(['gcs-private', 'gcs-pub-live'])
const NAME_RE = /^[A-Za-z0-9._-]{1,200}$/

export type PublicScanReason =
  | 'BUCKET_NOT_SUPPORTED' | 'NO_UPLOADER' | 'KEY_MISSING' | 'KEY_REPEATED' | 'KEY_OUTSIDE_TASK' | 'KEY_BAD_NAME'
  | 'KEY_USED_BY_OTHER_ROW' | 'KEY_IN_SUBMITTED_RESULT' | 'CHECK_INCOMPLETE'

export type PublicScanResult =
  | { ok: true; scanned: number; eligible: number; skipped: Partial<Record<PublicScanReason, number>>; held: { id: string; why: PublicScanReason }[]; truncated: boolean }
  | { ok: false; error: string }

type Candidate = { id: string; task_id: string; uploaded_by: string | null; bucket: string | null; path: string | null; thumbnail_path: string | null }

/** Key phải đúng dạng `tasks/<task của dòng>/image/<một tên tệp>`; trả mã lý do nếu không. */
export function publicKeyProblem(key: unknown, taskId: string): PublicScanReason | null {
  if (typeof key !== 'string' || key.length === 0) return 'KEY_MISSING'
  const p = key.split('/')
  if (p.length !== 4 || p[0] !== 'tasks' || p[1] !== String(taskId).toLowerCase() || p[2] !== 'image') return 'KEY_OUTSIDE_TASK'
  if (!NAME_RE.test(p[3]) || p[3].includes('..')) return 'KEY_BAD_NAME'
  return null
}

const fail = (step: string, error: { code?: string } | null): PublicScanResult => {
  console.error(`[cleanup-uploads] public scan ${step}:`, error?.code ?? 'unknown')
  return { ok: false, error: `public_scan_${step}_failed` }
}

/** Xét các dòng ảnh task thường chưa gắn kết quả quá 24 giờ. Chỉ đọc. Lỗi truy vấn ⇒ `ok: false` (không kết luận dở). */
export async function scanPublicOrphanUploads(nowMs: number = Date.now()): Promise<PublicScanResult> {
  const cutoff = new Date(nowMs - PUBLIC_SCAN_CUTOFF_HOURS * 3600_000).toISOString()
  const skipped: Partial<Record<PublicScanReason, number>> = {}
  const held: { id: string; why: PublicScanReason }[] = []
  let scanned = 0, eligible = 0, truncated = false
  const skip = (id: string, why: PublicScanReason) => {
    skipped[why] = (skipped[why] ?? 0) + 1
    if (held.length < HELD_CAP) held.push({ id, why })
  }

  for (let from = 0; ; from += PUBLIC_SCAN_PAGE) {
    if (from >= PUBLIC_SCAN_MAX_ROWS) { truncated = true; break }
    const { data, error } = await supabaseAdmin
      .from('task_uploaded_files')
      .select('id, task_id, uploaded_by, bucket, path, thumbnail_path')
      .is('linked_at', null)
      .is('deleted_at', null)
      .lt('created_at', cutoff)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PUBLIC_SCAN_PAGE - 1)
    if (error) return fail('candidates', error)
    const page = (data ?? []) as Candidate[]

    // Kiểm theo từng dòng trước (không cần DB), gom các dòng còn lại theo task để kiểm chéo.
    const byTask = new Map<string, Candidate[]>()
    for (const f of page) {
      if (f.bucket && LIVE_BUCKETS.has(f.bucket)) continue
      scanned++
      if (f.bucket !== 'gcs') { skip(f.id, 'BUCKET_NOT_SUPPORTED'); continue }
      if (!f.uploaded_by) { skip(f.id, 'NO_UPLOADER'); continue }
      const why = publicKeyProblem(f.path, f.task_id) ?? publicKeyProblem(f.thumbnail_path, f.task_id)
      if (why) { skip(f.id, why); continue }
      if (f.path === f.thumbnail_path) { skip(f.id, 'KEY_REPEATED'); continue }
      byTask.set(f.task_id, [...(byTask.get(f.task_id) ?? []), f])
    }

    for (const [taskId, rows] of byTask) {
      const files = await supabaseAdmin.from('task_uploaded_files').select('id, path, thumbnail_path').eq('task_id', taskId).limit(TASK_ROWS_CAP)
      if (files.error) return fail('task_files', files.error)
      const results = await supabaseAdmin.from('task_results').select('output_data').eq('task_id', taskId).limit(TASK_ROWS_CAP)
      if (results.error) return fail('task_results', results.error)
      const fileRows = (files.data ?? []) as { id: string; path: string | null; thumbnail_path: string | null }[]
      const resultRows = (results.data ?? []) as { output_data: unknown }[]
      const incomplete = fileRows.length >= TASK_ROWS_CAP || resultRows.length >= TASK_ROWS_CAP
      const resultText = resultRows.map((r) => JSON.stringify(r.output_data ?? null)).join('\n')
      for (const f of rows) {
        const keys = [f.path as string, f.thumbnail_path as string]
        if (incomplete) { skip(f.id, 'CHECK_INCOMPLETE'); continue }
        // Key không được là tệp (gốc hoặc thumbnail) của một dòng khác.
        if (fileRows.some((o) => o.id !== f.id && (keys.includes(o.path ?? '') || keys.includes(o.thumbnail_path ?? '')))) { skip(f.id, 'KEY_USED_BY_OTHER_ROW'); continue }
        // Kết quả đã nộp còn trỏ tới (bước gắn tệp sau khi nộp bị lỗi): giữ cả cặp, ghi nhận để đối soát — không tự gắn.
        if (keys.some((k) => resultText.includes(k))) { skip(f.id, 'KEY_IN_SUBMITTED_RESULT'); continue }
        eligible++
      }
    }
    if (page.length < PUBLIC_SCAN_PAGE) break
  }
  return { ok: true, scanned, eligible, skipped, held, truncated }
}
