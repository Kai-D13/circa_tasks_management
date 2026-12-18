'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { setSchedulePhotoPolicy } from '@/app/actions/tasks'
import type { PhotoPolicy } from '@/lib/tasks/photoPolicy'

// TASK-CAMERA-1 (Q-242) — bật / tắt "Yêu cầu chụp trực tiếp kèm thời gian và vị trí" trên chi tiết lịch. Chỉ là giao diện:
// quyền (chủ lịch / super), điều kiện (mẫu có output Ảnh, có cửa hàng đang hoạt động, kho ảnh riêng tư) và nhật ký đổi do server
// quyết định (setSchedulePhotoPolicy → rpc_set_schedule_photo_policy). Không cần toạ độ cửa hàng. Lỗi ⇒ giữ cấu hình trước đó.

export const PHOTO_POLICY_LABEL = 'Yêu cầu chụp trực tiếp kèm thời gian và vị trí'
export const PHOTO_POLICY_NOTE = 'Áp dụng từ lượt tạo task tiếp theo. Task đã tạo giữ nguyên yêu cầu của nó.'

interface Props {
  scheduleId: string
  policy: PhotoPolicy
  /** Chủ lịch hoặc super admin. Người khác chỉ xem trạng thái. */
  canChange: boolean
  /** Cờ tính năng đang bật. Tắt ⇒ không bật mới được, vẫn tắt được yêu cầu đang bật. */
  canEnable: boolean
  action?: typeof setSchedulePhotoPolicy
}

export function SchedulePhotoPolicyToggle({ scheduleId, policy, canChange, canEnable, action }: Props) {
  const [pending, startTransition] = useTransition()
  const [value, setValue] = useState<PhotoPolicy>(policy)
  const [problem, setProblem] = useState<string | null>(null)
  const on = value === 'live_geo_v1'

  if (!canChange) {
    return (
      <p className="text-[13px]" data-testid="schedule-photo-policy" data-policy={value}>
        {on ? `Đang bật: ${PHOTO_POLICY_LABEL.toLowerCase()}.` : 'Ảnh thường (chọn từ máy hoặc chụp).'}
      </p>
    )
  }

  function change(next: boolean) {
    const target: PhotoPolicy = next ? 'live_geo_v1' : 'standard'
    setProblem(null)
    startTransition(async () => {
      const r = await (action ?? setSchedulePhotoPolicy)(scheduleId, target)
      if ('error' in r) {
        // Giữ cấu hình trước đó; nêu rõ lý do.
        setProblem(r.error)
        toast.error(r.error)
        return
      }
      setValue(r.photoPolicy)
      toast.success(next ? 'Đã bật yêu cầu chụp trực tiếp — áp dụng từ lượt tạo task tiếp theo' : 'Đã tắt yêu cầu chụp trực tiếp — áp dụng từ lượt tạo task tiếp theo')
    })
  }

  const disabled = pending || (!on && !canEnable)
  return (
    <div className="space-y-1.5" data-testid="schedule-photo-policy" data-policy={value}>
      <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-[13px] font-medium">
        <input
          type="checkbox"
          checked={on}
          disabled={disabled}
          onChange={(e) => change(e.target.checked)}
          className="accent-primary size-4 shrink-0"
        />
        <span>{PHOTO_POLICY_LABEL}{pending && ' — đang lưu…'}</span>
      </label>
      <p className="text-[12px] text-muted-foreground">
        {PHOTO_POLICY_NOTE} Khi bật, nhân viên chỉ nộp được ảnh chụp ngay trong ứng dụng; khi xem trong ứng dụng, ảnh có giờ chụp, vị trí máy và tên nhà thuốc được giao (tệp ảnh lưu công khai không kèm vị trí).
      </p>
      {!on && !canEnable && (
        <p className="text-[12px] text-muted-foreground">Chức năng chưa được mở trên hệ thống nên chưa bật được.</p>
      )}
      {problem && (
        <div role="alert" className="rounded-v2-control border border-status-danger/30 bg-status-danger-bg px-3 py-2 text-[12px] text-status-danger" data-testid="schedule-photo-policy-error">
          <p className="font-medium">{problem}</p>
        </div>
      )}
    </div>
  )
}
