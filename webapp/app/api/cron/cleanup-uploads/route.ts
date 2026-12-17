import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { PUBLIC_SCAN_CUTOFF_HOURS, scanPublicOrphanUploads } from '@/lib/tasks/server/publicUploadScan'

// GET /api/cron/cleanup-uploads
// Called by Coolify Scheduled Tasks:
//   wget -qO- -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/cleanup-uploads
//
// TASK-UPLOAD-CLEANUP-1 (phương án A, PM 17/12/2026): ảnh task thường ở kho công khai chạy CHẾ ĐỘ THỐNG KÊ — route này
// KHÔNG xoá object và KHÔNG ghi deleted_at. Nó xét các dòng chưa gắn kết quả quá 24 giờ, đếm theo lý do và ghi một dòng
// nhật ký để đối soát. Lý do và điều kiện bật lại việc xoá: xem lib/tasks/server/publicUploadScan.ts.
// Phản hồi: kiểm xong (kể cả có dòng bị bỏ qua) ⇒ 200; truy vấn / ghi nhật ký hỏng ⇒ `ok: false` + `errors` + HTTP 500.
export async function GET(request: NextRequest) {
  const secret = request.headers.get('authorization')?.replace('Bearer ', '')
  if (!secret || secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const scan = await scanPublicOrphanUploads()
  if (!scan.ok) {
    return NextResponse.json({ ok: false, mode: 'stats', deleted: 0, errors: [scan.error] }, { status: 500 })
  }

  const summary = { scanned: scan.scanned, eligible: scan.eligible, skipped: scan.skipped, truncated: scan.truncated }
  if (scan.scanned > 0) {
    // Nhật ký chỉ mang số đếm, mã lý do và ID dòng (không có đường dẫn tệp, URL hay thông tin cá nhân).
    const { error: logErr } = await supabaseAdmin.from('task_logs').insert({
      task_id:  null,
      action:   'cleanup_orphan_uploads',
      user_id:  null,
      metadata: { mode: 'stats', deleted: 0, ...summary, held: scan.held, cutoff_hours: PUBLIC_SCAN_CUTOFF_HOURS, ran_at: new Date().toISOString() },
    })
    if (logErr) {
      console.error('[cleanup-uploads] log insert:', logErr.code ?? 'unknown')
      return NextResponse.json({ ok: false, mode: 'stats', deleted: 0, errors: ['log_insert_failed'], public: summary }, { status: 500 })
    }
  }

  return NextResponse.json({ ok: true, mode: 'stats', deleted: 0, public: summary })
}
