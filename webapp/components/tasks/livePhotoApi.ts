'use client'

import { completeTaskPhoto, discardTaskPhoto, getTaskPhotoClock, reserveTaskPhoto } from '@/app/actions/taskPhotos'
import { uploadViaGcs } from '@/lib/storage/uploadClient'
import type { LivePhotoApi } from '@/lib/tasks/livePhotoClient'

// TASK-CAMERA-1 — bản THẬT của các lời gọi server trong luồng chụp trực tiếp (fixture / test truyền bản giả qua prop `api`).
export const livePhotoApi: LivePhotoApi = {
  clock:    () => getTaskPhotoClock(),
  reserve:  (input) => reserveTaskPhoto(input),
  complete: (input) => completeTaskPhoto(input),
  discard:  (fileId) => discardTaskPhoto(fileId),
  async upload(blob, input, signal) {
    // Chính createUploadUrl / uploadViaGcs (purpose 'task_live_photo') — kho riêng tư, không có đường công khai.
    const r = await uploadViaGcs(
      blob,
      { purpose: 'task_live_photo', fileId: input.fileId, variant: input.variant, filename: `${input.variant ?? 'orig'}.jpg`, contentType: 'image/jpeg' },
      { signal },
    )
    if (r === 'fallback') return { error: 'Kho ảnh riêng tư chưa sẵn sàng' }
    if ('error' in r) return { error: r.error }
    return { ok: true }
  },
}
