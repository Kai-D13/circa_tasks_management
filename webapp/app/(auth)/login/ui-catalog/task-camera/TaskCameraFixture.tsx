'use client'

import { useMemo, useState } from 'react'
import { TaskSubmitForm } from '@/components/tasks/TaskSubmitForm'
import { TaskResultCard, type TaskResult } from '@/components/tasks/TaskResultCard'
import { SchedulePhotoPolicyToggle } from '@/components/tasks/SchedulePhotoPolicyToggle'
import { TaskForm } from '@/components/tasks/TaskForm'
import type { LivePhotoContext } from '@/components/tasks/TaskCameraDialog'
import type { LivePhotoApi } from '@/lib/tasks/livePhotoClient'
import {
  LIVE_GEO, LIVE_GEO_RULE_VERSION, SAMPLE_PROBLEM_VI, captureTimeProblem, sampleProblem, type PhotoPolicy,
} from '@/lib/tasks/photoPolicy'
import type { submitTask, setSchedulePhotoPolicy } from '@/app/actions/tasks'
import type { Task } from '@/types'

// TASK-CAMERA-1 (phạm vi r2.1) — bàn thử luồng chụp trực tiếp. 100% DỮ LIỆU GIẢ: mọi lời gọi server (đồng hồ, reserve, upload,
// complete, discard, nộp, đổi cấu hình lịch) được thay bằng bản chạy trong trình duyệt ⇒ 0 request ghi, không DB, không kho ảnh.
// Bản giả của `reserve` kiểm giờ chụp + mẫu vị trí bằng CHÍNH captureTimeProblem / sampleProblem như server thật; không có mốc
// nhà thuốc, khoảng cách hay nhãn gần / xa. Lời gọi được ghi vào window.__liveCalls để test đếm (không chứa toạ độ).
// Byte của MỌI lần upload (đúng blob component giao cho api.upload — thứ sẽ được PUT lên kho chung) được giữ ở
// window.__liveUploadBlobs để test kiểm ảnh sạch (không dải dấu, không EXIF / GPS).

export const FIXTURE_TASK = '00000000-0000-4000-8000-00000000c001'
export const FIXTURE_SCHEDULE = '00000000-0000-4000-8000-00000000c002'
const STORE_ID = '00000000-0000-4000-8000-00000000c0a1'
const STORE = { code: 'QAOS01', name: 'Nhà thuốc QA Circa — 123 Đường Thử Nghiệm, Phường Mẫu, Quận Giả Lập' }
const STAFF = [
  { id: '00000000-0000-4000-8000-00000000c011', full_name: 'QA Dược sĩ 01' },
  { id: '00000000-0000-4000-8000-00000000c012', full_name: 'QA Dược sĩ 02' },
]

export interface FixtureOptions {
  /** QLCH nộp thay ⇒ phải chọn người thực hiện. */
  manager: boolean
  /** Số lần upload đầu tiên bị lỗi (để thử "Thử lại"). */
  failUploads: number
  /** Độ trễ mỗi lần upload (ms) — để thử huỷ / khoá nộp. */
  delayMs: number
  /** reserve trả lỗi của server. */
  failReserve: boolean
  /** Đồng hồ máy chủ giả lệch so với máy (ms, có dấu) — thử máy đặt sai giờ. */
  serverSkewMs: number
  /** submit / schedule: bàn thử form nộp hoặc ô cấu hình lịch; edit: form sửa của task chụp trực tiếp (khoá cửa hàng + Ảnh). */
  view: 'submit' | 'schedule' | 'edit'
  /** Ô cấu hình lịch: server từ chối bật (mẫu của lịch không còn kết quả Ảnh). */
  scheduleReject: boolean
  scheduleReadOnly: boolean
  scheduleFlagOff: boolean
  scheduleInitial: PhotoPolicy
  /** Hiển thị kết quả như của task THƯỜNG (không tin trường `live` trong output_data). */
  standardResult: boolean
  /** Form sửa: task thường (đối chứng — không khoá gì). */
  editStandard: boolean
}

type Call = { op: string; fileId?: string; variant?: string; bytes?: number; count?: number; performedBy?: string | null; policy?: string; ageMs?: number; capturedAtMs?: number }
declare global {
  interface Window { __liveCalls?: Call[]; __liveUploadBlobs?: { fileId?: string; variant?: string; blob: Blob }[] }
}
const record = (c: Call) => { (window.__liveCalls ??= []).push(c) }
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
})

type Meta = { accuracyM: number; capturedAtMs: number; locationAtMs: number; url?: string; thumbUrl?: string }

export function TaskCameraFixture({ options }: { options: FixtureOptions }) {
  const [result, setResult] = useState<TaskResult | null>(null)
  const context: LivePhotoContext = useMemo(() => ({ taskId: FIXTURE_TASK, storeCode: STORE.code, storeName: STORE.name }), [])

  const { api, submit } = useMemo(() => {
    const metas = new Map<string, Meta>()
    let uploadFailsLeft = options.failUploads
    const serverNow = () => Date.now() + options.serverSkewMs
    const api: LivePhotoApi = {
      async clock() { record({ op: 'clock' }); return { serverNowMs: serverNow() } },
      async reserve(input) {
        if (options.failReserve) { record({ op: 'reserve-fail' }); return { error: 'Không ghi nhận được ảnh — vui lòng thử lại', code: 'RPC' } }
        if (captureTimeProblem(input.capturedAtMs, serverNow())) return { error: 'Giờ chụp không còn hiệu lực — vui lòng chụp lại', code: 'BAD_TIME' }
        const ageMs = input.capturedAtMs - input.locationAtMs
        const problem = sampleProblem({ latitude: input.latitude, longitude: input.longitude, accuracyM: input.accuracyM, ageMs })
        if (problem) return { error: SAMPLE_PROBLEM_VI[problem], code: 'LOCATION' }
        const fileId = crypto.randomUUID()
        metas.set(fileId, { accuracyM: input.accuracyM, capturedAtMs: input.capturedAtMs, locationAtMs: input.locationAtMs })
        record({ op: 'reserve', fileId, ageMs, capturedAtMs: input.capturedAtMs })
        return { fileId, accuracyM: input.accuracyM, storeCode: STORE.code, storeName: STORE.name, expiresAtMs: serverNow() + LIVE_GEO.draftTtlMs }
      },
      async upload(blob, input, signal) {
        try { await sleep(options.delayMs, signal) } catch { return { error: 'Đã huỷ' } }
        if (uploadFailsLeft > 0) { uploadFailsLeft--; record({ op: 'upload-fail', fileId: input.fileId, variant: input.variant }); return { error: 'Mất kết nối khi tải ảnh (fixture)' } }
        const m = input.fileId ? metas.get(input.fileId) : undefined
        if (m) { if (input.variant === 'thumb') m.thumbUrl = URL.createObjectURL(blob); else m.url = URL.createObjectURL(blob) }
        record({ op: 'upload', fileId: input.fileId, variant: input.variant, bytes: blob.size })
        ;(window.__liveUploadBlobs ??= []).push({ fileId: input.fileId, variant: input.variant, blob })
        return { ok: true }
      },
      async complete(input) { record({ op: 'complete', fileId: input.fileId }); return { fileId: input.fileId } },
      async discard(fileId) { record({ op: 'discard', fileId }); metas.delete(fileId); return { success: true } },
    }
    // Bản giả của submitTask: dựng kết quả như rpc_submit_task_result (chỉ từ fileId + metadata phía "server").
    const submit = (async (_taskId: string, outputData: Record<string, unknown>, performedBy?: string | null) => {
      const ids = ((outputData.image as { fileId?: string }[] | undefined) ?? []).map((x) => x.fileId ?? '')
      record({ op: 'submit', count: ids.length, performedBy: performedBy ?? null })
      const image = ids.map((id, i) => {
        const m = metas.get(id)
        return {
          fileId: id, url: m?.url ?? '', thumbnailUrl: m?.thumbUrl ?? m?.url ?? '', name: `anh-${i + 1}.jpg`,
          live: m
            ? {
                policy: 'live_geo_v1', ruleVersion: LIVE_GEO_RULE_VERSION, accuracyM: m.accuracyM,
                capturedAt: new Date(m.capturedAtMs).toISOString(), locationAt: new Date(m.locationAtMs).toISOString(),
                receivedAt: new Date().toISOString(),
              }
            : undefined,
        }
      })
      const { image: _ignored, ...rest } = outputData
      void _ignored
      setResult({
        id: 'fixture-result', submitted_at: new Date().toISOString(), output_data: { ...rest, image },
        submitter_name: options.manager ? 'QA Cửa hàng 01' : 'QA Dược sĩ 01',
        performer_name: STAFF.find((s) => s.id === performedBy)?.full_name ?? null,
        submitted_by: 'u-submit', performed_by: performedBy ?? null,
      })
      return { success: true }
    }) as unknown as typeof submitTask
    return { api, submit }
  }, [options])

  if (options.view === 'edit') {
    // Form sửa của một task GIẢ. Không bấm lưu trong test (nút lưu gọi server action thật) — chỉ kiểm ô bị khoá + lời giải thích.
    const task = {
      id: FIXTURE_TASK, title: 'QA — chụp ảnh quầy (dữ liệu giả)', description: null, priority: 'medium', status: 'todo',
      visibility: 'store', category: 'other', store_id: STORE_ID, assigned_to: null, created_by: null, input_data: null,
      required_outputs: ['image', 'text'], start_date: null, deadline: null, broadcast_id: null, resubmit_requested_at: null,
      created_at: '2026-12-16T01:00:00Z', updated_at: '2026-12-16T01:00:00Z',
      photo_policy: options.editStandard ? 'standard' : 'live_geo_v1',
    } as unknown as Task
    return (
      <div data-ui-v2="page" className="flex h-full flex-col" data-testid="task-camera-fixture" data-view="edit">
        <TaskForm
          task={task}
          stores={[{ id: STORE_ID, name: STORE.name, code: STORE.code }, { id: '00000000-0000-4000-8000-00000000c0a2', name: 'Nhà thuốc QA 02', code: 'QAOS02' }]}
          users={[]}
          currentUserRole="admin"
          currentUserStoreId={null}
        />
      </div>
    )
  }

  if (options.view === 'schedule') {
    const action = (async (_id: string, policy: string) => {
      record({ op: 'schedule-policy', policy })
      if (policy === 'live_geo_v1' && options.scheduleReject) {
        return { error: 'Yêu cầu chụp trực tiếp chỉ áp dụng cho lịch có kết quả Ảnh', code: 'NO_IMAGE_OUTPUT' }
      }
      return { success: true as const, photoPolicy: policy as PhotoPolicy, unchanged: false }
    }) as unknown as typeof setSchedulePhotoPolicy
    return (
      <div data-ui-v2="page" className="mx-auto max-w-xl space-y-3 p-4" data-testid="task-camera-fixture" data-view="schedule">
        <h1 className="text-[15px] font-semibold">Fixture — cấu hình ảnh của lịch (dữ liệu giả)</h1>
        <SchedulePhotoPolicyToggle
          scheduleId={FIXTURE_SCHEDULE}
          policy={options.scheduleInitial}
          canChange={!options.scheduleReadOnly}
          canEnable={!options.scheduleFlagOff}
          action={action}
        />
      </div>
    )
  }

  return (
    <div data-ui-v2="page" className="mx-auto max-w-xl space-y-4 p-4" data-testid="task-camera-fixture" data-view="submit">
      <h1 className="text-[15px] font-semibold">Fixture — nộp task ảnh chụp trực tiếp (dữ liệu giả, không ghi)</h1>
      {result ? (
        <div className="space-y-2" data-testid="task-camera-fixture-result">
          <p className="text-[13px] text-muted-foreground">Màn người duyệt (admin) sau khi nộp:</p>
          <TaskResultCard result={result} live={!options.standardResult} />
        </div>
      ) : (
        <TaskSubmitForm
          taskId={FIXTURE_TASK}
          requiredOutputs={['image']}
          role={options.manager ? 'store_manager' : 'staff'}
          isStoreLevelTask={options.manager}
          storeStaff={options.manager ? STAFF : undefined}
          livePhoto={context}
          livePhotoApi={api}
          submitAction={submit}
        />
      )}
    </div>
  )
}
