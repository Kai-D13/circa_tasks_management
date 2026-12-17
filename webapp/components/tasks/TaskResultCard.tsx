'use client'

import { useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { StatusBadge } from '@/components/ds/StatusBadge'
import { formatShiftTime } from '@/lib/dateUtils'
import {
  formatAccuracy, formatStampTime, isLivePhotoPolicy,
} from '@/lib/tasks/photoPolicy'
import { Download, Eye, Maximize2, X, ChevronLeft, ChevronRight } from 'lucide-react'

export const OUTPUT_LABEL: Record<string, string> = {
  image: 'Ảnh',
  video: 'Video',
  file:  'File đính kèm',
  text:  'Ghi chú văn bản',
}

function getFileName(url: string): string {
  try {
    return decodeURIComponent(url.split('/').pop()?.split('?')[0] ?? url)
  } catch {
    return url.split('/').pop() ?? url
  }
}

export interface TaskResult {
  id: string
  submitted_at: string
  output_data: Record<string, unknown>
  submitter_name: string | null
  performer_name?: string | null
  submitted_by?: string | null
  performed_by?: string | null
}

// ── Image attachment shape (Batch 5C+: has thumbnailUrl; pre-5C: only url) ──
// TASK-CAMERA-1: ảnh chụp trực tiếp có thêm `live` — metadata do SERVER ghi lúc nhận ảnh (rpc_submit_task_result dựng lại mảng,
// không lấy từ client). Dữ liệu cũ không có `live` ⇒ hiển thị như trước. Phạm vi r2.1: không có trạng thái gần / xa hay khoảng
// cách — vị trí máy chỉ nằm trên ảnh (dấu in), metadata chỉ có giờ chụp và sai số do máy báo.
interface ImgAtt {
  url: string
  thumbnailUrl?: string
  name: string
  live?: {
    policy?: string
    accuracyM?: number
    capturedAt?: string
    receivedAt?: string
  }
}

interface LiveInfo { accuracyM: number | null; capturedAtMs: number | null }

function liveInfo(att: ImgAtt | null | undefined): LiveInfo | null {
  const l = att?.live
  if (!l || typeof l !== 'object' || !isLivePhotoPolicy(l.policy)) return null
  const t = l.capturedAt ? Date.parse(l.capturedAt) : NaN
  return {
    accuracyM: typeof l.accuracyM === 'number' && Number.isFinite(l.accuracyM) ? l.accuracyM : null,
    capturedAtMs: Number.isFinite(t) ? t : null,
  }
}

/** Ảnh trực tiếp đọc qua route có kiểm quyền của app; `dl=1` ⇒ tải JPEG có dấu về máy. */
function downloadHref(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}dl=1`
}

function LiveMeta({ info, className }: { info: LiveInfo; className?: string }) {
  return (
    <div className={className}>
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusBadge tone="info" size="sm">Chụp trực tiếp</StatusBadge>
        {info.accuracyM !== null && <span className="text-xs">Sai số vị trí {formatAccuracy(info.accuracyM)}</span>}
      </div>
      {info.capturedAtMs !== null && <p className="mt-0.5 text-xs opacity-80">Chụp {formatStampTime(info.capturedAtMs)}</p>}
    </div>
  )
}

// ── Lightbox ─────────────────────────────────────────────────────────────────
function ImageLightbox({ images, initial, onClose }: {
  images: ImgAtt[]
  initial: number
  onClose: () => void
}) {
  const [idx, setIdx] = useState(initial)
  const img = images[idx]
  const info = liveInfo(img)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/90"
      onClick={onClose}
    >
      {/* Close */}
      <button
        type="button"
        onClick={onClose}
        aria-label="Đóng"
        className="absolute top-4 right-4 text-white/70 hover:text-white"
      >
        <X className="h-6 w-6" />
      </button>

      {/* Prev */}
      {images.length > 1 && (
        <button
          type="button"
          aria-label="Ảnh trước"
          onClick={(e) => { e.stopPropagation(); setIdx((i) => (i - 1 + images.length) % images.length) }}
          className="absolute left-4 text-white/70 hover:text-white p-2"
        >
          <ChevronLeft className="h-7 w-7" />
        </button>
      )}

      {/* Image */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={img.url}
        src={img.url}
        alt={img.name}
        onClick={(e) => e.stopPropagation()}
        className={`${info ? 'max-h-[78vh]' : 'max-h-[90vh]'} max-w-[90vw] object-contain rounded shadow-2xl`}
      />

      {/* Next */}
      {images.length > 1 && (
        <button
          type="button"
          aria-label="Ảnh tiếp"
          onClick={(e) => { e.stopPropagation(); setIdx((i) => (i + 1) % images.length) }}
          className="absolute right-4 text-white/70 hover:text-white p-2"
        >
          <ChevronRight className="h-7 w-7" />
        </button>
      )}

      {/* TASK-CAMERA-1: giờ chụp + sai số + tải JPEG có dấu của ảnh đang xem */}
      {info && (
        <div
          onClick={(e) => e.stopPropagation()}
          data-testid="live-photo-lightbox-meta"
          className="absolute inset-x-0 bottom-9 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 text-white"
        >
          <LiveMeta info={info} />
          <span className="flex items-center gap-2">
            {/* Mở tab riêng để xem đủ độ phân giải (đọc rõ dấu in) — vẫn qua route kiểm quyền của app. */}
            <a
              href={img.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded bg-white/15 px-3 text-[13px] font-medium hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Maximize2 aria-hidden="true" className="size-4" /> Mở cỡ đầy đủ
            </a>
            <a
              href={downloadHref(img.url)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded bg-white/15 px-3 text-[13px] font-medium hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Download aria-hidden="true" className="size-4" /> Tải ảnh
            </a>
          </span>
        </div>
      )}

      {/* Counter */}
      {images.length > 1 && (
        <span className="absolute bottom-4 text-xs text-white/60">
          {idx + 1} / {images.length}
        </span>
      )}
    </div>
  )
}

// ── Image output in result dialog ─────────────────────────────────────────────
function ImageOutput({ val }: { val: unknown }) {
  const [lightbox, setLightbox] = useState<number | null>(null)

  // New format: array of attachment objects
  if (Array.isArray(val) && val.length > 0) {
    const imgs = val as ImgAtt[]

    // TASK-CAMERA-1: có ảnh trực tiếp ⇒ mỗi ảnh một dòng kèm giờ chụp, sai số và nút tải ảnh có dấu.
    if (imgs.some((a) => liveInfo(a))) {
      return (
        <>
          <p className="text-xs text-muted-foreground" data-testid="live-photo-note">
            Giờ chụp, vị trí máy và nhà thuốc được giao in ngay trên ảnh — mở hoặc tải ảnh để xem. Vị trí là ước lượng của thiết bị; tên nhà thuốc là nơi task được giao, không xác nhận người chụp có mặt tại đó.
          </p>
          <ul className="space-y-2">
            {imgs.map((att, i) => {
              const info = liveInfo(att)
              return (
                <li key={i} className="flex items-center gap-3 rounded-md border p-2" data-testid="live-photo-row">
                  <button
                    type="button"
                    onClick={() => setLightbox(i)}
                    aria-label={`Xem ảnh ${i + 1}`}
                    className="size-20 shrink-0 overflow-hidden rounded border bg-muted hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={att.thumbnailUrl ?? att.url} alt={att.name} className="h-full w-full object-cover" loading="lazy" />
                  </button>
                  <div className="min-w-0 flex-1">
                    {info ? <LiveMeta info={info} className="text-foreground" /> : <p className="text-xs text-muted-foreground">Ảnh không có dữ liệu chụp trực tiếp</p>}
                  </div>
                  <a
                    href={downloadHref(att.url)}
                    aria-label={`Tải ảnh ${i + 1}`}
                    className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Download aria-hidden="true" className="size-4" />
                  </a>
                </li>
              )
            })}
          </ul>
          {lightbox !== null && (
            <ImageLightbox images={imgs} initial={lightbox} onClose={() => setLightbox(null)} />
          )}
        </>
      )
    }

    return (
      <>
        <div className="grid grid-cols-3 gap-1.5">
          {imgs.map((att, i) => (
            <button
              key={i}
              type="button"
              onClick={() => setLightbox(i)}
              className="aspect-square rounded border overflow-hidden bg-muted hover:opacity-90 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={att.name}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={att.thumbnailUrl ?? att.url}
                alt={att.name}
                className="w-full h-full object-cover"
                loading="lazy"
              />
            </button>
          ))}
        </div>
        {lightbox !== null && (
          <ImageLightbox images={imgs} initial={lightbox} onClose={() => setLightbox(null)} />
        )}
      </>
    )
  }

  // Legacy format: single string URL
  if (typeof val === 'string') {
    return (
      <a href={val} target="_blank" rel="noreferrer" className="block group">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={val}
          alt={getFileName(val)}
          className="w-full max-h-64 rounded-md border object-contain bg-muted group-hover:opacity-90 transition-opacity"
        />
        <span className="text-xs text-primary mt-1 block break-all">{getFileName(val)}</span>
      </a>
    )
  }
  return null
}

function OutputItem({ outputKey, val }: { outputKey: string; val: unknown }) {
  if (outputKey === 'image') {
    return <ImageOutput val={val} />
  }
  if (typeof val !== 'string') return null

  if (outputKey === 'video') {
    return (
      <a href={val} target="_blank" rel="noreferrer"
        className="flex items-center gap-1.5 text-sm text-primary underline underline-offset-2 break-all">
        {getFileName(val)}
      </a>
    )
  }
  if (outputKey === 'file') {
    return (
      <a href={val} download={getFileName(val)}
        className="flex items-center gap-1.5 text-sm text-primary underline underline-offset-2 break-all">
        {getFileName(val)}
      </a>
    )
  }
  return <p className="text-sm whitespace-pre-wrap leading-relaxed">{val}</p>
}

function withoutLiveMeta(output: Record<string, unknown>): Record<string, unknown> {
  const img = output['image']
  if (!Array.isArray(img) || !img.some((a) => a && typeof a === 'object' && 'live' in a)) return output
  return { ...output, image: img.map((a) => { if (!a || typeof a !== 'object') return a; const { live: _drop, ...rest } = a as Record<string, unknown>; void _drop; return rest }) }
}

function imageCount(val: unknown): number {
  if (Array.isArray(val)) return val.length
  if (typeof val === 'string' && val) return 1
  return 0
}

/**
 * `live`: task ghim `photo_policy = live_geo_v1` (server biết) ⇒ mảng ảnh do rpc_submit_task_result dựng lại từ dòng đã xác minh.
 * Task thường thì `output_data` là dữ liệu client gửi — KHÔNG tin trường `live` trong đó (gỡ trước khi hiển thị), nếu không người
 * nộp có thể tự gắn nhãn "Chụp trực tiếp" cho ảnh thường.
 */
export function TaskResultCard({ result: rawResult, live = false }: { result: TaskResult; live?: boolean }) {
  const result: TaskResult = live ? rawResult : { ...rawResult, output_data: withoutLiveMeta(rawResult.output_data) }
  const outputKeys = Object.keys(result.output_data)

  // Ưu tiên hiển thị người thực hiện thật; fallback về tài khoản submit
  const displayName = result.performer_name ?? result.submitter_name ?? '—'
  // So sánh bằng ID để tránh false positive khi 2 người trùng tên
  const showSubmitAccount =
    result.performed_by &&
    result.submitted_by &&
    result.performed_by !== result.submitted_by

  // TASK-CAMERA-1: kết quả có ảnh chụp trực tiếp ⇒ ghi rõ giờ nộp là giờ máy chủ, giờ chụp in trên từng ảnh.
  const rawImages = result.output_data['image']
  const isLiveResult = Array.isArray(rawImages) && (rawImages as ImgAtt[]).some((a) => !!liveInfo(a))

  return (
    <Dialog>
      <DialogTrigger
        className="w-full text-left rounded-md border px-3 py-2.5 hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-medium truncate">
              {displayName}
            </span>
            <div className="flex gap-1 flex-wrap">
              {outputKeys.map((k) => {
                const val = result.output_data[k]
                const label = k === 'image'
                  ? `${OUTPUT_LABEL[k]} (${imageCount(val)})`
                  : (OUTPUT_LABEL[k] ?? k)
                return (
                  <span key={k} className="text-xs bg-primary/10 text-primary px-1.5 py-0.5 rounded-sm font-medium">
                    {label}
                  </span>
                )
              })}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 text-muted-foreground">
            <span className="text-xs">{formatShiftTime(result.submitted_at, true)}</span>
            <Eye className="h-3.5 w-3.5" />
          </div>
        </div>
      </DialogTrigger>

      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            Kết quả nộp — {displayName}
          </DialogTitle>
        </DialogHeader>

        <div className="-mt-2 space-y-0.5">
          <p className="text-xs text-muted-foreground">
            {isLiveResult ? `${formatShiftTime(result.submitted_at)} (giờ máy chủ ghi) · giờ chụp in trên từng ảnh` : formatShiftTime(result.submitted_at)}
          </p>
          {showSubmitAccount && (
            <p className="text-xs text-muted-foreground">
              Tài khoản nộp: <span className="text-foreground">{result.submitter_name}</span>
            </p>
          )}
        </div>

        <div className="space-y-4 mt-1 max-h-[60vh] overflow-y-auto pr-1">
          {outputKeys.map((key) => (
            <div key={key} className="space-y-1.5">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                {OUTPUT_LABEL[key] ?? key}
              </p>
              <OutputItem outputKey={key} val={result.output_data[key]} />
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
