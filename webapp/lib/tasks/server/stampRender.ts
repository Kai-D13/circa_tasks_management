import 'server-only'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import opentype from 'opentype.js'
import { layoutStamp, type StampLines } from '@/lib/tasks/photoPolicy'

// TASK-CAMERA-1 (PM 18/12/2026 §2.4) — ghép dấu ba dòng (giờ VN · vị trí máy ± sai số · nhà thuốc được giao) lên JPEG SẠCH khi
// người có quyền xem / tải qua app. Bản có dấu chỉ tồn tại trong bộ nhớ của lượt trả về — không ghi lại lên GCS.
// Chữ được dựng thành đường vẽ (path) từ font đi kèm repo (Be Vietnam Pro, OFL) ⇒ không phụ thuộc font hệ thống của container
// (Docker alpine không có font). Bố cục dùng CHUNG layoutStamp với bản xem trước của trình duyệt.

const FONT_FILE = path.join(process.cwd(), 'lib', 'tasks', 'server', 'fonts', 'BeVietnamPro-SemiBold.ttf')
/** Trần cạnh ảnh nhận ghép dấu — ảnh do app tạo ≤ 1.920 px; chặn ảnh lạ làm tốn bộ nhớ. */
const MAX_EDGE = 4096
const JPEG_QUALITY = 86

let font: opentype.Font | null = null
function stampFont(): opentype.Font {
  if (!font) {
    const buf = fs.readFileSync(FONT_FILE)
    font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  }
  return font
}

/** Đo bề rộng chuỗi theo font dấu (px) — dùng cho layoutStamp. */
export function measureStampText(fontPx: number, s: string): number {
  return stampFont().getAdvanceWidth(s, fontPx)
}

/** SVG dải dấu (nền tối + chữ dạng path) đúng bề rộng ảnh. */
export function stampBandSvg(width: number, height: number, lines: StampLines): { svg: string; band: number } {
  const f = stampFont()
  const layout = layoutStamp(width, height, lines, measureStampText)
  const band = Math.min(layout.bandHeight, height)
  const top = layout.padding + Math.round((layout.lineHeight - layout.fontPx) / 2)
  // Canvas của trình duyệt vẽ với textBaseline 'top' (đỉnh khung em); quy đổi sang baseline của font.
  const ascent = (f.ascender / f.unitsPerEm) * layout.fontPx
  const paths = layout.lines.map((l, i) => f.getPath(l, layout.padding, top + i * layout.lineHeight + ascent, layout.fontPx).toPathData(2))
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${band}" viewBox="0 0 ${width} ${band}">`
    + `<rect x="0" y="0" width="${width}" height="${band}" fill="#000000" fill-opacity="0.66"/>`
    + paths.map((d) => `<path d="${d}" fill="#ffffff"/>`).join('')
    + `</svg>`
  return { svg, band }
}

/**
 * JPEG sạch → JPEG có dấu ở đáy. Đầu ra không mang metadata (sharp bỏ EXIF / ICC mặc định). Ném lỗi nếu đầu vào không phải JPEG
 * hợp lệ hoặc quá cỡ — route trả lỗi an toàn, không bao giờ trả ảnh thiếu dấu thay thế.
 */
export async function renderStampedJpeg(clean: Buffer, lines: StampLines): Promise<Buffer> {
  const img = sharp(clean, { failOn: 'error', limitInputPixels: MAX_EDGE * MAX_EDGE })
  const meta = await img.metadata()
  if (meta.format !== 'jpeg' || !meta.width || !meta.height) throw new Error('Ảnh không phải JPEG hợp lệ')
  if (meta.width > MAX_EDGE || meta.height > MAX_EDGE) throw new Error('Ảnh vượt kích thước cho phép')
  // Ảnh do canvas xuất không có EXIF orientation; nếu có thì xoay trước (rotate() chạy trước composite) để dấu luôn ở đáy khung nhìn.
  const swap = (meta.orientation ?? 1) >= 5
  const width = swap ? meta.height : meta.width
  const height = swap ? meta.width : meta.height
  const { svg, band } = stampBandSvg(width, height, lines)
  return img
    .rotate()
    .composite([{ input: Buffer.from(svg), top: height - band, left: 0 }])
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer()
}
