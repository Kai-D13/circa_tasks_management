'use client'

import { useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { uploadViaGcs } from '@/lib/storage/uploadClient'
import { toast } from 'sonner'
import { resizeImageBlob, getImageDimensions } from '@/lib/imageUtils'
import { Camera, Plus, X, Loader2, AlertCircle, RotateCcw, Image as ImageIcon } from 'lucide-react'
import { TaskCameraDialog, type CapturedLivePhoto, type LivePhotoContext } from '@/components/tasks/TaskCameraDialog'
import { livePhotoApi } from '@/components/tasks/livePhotoApi'
import type { LivePhotoApi } from '@/lib/tasks/livePhotoClient'
import { LIVE_PHOTO_FLOW, formatAccuracy, formatStampTime } from '@/lib/tasks/photoPolicy'

// ── Public shape (stored in output_data / task input_data) ──────────────────
export interface ImageAttachment {
  url:            string
  thumbnailUrl?:  string   // optional — absent in records created before Batch 5C
  path?:          string   // storage path — absent in pre-Batch D records
  thumbnailPath?: string
  fileId?:        string   // task_uploaded_files.id — used to link on submit
  name:           string
  type:           string
  size:           number   // original file size before client compression
  width?:         number
  height?:        number
  // TASK-CAMERA-1: ảnh chụp trực tiếp — chỉ để hiển thị trước khi nộp (url là preview cục bộ). Khi nộp, form chỉ gửi fileId;
  // server tự dựng lại mảng ảnh từ dòng đã xác minh (không tin giá trị ở đây).
  live?:          { accuracyM: number; capturedAtMs: number; expiresAtMs: number | null }
}

// ── Internal per-file upload state ──────────────────────────────────────────
type UploadStatus = 'queued' | 'processing' | 'uploading' | 'done' | 'error'

interface UploadSlot {
  id:       string   // stable UUID key
  file:     File | null   // null ở chế độ chụp trực tiếp (dữ liệu nằm trong `live`)
  name:     string
  preview:  string   // local object URL for instant grid preview
  status:   UploadStatus
  progress: number   // 0–100 (simulated via lifecycle steps)
  error?:   string
  live?:    CapturedLivePhoto   // ảnh + metadata gắn theo ĐÚNG slot này (không lẫn khi upload song song / retry)
}

// ── Constants ────────────────────────────────────────────────────────────────
const MAX_COUNT     = 50
const MAX_PER_IMAGE = 20 * 1024 * 1024   // 20 MB raw; compressed before upload
const CONCURRENCY   = 3
const ORIGINAL_EDGE = 1920               // longest edge of stored original
const THUMB_EDGE    = 400                // longest edge of thumbnail
const JPEG_QUALITY  = 0.82
// Only formats the canvas resize path handles reliably. HEIC/HEIF excluded
// because browser Canvas support is inconsistent.
const ALLOWED_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] as const
type AllowedMime = typeof ALLOWED_TYPES[number]

interface Props {
  taskId:   string
  value:    ImageAttachment[]
  onChange: (atts: ImageAttachment[]) => void
  /**
   * TASK-CAMERA-1: có giá trị ⇒ task yêu cầu ảnh chụp trực tiếp (`photo_policy = live_geo_v1`). Nguồn ảnh DUY NHẤT là camera
   * trong app: không render input chọn tệp / thư viện, không kéo thả, không dán. Hàng đợi, tiến độ, xoá, thử lại dùng chung.
   */
  live?:    LivePhotoContext | null
  /** Thay các lời gọi server của chế độ chụp trực tiếp (fixture / test). Mặc định: server action thật. */
  liveApi?: LivePhotoApi
  /** Khoá thêm / xoá (đang nộp — đóng băng danh sách). */
  disabled?: boolean
  /** Báo cho form: còn ảnh đang xử lý hoặc lỗi chưa thử lại / xoá ⇒ khoá Nộp (chỉ dùng ở chế độ chụp trực tiếp). */
  onBusyChange?: (busy: boolean) => void
}

export function MultiImageUpload({ taskId, value, onChange, live, liveApi, disabled, onBusyChange }: Props) {
  const [slots, setSlots] = useState<UploadSlot[]>([])
  const [cameraOpen, setCameraOpen] = useState(false)
  const galleryRef = useRef<HTMLInputElement>(null)
  const cameraRef  = useRef<HTMLInputElement>(null)
  const isLive = !!live
  const api = liveApi ?? livePhotoApi

  // Always-current refs so async callbacks read the latest prop/state values.
  const valueRef = useRef(value)
  valueRef.current = value
  const slotsRef = useRef(slots)
  slotsRef.current = slots

  // IDs the user cancelled while queued. runQueue checks this before processing
  // each slot so cancelled uploads are skipped even if already in the queue.
  const cancelledRef = useRef<Set<string>>(new Set())

  // Chế độ chụp trực tiếp: hàng chờ + số upload đang chạy (giới hạn CONCURRENCY dù ảnh được thêm từng cái một), bộ huỷ theo slot,
  // và các object URL preview của ảnh đã xong (thu hồi khi xoá / unmount).
  const liveQueueRef  = useRef<UploadSlot[]>([])
  const liveActiveRef = useRef(0)
  const abortRef      = useRef<Map<string, AbortController>>(new Map())
  const liveUrlsRef   = useRef<Set<string>>(new Set())
  const mountedRef    = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    const aborts = abortRef.current, urls = liveUrlsRef.current
    return () => {
      mountedRef.current = false
      aborts.forEach((c) => c.abort())
      urls.forEach((u) => URL.revokeObjectURL(u))
      slotsRef.current.forEach((s) => URL.revokeObjectURL(s.preview))
    }
  }, [])

  // ── slot state helpers ────────────────────────────────────────────────────

  function patchSlot(id: string, patch: Partial<UploadSlot>) {
    setSlots((prev) => prev.map((s) => s.id === id ? { ...s, ...patch } : s))
  }

  /** Remove slots from state and revoke their preview object URLs. */
  function pruneSlots(ids: Set<string>) {
    setSlots((prev) => {
      prev.filter((s) => ids.has(s.id)).forEach((s) => URL.revokeObjectURL(s.preview))
      return prev.filter((s) => !ids.has(s.id))
    })
  }

  function removeSlot(id: string) {
    cancelledRef.current.add(id)  // signal runQueue to skip this slot
    const slot = slotsRef.current.find((s) => s.id === id)
    if (slot?.live) {
      // Huỷ khi đang tải: dừng PUT, báo server bỏ ảnh (object được cron dọn sau). Ảnh khác trong hàng đợi không bị ảnh hưởng.
      abortRef.current.get(id)?.abort()
      void api.discard(slot.live.fileId).catch(() => {})
    }
    pruneSlots(new Set([id]))
  }

  // ── upload logic ──────────────────────────────────────────────────────────

  /** Upload one slot: resize both sizes → upload thumbnail → upload original. */
  async function processSlot(slot: UploadSlot): Promise<ImageAttachment | null> {
    if (slot.live) return processLiveSlot(slot)
    const file = slot.file
    if (!file) return null
    const supabase = createClient()
    patchSlot(slot.id, { status: 'processing', progress: 10 })

    // Session is cached client-side — no network round-trip
    const { data: { session } } = await supabase.auth.getSession()
    const userId = session?.user.id ?? null

    const base      = `tasks/${taskId}/image/${Date.now()}_${slot.id.slice(0, 8)}`
    const origPath  = `${base}_orig.jpg`
    const thumbPath = `${base}_thumb.jpg`

    try {
      // 1. Resize original + thumbnail in parallel (client-side, no network)
      const [origBlob, thumbBlob] = await Promise.all([
        resizeImageBlob(file, ORIGINAL_EDGE, JPEG_QUALITY),
        resizeImageBlob(file, THUMB_EDGE,    JPEG_QUALITY),
      ])
      const dims = await getImageDimensions(thumbBlob)
      patchSlot(slot.id, { progress: 40 })

      // 2-4. Upload thumb + original. Try GCS first (server flag); on 'fallback'
      // use the Supabase path. Both produce: url, thumbUrl, stored keys/paths.
      let url: string, thumbUrl: string, storedOrig: string, storedThumb: string
      let gcsBucket: string | undefined

      const gThumb = await uploadViaGcs(thumbBlob, { purpose: 'task_result', taskId, outputType: 'image', filename: `${slot.id}_thumb.jpg`, contentType: 'image/jpeg' })
      if (gThumb !== 'fallback') {
        if ('error' in gThumb) throw new Error(gThumb.error)
        patchSlot(slot.id, { status: 'uploading', progress: 65 })
        const gOrig = await uploadViaGcs(origBlob, { purpose: 'task_result', taskId, outputType: 'image', filename: `${slot.id}_orig.jpg`, contentType: 'image/jpeg' })
        if (gOrig === 'fallback' || 'error' in gOrig) {
          throw new Error(gOrig !== 'fallback' && 'error' in gOrig ? gOrig.error : 'Tải ảnh gốc thất bại')
        }
        url = gOrig.url; thumbUrl = gThumb.url
        storedOrig = gOrig.key; storedThumb = gThumb.key
        gcsBucket = 'gcs'
        patchSlot(slot.id, { progress: 90 })
      } else {
        // Supabase path
        const { error: te } = await supabase.storage
          .from('task-uploads').upload(thumbPath, thumbBlob, { contentType: 'image/jpeg', upsert: false })
        if (te) throw te
        patchSlot(slot.id, { status: 'uploading', progress: 65 })
        const { error: oe } = await supabase.storage
          .from('task-uploads').upload(origPath, origBlob, { contentType: 'image/jpeg', upsert: false })
        if (oe) {
          supabase.storage.from('task-uploads').remove([thumbPath]).catch(() => {})
          throw oe
        }
        patchSlot(slot.id, { progress: 90 })
        url      = supabase.storage.from('task-uploads').getPublicUrl(origPath).data.publicUrl
        thumbUrl = supabase.storage.from('task-uploads').getPublicUrl(thumbPath).data.publicUrl
        storedOrig = origPath; storedThumb = thumbPath
      }

      // 5. Register metadata — record provider in `bucket` so cleanup deletes from
      // the right place. If insert fails, undo Supabase uploads (GCS orphans are
      // reaped by the cleanup cron's provider-aware delete).
      const { data: fileRecord, error: fileErr } = await supabase
        .from('task_uploaded_files')
        .insert({
          task_id:        taskId,
          path:           storedOrig,
          thumbnail_path: storedThumb,
          mime_type:      'image/jpeg',
          size_bytes:     origBlob.size,
          uploaded_by:    userId,
          ...(gcsBucket ? { bucket: gcsBucket } : {}),
        })
        .select('id')
        .maybeSingle()
      if (fileErr) {
        console.error('[task_uploaded_files] metadata insert:', fileErr.message)
        if (!gcsBucket) supabase.storage.from('task-uploads').remove([origPath, thumbPath]).catch(() => {})
        throw new Error('Không thể lưu metadata ảnh — vui lòng thử lại')
      }
      const fileId = fileRecord?.id ?? undefined

      patchSlot(slot.id, { status: 'done', progress: 100 })

      return {
        url,
        thumbnailUrl:  thumbUrl,
        path:          storedOrig,
        thumbnailPath: storedThumb,
        fileId,
        name:   file.name,
        type:   'image/jpeg',
        size:   file.size,
        width:  dims.width,
        height: dims.height,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      patchSlot(slot.id, { status: 'error', progress: 0, error: msg })
      return null
    }
  }

  /**
   * TASK-CAMERA-1 — tải MỘT ảnh chụp trực tiếp đã được server cấp chỗ: thumbnail → ảnh lớn (khung hình SẠCH, kho chung) → server xác nhận hai
   * object. Thử lại dùng nguyên blob + ID + giờ chụp của slot (không chụp lại, không lấy vị trí mới). Không ghi dòng DB từ client.
   */
  async function processLiveSlot(slot: UploadSlot): Promise<ImageAttachment | null> {
    const p = slot.live!
    const ctrl = new AbortController()
    abortRef.current.set(slot.id, ctrl)
    patchSlot(slot.id, { status: 'processing', progress: 10, error: undefined })
    try {
      const t = await api.upload(p.thumbBlob, { fileId: p.fileId, variant: 'thumb' }, ctrl.signal)
      if ('error' in t) throw new Error(t.error)
      patchSlot(slot.id, { status: 'uploading', progress: 45 })
      const o = await api.upload(p.blob, { fileId: p.fileId, variant: 'orig' }, ctrl.signal)
      if ('error' in o) throw new Error(o.error)
      patchSlot(slot.id, { progress: 85 })
      const c = await api.complete({ flow: LIVE_PHOTO_FLOW, fileId: p.fileId, width: p.width, height: p.height })
      if ('error' in c) throw new Error(c.error)
      if (cancelledRef.current.has(slot.id) || !mountedRef.current) return null
      patchSlot(slot.id, { status: 'done', progress: 100 })
      // Hiển thị trong form = bản xem trước CÓ DẤU trong bộ nhớ (không phải ảnh đã tải lên).
      const url = URL.createObjectURL(p.previewBlob)
      liveUrlsRef.current.add(url)
      return {
        url,
        thumbnailUrl: url,
        fileId: p.fileId,
        name:   slot.name,
        type:   'image/jpeg',
        size:   p.blob.size,
        width:  p.width,
        height: p.height,
        live:   { accuracyM: p.accuracyM, capturedAtMs: p.capturedAtMs, expiresAtMs: p.expiresAtMs },
      }
    } catch (err) {
      if (cancelledRef.current.has(slot.id) || !mountedRef.current) return null
      const aborted = (err as { name?: string } | null)?.name === 'AbortError'
      const msg = aborted ? 'Đã huỷ tải' : err instanceof TypeError ? 'Mất kết nối — bấm thử lại' : err instanceof Error ? err.message : String(err)
      patchSlot(slot.id, { status: 'error', progress: 0, error: msg })
      return null
    } finally {
      abortRef.current.delete(slot.id)
    }
  }

  /** Thêm ảnh đã xong vào `value` (đồng bộ qua ref để hai ảnh xong cùng lúc không ghi đè nhau), giữ thứ tự theo giờ chụp. */
  function commitLive(att: ImageAttachment) {
    const next = [...valueRef.current, att].sort((a, b) => (a.live?.capturedAtMs ?? 0) - (b.live?.capturedAtMs ?? 0))
    valueRef.current = next
    onChange(next)
  }

  function pumpLive() {
    while (liveActiveRef.current < CONCURRENCY && liveQueueRef.current.length > 0) {
      const slot = liveQueueRef.current.shift()!
      if (cancelledRef.current.has(slot.id)) { cancelledRef.current.delete(slot.id); continue }
      liveActiveRef.current++
      void processLiveSlot(slot)
        .then((att) => {
          if (!att) return
          commitLive(att)
          pruneSlots(new Set([slot.id]))
        })
        .finally(() => { liveActiveRef.current--; pumpLive() })
    }
  }

  /** Ảnh vừa được "Dùng ảnh" trong màn camera ⇒ vào hàng đợi tải lên. */
  function addLivePhoto(photo: CapturedLivePhoto) {
    const slot: UploadSlot = {
      id: crypto.randomUUID(), file: null, name: 'Ảnh chụp trực tiếp',
      preview: URL.createObjectURL(photo.previewBlob), status: 'queued', progress: 0, live: photo,
    }
    slotsRef.current = [...slotsRef.current, slot]
    setSlots((prev) => [...prev, slot])
    liveQueueRef.current.push(slot)
    pumpLive()
  }

  /**
   * Run newSlots through processSlot with CONCURRENCY workers.
   * After all workers finish, merge successful results into `value` and remove
   * done slots (+ revoke their object URLs) in a single state update so the
   * slot count never double-counts.
   */
  async function runQueue(newSlots: UploadSlot[]) {
    const completed: ImageAttachment[] = []
    const completedIds = new Set<string>()
    let i = 0

    async function next(): Promise<void> {
      if (i >= newSlots.length) return
      const slot = newSlots[i++]
      if (cancelledRef.current.has(slot.id)) {
        // User cancelled while queued — skip processing, clean up the ref entry.
        cancelledRef.current.delete(slot.id)
        return next()
      }
      const result = await processSlot(slot)
      if (result) {
        completed.push(result)
        completedIds.add(slot.id)
      }
      return next()
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, newSlots.length) }, next))

    if (completed.length > 0) {
      // Flush successful results into parent value …
      onChange([...valueRef.current, ...completed])
      toast.success(`Đã tải lên ${completed.length} ảnh`)
      // … then remove the done slots so they're not counted in the slot grid
      // or the remaining-slot counter.
      pruneSlots(completedIds)
    }
    const failCount = newSlots.length - completed.length
    if (failCount > 0) {
      toast.error(`${failCount} ảnh tải lên thất bại — bấm nút thử lại`)
    }
  }

  async function handleFiles(files: FileList | null) {
    // Chế độ chụp trực tiếp không nhận tệp từ bất kỳ nguồn nào (input không được render; chặn thêm ở đây).
    if (isLive) return
    if (!files || files.length === 0) return

    const fileArr   = Array.from(files)
    // Done slots are pruned from `slots` immediately after merge, so they're
    // NOT in slotsRef.current. remaining = total cap - already committed.
    const remaining = MAX_COUNT - valueRef.current.length
      - slotsRef.current.filter((s) => s.status !== 'done').length

    if (fileArr.length > remaining) {
      toast.error(`Chỉ còn chỗ cho ${remaining} ảnh (tối đa ${MAX_COUNT})`)
      return
    }

    const valid = fileArr.filter((f) => {
      if (!ALLOWED_TYPES.includes(f.type.toLowerCase() as AllowedMime)) {
        toast.error(`${f.name}: chỉ hỗ trợ jpg, png, webp`)
        return false
      }
      if (f.size > MAX_PER_IMAGE) {
        toast.error(`${f.name}: tối đa 20MB/ảnh`)
        return false
      }
      return true
    })
    if (!valid.length) return

    const newSlots: UploadSlot[] = valid.map((f) => ({
      id:       crypto.randomUUID(),
      file:     f,
      name:     f.name,
      preview:  URL.createObjectURL(f),
      status:   'queued' as UploadStatus,
      progress: 0,
    }))

    setSlots((prev) => [...prev, ...newSlots])
    if (galleryRef.current) galleryRef.current.value = ''
    if (cameraRef.current)  cameraRef.current.value  = ''

    await runQueue(newSlots)
  }

  async function retrySlot(slot: UploadSlot) {
    patchSlot(slot.id, { status: 'queued', progress: 0, error: undefined })
    if (slot.live) {
      liveQueueRef.current.push({ ...slot, status: 'queued', progress: 0, error: undefined })
      pumpLive()
      return
    }
    const result = await processSlot({ ...slot, status: 'queued', progress: 0, error: undefined })
    if (result) {
      // Use functional-style update via valueRef so concurrent retries don't
      // overwrite each other — each retry always appends to the latest value.
      onChange([...valueRef.current, result])
      pruneSlots(new Set([slot.id]))
    }
  }

  function removeValue(i: number) {
    const att = valueRef.current[i]
    if (att?.live) {
      // Ảnh trực tiếp đã tải xong nhưng người nộp bỏ: báo server (không nộp được nữa, cron dọn object), thu hồi preview cục bộ.
      if (att.fileId) void api.discard(att.fileId).catch(() => {})
      if (liveUrlsRef.current.delete(att.url)) URL.revokeObjectURL(att.url)
    }
    const next = valueRef.current.filter((_, idx) => idx !== i)
    valueRef.current = next
    onChange(next)
  }

  // ── derived ───────────────────────────────────────────────────────────────
  const activeSlots  = slots.filter((s) => s.status !== 'done')
  const isUploading  = slots.some((s) => s.status === 'processing' || s.status === 'uploading')
  const totalVisible = value.length + activeSlots.length
  const canAdd       = totalVisible < MAX_COUNT

  const busy = activeSlots.length > 0
  const onBusyRef = useRef(onBusyChange)
  onBusyRef.current = onBusyChange
  useEffect(() => { onBusyRef.current?.(busy) }, [busy])

  // ── render: chụp trực tiếp (TASK-CAMERA-1) ────────────────────────────────
  if (live) {
    const errorCount = activeSlots.filter((s) => s.status === 'error').length
    const tile = 'relative aspect-square overflow-hidden rounded border bg-muted'
    const removeBtn = 'absolute right-0 top-0 flex min-h-[44px] min-w-[44px] items-start justify-end p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'
    const removeDot = 'flex size-6 items-center justify-center rounded-full bg-black/65 text-white'
    return (
      <div className="space-y-2" data-testid="live-photo-upload" data-busy={busy ? '1' : '0'}>
        {(value.length > 0 || activeSlots.length > 0) && (
          <div className="grid grid-cols-2 items-start gap-2 sm:grid-cols-3">
            {value.map((att, i) => (
              <div key={att.fileId ?? i} className="min-w-0 space-y-1" data-testid="live-photo-done">
                <div className={tile}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={att.thumbnailUrl ?? att.url} alt={att.name} className="h-full w-full object-cover" />
                  <button type="button" aria-label="Xoá ảnh" disabled={disabled} onClick={() => removeValue(i)} className={removeBtn}>
                    <span className={removeDot}><X aria-hidden="true" className="size-3.5" /></span>
                  </button>
                </div>
                {/* Dòng dưới ảnh: giờ chụp + sai số do máy báo — không che dấu in trên ảnh. Không có nhãn gần / xa (không đối chiếu nhà thuốc). */}
                {att.live && (
                  <p className="text-xs text-muted-foreground" data-testid="live-photo-meta">
                    {formatStampTime(att.live.capturedAtMs).slice(12, 20)} · {formatAccuracy(att.live.accuracyM)}
                  </p>
                )}
              </div>
            ))}
            {activeSlots.map((slot) => (
              <div key={slot.id} className={tile} data-testid="live-photo-slot" data-status={slot.status}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={slot.preview} alt={slot.name} className="h-full w-full object-cover" />
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/55 px-1 text-center text-white">
                  {slot.status === 'error' ? (
                    <>
                      <AlertCircle aria-hidden="true" className="size-4" />
                      <span className="line-clamp-2 text-[11px] leading-tight">{slot.error ?? 'Tải lên lỗi'}</span>
                      <button
                        type="button"
                        onClick={() => void retrySlot(slot)}
                        disabled={disabled}
                        className="inline-flex min-h-[44px] items-center gap-1 rounded bg-white/20 px-2 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <RotateCcw aria-hidden="true" className="size-3.5" /> Thử lại
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                      <span className="text-[11px]">{slot.status === 'queued' ? 'Chờ tải' : `${slot.progress}%`}</span>
                    </>
                  )}
                </div>
                <button type="button" aria-label={slot.status === 'error' ? 'Xoá ảnh lỗi' : 'Huỷ tải ảnh'} disabled={disabled} onClick={() => removeSlot(slot.id)} className={removeBtn}>
                  <span className={removeDot}><X aria-hidden="true" className="size-3.5" /></span>
                </button>
              </div>
            ))}
          </div>
        )}

        {canAdd && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setCameraOpen(true)}
            data-testid="live-photo-open"
            className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-md border-2 border-dashed px-3 py-3 text-sm font-medium text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            <Camera aria-hidden="true" className="size-4" />
            {totalVisible === 0 ? 'Chụp ảnh có vị trí' : 'Chụp thêm ảnh'}
          </button>
        )}

        <p className="text-xs text-muted-foreground">
          Giờ chụp, vị trí máy và tên nhà thuốc được giao sẽ được in lên ảnh. Chỉ nhận ảnh chụp trực tiếp tại đây — không chọn ảnh có sẵn trong máy. Ảnh chưa nộp sau 24 giờ phải chụp lại.
        </p>

        {(value.length > 0 || activeSlots.length > 0) && (
          <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="live-photo-summary">
            {value.length}/{MAX_COUNT} ảnh sẵn sàng nộp
            {activeSlots.length - errorCount > 0 && ` · ${activeSlots.length - errorCount} đang tải lên`}
            {errorCount > 0 && ` · ${errorCount} ảnh lỗi — thử lại hoặc xoá để nộp`}
          </p>
        )}

        {cameraOpen && (
          <TaskCameraDialog
            context={live}
            api={api}
            remaining={MAX_COUNT - totalVisible}
            onAccept={addLivePhoto}
            onClose={() => setCameraOpen(false)}
          />
        )}
      </div>
    )
  }

  // ── render ────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-2">
      {/* Committed images (already in value — uploaded & saved) */}
      {value.length > 0 && (
        <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-5">
          {value.map((att, i) => (
            <div key={i} className="relative group aspect-square rounded border overflow-hidden bg-muted">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={att.thumbnailUrl ?? att.url}
                alt={att.name}
                className="w-full h-full object-cover"
                loading="lazy"
              />
              <button
                type="button"
                aria-label="Xóa ảnh"
                onClick={() => removeValue(i)}
                className="absolute top-1 right-1 bg-black/60 text-white rounded-full p-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* In-progress upload slots (queued / processing / uploading / error) */}
      {activeSlots.length > 0 && (
        <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-5">
          {activeSlots.map((slot) => (
            <div key={slot.id} className="relative aspect-square rounded border overflow-hidden bg-muted">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={slot.preview} alt={slot.name} className="w-full h-full object-cover" />

              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/50">
                {slot.status === 'error' ? (
                  <>
                    <AlertCircle className="h-4 w-4 text-red-400" />
                    <button
                      type="button"
                      onClick={() => retrySlot(slot)}
                      className="mt-1 flex items-center gap-0.5 text-[10px] text-white bg-black/40 px-1.5 py-0.5 rounded hover:bg-black/60"
                    >
                      <RotateCcw className="h-2.5 w-2.5" />
                      Thử lại
                    </button>
                  </>
                ) : (
                  <>
                    <Loader2 className="h-4 w-4 text-white animate-spin" />
                    <span className="text-[10px] text-white mt-0.5">{slot.progress}%</span>
                  </>
                )}
              </div>

              {(slot.status === 'queued' || slot.status === 'error') && (
                <button
                  type="button"
                  aria-label="Huỷ"
                  onClick={() => removeSlot(slot.id)}
                  className="absolute top-1 right-1 bg-black/60 text-white rounded-full p-0.5"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {canAdd && (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={isUploading}
            onClick={() => galleryRef.current?.click()}
            className="flex-1 flex items-center justify-center gap-2 border-2 border-dashed rounded-md py-3 text-sm text-muted-foreground hover:bg-muted/40 transition-colors disabled:opacity-50"
          >
            {isUploading ? (
              <><Loader2 className="h-4 w-4 animate-spin" /> Đang tải lên...</>
            ) : (
              <><Plus className="h-4 w-4" />{value.length === 0 ? 'Chọn ảnh' : 'Thêm ảnh'}</>
            )}
          </button>
          <button
            type="button"
            disabled={isUploading}
            onClick={() => cameraRef.current?.click()}
            title="Chụp ảnh"
            aria-label="Chụp ảnh bằng camera"
            className="flex items-center justify-center gap-1.5 border rounded-md px-3 text-sm text-muted-foreground hover:bg-muted/40 transition-colors disabled:opacity-50"
          >
            <Camera className="h-4 w-4" />
          </button>
        </div>
      )}

      {value.length === 0 && activeSlots.length === 0 && (
        <p className="text-xs text-muted-foreground flex items-center gap-1">
          <ImageIcon className="h-3.5 w-3.5" />
          Tối đa {MAX_COUNT} ảnh · jpg, png, webp · ảnh sẽ được nén tự động
        </p>
      )}

      {(value.length > 0 || activeSlots.length > 0) && (
        <p className="text-xs text-muted-foreground">
          {value.length}/{MAX_COUNT} ảnh cho lần nộp này
          {activeSlots.length > 0 && ` · ${activeSlots.length} đang tải lên`}
        </p>
      )}

      {/* Gallery picker — explicit MIME list for browser filter dialog */}
      <input
        ref={galleryRef}
        type="file"
        multiple
        accept="image/jpeg,image/jpg,image/png,image/webp"
        aria-label="Chọn ảnh từ thư viện"
        className="hidden"
        onChange={(e) => handleFiles(e.target.files)}
        disabled={isUploading}
      />
      {/* Camera capture — keep image/* so iOS shows the camera option */}
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        aria-label="Chụp ảnh bằng camera"
        className="hidden"
        onChange={(e) => handleFiles(e.target.files)}
        disabled={isUploading}
      />
    </div>
  )
}
