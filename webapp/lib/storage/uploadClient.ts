import { createUploadUrl, type CreateUploadUrlInput } from '@/app/actions/uploads'

// Client helper: try uploading a file straight to GCS via a server-minted
// resumable session. The STORAGE_PROVIDER flag is server-side only — when it's
// off, createUploadUrl returns GCS_DISABLED and this returns 'fallback' so the
// caller runs its existing Supabase upload (prod behavior unchanged until the
// flag is flipped).
//
// Returns:
//   { url, key }  — uploaded to GCS; persist `url` (same DB shape as before)
//   'fallback'    — GCS disabled; caller should use its Supabase path
//   { error }     — a real failure (authz/size/network); surface to the user
//
// purpose 'task_live_photo' (TASK-CAMERA-1): kho RIÊNG TƯ — không bao giờ trả 'fallback' (không có đường Supabase / công khai);
// `url` là đường đọc có kiểm quyền của app. GCS trả 412 khi object của ID này ĐÃ tồn tại (lần PUT trước đã xong nhưng mất phản
// hồi) ⇒ coi là đã tải; server kiểm lại nội dung ở completeTaskPhoto. `signal` cho phép huỷ khi người dùng xoá ảnh đang tải.
type GcsInput = Omit<CreateUploadUrlInput, 'filename' | 'contentType' | 'size'> & {
  filename: string
  contentType?: string
}

export async function uploadViaGcs(
  file: File | Blob,
  input: GcsInput,
  opts?: { signal?: AbortSignal },
): Promise<{ url: string; key: string } | 'fallback' | { error: string }> {
  const contentType = input.contentType || (file as File).type || 'application/octet-stream'
  const isPrivate = input.purpose === 'task_live_photo'
  const res = await createUploadUrl({ ...input, contentType, size: file.size })
  if ('error' in res) {
    if (res.error === 'GCS_DISABLED') return isPrivate ? { error: 'Kho ảnh riêng tư chưa sẵn sàng' } : 'fallback'
    return { error: res.error }
  }
  const put = await fetch(res.sessionUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: file,
    signal: opts?.signal,
  })
  if (!put.ok && !(isPrivate && put.status === 412)) return { error: `Tải lên GCS thất bại (${put.status})` }
  return { url: res.publicUrl, key: res.key }
}
