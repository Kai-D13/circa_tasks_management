import 'server-only'

// T1-B: lưu trữ / khôi phục hàng loạt trên /tasks qua RPC 117 (rpc_set_tasks_archived). OFF = nút bulk ẩn + action trả lỗi
// trước mọi đọc/ghi — KHÔNG quay về đường ghi cũ (supabaseAdmin). Chỉ bật sau khi DB đã chạy 117 + VERIFY quyền RPC + QA.
// Server-only; TaskList (client) nhận giá trị qua prop từ trang /tasks.
export function isTasksArchiveRpcEnabled(): boolean {
  return process.env.TASKS_ARCHIVE_RPC_ENABLED === 'true'
}

// TASK-CAMERA-1 (Q-242, mig 134): ảnh kết quả phải chụp trực tiếp trong app kèm giờ + vị trí (`photo_policy = live_geo_v1`).
// OFF = không cho BẬT yêu cầu trên lịch và cron không ghim yêu cầu mới (mọi task mới là `standard`); KHÔNG tắt đường chụp / nộp /
// đọc ảnh của task ĐÃ ghim `live_geo_v1` — các đường đó đi theo policy của task (review PM 16/12 §4.B). Chỉ bật sau khi DB đã
// chạy 134 + 135 và VERIFY ACL (PM 18/12: ảnh sạch ở kho chung GCS_BUCKET, dấu trong DB — không cần bucket riêng). Không cần
// toạ độ cửa hàng (phạm vi r2.1).
export function isTasksLivePhotoEnabled(): boolean {
  return process.env.TASKS_LIVE_PHOTO_ENABLED === 'true'
}
