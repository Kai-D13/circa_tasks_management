'use client'

import { completeTaskPhoto, discardTaskPhoto, getTaskPhotoClock, reserveTaskPhoto } from '@/app/actions/taskPhotos'
import { uploadViaGcs } from '@/lib/storage/uploadClient'
import type { LivePhotoApi } from '@/lib/tasks/livePhotoClient'
import { LIVE_PHOTO_FLOW } from '@/lib/tasks/photoPolicy'

// TASK-CAMERA-1 — bản THẬT của các lời gọi server trong luồng chụp trực tiếp (fixture / test truyền bản giả qua prop `api`).
export const livePhotoApi: LivePhotoApi = {
  clock:    () => getTaskPhotoClock(),
  reserve:  (input) => reserveTaskPhoto(input),
  complete: (input) => completeTaskPhoto(input),
  discard:  (fileId) => discardTaskPhoto(fileId),
  async upload(blob, input, signal) {
    // Chính createUploadUrl / uploadViaGcs (purpose 'task_live_photo') — kho chung, CHỈ ảnh sạch (kiểu CleanJpeg). Gửi kèm phiên bản
    // luồng: server từ chối cấp URL PUT nếu khác.
    const r = await uploadViaGcs(
      blob,
      { purpose: 'task_live_photo', liveFlow: LIVE_PHOTO_FLOW, fileId: input.fileId, variant: input.variant, filename: `${input.variant ?? 'orig'}.jpg`, contentType: 'image/jpeg' },
      { signal },
    )
    if (r === 'fallback') return { error: 'Kho ảnh chưa sẵn sàng' }
    if ('error' in r) return { error: r.error }
    return { ok: true }
  },
}
