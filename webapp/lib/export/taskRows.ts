import 'server-only'
import { fmtVN } from '@/lib/export/xlsx'
import { publicStorageUrl } from '@/lib/storage/publicUrl'
import { formatTaskCode } from '@/lib/taskCode'
import { isLivePhotoPolicy } from '@/lib/tasks/photoPolicy'
import { UUID_RE } from '@/lib/tasks/server/livePhoto'

// Shared task-export select + row shaping, used by BOTH the filter export
// (GET /api/export/tasks) and the selected-ids export (POST .../selected) so the
// two files never drift.

export const TASK_EXPORT_SELECT =
  'seq, title, status, priority, category, source_schedule_id, assignment_mode, deadline, created_at, completed_at, overdue_at, stores(name), department:departments(name), assignee:users!assigned_to(full_name), completed_by_user:users!completed_by(full_name), task_uploaded_files(id, bucket, path, deleted_at, result_id), task_results!task_results_task_id_fkey(output_data)'

const STATUS_VI: Record<string, string> = {
  todo: 'Chờ thực hiện', in_progress: 'Đang thực hiện', done: 'Hoàn thành', overdue: 'Quá hạn',
}
const PRIORITY_VI: Record<string, string> = { urgent: 'Khẩn cấp', normal: 'Bình thường' }
const CATEGORY_VI: Record<string, string> = {
  training: 'Training', recall: 'Thu hồi / Kiểm kê', display: 'Trưng bày', audit: 'Kiểm tra', other: 'Khác',
}

// TASK-CAMERA-1 (mig 135): object của ảnh chụp trực tiếp (dấu kho 'gcs-pub-live') là ảnh SẠCH trên kho chung; bản có dấu giờ /
// vị trí chỉ có qua route của app. Excel luôn xuất đường đọc CÓ KIỂM QUYỀN của app (người mở link phải đăng nhập và có quyền xem
// kết quả) — KHÔNG xuất URL công khai của object — và chỉ với ảnh đã thuộc một kết quả đã nộp.
// Nguồn của link = KẾT QUẢ đã nộp (output_data.image[] do rpc_submit_task_result dựng từ dòng ảnh đã xác minh), đọc bằng phiên
// người xuất ⇒ quyền thấy link = quyền đọc kết quả (RLS task_results). Policy tuf_select_live_guard (mig 134) không cho phiên
// người dùng đọc thẳng dòng ảnh đã nộp trong task_uploaded_files, nên embed bên dưới chỉ còn mang tệp THƯỜNG.
const APP_ORIGIN = (process.env.NEXT_PUBLIC_APP_URL ?? 'https://duocsi.circa.vn').replace(/\/+$/, '')
const livePhotoLink = (id: string) => `${APP_ORIGIN}/api/tasks/photos/${id}`
function exportFileLink(f: { id: string; bucket: string; path: string; result_id: string | null }): string {
  if (f.bucket === 'gcs-private' || f.bucket === 'gcs-pub-live') return f.result_id ? livePhotoLink(f.id) : ''
  return publicStorageUrl(f.bucket, f.path)
}
/** Link ảnh trực tiếp của các kết quả: chỉ nhận phần tử có fileId dạng UUID và mang nhãn live của RPC; không dùng url trong JSON. */
function liveResultLinks(results: unknown): string[] {
  const out: string[] = []
  for (const r of Array.isArray(results) ? results : results ? [results] : []) {
    const image = (r as { output_data?: { image?: unknown } | null } | null)?.output_data?.image
    if (!Array.isArray(image)) continue
    for (const el of image) {
      if (!el || typeof el !== 'object') continue
      const e = el as { fileId?: unknown; live?: { policy?: unknown } | null }
      if (typeof e.fileId === 'string' && UUID_RE.test(e.fileId) && isLivePhotoPolicy(e.live?.policy)) out.push(livePhotoLink(e.fileId.toLowerCase()))
    }
  }
  return out
}

const effStatus = (status: string, deadline: string | null): string =>
  status !== 'done' && deadline && Date.parse(deadline) < Date.now() ? 'overdue' : status

export function shapeTaskRows(data: Record<string, unknown>[]): Record<string, unknown>[] {
  return data.map((t) => {
    const submitter = (t.completed_by_user as { full_name?: string } | null)?.full_name
    const assignee = (t.assignee as { full_name?: string } | null)?.full_name
    const files = (t.task_uploaded_files as { id: string; bucket: string; path: string; deleted_at: string | null; result_id: string | null }[] | null) ?? []
    const fileLinks = [...new Set([
      ...files.filter((f) => !f.deleted_at).map((f) => exportFileLink(f)).filter(Boolean),
      ...liveResultLinks(t.task_results),
    ])].join('\n')
    return {
      'Mã':              formatTaskCode((t as { seq?: number | null }).seq),
      'Tiêu đề':         t.title as string,
      'Cửa hàng':        (t.stores as { name?: string } | null)?.name ?? '',
      'Phòng ban':       (t.department as { name?: string } | null)?.name ?? '',
      'Loại':            (t.source_schedule_id as string | null) ? 'Định kỳ' : 'Phát sinh',
      'Trạng thái':      STATUS_VI[effStatus(t.status as string, t.deadline as string | null)] ?? (t.status as string),
      'Ưu tiên':         PRIORITY_VI[t.priority as string] ?? (t.priority as string),
      'Danh mục':        CATEGORY_VI[t.category as string] ?? (t.category as string ?? ''),
      'Người thực hiện': submitter ?? assignee ?? '',
      'Deadline':        fmtVN(t.deadline as string | null),
      'Ngày tạo':        fmtVN(t.created_at as string),
      'Ngày hoàn thành': fmtVN(t.completed_at as string | null),
      'Link ảnh/file':   fileLinks,
    }
  })
}
