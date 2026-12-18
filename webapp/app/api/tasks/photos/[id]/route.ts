import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { LIVE_BUCKET_MARKER, fetchLiveObject } from '@/lib/storage/gcsLive'
import { isLivePhotoPolicy, stampLinesFromStored } from '@/lib/tasks/photoPolicy'
import { UUID_RE } from '@/lib/tasks/server/livePhoto'
import { renderStampedJpeg } from '@/lib/tasks/server/stampRender'

// GET /api/tasks/photos/<fileId>[?v=thumb][&dl=1] — TASK-CAMERA-1 (Q-242; PM 18/12/2026, mig 135): đường xem / tải ảnh CÓ DẤU.
//
// Object trên kho chung chỉ là khung hình sạch. Route này, SAU khi kiểm quyền, mới đọc dấu (task_photo_stamps) và ghép ba dòng
// giờ chụp VN · vị trí máy ± sai số · nhà thuốc được giao lên JPEG ngay trong bộ nhớ rồi trả về — không ghi bản có dấu lên GCS,
// không bao giờ trả ảnh thiếu dấu hay chuyển hướng sang URL công khai thay cho kết quả có dấu.
//
// Quyền xem = quyền đọc KẾT QUẢ task hiện hành: ảnh đã nộp chỉ trả khi PHIÊN người gọi đọc được dòng task_results của nó qua RLS
// (không tự viết lại luật vai trò ở đây). Ảnh chưa nộp chỉ người chụp xem được, khi còn hạn. Mọi trường hợp không đủ điều kiện trả
// 404 giống nhau (không lộ ảnh có tồn tại hay không), kể cả thumbnail và tải về. Không phụ thuộc cờ TASKS_LIVE_PHOTO_ENABLED.
// Cache: `private, no-store` — bản có vị trí không để lại trên máy dùng chung / cache trung gian. ETag chỉ được so SAU khi đã kiểm
// quyền (gửi If-None-Match không vượt được bước kiểm quyền).
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/** Đổi khi đổi bố cục / font của dấu ⇒ client không dùng lại bản 304 cũ. */
const STAMP_RENDER_VERSION = 's1'
const NO_STORE = { 'Cache-Control': 'private, no-store' }
const notFound = () => new NextResponse(null, { status: 404, headers: NO_STORE })

export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  if (!UUID_RE.test(id)) return notFound()

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return new NextResponse(null, { status: 401, headers: NO_STORE })

  // Đọc dòng ảnh bằng service role (để lấy key + phiên bản), quyền quyết định ở bước dưới.
  const { data: row } = await supabaseAdmin
    .from('task_uploaded_files')
    .select('id, task_id, result_id, uploaded_by, bucket, path, thumbnail_path, photo_policy, capture_status, captured_at, accuracy_m, object_generation, thumb_generation, discarded_at, deleted_at, linked_at, expires_at')
    .eq('id', id).maybeSingle()
  if (!row || row.bucket !== LIVE_BUCKET_MARKER || !isLivePhotoPolicy(row.photo_policy)) return notFound()
  if (row.capture_status !== 'completed' || row.discarded_at || row.deleted_at) return notFound()

  if (row.result_id) {
    // RLS của task_results quyết định: thấy được kết quả ⇒ xem được ảnh của kết quả đó.
    const { data: visible } = await supabase.from('task_results').select('id').eq('id', row.result_id).maybeSingle()
    if (!visible) return notFound()
  } else if (row.uploaded_by !== user.id || row.linked_at || !(Date.parse(String(row.expires_at)) > Date.now())) {
    // Ảnh nháp: chỉ chính người chụp, và chỉ khi còn hạn (tính theo expires_at của DB, không chờ cron đánh dấu).
    return notFound()
  }

  const thumb = request.nextUrl.searchParams.get('v') === 'thumb'
  const key = thumb ? row.thumbnail_path : row.path
  const generation = thumb ? row.thumb_generation : row.object_generation
  if (!key || !generation) return notFound()

  // Dấu đọc SAU khi đã kiểm quyền. Thiếu dấu ⇒ lỗi an toàn (không trả ảnh sạch thay thế).
  const { data: stamp } = await supabaseAdmin
    .from('task_photo_stamps').select('location_text, store_label').eq('file_id', id).maybeSingle()
  const capturedAtMs = Date.parse(String(row.captured_at))
  const accuracyM = Number(row.accuracy_m)
  if (!stamp || !Number.isFinite(capturedAtMs) || !(accuracyM > 0)) return notFound()

  const etag = `"${generation}-${STAMP_RENDER_VERSION}"`
  const baseHeaders: Record<string, string> = {
    ...NO_STORE,
    'ETag': etag,
    'Vary': 'Cookie',
    'X-Content-Type-Options': 'nosniff',
  }
  if (request.headers.get('if-none-match') === etag) return new NextResponse(null, { status: 304, headers: baseHeaders })

  let stamped: Buffer
  try {
    const upstream = await fetchLiveObject(key, generation)
    if (!upstream) return notFound()
    const clean = Buffer.from(await upstream.arrayBuffer())
    stamped = await renderStampedJpeg(clean, stampLinesFromStored({
      capturedAtMs, locationText: String(stamp.location_text), accuracyM, storeLabel: String(stamp.store_label),
    }))
  } catch (e) {
    // Không ghi key, URL hay nội dung dấu vào log.
    console.error('[task-photo read]', e instanceof Error ? e.name : 'lỗi')
    return new NextResponse(null, { status: 502, headers: NO_STORE })
  }

  // Tên tệp tải về: không chứa vị trí, tên người hay tên cửa hàng.
  const filename = `task-${String(row.task_id).slice(0, 8)}-${id.slice(0, 8)}${thumb ? '-thumb' : ''}.jpg`
  return new NextResponse(new Uint8Array(stamped), {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Type': 'image/jpeg',
      'Content-Length': String(stamped.length),
      'Content-Disposition': `${request.nextUrl.searchParams.get('dl') === '1' ? 'attachment' : 'inline'}; filename="${filename}"`,
    },
  })
}
