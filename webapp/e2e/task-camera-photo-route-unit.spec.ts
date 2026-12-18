import crypto from 'node:crypto'
import Module from 'node:module'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import sharp from 'sharp'
import { NextRequest } from 'next/server'

// TASK-CAMERA-1 (PM 18/12/2026 — mig 135) — chạy THẬT route GET /api/tasks/photos/<id> (ghép dấu trên server) với Supabase giả
// (phiên người dùng + service role) và GCS giả (fetch thay thế, 0 request mạng). Kiểm: 401 / 404 đồng nhất, kiểm quyền kết quả
// TRƯỚC khi đọc dấu / so ETag / tải object, nháp chỉ người chụp còn hạn, thumbnail + tải về, ảnh trả ra CÓ dải dấu và không EXIF,
// không bao giờ trả ảnh sạch, sai phiên bản / thiếu dấu / lỗi kho ⇒ lỗi an toàn, Cache-Control private no-store mọi nhánh.

type ResolveFn = (this: unknown, request: string, ...rest: unknown[]) => string
const M = Module as unknown as { _resolveFilename: ResolveFn; _cache: Record<string, unknown> }
const origResolve = M._resolveFilename
const SERVER_ONLY_STUB = require.resolve('next/dist/compiled/server-only/empty')
const ROOT = path.resolve(__dirname, '..')

// ── Supabase giả: ghi lại mọi truy vấn theo thứ tự (client nào, bảng nào, lọc gì) ────────────────────────────────────────────
type Q = { client: 'user' | 'admin'; table: string; select: string; eq: [string, unknown][] }
let log: Q[] = []
let user: { id: string } | null = null
let tables: { tuf: Record<string, unknown> | null; resultVisible: boolean; stamp: Record<string, unknown> | null }
function fakeClient(client: 'user' | 'admin') {
  return {
    auth: { getUser: async () => ({ data: { user } }) },
    from(table: string) {
      const q: Q = { client, table, select: '', eq: [] }
      const b = {
        select(c: string) { q.select = c; return b },
        eq(c: string, v: unknown) { q.eq.push([c, v]); return b },
        async maybeSingle() {
          log.push(q)
          if (table === 'task_uploaded_files' && client === 'admin') return { data: tables.tuf }
          if (table === 'task_results' && client === 'user') return { data: tables.resultVisible ? { id: q.eq[0]?.[1] } : null }
          if (table === 'task_photo_stamps' && client === 'admin') return { data: tables.stamp }
          throw new Error(`truy vấn ngoài dự kiến: ${client} ${table}`)
        },
      }
      return b
    },
  }
}
const stubModule = (rel: string, exports: unknown) => {
  const file = path.join(ROOT, rel)
  const m = new Module(file) as Module & { loaded: boolean }
  m.filename = file; m.exports = exports; m.loaded = true
  M._cache[file] = m
}
stubModule('lib/supabase/server.ts', { createClient: async () => fakeClient('user') })
stubModule('lib/supabase/admin.ts', { supabaseAdmin: fakeClient('admin') })
M._resolveFilename = function (request, ...rest) { return request === 'server-only' ? SERVER_ONLY_STUB : origResolve.call(this, request, ...rest) }
/* eslint-disable @typescript-eslint/no-require-imports */
const { GET } = require('../app/api/tasks/photos/[id]/route') as typeof import('../app/api/tasks/photos/[id]/route')
/* eslint-enable @typescript-eslint/no-require-imports */
M._resolveFilename = origResolve

// ── GCS giả ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch
let gcs: string[] = []
let objects: Record<string, Buffer> = {}            // "<key>#<generation>" → bytes
let gcsStatus: number | null = null
const SA_KEY = (() => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  return JSON.stringify({ client_email: 'qa-task-camera@example.invalid', project_id: 'qa', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) })
})()
const ENV_KEYS = ['STORAGE_PROVIDER', 'GCS_BUCKET', 'GCS_SA_KEY'] as const
const savedEnv: Record<string, string | undefined> = {}

const ME = '33333333-3333-4333-8333-333333333333', OTHER = '44444444-4444-4444-8444-444444444444'
const TASK = '11111111-1111-4111-8111-111111111111', FILE = '22222222-2222-4222-8222-222222222222'
const KEY = `task-photos/${TASK}/${FILE}/0123456789abcdef_orig.jpg`, TKEY = KEY.replace('_orig', '_thumb')
const GEN = '1765900000000001', TGEN = '1765900000000002'
const FAKE_LOC = '10.77689, 106.70081'          // toạ độ GIẢ (trung tâm TP.HCM, làm tròn 5 chữ số)
let CLEAN: Buffer, CLEAN_THUMB: Buffer

const baseRow = () => ({
  id: FILE, task_id: TASK, result_id: 'r-1', uploaded_by: ME, bucket: 'gcs-pub-live', path: KEY, thumbnail_path: TKEY,
  photo_policy: 'live_geo_v1', capture_status: 'completed', captured_at: '2026-12-18T02:15:30Z', accuracy_m: 18,
  object_generation: GEN, thumb_generation: TGEN, discarded_at: null, deleted_at: null, linked_at: '2026-12-18T02:20:00Z',
  expires_at: '2026-12-19T02:15:30Z',
})
const call = (id: string, qs = '', headers: Record<string, string> = {}) =>
  GET(new NextRequest(`http://localhost/api/tasks/photos/${id}${qs}`, { headers }), { params: Promise.resolve({ id }) })
const order = () => log.map((q) => `${q.client}:${q.table}`)

async function bandStats(buf: Buffer) {
  const img = sharp(buf)
  const meta = await img.metadata()
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true })
  const at = (x: number, y: number) => { const i = (y * info.width + x) * info.channels; return [data[i], data[i + 1], data[i + 2]] }
  let white = 0
  for (let y = Math.floor(info.height * 0.8); y < info.height; y++) for (let x = 0; x < info.width; x++) {
    const [r, g, b] = at(x, y); if (r > 215 && g > 215 && b > 215) white++
  }
  return { meta, top: at(5, 5), corner: at(info.width - 3, info.height - 3), white, w: info.width, h: info.height }
}

test.describe('TASK-CAMERA-1 · route xem ảnh ghép dấu trên server (mig 135) @desktop', () => {
  test.describe.configure({ mode: 'serial' })

  test.beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    process.env.STORAGE_PROVIDER = 'gcs'; process.env.GCS_BUCKET = 'qa-public'; process.env.GCS_SA_KEY = SA_KEY
    // Khung hình SẠCH xám đều (128) — giống thứ trình duyệt tải lên.
    CLEAN = await sharp({ create: { width: 960, height: 720, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg({ quality: 90 }).toBuffer()
    CLEAN_THUMB = await sharp(CLEAN).resize(400).jpeg({ quality: 90 }).toBuffer()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'tok-qa', expires_in: 3600 })
      gcs.push(`${init?.method ?? 'GET'} ${url}`)
      if (gcsStatus) return new Response(null, { status: gcsStatus })
      const u = new URL(url)
      const key = decodeURIComponent(u.pathname.replace('/storage/v1/b/qa-public/o/', ''))
      const body = objects[`${key}#${u.searchParams.get('generation')}`]
      return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response(null, { status: 404 })
    }) as typeof fetch
  })
  test.afterAll(() => {
    globalThis.fetch = realFetch
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
  })
  test.beforeEach(() => {
    log = []; gcs = []; gcsStatus = null; user = { id: ME }
    tables = { tuf: baseRow(), resultVisible: true, stamp: { location_text: FAKE_LOC, store_label: 'QAOS01 · Nhà thuốc QA Circa' } }
    objects = { [`${KEY}#${GEN}`]: CLEAN, [`${TKEY}#${TGEN}`]: CLEAN_THUMB }
  })

  test('người có quyền: 200 JPEG CÓ dải dấu (ảnh gốc trên kho vẫn sạch), không EXIF, private no-store; quyền kết quả kiểm TRƯỚC khi đọc dấu', async () => {
    const res = await call(FILE)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('etag')).toBe(`"${GEN}-s1"`)
    expect(res.headers.get('content-disposition')).toBe(`inline; filename="task-11111111-22222222.jpg"`)
    const out = Buffer.from(await res.arrayBuffer())
    expect(out.equals(CLEAN)).toBe(false)
    const st = await bandStats(out)
    expect([st.w, st.h]).toEqual([960, 720])
    expect(st.meta.exif).toBeUndefined()
    expect(Math.max(...st.top)).toBeGreaterThan(110)                       // phần trên: khung hình gốc
    expect(Math.max(...st.corner)).toBeLessThanOrEqual(70)                 // góc dưới: nền dấu tối
    expect(st.white).toBeGreaterThan(500)                                  // có chữ trắng trong dải
    const clean = await bandStats(CLEAN)
    expect(clean.white).toBe(0)                                            // đối chứng: ảnh trên kho không có chữ
    expect(order()).toEqual(['admin:task_uploaded_files', 'user:task_results', 'admin:task_photo_stamps'])
    expect(log[1].eq).toEqual([['id', 'r-1']])
    expect(gcs).toEqual([`GET https://storage.googleapis.com/storage/v1/b/qa-public/o/${encodeURIComponent(KEY)}?alt=media&generation=${GEN}`])
  })

  test('thumbnail + tải về: đọc đúng key / phiên bản thumbnail, cũng có dấu; dl=1 ⇒ attachment, tên tệp không chứa vị trí / cửa hàng', async () => {
    const res = await call(FILE, '?v=thumb&dl=1')
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toBe(`"${TGEN}-s1"`)
    const cd = res.headers.get('content-disposition')!
    expect(cd).toBe(`attachment; filename="task-11111111-22222222-thumb.jpg"`)
    expect(cd).not.toMatch(/10\.77|106\.70|QAOS01/)
    const st = await bandStats(Buffer.from(await res.arrayBuffer()))
    expect(st.w).toBe(400)
    expect(st.meta.exif).toBeUndefined()
    expect(st.white).toBeGreaterThan(50)
    expect(gcs).toEqual([`GET https://storage.googleapis.com/storage/v1/b/qa-public/o/${encodeURIComponent(TKEY)}?alt=media&generation=${TGEN}`])
  })

  test('chưa đăng nhập ⇒ 401, không đọc gì; ID sai dạng ⇒ 404 trước cả phiên', async () => {
    user = null
    const r = await call(FILE)
    expect(r.status).toBe(401)
    expect(r.headers.get('cache-control')).toBe('private, no-store')
    expect(order()).toEqual([])
    user = { id: ME }
    for (const bad of ['x', `${FILE}/../a`, FILE.toUpperCase() + 'z']) expect((await call(bad)).status, bad).toBe(404)
    expect(order()).toEqual([])
    expect(gcs).toEqual([])
  })

  test('mất quyền xem kết quả (RLS không trả dòng) ⇒ 404 đồng nhất, KHÔNG đọc dấu, KHÔNG gọi kho — cả thumbnail, tải về và If-None-Match đúng ETag', async () => {
    tables.resultVisible = false
    for (const [qs, h] of [['', {}], ['?v=thumb', {}], ['?dl=1', {}], ['', { 'if-none-match': `"${GEN}-s1"` }], ['?v=thumb', { 'if-none-match': `"${TGEN}-s1"` }]] as const) {
      log = []
      const r = await call(FILE, qs, h)
      expect(r.status, qs + JSON.stringify(h)).toBe(404)
      expect(r.headers.get('cache-control')).toBe('private, no-store')
      expect(r.headers.get('etag')).toBeNull()
      expect(order()).toEqual(['admin:task_uploaded_files', 'user:task_results'])
    }
    expect(gcs).toEqual([])
  })

  test('có quyền + If-None-Match đúng ETag ⇒ 304 (sau khi kiểm quyền), không tải object; ETag cũ ⇒ 200', async () => {
    const r = await call(FILE, '', { 'if-none-match': `"${GEN}-s1"` })
    expect(r.status).toBe(304)
    expect(r.headers.get('cache-control')).toBe('private, no-store')
    expect(order()).toEqual(['admin:task_uploaded_files', 'user:task_results', 'admin:task_photo_stamps'])
    expect(gcs).toEqual([])
    expect((await call(FILE, '', { 'if-none-match': `"${GEN}"` })).status).toBe(200)       // ETag trước 135 (không hậu tố dấu)
  })

  test('ảnh nháp: chỉ chính người chụp khi còn hạn; người khác / quá hạn / đã gắn ⇒ 404 không đọc dấu', async () => {
    tables.tuf = { ...baseRow(), result_id: null, linked_at: null, expires_at: new Date(Date.now() + 3_600_000).toISOString() }
    expect((await call(FILE)).status).toBe(200)
    expect(order()).toEqual(['admin:task_uploaded_files', 'admin:task_photo_stamps'])     // nháp: không có kết quả để hỏi RLS
    const cases: [string, () => void][] = [
      ['người khác', () => { user = { id: OTHER } }],
      ['quá hạn', () => { tables.tuf = { ...tables.tuf!, expires_at: new Date(Date.now() - 1000).toISOString() } }],
      ['đã gắn nhưng mất result_id', () => { tables.tuf = { ...tables.tuf!, linked_at: '2026-12-18T02:20:00Z' } }],
    ]
    for (const [why, setup] of cases) {
      log = []; gcs = []
      tables.tuf = { ...baseRow(), result_id: null, linked_at: null, expires_at: new Date(Date.now() + 3_600_000).toISOString() }
      user = { id: ME }
      setup()
      const r = await call(FILE)
      expect(r.status, why).toBe(404)
      expect(order(), why).toEqual(['admin:task_uploaded_files'])
      expect(gcs, why).toEqual([])
    }
  })

  test('dòng không phải ảnh trực tiếp ở kho chung / chưa hoàn tất / đã bỏ / đã xoá ⇒ 404, không hỏi quyền, không gọi kho', async () => {
    const variants: Record<string, unknown>[] = [
      { bucket: 'gcs' }, { bucket: 'gcs-private' }, { photo_policy: 'standard' }, { capture_status: 'pending' },
      { discarded_at: '2026-12-18T03:00:00Z' }, { deleted_at: '2026-12-18T03:00:00Z' },
    ]
    for (const v of variants) {
      log = []
      tables.tuf = { ...baseRow(), ...v }
      expect((await call(FILE)).status, JSON.stringify(v)).toBe(404)
      expect(order()).toEqual(['admin:task_uploaded_files'])
    }
    log = []
    tables.tuf = null
    expect((await call(FILE)).status).toBe(404)
    expect(gcs).toEqual([])
  })

  test('thiếu dấu / thiếu giờ chụp / thiếu phiên bản ⇒ 404 an toàn, KHÔNG trả ảnh sạch thay thế', async () => {
    tables.stamp = null
    expect((await call(FILE)).status).toBe(404)
    expect(gcs).toEqual([])
    tables.stamp = { location_text: FAKE_LOC, store_label: '—' }
    tables.tuf = { ...baseRow(), captured_at: null }
    expect((await call(FILE)).status).toBe(404)
    tables.tuf = { ...baseRow(), accuracy_m: 0 }
    expect((await call(FILE)).status).toBe(404)
    tables.tuf = { ...baseRow(), thumb_generation: null }
    expect((await call(FILE, '?v=thumb')).status).toBe(404)
    expect(gcs).toEqual([])
  })

  test('object khác phiên bản đã ghim (bị thay) ⇒ 404; kho lỗi ⇒ 502; object không phải JPEG ⇒ 502 — không lộ ảnh, không log key', async () => {
    objects = { [`${KEY}#999`]: CLEAN }                                    // có object nhưng phiên bản khác
    expect((await call(FILE)).status).toBe(404)
    objects = { [`${KEY}#${GEN}`]: CLEAN }
    gcsStatus = 503
    const errs: string[] = []
    const orig = console.error
    console.error = (...a: unknown[]) => { errs.push(a.map(String).join(' ')) }
    try {
      const r = await call(FILE)
      expect(r.status).toBe(502)
      expect(r.headers.get('cache-control')).toBe('private, no-store')
      gcsStatus = null
      objects = { [`${KEY}#${GEN}`]: await sharp(CLEAN).png().toBuffer() }
      expect((await call(FILE)).status).toBe(502)
    } finally { console.error = orig }
    expect(errs.length).toBe(2)
    expect(errs.join('\n')).not.toMatch(/task-photos|10\.77|106\.70|QAOS01|qa-public/)
  })
})
