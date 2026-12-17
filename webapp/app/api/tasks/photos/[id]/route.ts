import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { PRIVATE_BUCKET_MARKER, fetchPrivateObject } from '@/lib/storage/gcsPrivate'
import { isLivePhotoPolicy } from '@/lib/tasks/photoPolicy'
import { UUID_RE } from '@/lib/tasks/server/livePhoto'

// GET /api/tasks/photos/<fileId>[?v=thumb][&dl=1] — TASK-CAMERA-1 (Q-242, mig 134): đường đọc DUY NHẤT của ảnh task chụp trực tiếp
// (ảnh có toạ độ in trên ảnh, nằm ở kho riêng tư — không có URL công khai).
//
// Quyền xem = quyền đọc KẾT QUẢ task hiện hành: ảnh đã nộp chỉ trả khi PHIÊN người gọi đọc được dòng task_results của nó qua RLS
// (không tự viết lại luật vai trò ở đây). Ảnh chưa nộp chỉ người chụp xem được. Mọi trường hợp không đủ điều kiện trả 404 giống
// nhau (không lộ ảnh có tồn tại hay không). Không phụ thuộc cờ TASKS_LIVE_PHOTO_ENABLED — tắt cờ vẫn đọc được ảnh cũ.
// Cache: `private, no-store` — ảnh có in vị trí nên không để lại bản sao trên máy (tài khoản cửa hàng dùng chung thiết bị); mỗi
// lần xem đều đi qua bước kiểm quyền ở trên. ETag (phiên bản object) chỉ để client nào tự gửi If-None-Match nhận 304 không thân.
export const dynamic = 'force-dynamic'

const notFound = () => new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })

export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  if (!UUID_RE.test(id)) return notFound()

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return new NextResponse(null, { status: 401, headers: { 'Cache-Control': 'private, no-store' } })

  // Đọc dòng ảnh bằng service role (để lấy key + phiên bản), quyền quyết định ở bước dưới.
  const { data: row } = await supabaseAdmin
    .from('task_uploaded_files')
    .select('id, task_id, result_id, uploaded_by, bucket, path, thumbnail_path, photo_policy, capture_status, object_generation, thumb_generation, discarded_at, deleted_at, linked_at, expires_at')
    .eq('id', id).maybeSingle()
  if (!row || row.bucket !== PRIVATE_BUCKET_MARKER || !isLivePhotoPolicy(row.photo_policy)) return notFound()
  if (row.capture_status !== 'completed' || row.discarded_at || row.deleted_at) return notFound()

  if (row.result_id) {
    // RLS của task_results quyết định: thấy được kết quả ⇒ xem được ảnh của kết quả đó.
    const { data: visible } = await supabase.from('task_results').select('id').eq('id', row.result_id).maybeSingle()
    if (!visible) return notFound()
  } else if (row.uploaded_by !== user.id || row.linked_at || !(Date.parse(String(row.expires_at)) > Date.now())) {
    // Ảnh nháp: chỉ chính người chụp, và chỉ khi còn hạn (CAM-03 — tính theo expires_at của DB, không chờ cron đánh dấu).
    return notFound()
  }

  const thumb = request.nextUrl.searchParams.get('v') === 'thumb'
  const key = thumb ? row.thumbnail_path : row.path
  const generation = thumb ? row.thumb_generation : row.object_generation
  if (!key || !generation) return notFound()

  const etag = `"${generation}"`
  const baseHeaders: Record<string, string> = {
    // no-store: ảnh có in vị trí — không để lại bản sao trên máy dùng chung (tài khoản cửa hàng) sau khi đăng xuất.
    'Cache-Control': 'private, no-store',
    'ETag': etag,
    'Vary': 'Cookie',
    'X-Content-Type-Options': 'nosniff',
  }
  if (request.headers.get('if-none-match') === etag) return new NextResponse(null, { status: 304, headers: baseHeaders })

  let upstream: Response | null
  try {
    upstream = await fetchPrivateObject(key, generation)
  } catch (e) {
    console.error('[task-photo read]', e instanceof Error ? e.message : 'lỗi')
    return new NextResponse(null, { status: 502, headers: { 'Cache-Control': 'private, no-store' } })
  }
  if (!upstream?.body) return notFound()

  // Tên tệp tải về: không chứa vị trí, tên người hay tên cửa hàng.
  const filename = `task-${String(row.task_id).slice(0, 8)}-${id.slice(0, 8)}${thumb ? '-thumb' : ''}.jpg`
  const headers: Record<string, string> = {
    ...baseHeaders,
    'Content-Type': 'image/jpeg',
    'Content-Disposition': `${request.nextUrl.searchParams.get('dl') === '1' ? 'attachment' : 'inline'}; filename="${filename}"`,
  }
  const len = upstream.headers.get('content-length')
  if (len) headers['Content-Length'] = len
  return new NextResponse(upstream.body, { status: 200, headers })
}
