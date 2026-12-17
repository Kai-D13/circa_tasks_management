import { notFound } from 'next/navigation'
import { isPhotoPolicy } from '@/lib/tasks/photoPolicy'
import { TaskCameraFixture, type FixtureOptions } from './TaskCameraFixture'

// Dev-only bàn thử TASK-CAMERA-1 (chụp trực tiếp kèm giờ + vị trí máy). 100% DỮ LIỆU GIẢ, không server action, không DB, không kho
// ảnh. Công khai như /login/ui-catalog (proxy cho qua /login*) để chạy được cả WebKit — nơi cookie Secure không gửi qua http —
// nhưng chỉ tồn tại khi UI_CATALOG=1 (Coolify không đặt ⇒ prod 404).
//   ?role=manager         QLCH nộp thay ⇒ phải chọn người thực hiện
//   ?failUploads=N        N lần upload đầu lỗi (thử "Thử lại")      ?delay=ms  độ trễ mỗi lần upload
//   ?reserve=fail         server từ chối ghi nhận ảnh                ?skew=±ms  đồng hồ máy chủ giả lệch so với máy
//   ?result=standard      màn duyệt coi kết quả là của task THƯỜNG ⇒ không hiện thông tin chụp trực tiếp dù output_data có trường live
//   ?view=schedule        ô cấu hình lịch; &reject=1 (server từ chối bật) · &readonly=1 · &flag=off · &policy=live_geo_v1
//   ?view=edit            form sửa của task chụp trực tiếp (khoá cửa hàng + Ảnh); &policy=standard = task thường (đối chứng)
export const dynamic = 'force-dynamic'

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

export default async function TaskCameraFixturePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (process.env.UI_CATALOG !== '1') notFound()
  const sp = await searchParams
  const policy = one(sp.policy)
  const view = one(sp.view)
  const int = (v: string | undefined, max: number) => {
    const n = Number.parseInt(v ?? '', 10)
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0
  }
  const skew = Number.parseInt(one(sp.skew) ?? '', 10)
  const options: FixtureOptions = {
    manager: one(sp.role) === 'manager',
    failUploads: int(one(sp.failUploads), 10),
    delayMs: int(one(sp.delay), 10_000),
    failReserve: one(sp.reserve) === 'fail',
    serverSkewMs: Number.isFinite(skew) ? Math.max(-86_400_000, Math.min(86_400_000, skew)) : 0,
    view: view === 'schedule' ? 'schedule' : view === 'edit' ? 'edit' : 'submit',
    scheduleReject: one(sp.reject) === '1',
    scheduleReadOnly: one(sp.readonly) === '1',
    scheduleFlagOff: one(sp.flag) === 'off',
    scheduleInitial: isPhotoPolicy(policy) ? policy : 'standard',
    standardResult: one(sp.result) === 'standard',
    editStandard: policy === 'standard',
  }
  return <TaskCameraFixture options={options} />
}
