import crypto from 'node:crypto'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import sharp from 'sharp'

// Ba module dưới đây mở đầu bằng `import 'server-only'` — gói này chỉ phân giải được trong bundle server của Next. Để CHẠY
// THẬT mã server trong runner (thay vì chỉ khoá nguồn), riêng file này trỏ 'server-only' về bản rỗng do chính Next phát hành,
// nạp module bằng require rồi trả hook về như cũ. Không đổi gì ở mã sản phẩm; chữ `import 'server-only'` vẫn được khoá bên dưới.
type ResolveFn = (this: unknown, request: string, ...rest: unknown[]) => string
const M = Module as unknown as { _resolveFilename: ResolveFn }
const origResolve = M._resolveFilename
const SERVER_ONLY_STUB = require.resolve('next/dist/compiled/server-only/empty')
M._resolveFilename = function (request, ...rest) { return request === 'server-only' ? SERVER_ONLY_STUB : origResolve.call(this, request, ...rest) }
/* eslint-disable @typescript-eslint/no-require-imports */
const {
  LIVE_BUCKET_MARKER, LiveStorageConfigError, createLiveUploadSession, deleteLiveObjectAtGeneration, fetchLiveObject,
  getLiveObjectMeta, isLiveKey, isLiveStorageReady, livePairProblem, purgeLivePair,
} = require('../lib/storage/gcsLive') as typeof import('../lib/storage/gcsLive')
const gcsPublic = require('../lib/storage/gcs') as typeof import('../lib/storage/gcs')
const { LIVE_PHOTO_MAX_BYTES, LIVE_THUMB_MAX_BYTES, TASK_RESULT_PUBLIC_BASE, UUID_RE, livePhotoUrl, newLivePhotoKeys, inspectJpegHead, JPEG_HEAD_BYTES } =
  require('../lib/tasks/server/livePhoto') as typeof import('../lib/tasks/server/livePhoto')
const { shapeTaskRows } = require('../lib/export/taskRows') as typeof import('../lib/export/taskRows')
/* eslint-enable @typescript-eslint/no-require-imports */
M._resolveFilename = origResolve

// TASK-CAMERA-1 (phạm vi r2.1; PM 18/12/2026 — mig 135) — tầng SERVER không cần DB / kho thật: module kho ảnh trực tiếp ở bucket
// chung (GCS giả bằng fetch thay thế, 0 request mạng), object key, link xuất Excel, và các khoá nguồn (source lock) cho những điều
// kiện bảo mật chỉ kiểm được bằng đọc mã. Route xem ảnh có dấu chạy thật ở e2e/task-camera-photo-route-unit.spec.ts.
// Đường thật qua DB có 135 + GCS thật: CHƯA kiểm được trên máy Dev (xem báo cáo candidate).

const ROOT = path.resolve(__dirname, '..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | null }
const realFetch = globalThis.fetch
const ENV_KEYS = ['STORAGE_PROVIDER', 'GCS_BUCKET', 'GCS_SA_KEY', 'GCS_PUBLIC_BASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}
let seen: Seen[] = []
let respond: (req: Seen) => Response = () => new Response('unexpected', { status: 500 })

const SA_KEY = (() => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  return JSON.stringify({ client_email: 'qa-task-camera@example.invalid', project_id: 'qa', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) })
})()

test.describe('TASK-CAMERA-1 · server (kho ảnh trực tiếp ở bucket chung, key, export) @desktop', () => {
  test.describe.configure({ mode: 'serial' })

  test.beforeAll(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => { headers[k] = v })
      const req: Seen = { url, method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : null }
      if (url.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'tok-qa', expires_in: 3600 })
      seen.push(req)
      return respond(req)
    }) as typeof fetch
  })
  test.afterAll(() => {
    globalThis.fetch = realFetch
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
  })
  test.beforeEach(() => {
    seen = []
    respond = () => new Response('unexpected', { status: 500 })
    process.env.STORAGE_PROVIDER = 'gcs'
    process.env.GCS_BUCKET = 'qa-public'
    process.env.GCS_SA_KEY = SA_KEY
  })

  const TASK = '11111111-1111-4111-8111-111111111111', FILE = '22222222-2222-4222-8222-222222222222'
  const KEY = `task-photos/${TASK}/${FILE}/0123456789abcdef_orig.jpg`

  test('thiếu / sai cấu hình ⇒ ném lỗi cấu hình, không gọi kho; key ngoài đúng mẫu ảnh trực tiếp ⇒ từ chối trước khi gọi mạng', async () => {
    delete process.env.GCS_BUCKET
    expect(isLiveStorageReady()).toBe(false)
    await expect(createLiveUploadSession(KEY, 'image/jpeg', 'https://x.invalid', 10)).rejects.toBeInstanceOf(LiveStorageConfigError)
    process.env.GCS_BUCKET = '   '
    expect(isLiveStorageReady()).toBe(false)
    await expect(getLiveObjectMeta(KEY)).rejects.toBeInstanceOf(LiveStorageConfigError)
    await expect(fetchLiveObject(KEY, '1')).rejects.toBeInstanceOf(LiveStorageConfigError)
    process.env.GCS_BUCKET = 'qa-public'
    process.env.STORAGE_PROVIDER = 'supabase'
    expect(isLiveStorageReady()).toBe(false)                               // không dùng GCS ⇒ không bật được ảnh trực tiếp
    process.env.STORAGE_PROVIDER = 'gcs'
    process.env.GCS_SA_KEY = 'khong-phai-json'
    expect(isLiveStorageReady()).toBe(false)
    await expect(createLiveUploadSession(KEY, 'image/jpeg', 'https://x.invalid', 10)).rejects.toBeInstanceOf(LiveStorageConfigError)
    process.env.GCS_SA_KEY = SA_KEY
    expect(isLiveStorageReady()).toBe(true)
    // Mẫu key: chỉ đúng task-photos/<uuid>/<uuid>/<16 hex>_(orig|thumb).jpg — không nhận key của task thường, traversal, tên lạ.
    for (const bad of ['tasks/t/image/x.jpg', `task-photos/${TASK}/${FILE}/../x_orig.jpg`, `task-photos/${TASK}/${FILE}/0123456789abcdef_orig.png`,
      `task-photos/${TASK}/${FILE}/0123456789ABCDEF_orig.jpg`, `/task-photos/${TASK}/${FILE}/0123456789abcdef_orig.jpg`, `task-photos/x/${FILE}/0123456789abcdef_thumb.jpg`]) {
      expect(isLiveKey(bad), bad).toBe(false)
      await expect(createLiveUploadSession(bad, 'image/jpeg', 'https://x.invalid', 10), bad).rejects.toThrow('Key ngoài vùng ảnh trực tiếp')
      await expect(deleteLiveObjectAtGeneration(bad, '1'), bad).rejects.toThrow('Key ngoài vùng ảnh trực tiếp')
      await expect(fetchLiveObject(bad, '1'), bad).rejects.toThrow('Key ngoài vùng ảnh trực tiếp')
    }
    expect(isLiveKey(KEY.replace('_orig', '_thumb'))).toBe(true)
    expect(seen).toEqual([])
    expect(LIVE_BUCKET_MARKER).toBe('gcs-pub-live')
  })

  test('tách đường: upload / xoá của task thường KHÔNG ghi hay xoá được object dưới task-photos/ (0 request mạng)', async () => {
    await expect(gcsPublic.createResumableUploadSession(KEY, 'image/jpeg', 'https://x.invalid', 10)).rejects.toThrow('vùng ảnh chụp trực tiếp')
    await expect(gcsPublic.createResumableUploadSession('/task-photos/a.jpg', 'image/jpeg', 'https://x.invalid', 10)).rejects.toThrow('vùng ảnh chụp trực tiếp')
    await expect(gcsPublic.deleteObject(KEY)).rejects.toThrow('vùng ảnh chụp trực tiếp')
    expect(seen).toEqual([])
    // Mọi key upload thường do createUploadUrl cấp đều có tiền tố khác (tasks/, task-inputs/, prescriptions/, …).
    const up = read('app/actions/uploads.ts')
    const keyLines = up.split('\n').filter((l) => /^\s*key = `/.test(l))
    expect(keyLines.length).toBeGreaterThanOrEqual(6)
    for (const l of keyLines) expect(l, l).toMatch(/^\s*key = `(tasks|task-inputs|prescriptions|prescription-care|announcement_assets|fs-products)\//)
  })

  test('phiên upload: bucket chung, resumable, ifGenerationMatch=0 (không ghi đè), ràng MIME + cỡ, metadata không mang thông tin chụp', async () => {
    respond = () => new Response(null, { status: 200, headers: { location: 'https://storage.googleapis.com/upload/session-qa' } })
    const session = await createLiveUploadSession(KEY, 'image/jpeg', 'https://duocsi.example.invalid', 123_456)
    expect(session).toBe('https://storage.googleapis.com/upload/session-qa')
    expect(seen).toHaveLength(1)
    const u = new URL(seen[0].url)
    expect(u.origin + u.pathname).toBe('https://storage.googleapis.com/upload/storage/v1/b/qa-public/o')
    expect(Object.fromEntries(u.searchParams)).toEqual({ uploadType: 'resumable', ifGenerationMatch: '0', name: KEY })
    expect(seen[0].method).toBe('POST')
    expect(seen[0].headers['x-upload-content-type']).toBe('image/jpeg')
    expect(seen[0].headers['x-upload-content-length']).toBe('123456')
    expect(seen[0].headers['origin']).toBe('https://duocsi.example.invalid')
    expect(seen[0].headers['authorization']).toBe('Bearer tok-qa')
    expect(JSON.parse(seen[0].body!)).toEqual({ cacheControl: 'public, max-age=3600' })
    expect(seen[0].url + seen[0].body).not.toMatch(/predefinedAcl|metadata|latitude|longitude|store/i)

    await expect(createLiveUploadSession(KEY, 'image/jpeg', 'https://x.invalid', 0)).rejects.toThrow('Cỡ tệp không hợp lệ')
    respond = () => new Response('denied', { status: 403 })
    await expect(createLiveUploadSession(KEY, 'image/jpeg', 'https://x.invalid', 10)).rejects.toThrow(/403/)
    respond = () => new Response(null, { status: 200 })
    await expect(createLiveUploadSession(KEY, 'image/jpeg', 'https://x.invalid', 10)).rejects.toThrow('Kho ảnh không trả về phiên tải')
  })

  test('metadata / đọc / xoá object: 404 ⇒ null, phiên bản phải là số, đọc đúng generation đã ghim, key được mã hoá', async () => {
    const key = KEY
    respond = () => new Response(null, { status: 404 })
    expect(await getLiveObjectMeta(key)).toBeNull()
    expect(seen[0].url).toBe(`https://storage.googleapis.com/storage/v1/b/qa-public/o/${encodeURIComponent(key)}?fields=size,contentType,generation`)

    respond = () => Response.json({ size: '4321', contentType: 'image/jpeg', generation: '1765900000000000' })
    expect(await getLiveObjectMeta(key)).toEqual({ size: 4321, contentType: 'image/jpeg', generation: '1765900000000000' })
    respond = () => Response.json({ size: '4321', contentType: 'image/jpeg', generation: '12&alt=media' })
    await expect(getLiveObjectMeta(key)).rejects.toThrow('Thông tin ảnh không hợp lệ')
    respond = () => Response.json({ size: 'x', generation: '1' })
    await expect(getLiveObjectMeta(key)).rejects.toThrow('Thông tin ảnh không hợp lệ')
    respond = () => new Response('err', { status: 500 })
    await expect(getLiveObjectMeta(key)).rejects.toThrow(/500/)

    seen = []
    respond = () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 206 })
    const res = await fetchLiveObject(key, '1765900000000000', 'bytes=0-2')
    expect(Array.from(new Uint8Array(await res!.arrayBuffer()))).toEqual([0xff, 0xd8, 0xff])
    expect(seen[0].url).toBe(`https://storage.googleapis.com/storage/v1/b/qa-public/o/${encodeURIComponent(key)}?alt=media&generation=1765900000000000`)
    expect(seen[0].headers['range']).toBe('bytes=0-2')
    expect(await fetchLiveObject(key, '1&alt=json')).toBeNull()          // phiên bản không phải số ⇒ không gọi kho
    expect(seen).toHaveLength(1)
    respond = () => new Response(null, { status: 404 })
    expect(await fetchLiveObject(key, '9')).toBeNull()
    respond = () => new Response(null, { status: 503 })
    await expect(fetchLiveObject(key, '9')).rejects.toThrow(/503/)

    // CAM135-DEL: xoá LUÔN mang ifGenerationMatch (chuỗi số, mã hoá); 2xx / 404 / 412 phân biệt; mã khác ném lỗi.
    seen = []
    respond = () => new Response(null, { status: 204 })
    expect(await deleteLiveObjectAtGeneration(key, '1765900000000001')).toBe('deleted')
    expect([seen[0].method, seen[0].url]).toEqual(['DELETE', `https://storage.googleapis.com/storage/v1/b/qa-public/o/${encodeURIComponent(key)}?ifGenerationMatch=1765900000000001`])
    respond = () => new Response(null, { status: 404 })
    expect(await deleteLiveObjectAtGeneration(key, '1765900000000001')).toBe('absent')
    respond = () => new Response('precondition', { status: 412 })
    expect(await deleteLiveObjectAtGeneration(key, '1765900000000001')).toBe('mismatch')
    respond = () => new Response(null, { status: 403 })
    await expect(deleteLiveObjectAtGeneration(key, '1765900000000001')).rejects.toThrow(/403/)
    const n = seen.length
    for (const g of ['', '0x1', '1&ifGenerationMatch=0', '1.5', '123456789012345678901', ' 1'] as string[]) {
      await expect(deleteLiveObjectAtGeneration(key, g), g).rejects.toThrow('Phiên bản object không hợp lệ')
    }
    await expect(deleteLiveObjectAtGeneration(key, 12 as unknown as string)).rejects.toThrow('Phiên bản object không hợp lệ')
    expect(seen.length, 'phiên bản sai ⇒ không gọi kho').toBe(n)
  })

  test('CAM135-DEL · livePairProblem: chỉ nhận đúng cặp của ĐÚNG task + file, cùng phần ngẫu nhiên, đúng hậu tố, phiên bản hợp lệ', () => {
    const R = '0123456789abcdef', R2 = 'fedcba9876543210', OTHER = '33333333-3333-4333-8333-333333333333'
    const pre = `task-photos/${TASK}/${FILE}/`
    const good = { taskId: TASK, fileId: FILE, path: `${pre}${R}_orig.jpg`, thumbnailPath: `${pre}${R}_thumb.jpg` }
    expect(livePairProblem(good)).toBeNull()
    expect(livePairProblem({ ...good, generation: '1', thumbGeneration: '2' })).toBeNull()
    expect(livePairProblem({ ...good, generation: null, thumbGeneration: null })).toBeNull()
    const cases: [string, object, string][] = [
      ['thiếu thumbnail', { thumbnailPath: null }, 'missing_key'],
      ['thiếu ảnh lớn', { path: '' }, 'missing_key'],
      ['task ID không phải UUID', { taskId: 'x' }, 'bad_id'],
      ['file ID là ID hàng đợi kiểu khác', { fileId: 'q-1' }, 'bad_id'],
      ['UUID viết hoa', { fileId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }, 'bad_id'],
      ['file ID lệch (key của file khác)', { fileId: OTHER }, 'pair_mismatch'],
      ['task ID lệch', { taskId: OTHER }, 'pair_mismatch'],
      ['cặp trộn (khác phần ngẫu nhiên)', { thumbnailPath: `${pre}${R2}_thumb.jpg` }, 'pair_mismatch'],
      ['thumbnail thuộc file khác', { thumbnailPath: `task-photos/${TASK}/${OTHER}/${R}_thumb.jpg` }, 'pair_mismatch'],
      ['sai hậu tố (đảo orig / thumb)', { path: `${pre}${R}_thumb.jpg`, thumbnailPath: `${pre}${R}_orig.jpg` }, 'pair_mismatch'],
      ['hai key trùng nhau', { thumbnailPath: `${pre}${R}_orig.jpg` }, 'pair_mismatch'],
      ['key task thường', { path: `tasks/${TASK}/image/x_orig.jpg` }, 'pair_mismatch'],
      ['một bên phiên bản NULL (thumbnail)', { generation: '1' }, 'bad_generation'],
      ['một bên phiên bản NULL (ảnh lớn)', { thumbGeneration: '2' }, 'bad_generation'],
      ['phiên bản không phải số', { generation: '1&x', thumbGeneration: '2' }, 'bad_generation'],
      ['phiên bản kiểu số (không phải chuỗi)', { generation: 1, thumbGeneration: 2 }, 'bad_generation'],
    ]
    for (const [name, o, want] of cases) expect(livePairProblem({ ...good, ...o }), name).toBe(want)
  })

  test('CAM135-DEL · purgeLivePair: ghim ⇒ xoá đúng phiên bản đã ghim (không đọc lại); nháp ⇒ đọc phiên bản theo đúng key rồi xoá có điều kiện; 404 / 412 / lỗi', async () => {
    const R = '0123456789abcdef', pre = `task-photos/${TASK}/${FILE}/`
    const ref = { taskId: TASK, fileId: FILE, path: `${pre}${R}_orig.jpg`, thumbnailPath: `${pre}${R}_thumb.jpg` }
    const u = (k: string) => `https://storage.googleapis.com/storage/v1/b/qa-public/o/${encodeURIComponent(k)}`
    // Kho giả: object → phiên bản hiện hành.
    let objs = new Map<string, string>()
    respond = (req) => {
      const m = /\/o\/([^?]+)(?:\?(.*))?$/.exec(req.url)!
      const k = decodeURIComponent(m[1]), q = new URLSearchParams(m[2] ?? '')
      if (req.method === 'GET') return objs.has(k) ? Response.json({ size: '100', contentType: 'image/jpeg', generation: objs.get(k) }) : new Response(null, { status: 404 })
      if (req.method === 'DELETE') {
        if (!q.has('ifGenerationMatch')) return new Response('qa: xoá vô điều kiện', { status: 599 })
        if (!objs.has(k)) return new Response(null, { status: 404 })
        if (objs.get(k) !== q.get('ifGenerationMatch')) return new Response(null, { status: 412 })
        objs.delete(k); return new Response(null, { status: 204 })
      }
      return new Response('unexpected', { status: 599 })
    }
    // 1. Ghim + khớp ⇒ done, chỉ 2 DELETE đúng phiên bản ghim, không GET.
    objs = new Map([[ref.path, '11'], [ref.thumbnailPath, '12']]); seen = []
    expect(await purgeLivePair({ ...ref, generation: '11', thumbGeneration: '12' })).toEqual({ status: 'done' })
    expect(seen.map((r) => [r.method, r.url]).sort()).toEqual([['DELETE', `${u(ref.path)}?ifGenerationMatch=11`], ['DELETE', `${u(ref.thumbnailPath)}?ifGenerationMatch=12`]].sort())
    // 2. Ghim nhưng object hiện hành đã đổi phiên bản ⇒ held, KHÔNG thay phiên bản ghim bằng phiên bản mới, object còn nguyên.
    objs = new Map([[ref.path, '21'], [ref.thumbnailPath, '12']]); seen = []
    expect(await purgeLivePair({ ...ref, generation: '11', thumbGeneration: '12' })).toEqual({ status: 'held' })
    expect(seen.every((r) => r.method === 'DELETE')).toBe(true)
    expect(seen.some((r) => r.url.includes('ifGenerationMatch=21'))).toBe(false)
    expect(objs.get(ref.path)).toBe('21')
    // 3. Một bên đã vắng (404) ⇒ vẫn done.
    objs = new Map([[ref.thumbnailPath, '12']]); seen = []
    expect(await purgeLivePair({ ...ref, generation: '11', thumbGeneration: '12' })).toEqual({ status: 'done' })
    // 4. Nháp chưa complete: đọc phiên bản theo đúng key rồi xoá với phiên bản vừa đọc; object chưa có ⇒ vắng, không DELETE.
    objs = new Map([[ref.path, '31']]); seen = []
    expect(await purgeLivePair({ ...ref, generation: null, thumbGeneration: null })).toEqual({ status: 'done' })
    expect(seen.map((r) => [r.method, r.url]).sort()).toEqual([
      ['GET', `${u(ref.path)}?fields=size,contentType,generation`], ['GET', `${u(ref.thumbnailPath)}?fields=size,contentType,generation`],
      ['DELETE', `${u(ref.path)}?ifGenerationMatch=31`],
    ].sort())
    // 5. Lỗi kho ⇒ error; dữ liệu sai ⇒ invalid, 0 request.
    objs = new Map([[ref.path, '11'], [ref.thumbnailPath, '12']])
    const saved = respond
    respond = (req) => (req.method === 'DELETE' && req.url.includes('_thumb') ? new Response(null, { status: 503 }) : saved(req))
    expect(await purgeLivePair({ ...ref, generation: '11', thumbGeneration: '12' })).toEqual({ status: 'error' })
    respond = saved
    seen = []
    expect(await purgeLivePair({ ...ref, fileId: '33333333-3333-4333-8333-333333333333' })).toEqual({ status: 'invalid', problem: 'pair_mismatch' })
    expect(await purgeLivePair({ ...ref, thumbnailPath: null })).toEqual({ status: 'invalid', problem: 'missing_key' })
    expect(seen).toEqual([])
  })

  test('135 · phần đầu JPEG khi xác nhận: chặn EXIF / GPS / XMP / IPTC / COM; nhận APP0 + ICC của canvas; đọc đúng cỡ khung', async () => {
    const base = sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 90, g: 140, b: 90 } } })
    const plain = await base.clone().jpeg().toBuffer()
    expect(inspectJpegHead(plain)).toEqual({ ok: true, width: 640, height: 360 })
    // Đúng chuỗi marker canvas của WebKit / Chromium đo 18/12: APP0 JFIF + APP2 ICC ⇒ hợp lệ.
    const icc = await base.clone().withIccProfile('srgb').jpeg().toBuffer()
    expect(inspectJpegHead(icc)).toEqual({ ok: true, width: 640, height: 360 })
    // EXIF có GPS (toạ độ GIẢ) ⇒ metadata.
    const gps = await base.clone().withExif({ IFD0: { Make: 'QA' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '10/1 46/1 3720/100' } }).jpeg().toBuffer()
    expect(gps.includes(Buffer.from('Exif'))).toBe(true)
    expect(inspectJpegHead(gps)).toEqual({ ok: false, why: 'metadata' })
    // XMP (APP1) và COM ⇒ metadata.
    const xmp = await base.clone().withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>').jpeg().toBuffer()
    expect(inspectJpegHead(xmp)).toEqual({ ok: false, why: 'metadata' })
    const com = Buffer.concat([plain.subarray(0, 2), Buffer.from([0xff, 0xfe, 0x00, 0x06, 0x71, 0x61, 0x2d, 0x31]), plain.subarray(2)])
    expect(inspectJpegHead(com)).toEqual({ ok: false, why: 'metadata' })
    // Không phải JPEG / cắt cụt / không có khung.
    expect(inspectJpegHead(await base.clone().png().toBuffer())).toEqual({ ok: false, why: 'magic' })
    expect(inspectJpegHead(plain.subarray(0, 40))).toEqual({ ok: false, why: 'truncated' })
    expect(inspectJpegHead(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toEqual({ ok: false, why: 'no_frame' })
    // Ảnh dọc: cỡ khung đúng chiều.
    const tall = await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#888' } }).jpeg().toBuffer()
    expect(inspectJpegHead(tall.subarray(0, JPEG_HEAD_BYTES))).toEqual({ ok: true, width: 1080, height: 1920 })
    // completeTaskPhoto dùng bộ kiểm này cho CẢ HAI object, trước RPC xác nhận; sai ⇒ bỏ dòng rồi xoá object.
    const act = read('app/actions/taskPhotos.ts')
    const done = act.slice(act.indexOf('export async function completeTaskPhoto('))
    expect(done).toContain('readJpegHead(row.path, orig.generation), readJpegHead(row.thumbnail_path, thumb.generation)')
    expect(done).toContain("else if (a.width !== width || a.height !== height) bad = 'kích thước'")
    expect(done.indexOf('readJpegHead(')).toBeLessThan(done.indexOf("supabaseAdmin.rpc('rpc_task_photo_complete'"))
  })

  test('object key do server sinh: đúng tiền tố task / file, tên ngẫu nhiên, không lặp; URL đọc đi qua route của app', () => {
    const task = '11111111-1111-4111-8111-111111111111', file = '22222222-2222-4222-8222-222222222222'
    const a = newLivePhotoKeys(task, file), b = newLivePhotoKeys(task, file)
    expect(a.path).toMatch(new RegExp(`^task-photos/${task}/${file}/[0-9a-f]{16}_orig\\.jpg$`))
    expect(a.thumbnailPath).toBe(a.path.replace('_orig.jpg', '_thumb.jpg'))
    expect(a.path).not.toBe(b.path)
    expect(livePhotoUrl(file)).toBe(`/api/tasks/photos/${file}`)
    expect(livePhotoUrl(file, 'thumb')).toBe(`/api/tasks/photos/${file}?v=thumb`)
    expect(UUID_RE.test(file)).toBe(true)
    expect(UUID_RE.test(`${file}/../x`)).toBe(false)
    expect([LIVE_PHOTO_MAX_BYTES, LIVE_THUMB_MAX_BYTES]).toEqual([5 * 1024 * 1024, 512 * 1024])
  })

  test('gốc tham chiếu file / video của kết quả khớp ĐÚNG hằng trong nhánh live của rpc_submit_task_result (mig 134)', () => {
    expect(TASK_RESULT_PUBLIC_BASE).toBe('https://storage.googleapis.com/duocsi-circa-vn')
    const sql = fs.readFileSync(path.join(ROOT, '..', 'supabase', 'migrations', '134_task_live_photo.sql'), 'utf8')
    expect(sql).toContain(`'${TASK_RESULT_PUBLIC_BASE}/tasks/'`)
  })

  test('export Excel: ảnh trực tiếp chỉ ra link cần đăng nhập và chỉ khi đã thuộc một kết quả; không bao giờ ra URL object (ảnh sạch)', () => {
    process.env.GCS_PUBLIC_BASE_URL = 'https://storage.example.invalid/qa-public'
    const priv = (id: string, result_id: string | null, deleted_at: string | null = null) =>
      ({ id, bucket: 'gcs-pub-live', path: `task-photos/t/${id}/r_orig.jpg`, deleted_at, result_id })
    const rows = shapeTaskRows([{
      title: 'T', status: 'done', priority: 'normal', category: 'other', deadline: null, created_at: null, completed_at: null,
      task_uploaded_files: [
        priv('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'r1'),
        priv('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null),          // chưa nộp ⇒ không xuất
        priv('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'r1', '2026-12-16T00:00:00Z'),   // đã xoá ⇒ không xuất
        { id: 'd', bucket: 'gcs', path: 'tasks/t/image/x.jpg', deleted_at: null, result_id: 'r1' },
      ],
    }])
    const links = String(rows[0]['Link ảnh/file']).split('\n')
    expect(links).toHaveLength(2)
    expect(links[0]).toMatch(/^https:\/\/[^/]+\/api\/tasks\/photos\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa$/)
    expect(links[1]).toBe('https://storage.example.invalid/qa-public/tasks/t/image/x.jpg')
    expect(links.join('\n')).not.toMatch(/task-photos|qa-private|bbbbbbbb|cccccccc/)
  })

  test('export Excel (CAM-02): phiên người xuất không đọc được dòng ảnh đã nộp ⇒ link ảnh trực tiếp lấy từ KẾT QUẢ, vẫn là link có kiểm quyền', () => {
    process.env.GCS_PUBLIC_BASE_URL = 'https://storage.example.invalid/qa-public'
    const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const live = { policy: 'live_geo_v1', ruleVersion: 'live_geo_v1.r2', capturedAt: '2026-12-16T01:42:15Z', accuracyM: 24 }
    const img = (fileId: unknown, l: unknown = live) => ({ fileId, url: 'https://evil.example.invalid/x.jpg', thumbnailUrl: '/api/tasks/photos/x?v=thumb', name: 'anh-1.jpg', live: l })
    const base = { title: 'T', status: 'done', priority: 'normal', category: 'other', deadline: null, created_at: null, completed_at: null }
    const rows = shapeTaskRows([
      // Sau 134: embed task_uploaded_files không trả dòng ảnh trực tiếp đã nộp (policy RESTRICTIVE) — chỉ còn kết quả.
      { ...base, task_uploaded_files: [{ id: 'd', bucket: 'gcs', path: 'tasks/t/file/1765848135000_0a1b2c3d_bc.pdf', deleted_at: null, result_id: 'r1' }],
        task_results: [{ output_data: { text: 'ok', image: [img(A), img(B.toUpperCase()), img(A)] } }] },
      // Task thường: image là mảng URL chuỗi; phần tử không mang nhãn live / fileId lạ ⇒ không sinh link app.
      { ...base, task_uploaded_files: [], task_results: [{ output_data: { image: ['https://storage.example.invalid/qa-public/tasks/t/image/x.jpg', img(A, null), img('../../etc'), img(A, { policy: 'standard' }), null, 7] } }] },
      // Chưa có 134 / chưa nộp: không có kết quả, embed trả null hoặc object đơn.
      { ...base, task_uploaded_files: null, task_results: null },
      { ...base, task_uploaded_files: [], task_results: { output_data: { image: [img(B)] } } },
    ])
    const l0 = String(rows[0]['Link ảnh/file']).split('\n')
    expect(l0).toHaveLength(3)                                              // 1 tệp thường + 2 ảnh (ảnh trùng chỉ một dòng)
    expect(l0[0]).toBe('https://storage.example.invalid/qa-public/tasks/t/file/1765848135000_0a1b2c3d_bc.pdf')
    expect(l0[1]).toMatch(new RegExp(`^https://[^/]+/api/tasks/photos/${A}$`))
    expect(l0[2]).toMatch(new RegExp(`^https://[^/]+/api/tasks/photos/${B}$`))
    expect(rows[1]['Link ảnh/file']).toBe('')
    expect(rows[2]['Link ảnh/file']).toBe('')
    expect(String(rows[3]['Link ảnh/file'])).toMatch(new RegExp(`/api/tasks/photos/${B}$`))
    expect(rows.map((r) => r['Link ảnh/file']).join('\n')).not.toMatch(/evil|task-photos|thumb|etc/)
    // Cả hai đường export dùng CHUNG select + hàm dựng dòng; select đọc kết quả bằng FK tường minh, bằng phiên người xuất.
    const sel = read('lib/export/taskRows.ts')
    expect(sel).toContain('task_results!task_results_task_id_fkey(output_data)')
    for (const f of ['app/api/export/tasks/route.ts', 'app/api/export/tasks/selected/route.ts']) {
      const src = read(f)
      expect(src, f).toContain('TASK_EXPORT_SELECT')
      expect(src, f).toContain('shapeTaskRows(')
      expect(src, f).not.toMatch(/supabaseAdmin/)
    }
  })
})

test.describe('TASK-CAMERA-1 · khoá nguồn (điều kiện bảo mật trong mã) @desktop', () => {
  test('các module server của ảnh trực tiếp vẫn là server-only', () => {
    for (const f of ['lib/storage/gcsLive.ts', 'lib/tasks/server/livePhoto.ts', 'lib/tasks/server/stampRender.ts', 'lib/export/taskRows.ts']) expect(read(f), f).toMatch(/^import 'server-only'/)
    expect(fs.existsSync(path.join(ROOT, 'lib/storage/gcsPrivate.ts'))).toBe(false)
  })

  test('CAM135-DEL · mọi lệnh xoá ảnh trực tiếp đều có điều kiện phiên bản và đi qua kiểm cặp', () => {
    const g = read('lib/storage/gcsLive.ts')
    expect(g).not.toMatch(/export async function deleteLiveObject\(/)
    // Chỉ MỘT chỗ gửi DELETE, và URL của nó luôn mang ifGenerationMatch.
    expect((g.match(/method: 'DELETE'/g) ?? []).length).toBe(1)
    const del = g.slice(g.indexOf('export async function deleteLiveObjectAtGeneration'), g.indexOf('export interface LivePairRef'))
    expect(del).toContain("method: 'DELETE'")
    expect(del).toContain('?ifGenerationMatch=${encodeURIComponent(generation)}')
    // purgeLivePair kiểm cặp TRƯỚC mọi request.
    const purge = g.slice(g.indexOf('export async function purgeLivePair'))
    expect(purge.indexOf('livePairProblem(ref)')).toBeGreaterThan(0)
    expect(purge.indexOf('livePairProblem(ref)')).toBeLessThan(purge.indexOf('getLiveObjectMeta(key)'))
    // Ngoài gcsLive.ts, chỉ cron và nhánh huỷ của complete xoá ảnh trực tiếp, và đều qua purgeLivePair.
    for (const f of ['app/api/cron/cleanup-uploads/route.ts', 'app/actions/taskPhotos.ts']) {
      const s = read(f)
      expect(s, f).toContain('purgeLivePair(')
      expect(s, f).not.toMatch(/deleteLiveObject|method: 'DELETE'/)
    }
    const tp = read('app/actions/taskPhotos.ts')
    const drop = tp.slice(tp.indexOf("rpc('rpc_task_photo_discard', { p_user_id: user.id, p_file_id: input.fileId })"))
    expect(drop).toContain('taskId: row.task_id, fileId: row.id, path: row.path, thumbnailPath: row.thumbnail_path,')
    // Phiên bản ghim của dòng (nếu có) được ưu tiên; chỉ dòng chưa complete mới dùng phiên bản vừa kiểm.
    expect(drop).toMatch(/\.\.\.\(row\.object_generation \|\| row\.thumb_generation\s+\? \{ generation: row\.object_generation, thumbGeneration: row\.thumb_generation \}\s+: \{ generation: orig\.generation, thumbGeneration: thumb\.generation \}\)/)
    expect(tp).toContain("expires_at, object_generation, thumb_generation')")
    expect(drop.indexOf("(dropped as RpcJson)?.success")).toBeLessThan(drop.indexOf('purgeLivePair('))
  })

  test('route đọc ảnh: 401 khi chưa đăng nhập, kiểm quyền TRƯỚC khi đọc dấu / trả 304 / nội dung, 404 đồng nhất, no-store', () => {
    const s = read('app/api/tasks/photos/[id]/route.ts')
    const iAuth = s.indexOf('auth.getUser()'), iResult = s.indexOf("from('task_results')"), iStamp = s.indexOf(".from('task_photo_stamps')")
    const i304 = s.indexOf('status: 304'), iFetch = s.indexOf('fetchLiveObject(key, generation)'), iRender = s.indexOf('renderStampedJpeg(clean,')
    expect(iAuth).toBeGreaterThan(0)
    expect(iResult).toBeGreaterThan(iAuth)
    expect(iStamp).toBeGreaterThan(iResult)
    expect(i304).toBeGreaterThan(iStamp)
    expect(iFetch).toBeGreaterThan(i304)
    expect(iRender).toBeGreaterThan(iFetch)
    // Không bao giờ trả ảnh sạch: thân 200 duy nhất là bản đã ghép dấu; không ghi ngược lên kho, không chuyển hướng.
    expect((s.match(/status: 200/g) ?? []).length).toBe(1)
    expect(s).toContain('new NextResponse(new Uint8Array(stamped)')
    expect(s).not.toMatch(/upstream\.body|NextResponse\.redirect|createLiveUploadSession|deleteLiveObject|purgeLivePair|publicUrlForKey/)
    // Mọi phản hồi của route mang private, no-store (một hằng dùng chung; nhánh 200 / 304 kế thừa qua baseHeaders).
    expect(s.match(/'Cache-Control': '[^']*'/g)).toEqual(["'Cache-Control': 'private, no-store'"])
    expect(s).toContain("const NO_STORE = { 'Cache-Control': 'private, no-store' }")
    const responses = s.split('new NextResponse(').slice(1).map((x) => x.slice(0, 220))
    expect(responses.length).toBeGreaterThanOrEqual(5)
    for (const r of responses) expect(r, r).toMatch(/headers: (NO_STORE|baseHeaders)|\.\.\.baseHeaders/)
    expect(s).toContain('...NO_STORE,')
    expect(s).toContain("'X-Content-Type-Options': 'nosniff'")
    expect(s).toContain("'Content-Type': 'image/jpeg'")
    // Quyền đọc kết quả lấy bằng phiên NGƯỜI DÙNG (RLS), không phải service role.
    expect(s).toMatch(/await supabase\s*\.from\('task_results'\)|supabase\.from\('task_results'\)/)
    expect(s).not.toMatch(/supabaseAdmin\s*\.from\('task_results'\)/)
    // Không lộ key / bucket / URL kho trong response.
    expect(s).not.toMatch(/storage\.googleapis\.com|GCS_BUCKET|GCS_PUBLIC_BASE_URL|signed/i)
  })

  test('server action ảnh: luôn lấy người dùng từ phiên, không nhận user / key từ client, không log toạ độ, không đối chiếu nhà thuốc', () => {
    const s = read('app/actions/taskPhotos.ts')
    expect(s.startsWith("'use server'")).toBe(true)
    expect((s.match(/p_user_id:\s+user\.id/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(s).not.toMatch(/p_user_id:\s+input\./)
    expect(s).not.toMatch(/input\.(status|distanceM|path|key|bucket|anchor|radius)/)
    for (const line of s.split('\n').filter((l) => /console\.(log|error|warn|info)/.test(l))) {
      expect(line, line).not.toMatch(/latitude|longitude|input\b|sessionUrl|\.path|details/)
    }
    expect(s).not.toMatch(/console\.log/)
    // Mẫu vị trí của MÁY được kiểm bằng cùng hàm với client (miền giá trị, sai số, tuổi ≤ 30 giây lúc chụp); toạ độ KHÔNG gửi xuống DB.
    expect(s).toContain('const problem = sampleProblem({')
    expect(s).toContain('ageMs: input.capturedAtMs - input.locationAtMs')
    expect(s).toContain("supabase.from('tasks').select('*')")
    const rpc = s.slice(s.indexOf("supabaseAdmin.rpc('rpc_task_photo_reserve'"), s.indexOf("console.error('[task-photo reserve]'"))
    // 135: toạ độ đi tới RPC để DB tự dựng dấu (5 chữ số) trong cùng giao dịch cấp chỗ — client không gửi chuỗi dấu.
    expect((rpc.match(/p_[a-z_]+:/g) ?? []).sort()).toEqual(
      ['p_accuracy_m:', 'p_captured_at:', 'p_file_id:', 'p_latitude:', 'p_location_at:', 'p_longitude:', 'p_path:', 'p_rule_version:', 'p_task_id:', 'p_thumbnail_path:', 'p_user_id:'])
    expect(rpc).toContain('p_latitude:        input.latitude,')
    expect(rpc).not.toMatch(/stamp|location_text|store_label/i)
    // Phiên bản luồng kiểm TRƯỚC mọi thứ khác ở cả cấp chỗ và xác nhận (trình duyệt bản cũ in dấu vào ảnh ⇒ phải tải lại).
    for (const [fn, next] of [['export async function reserveTaskPhoto(', 'export async function completeTaskPhoto('], ['export async function completeTaskPhoto(', 'export async function discardTaskPhoto(']]) {
      const body = s.slice(s.indexOf(fn), s.indexOf(next))
      const iFlow = body.indexOf("input.flow !== LIVE_PHOTO_FLOW) return fail(LIVE_FLOW_RELOAD_VI, 'RELOAD')")
      expect(iFlow, fn).toBeGreaterThan(0)
      expect(iFlow, fn).toBeLessThan(body.indexOf('supabaseAdmin'))
      expect(iFlow, fn).toBeLessThan(body.indexOf('LiveObject'))
    }
    // Cửa hàng chỉ đọc mã + tên (dòng cuối của dấu) — không đọc toạ độ.
    expect(s).toContain("supabase.from('stores').select('code, name')")
  })

  test('không còn đối chiếu nhà thuốc ở BẤT KỲ đâu trong mã ứng dụng (mốc, bán kính, khoảng cách, nhãn gần / xa)', () => {
    const banned = /photo_anchor|photo_radius|location_status|locationStatus|distance_m\b|distanceM|radiusM|haversine|classifyLocation|storesMissingAnchor|MISSING_ANCHOR|NO_ANCHOR|LOCATION_STATUS|locationNeedsReview|reviewSummary|Gần nhà thuốc|Xa nhà thuốc|Cách nhà thuốc|toạ độ mốc/
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) { if (e.name !== 'node_modules' && !e.name.startsWith('.')) walk(rel) } else if (/\.(ts|tsx)$/.test(e.name)) {
          read(rel).split('\n').forEach((line, i) => { if (banned.test(line)) hits.push(`${rel}:${i + 1}`) })
        }
      }
    }
    for (const d of ['app', 'components', 'lib']) walk(d)
    expect(hits).toEqual([])
    // Không truy vấn nào đọc toạ độ cửa hàng.
    const env = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')
    expect(env).not.toMatch(/toạ độ mốc|bán kính 200/)
    expect(read('lib/tasks/photoPolicy.ts')).not.toMatch(/from\('stores'\)|anchor/i)
  })

  test('CAM-01 · tạo lịch: tạo TẠM DỪNG rồi bật + kích hoạt trong một RPC của service role; hỏng ⇒ gỡ toàn bộ, không còn lịch thường chạy thay', () => {
    const s = read('app/actions/tasks.ts')
    const fn = s.slice(s.indexOf('export async function createTaskSchedule('), s.indexOf('export async function setSchedulePhotoPolicy('))
    const iFlag = fn.indexOf('if (!isTasksLivePhotoEnabled())'), iStore = fn.indexOf('if (!isLiveStorageReady())'), iTpl = fn.indexOf(".from('task_templates')")
    expect(iFlag).toBeGreaterThan(0)
    expect(iStore).toBeGreaterThan(iFlag)
    expect(iTpl).toBeGreaterThan(iStore)                                  // kiểm cờ + kho TRƯỚC khi tạo bất cứ thứ gì
    expect(fn).toContain('...(wantLivePhoto ? { is_active: false } : {}),')
    const rpc = fn.slice(fn.indexOf("supabaseAdmin.rpc('rpc_set_schedule_photo_policy'"))
    expect(rpc.slice(0, 260)).toMatch(/p_actor: user\.id, p_actor_is_super: isSuperAdminEmail\(user\.email\), p_schedule_id: schedule\.id,\s+p_policy: 'live_geo_v1', p_activate: true/)
    expect(fn.indexOf(".from('task_schedule_stores').insert(")).toBeLessThan(fn.indexOf("supabaseAdmin.rpc('rpc_set_schedule_photo_policy'"))
    const failBranch = rpc.slice(rpc.indexOf('if (polError || !pol?.success) {'), rpc.indexOf('// 5. Audit log'))
    expect(failBranch).toContain("await supabase.from('task_templates').delete().eq('id', template.id)")
    expect(failBranch).toContain("await supabaseAdmin.from('task_templates').delete().eq('id', template.id)")
    expect(failBranch).toContain('lịch chưa được tạo')
    // Không còn đường gọi RPC bằng phiên người dùng (RPC chỉ cấp cho service_role).
    expect(s).not.toMatch(/supabase\.rpc\('rpc_set_schedule_photo_policy'/)
  })

  test('CAM-01 · bật / tắt trên lịch: phiên + cờ + kho kiểm ở app, người gọi lấy từ phiên; tắt được khi cờ tắt', () => {
    const s = read('app/actions/tasks.ts')
    const fn = s.slice(s.indexOf('export async function setSchedulePhotoPolicy('), s.indexOf('export async function pauseSchedule('))
    expect(fn.indexOf('auth.getUser()')).toBeLessThan(fn.indexOf('supabaseAdmin.rpc('))
    expect(fn).toContain("if (!user) return { error: 'Not authenticated' }")
    const gate = fn.slice(fn.indexOf("if (policy === 'live_geo_v1') {"), fn.indexOf('const { data, error } = await supabaseAdmin.rpc('))
    expect(gate).toContain('isTasksLivePhotoEnabled()')
    expect(gate).toContain('isLiveStorageReady()')
    expect(fn).toContain('p_actor: user.id, p_actor_is_super: isSuperAdminEmail(user.email), p_schedule_id: scheduleId, p_policy: policy, p_activate: false')
    expect(fn).not.toMatch(/p_actor:\s*(scheduleId|policy|input)/)
  })

  test('CAM-05 · nộp: task trực tiếp kiểm đủ + đúng đầu ra TRƯỚC khi gọi RPC; sửa task trực tiếp giữ cửa hàng + Ảnh', () => {
    const s = read('app/actions/tasks.ts')
    const sub = s.slice(s.indexOf('export async function submitTask('), s.indexOf("supabase.rpc('rpc_submit_task_result'"))
    expect(sub).toContain('liveOutputProblem(requiredOutputs, outputData, taskId, TASK_RESULT_PUBLIC_BASE)')
    expect(sub).toContain("isLivePhotoPolicy((task as { photo_policy?: string | null }).photo_policy)")
    const upd = s.slice(s.indexOf('export async function updateTask('), s.indexOf('export async function updateTaskStatus('))
    expect(upd).toContain('store_id:         storeIdForWrite,')
    expect(upd).toContain('required_outputs: outputsForWrite,')
    expect(upd).toMatch(/const storeIdForWrite = liveTask\s+\? \(\(existingTask as \{ store_id\?: string \| null \} \| null\)\?\.store_id \?\? null\)/)
    expect(upd).toContain("? [...requiredOutputsRaw, 'image']")
  })

  test('CAM-03 · hạn nháp theo expires_at của DB ở MỌI đường: mở phiên upload, xác nhận, xem ảnh nháp', () => {
    const up = read('app/actions/uploads.ts')
    const live = up.slice(up.indexOf('async function createLivePhotoUploadUrl'))
    expect(live).toContain('expires_at')
    expect(live.indexOf("Date.parse(String(row.expires_at)) > Date.now()")).toBeLessThan(live.indexOf('createLiveUploadSession('))
    const act = read('app/actions/taskPhotos.ts')
    const done = act.slice(act.indexOf('export async function completeTaskPhoto('))
    expect(done.indexOf("'EXPIRED')")).toBeGreaterThan(0)
    expect(done.indexOf("'EXPIRED')")).toBeLessThan(done.indexOf('getLiveObjectMeta(row.path)'))
    const route = read('app/api/tasks/photos/[id]/route.ts')
    expect(route).toContain("} else if (row.uploaded_by !== user.id || row.linked_at || !(Date.parse(String(row.expires_at)) > Date.now())) {")
  })

  test('createUploadUrl: task ảnh trực tiếp không nhận ảnh có sẵn ở ô nào; đường ảnh trực tiếp kiểm phiên bản luồng TRƯỚC khi cấp URL PUT, không trả key', () => {
    const s = read('app/actions/uploads.ts')
    expect(s).toContain("if (isLivePhotoPolicy(task.photo_policy) && (outputType === 'image' || ct.startsWith('image/')))")
    const live = s.slice(s.indexOf('async function createLivePhotoUploadUrl'))
    expect(live).toContain('row.uploaded_by !== user.id')
    const iFlow = live.indexOf('if (input.liveFlow !== LIVE_PHOTO_FLOW) return { error: LIVE_FLOW_RELOAD_VI }')
    const iRule = live.indexOf('if (row.rule_version !== LIVE_GEO_RULE_VERSION) return { error: LIVE_FLOW_RELOAD_VI }')
    const iSession = live.indexOf('createLiveUploadSession(')
    expect(iFlow).toBeGreaterThan(0)
    expect(iFlow).toBeLessThan(live.indexOf(".from('task_uploaded_files')"))
    expect(iRule).toBeGreaterThan(live.indexOf('row.bucket !== LIVE_BUCKET_MARKER'))
    expect(iSession).toBeGreaterThan(iRule)
    expect(live).toContain("key: ''")
    expect(live).not.toMatch(/publicUrlFor|GCS_PUBLIC_BASE_URL|createResumableSession\(/)
    const c = read('lib/storage/uploadClient.ts')
    expect(c).toMatch(/task_live_photo/)
  })

  test('cron sinh task: chép cột ảnh vào CẢ BA nhánh tạo task; lượt chạy lại luôn đọc giá trị đã ghim; lỗi cấu hình dừng TRƯỚC khi tạo lượt chạy', () => {
    const s = read('app/api/cron/generate-recurring-tasks/route.ts')
    expect((s.match(/\.\.\.livePhotoColumns,/g) ?? []).length).toBe(3)
    expect(s).toContain("const livePhotoColumns = photoPin.policy === 'live_geo_v1' ? { photo_policy: 'live_geo_v1' } : {}")
    expect(s).toContain('resolveRunPhotoPin({')
    const pin = s.slice(s.indexOf('let pinned:'), s.indexOf('const photoPin: PhotoPin'))
    expect(pin).toContain('if (existingRun) {')
    expect(pin).not.toMatch(/if \(livePhotoEnabled\) \{\s*if \(existingRun\)/)
    expect(pin).toContain("!livePhotoEnabled && pinError?.code === '42703'")
    const cfg = s.slice(s.indexOf("if (photoPin.policy === 'config_error') {"), s.indexOf('// Create the run record, or reuse'))
    expect(cfg.length).toBeGreaterThan(200)
    expect(cfg).toContain("status: 'failed', error_message: photoPin.message")
    expect(cfg).not.toMatch(/from\('tasks'\)|next_run_at/)
    expect(cfg.trimEnd().endsWith('continue\n    }')).toBe(true)
    expect(s).not.toMatch(/latitude|longitude|photo_radius|photo_anchor/)
    expect(s).toContain("photo_policy_downgraded: schedulePhotoPolicy.get(sched.id) === 'live_geo_v1' && photoPin.policy !== 'live_geo_v1'")
  })

  test('cron dọn: chỉ xoá key trong vùng task-photos/, ghi lượt quét cuối TRƯỚC khi đánh dấu deleted_at, rút hàng đợi hai lượt', () => {
    const s = read('app/api/cron/cleanup-uploads/route.ts')
    // CAM135-DEL: mọi lệnh xoá object ảnh trực tiếp đi qua purgeLivePair (kiểm cả cặp với task / file ID + ifGenerationMatch);
    // hàng đợi do DB ghi, nhưng cron không tin mù. Đúng hai chỗ gọi: hàng đợi và dọn nháp.
    expect((s.match(/purgeLivePair\(/g) ?? []).length).toBe(2)
    expect(s).not.toMatch(/deleteLiveObject|isLiveKey|gcsPrivate|deletePrivate/)
    // Ảnh chưa nộp đã dọn: hàng đợi (lượt quét cuối sau khi phiên upload nối tiếp hết hạn) được ghi trước, hỏng thì KHÔNG đánh dấu.
    const live = s.slice(s.indexOf('async function cleanupLivePhotos'), s.indexOf('// GET /api/cron/cleanup-uploads'))
    const iQueue = live.indexOf(".from('task_photo_purge_queue').insert(")
    const iMark = live.indexOf('.update({ deleted_at:')
    expect(iQueue).toBeGreaterThan(0)
    expect(iMark).toBeGreaterThan(iQueue)
    expect(live.slice(iQueue, iMark)).toContain("skipped: 'queue_error'")
    expect(live).toContain('final: true')
    expect(live).toContain(".is('linked_at', null)")
    // Hàng đợi: lượt đầu xoá rồi dời hạn (final), lượt cuối xoá rồi mới bỏ dòng; DB chưa có bảng ⇒ bỏ qua êm.
    const drain = s.slice(s.indexOf('async function drainPurgeQueue'), s.indexOf('async function cleanupLivePhotos'))
    expect(drain).toContain(".lte('not_before', new Date().toISOString())")
    expect(drain).toContain(".eq('bucket', LIVE_BUCKET_MARKER)")                    // 135: hàng đợi chỉ mang ảnh ở kho chung
    expect(live).toContain('bucket: LIVE_BUCKET_MARKER, task_id: f.task_id, file_id: f.id, path: f.path, thumbnail_path: f.thumbnail_path,')
    expect(live).toContain('object_generation: f.object_generation, thumb_generation: f.thumb_generation, final: true,')
    // Dọn nháp: chỉ dùng ID từ claim, đọc lại dòng rồi lọc đủ điều kiện; file ID truyền vào kiểm cặp là ID dòng ảnh.
    expect(live).toContain("f.bucket === LIVE_BUCKET_MARKER && f.photo_policy !== null")
    expect(live).toContain('&& f.linked_at === null && f.deleted_at === null && f.discarded_at !== null)')
    expect(live).toContain('taskId: f.task_id, fileId: f.id, path: f.path, thumbnailPath: f.thumbnail_path,')
    expect(live).toContain(".is('deleted_at', null)")
    // Hàng đợi: file ID gốc của dòng hàng đợi, không phải ID hàng đợi.
    expect(drain).toContain('taskId: r.task_id, fileId: r.file_id, path: r.path, thumbnailPath: r.thumbnail_path,')
    expect(drain).not.toMatch(/fileId: r\.id/)
    // Security review P1: đối chiếu lại bảng ảnh trước khi xoá theo hàng đợi; dòng giữ lùi lịch, không bỏ.
    expect(drain).toContain("if (f.linked_at !== null || f.deleted_at === null) stillLive.add(f.id)")
    expect(drain.indexOf('stillLive.has(r.file_id)')).toBeLessThan(drain.indexOf('purgeLivePair('))
    expect(drain).toContain('purge_queue_files_query_failed')
    expect(drain).toContain('.update({ not_before: new Date(Date.now() + LIVE_PARK_HOURS * 3_600_000).toISOString() })')
    expect(drain).toContain('(r.final ? finals : firsts).push(r.id)')
    expect(drain).toContain(".delete().in('id', finals)")
    expect(drain).toContain('.update({ final: true, not_before:')
    expect(drain).toContain("if (error.code === 'PGRST205' || error.code === '42P01') return { purged: 0, failed: 0, held: 0, invalid: 0, live: 0, skipped: 'no_table', errors: [] }")
    // Audit r2 §4.1: lỗi DB / kho được báo rõ — phản hồi ok:false + HTTP 500, không chỉ ok:true. "Chưa có migration" không phải lỗi.
    expect(live).toContain("if (error.code === 'PGRST202') return { deleted: 0, failed: 0, held: 0, invalid: 0, skipped: 'no_rpc', errors: [] }")
    for (const code of ['claim_rpc_failed', 'live_storage_not_configured', 'claimed_rows_query_failed', 'purge_queue_insert_failed', 'mark_deleted_failed', 'tallyErrors(t)']) expect(live, code).toContain(code)
    for (const code of ['purge_queue_query_failed', 'purge_queue_delete_failed', 'purge_queue_reschedule_failed', 'tallyErrors(t)']) expect(drain, code).toContain(code)
    for (const code of ['storage_delete_failed:', 'generation_mismatch_held:', 'pair_invalid:']) expect(s, code).toContain(code)
    expect((s.match(/\{ status: allOk \? 200 : 500 \}/g) ?? []).length).toBe(1)
    expect(s).toContain('errors.push(...liveErrors)')
    expect(s).not.toMatch(/NextResponse\.json\(\{ ok: true/)
    // Hạn nháp do DB quyết định (expires_at) — cron không truyền số giờ.
    expect(live).toContain('p_grace_minutes: LIVE_GRACE_MINUTES, p_limit: LIVE_BATCH,')
    expect(s).not.toMatch(/p_expire_hours|LIVE_EXPIRE_HOURS/)
    expect(s).toMatch(/const LIVE_RESWEEP_DAYS = 8\b/)
    // Không ghi object key vào log.
    for (const line of s.split('\n').filter((l) => l.includes('console.error'))) expect(line).not.toMatch(/\bpath\b|\bkeys?\b|\bk\b/)
  })

  test('xác nhận ảnh hỏng: chỉ xoá object sau khi RPC xác nhận đã bỏ được dòng, có điều kiện phiên bản vừa kiểm', () => {
    const s = read('app/actions/taskPhotos.ts')
    const bad = s.slice(s.indexOf('if (bad) {'), s.indexOf("'BAD_OBJECT')"))
    expect(bad).toContain("if (!dropErr && (dropped as RpcJson)?.success) {")
    expect(bad.indexOf('rpc_task_photo_discard')).toBeLessThan(bad.indexOf('purgeLivePair('))
    expect(bad).not.toMatch(/deleteLiveObject/)
  })
})
