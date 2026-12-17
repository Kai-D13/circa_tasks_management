import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Module from 'node:module'
import { test, expect } from '@playwright/test'
import { NextRequest } from 'next/server'

// TASK-UPLOAD-CLEANUP-1 · phương án A (PM 17/12/2026) — chạy THẬT route cron cleanup-uploads trên một Supabase GIẢ trong bộ
// nhớ (không DB, không kho). Điều cần chứng minh: với MỌI kiểu dòng — hợp lệ, giả, trỏ ngoài vùng, trùng cột, mất liên kết sau
// khi nộp, kho cũ, lỗi truy vấn, quá 200 dòng, chạy lại — route không xoá object, không sửa / xoá dòng nào; chỉ đếm và ghi một
// dòng nhật ký. Mọi lời gọi mạng (kho GCS / Supabase Storage đều đi qua fetch) bị đếm và phải bằng 0.

type Row = Record<string, unknown>
type PgErr = { code: string; message: string }
type Call = { table: string; op: 'select' | 'insert' | 'update' | 'delete' }

class FakeDb {
  tables: Record<string, Row[]> = {}
  /** Cột CHƯA có trong DB (mô phỏng schema trước migration 134): select / insert đụng tới ⇒ lỗi. */
  missing: Record<string, string[]> = {}
  calls: Call[] = []
  /** Trả lỗi cho lời gọi khớp (table, op) thứ n (đếm từ 1); null = không lỗi. */
  failOn: ((c: Call, nth: number) => PgErr | null) | null = null
  rows(t: string): Row[] { return (this.tables[t] ??= []) }
  count(table: string, op: Call['op']) { return this.calls.filter((c) => c.table === table && c.op === op).length }
  writes() { return this.calls.filter((c) => c.op === 'update' || c.op === 'delete' || (c.op === 'insert' && c.table !== 'task_logs')) }
}

function query(db: FakeDb, table: string) {
  const st = { op: 'select' as Call['op'], cols: '*', filters: [] as ((r: Row) => boolean)[], payload: null as Row | Row[] | null, order: [] as string[], range: null as [number, number] | null, limit: 0 }
  const run = (): { data: unknown; error: PgErr | null } => {
    const call = { table, op: st.op }
    db.calls.push(call)
    const err = db.failOn?.(call, db.count(table, st.op))
    if (err) return { data: null, error: err }
    const used = st.op === 'select' ? st.cols.split(/[\s,()]+/).filter(Boolean) : Object.keys((Array.isArray(st.payload) ? st.payload[0] : st.payload) ?? {})
    const bad = (db.missing[table] ?? []).find((c) => used.includes(c))
    if (bad) return { data: null, error: { code: '42703', message: `column ${table}.${bad} does not exist` } }
    const all = db.rows(table)
    const match = (r: Row) => st.filters.every((f) => f(r))
    if (st.op === 'select') {
      let out = all.filter(match)
      for (const k of [...st.order].reverse()) out = [...out].sort((a, b) => String(a[k]).localeCompare(String(b[k])))
      if (st.range) out = out.slice(st.range[0], st.range[1] + 1)
      if (st.limit) out = out.slice(0, st.limit)
      return { data: out.map((r) => ({ ...r })), error: null }
    }
    if (st.op === 'insert') { all.push(...(Array.isArray(st.payload) ? st.payload : [st.payload!])); return { data: null, error: null } }
    if (st.op === 'update') { for (const r of all.filter(match)) Object.assign(r, st.payload); return { data: null, error: null } }
    db.tables[table] = all.filter((r) => !match(r))
    return { data: null, error: null }
  }
  const q = {
    select(cols = '*') { st.cols = cols; return q },
    insert(p: Row | Row[]) { st.op = 'insert'; st.payload = p; return q },
    update(p: Row) { st.op = 'update'; st.payload = p; return q },
    delete() { st.op = 'delete'; return q },
    eq(k: string, v: unknown) { st.filters.push((r) => r[k] === v); return q },
    is(k: string, v: unknown) { st.filters.push((r) => (r[k] ?? null) === v); return q },
    lt(k: string, v: string) { st.filters.push((r) => String(r[k]) < v); return q },
    lte(k: string, v: string) { st.filters.push((r) => String(r[k]) <= v); return q },
    in(k: string, v: unknown[]) { st.filters.push((r) => v.includes(r[k])); return q },
    order(k: string) { st.order.push(k); return q },
    range(a: number, b: number) { st.range = [a, b]; return q },
    limit(n: number) { st.limit = n; return q },
    then<T>(ok: (v: { data: unknown; error: PgErr | null }) => T) { return Promise.resolve(run()).then(ok) },
  }
  return q
}

// Nạp route sau khi đặt env giả; mọi lời gọi supabaseAdmin.from được thay bằng bản giả ở từng ca.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://supabase.invalid'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'qa-not-a-real-key'
type ResolveFn = (this: unknown, request: string, ...rest: unknown[]) => string
const M = Module as unknown as { _resolveFilename: ResolveFn }
const origResolve = M._resolveFilename
const SERVER_ONLY_STUB = require.resolve('next/dist/compiled/server-only/empty')
M._resolveFilename = function (request, ...rest) { return request === 'server-only' ? SERVER_ONLY_STUB : origResolve.call(this, request, ...rest) }
/* eslint-disable @typescript-eslint/no-require-imports */
const { supabaseAdmin } = require('../lib/supabase/admin') as typeof import('../lib/supabase/admin')
const { GET } = require('../app/api/cron/cleanup-uploads/route') as typeof import('../app/api/cron/cleanup-uploads/route')
const { publicKeyProblem, PUBLIC_SCAN_MAX_ROWS } = require('../lib/tasks/server/publicUploadScan') as typeof import('../lib/tasks/server/publicUploadScan')
/* eslint-enable @typescript-eslint/no-require-imports */
M._resolveFilename = origResolve

const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222'
const UA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', UB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const key = (task: string, name: string) => `tasks/${task}/image/${name}`
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
let seq = 0
/** Một dòng task_uploaded_files giả: mặc định là tệp mồ côi HỢP LỆ 48 giờ tuổi ở kho GCS công khai. */
function file(o: Row = {}): Row {
  const n = String(++seq).padStart(5, '0')
  const task = (o.task_id as string) ?? T1
  return {
    id: `f-${n}`, task_id: task, uploaded_by: UA, bucket: 'gcs', path: key(task, `${n}_orig.jpg`), thumbnail_path: key(task, `${n}_thumb.jpg`),
    mime_type: 'image/jpeg', created_at: hoursAgo(48), linked_at: null, deleted_at: null, result_id: null, ...o,
  }
}

type Body = { ok: boolean; mode?: string; deleted?: number; errors?: string[]; live_photos?: Record<string, unknown>; public?: { scanned: number; eligible: number; skipped: Record<string, number>; truncated: boolean } }
/** Gọi route thật với Supabase giả; trả phản hồi + số lời gọi mạng + bản chụp dòng trước / sau. */
type RpcStub = () => { data: unknown; error: PgErr | null }
const NO_RPC: RpcStub = () => ({ data: null, error: { code: 'PGRST202', message: 'no function' } })
type Net = (url: string, init?: RequestInit) => Promise<Response>
async function run(db: FakeDb, headers: Record<string, string> = { authorization: 'Bearer qa-cron' }, rpc: RpcStub = NO_RPC, net?: Net) {
  const admin = supabaseAdmin as unknown as { from: unknown; rpc: unknown }
  const saved = { from: admin.from, rpc: admin.rpc, secret: process.env.CRON_SECRET, fetch: globalThis.fetch }
  let network = 0
  admin.from = (t: string) => query(db, t)
  // Bản hợp nhất với TASK-CAMERA-1 còn gọi RPC dọn ảnh riêng tư: trả "DB chưa có hàm" để phần đó đứng yên.
  admin.rpc = async () => rpc()
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    network++
    if (!net) throw new Error('QA: không được gọi mạng')
    return net(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url, init)
  }) as typeof fetch
  process.env.CRON_SECRET = 'qa-cron'
  const before = JSON.stringify(db.rows('task_uploaded_files'))
  try {
    const res = await GET(new NextRequest('http://localhost/api/cron/cleanup-uploads', { headers }))
    return { status: res.status, body: (await res.json()) as Body, network, untouched: JSON.stringify(db.rows('task_uploaded_files')) === before }
  } finally {
    admin.from = saved.from
    admin.rpc = saved.rpc
    globalThis.fetch = saved.fetch
    if (saved.secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved.secret
  }
}
/** Bất biến của chế độ thống kê: không lời gọi mạng, không ghi gì ngoài nhật ký, dòng tệp y nguyên. */
function expectNothingDeleted(db: FakeDb, r: Awaited<ReturnType<typeof run>>) {
  expect(r.network, 'số lời gọi mạng (xoá object đi qua fetch)').toBe(0)
  expect(db.writes(), 'lệnh ghi ngoài task_logs').toEqual([])
  expect(r.untouched, 'dòng task_uploaded_files giữ nguyên').toBe(true)
  expect(r.body.deleted ?? 0).toBe(0)
}

test.describe('TASK-UPLOAD-CLEANUP-1 · cron dọn tệp task thường chạy chế độ thống kê (Supabase giả) @desktop', () => {
  test.describe.configure({ mode: 'serial' })

  test('khoá nguồn: route và hàm quét không có đường xoá object / sửa dòng', () => {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    const route = read('app/api/cron/cleanup-uploads/route.ts'), scan = read('lib/tasks/server/publicUploadScan.ts')
    const code = (s: string) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
    // Hàm quét chỉ đọc; route không còn nhập hàm xoá của kho công khai, không gọi Supabase Storage.
    expect(code(scan)).not.toMatch(/deleteObject|storage\/gcs|\.storage\b|\.remove\(|\.delete\(|\.update\(|\.upsert\(|\.insert\(|\.rpc\(|fetch\(/)
    expect(code(route)).not.toMatch(/deleteObject\(|storage\/gcs'|\.storage\b|\.remove\(/)
    expect(code(route)).toContain('scanPublicOrphanUploads()')
    // Nhật ký lỗi chỉ in mã, không in đường dẫn tệp.
    for (const line of (route + scan).split('\n').filter((l) => l.includes('console.error'))) expect(line).not.toMatch(/\bpath\b|\bkeys?\b|\bk\b|\.message\b/)
  })

  test('publicKeyProblem: chỉ nhận tasks/<task của dòng>/image/<một tên tệp>', () => {
    expect(publicKeyProblem(key(T1, '1765900000000_0a1b2c3d_orig.jpg'), T1)).toBeNull()
    expect(publicKeyProblem(key(UA.toUpperCase(), 'a.jpg'), UA), 'mã task viết hoa không khớp key do server cấp').toBe('KEY_OUTSIDE_TASK')
    for (const k of [key(T2, 'a.jpg'), `prescriptions/s/x/a.jpg`, 'guides/a.html', `tasks/${T1}/file/a.pdf`, `tasks/${T1}/image/a/b.jpg`, `tasks/${T1}/image`, `/tasks/${T1}/image/a.jpg`, `task-photos/${T1}/x/a.jpg`])
      expect(publicKeyProblem(k, T1), k).toBe('KEY_OUTSIDE_TASK')
    for (const k of [key(T1, '..'), key(T1, 'a..b.jpg'), key(T1, 'a%2Fb.jpg'), key(T1, 'a b.jpg'), key(T1, ''), key(T1, 'x'.repeat(201))])
      expect(publicKeyProblem(k, T1), k).toBe('KEY_BAD_NAME')
    for (const k of [null, undefined, '', 5]) expect(publicKeyProblem(k, T1), String(k)).toBe('KEY_MISSING')
  })

  test('thiếu / sai CRON_SECRET ⇒ 401, không đọc gì', async () => {
    const db = new FakeDb(); db.rows('task_uploaded_files').push(file())
    for (const h of [{}, { authorization: 'Bearer sai' }] as Record<string, string>[]) {
      const r = await run(db, h)
      expect(r.status).toBe(401)
      expect(db.calls).toEqual([])
      expect(r.network).toBe(0)
    }
  })

  test('không có dòng nào quá 24 giờ ⇒ 200, không ghi nhật ký; tệp vừa tải (dưới 24 giờ) không bị xét', async () => {
    const db = new FakeDb(); db.rows('task_uploaded_files').push(file({ created_at: hoursAgo(1) }), file({ created_at: hoursAgo(23.9) }))
    const r = await run(db)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, mode: 'stats', deleted: 0, public: { scanned: 0, eligible: 0, skipped: {}, truncated: false } })
    expect(r.body.errors).toBeUndefined()
    expect(db.count('task_logs', 'insert')).toBe(0)
    expectNothingDeleted(db, r)
  })

  test('tệp mồ côi hợp lệ: được đếm eligible nhưng KHÔNG bị xoá; đã gắn / đã xoá không bị xét', async () => {
    const db = new FakeDb()
    db.rows('task_uploaded_files').push(file(), file(), file({ linked_at: hoursAgo(40) }), file({ deleted_at: hoursAgo(10) }))
    const r = await run(db)
    expect(r.status).toBe(200)
    expect(r.body.public).toEqual({ scanned: 2, eligible: 2, skipped: {}, truncated: false })
    expectNothingDeleted(db, r)
    const log = db.rows('task_logs')[0] as { action: string; metadata: Row }
    expect(log.action).toBe('cleanup_orphan_uploads')
    expect(log.metadata).toMatchObject({ mode: 'stats', deleted: 0, scanned: 2, eligible: 2, held: [], cutoff_hours: 24 })
  })

  test('dòng giả / không xác minh được: bỏ qua kèm mã lý do, không xoá gì', async () => {
    const db = new FakeDb()
    const victim = file({ task_id: T2, uploaded_by: UB, linked_at: hoursAgo(30) })          // ảnh đã nộp của task khác
    const mate = file({ uploaded_by: UB, linked_at: hoursAgo(30) })                         // ảnh đã nộp của đồng nghiệp cùng task
    const same = key(T1, 'same.jpg')
    db.rows('task_uploaded_files').push(victim, mate,
      file({ id: 'x-rx', path: 'prescriptions/store/sub/toa.jpg' }),                         // trỏ sang module khác
      file({ id: 'x-other-task', thumbnail_path: victim.path }),                             // thumbnail = ảnh của task khác
      file({ id: 'x-mate-orig', thumbnail_path: mate.path }),                                // thumbnail = ảnh gốc của dòng khác cùng task
      file({ id: 'x-mate-thumb', path: mate.thumbnail_path, thumbnail_path: key(T1, 'z.jpg') }), // path = thumbnail của dòng khác
      file({ id: 'x-dotdot', path: key(T1, 'a/../../x.jpg') }),
      file({ id: 'x-name', path: key(T1, '..%2Fguides%2Fx.html') }),
      file({ id: 'x-same', path: same, thumbnail_path: same }),                              // trùng giữa hai cột
      file({ id: 'x-nothumb', thumbnail_path: null }),
      file({ id: 'x-nouser', uploaded_by: null }),
      file({ id: 'x-legacy', bucket: 'task-uploads' }),                                      // kho Supabase cũ
      file({ id: 'x-ok' }))                                                                  // đối chứng: hợp lệ
    const r = await run(db)
    expect(r.status).toBe(200)
    expect(r.body.public).toEqual({
      scanned: 11, eligible: 1, truncated: false,
      skipped: { KEY_OUTSIDE_TASK: 3, KEY_USED_BY_OTHER_ROW: 2, KEY_BAD_NAME: 1, KEY_REPEATED: 1, KEY_MISSING: 1, NO_UPLOADER: 1, BUCKET_NOT_SUPPORTED: 1 },
    })
    expectNothingDeleted(db, r)
    const held = (db.rows('task_logs')[0] as { metadata: { held: { id: string; why: string }[] } }).metadata.held
    expect(held).toHaveLength(10)
    expect(held.find((h) => h.id === 'x-mate-orig')?.why).toBe('KEY_USED_BY_OTHER_ROW')
    // Nhật ký không mang đường dẫn tệp.
    expect(JSON.stringify(db.rows('task_logs'))).not.toMatch(/tasks\/|prescriptions\/|\.jpg/)
  })

  test('ảnh đã có trong kết quả nhưng chưa gắn liên kết: giữ cả cặp, ghi nhận, không tự gắn', async () => {
    const db = new FakeDb()
    const lost = file({ id: 'lost' }), lostThumbOnly = file({ id: 'lost-thumb' }), plain = file({ id: 'plain' })
    db.rows('task_uploaded_files').push(lost, lostThumbOnly, plain)
    db.rows('task_results').push(
      { id: 'r1', task_id: T1, output_data: { image: [{ url: `https://storage.googleapis.com/duocsi-circa-vn/${lost.path}`, path: lost.path }] } },
      { id: 'r2', task_id: T1, output_data: { image: [{ thumbnailUrl: `https://storage.googleapis.com/duocsi-circa-vn/${lostThumbOnly.thumbnail_path}` }] } },
      { id: 'r3', task_id: T2, output_data: { image: [{ path: plain.path }] } })   // kết quả của TASK KHÁC không tính
    const r = await run(db)
    expect(r.body.public).toEqual({ scanned: 3, eligible: 1, skipped: { KEY_IN_SUBMITTED_RESULT: 2 }, truncated: false })
    expectNothingDeleted(db, r)
    expect(db.rows('task_uploaded_files').every((f) => f.linked_at === null && f.result_id === null && f.deleted_at === null)).toBe(true)
  })

  test('nộp chen vào giữa lượt quét: vẫn không có gì để mất (không có lệnh xoá)', async () => {
    const db = new FakeDb(); const f = file(); db.rows('task_uploaded_files').push(f)
    // Kết quả xuất hiện ngay SAU khi cron đã đọc xong danh sách kết quả của task — đúng khe hở mà chế độ xoá không chứng minh được.
    db.failOn = (c) => { if (c.table === 'task_logs') db.rows('task_results').push({ id: 'late', task_id: T1, output_data: { image: [{ path: f.path }] } }); return null }
    const r = await run(db)
    expect(r.body.public?.eligible).toBe(1)
    expectNothingDeleted(db, r)
  })

  test('lỗi truy vấn ở từng bước ⇒ ok:false + HTTP 500, không ghi gì, không kết luận dở', async () => {
    const steps: [Call['table'], Call['op'], number, string][] = [
      ['task_uploaded_files', 'select', 1, 'public_scan_candidates_failed'],
      ['task_uploaded_files', 'select', 2, 'public_scan_task_files_failed'],
      ['task_results', 'select', 1, 'public_scan_task_results_failed'],
    ]
    for (const [table, op, nth, code] of steps) {
      const db = new FakeDb(); db.rows('task_uploaded_files').push(file(), file({ task_id: T2 }))
      db.failOn = (c, n) => (c.table === table && c.op === op && n === nth ? { code: '57014', message: 'statement timeout' } : null)
      const r = await run(db)
      expect(r.status, code).toBe(500)
      expect(r.body, code).toMatchObject({ ok: false, mode: 'stats', deleted: 0, errors: [code] })
      expect(db.count('task_logs', 'insert'), code).toBe(0)
      expectNothingDeleted(db, r)
    }
    // Ghi nhật ký hỏng ⇒ cũng 500 (mất dấu vết đối soát), số đếm vẫn trả về.
    const db = new FakeDb(); db.rows('task_uploaded_files').push(file())
    db.failOn = (c) => (c.table === 'task_logs' ? { code: '23514', message: 'check' } : null)
    const r = await run(db)
    expect(r.status).toBe(500)
    expect(r.body).toMatchObject({ ok: false, errors: ['log_insert_failed'], public: { scanned: 1, eligible: 1 } })
    expect(r.network).toBe(0)
    expect(r.untouched).toBe(true)
  })

  test('hơn 200 dòng: 200 dòng bị bỏ qua ở đầu không chặn dòng sau; vượt trần thì báo truncated; chạy lại cho cùng kết quả', async () => {
    const db = new FakeDb()
    for (let i = 0; i < 200; i++) db.rows('task_uploaded_files').push(file({ created_at: hoursAgo(100), path: 'guides/x-' + i + '.html' }))
    for (let i = 0; i < 250; i++) db.rows('task_uploaded_files').push(file({ created_at: hoursAgo(50), task_id: i % 2 ? T1 : T2 }))
    const r1 = await run(db)
    expect(r1.body.public).toEqual({ scanned: 450, eligible: 250, skipped: { KEY_OUTSIDE_TASK: 200 }, truncated: false })
    expectNothingDeleted(db, r1)
    expect((db.rows('task_logs')[0] as { metadata: { held: unknown[] } }).metadata.held).toHaveLength(50)
    const r2 = await run(db)
    expect(r2.body.public).toEqual(r1.body.public)
    expect(db.count('task_logs', 'insert')).toBe(2)
    expectNothingDeleted(db, r2)

    for (let i = 0; i < PUBLIC_SCAN_MAX_ROWS; i++) db.rows('task_uploaded_files').push(file({ created_at: hoursAgo(30) }))
    const r3 = await run(db)
    expect(r3.status).toBe(200)
    expect(r3.body.public).toMatchObject({ scanned: PUBLIC_SCAN_MAX_ROWS, truncated: true })
    expectNothingDeleted(db, r3)
  })

  test('schema có / chưa có migration camera: không đụng cột 134; dòng kho riêng tư không bị tính ở phần công khai', async () => {
    const cols134 = ['photo_policy', 'expires_at', 'discarded_at', 'captured_at', 'accuracy_m']
    // Chưa có 134: mọi truy vấn nhắc tới cột của 134 sẽ lỗi ⇒ route phải chạy bình thường.
    const old = new FakeDb(); old.missing = { task_uploaded_files: cols134, tasks: ['photo_policy'] }
    old.rows('task_uploaded_files').push(file())
    const r1 = await run(old)
    expect(r1.status).toBe(200)
    expect(r1.body.public).toMatchObject({ scanned: 1, eligible: 1 })
    expectNothingDeleted(old, r1)
    // Đã có 134: dòng ảnh chụp trực tiếp (kho riêng tư) thuộc phần dọn riêng tư — phần công khai không xét, không đếm.
    const neu = new FakeDb()
    neu.rows('task_uploaded_files').push(file(), file({ bucket: 'gcs-private', path: `task-photos/${T1}/f/a_orig.jpg`, thumbnail_path: `task-photos/${T1}/f/a_thumb.jpg`, photo_policy: 'live_geo_v1' }))
    const r2 = await run(neu)
    expect(r2.body.public).toEqual({ scanned: 1, eligible: 1, skipped: {}, truncated: false })
    expectNothingDeleted(neu, r2)
  })

  test('bản hợp nhất với TASK-CAMERA-1: lỗi phần riêng tư không che phần công khai và ngược lại; phần công khai vẫn không xoá gì', async () => {
    const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'app/api/cron/cleanup-uploads/route.ts'), 'utf8')
    test.skip(!routeSrc.includes('cleanupLivePhotos'), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1 (nhánh vá A riêng không có phần ảnh riêng tư)')
    const savedBucket = process.env.GCS_PRIVATE_BUCKET
    delete process.env.GCS_PRIVATE_BUCKET
    try {
      // RPC dọn ảnh riêng tư lỗi ⇒ 500 + mã lỗi; số đếm phần công khai vẫn có, không xoá gì.
      const a = new FakeDb(); a.rows('task_uploaded_files').push(file())
      const ra = await run(a, undefined, () => ({ data: null, error: { code: 'XX000', message: 'boom' } }))
      expect(ra.status).toBe(500)
      expect(ra.body).toMatchObject({ ok: false, mode: 'stats', deleted: 0, errors: ['claim_rpc_failed'], public: { scanned: 1, eligible: 1 } })
      expectNothingDeleted(a, ra)
      // RPC trả ảnh riêng tư cần dọn nhưng kho riêng tư chưa cấu hình ⇒ không gọi kho, báo lỗi cấu hình.
      const b = new FakeDb(); b.rows('task_uploaded_files').push(file())
      const rb = await run(b, undefined, () => ({ data: [{ id: 'p1', path: `task-photos/${T1}/p1/a_orig.jpg`, thumbnail_path: `task-photos/${T1}/p1/a_thumb.jpg` }], error: null }))
      expect(rb.status).toBe(500)
      expect(rb.body.errors).toEqual(['private_storage_not_configured'])
      expect(rb.body.public).toMatchObject({ scanned: 1, eligible: 1 })
      expect(rb.network).toBe(0)
      expect(rb.untouched).toBe(true)
      // Phần công khai lỗi truy vấn, phần riêng tư đứng yên ⇒ 500, vẫn trả kết quả phần riêng tư.
      const c = new FakeDb(); c.rows('task_uploaded_files').push(file())
      c.failOn = (call, n) => (call.table === 'task_uploaded_files' && call.op === 'select' && n === 1 ? { code: '57014', message: 'timeout' } : null)
      const rc = await run(c)
      expect(rc.status).toBe(500)
      expect(rc.body.errors).toEqual(['public_scan_candidates_failed'])
      expect(rc.body.live_photos).toMatchObject({ deleted: 0, failed: 0, skipped: 'no_rpc' })
      expectNothingDeleted(c, rc)
    } finally {
      if (savedBucket === undefined) delete process.env.GCS_PRIVATE_BUCKET; else process.env.GCS_PRIVATE_BUCKET = savedBucket
    }
  })

  // ── Phần ảnh riêng tư của bản hợp nhất (PM 17/12 §2.3) — kho giả ở mức HTTP ─────────────────────────────────────────────
  const PRIVATE_BUCKET = 'qa-private-bucket', PUBLIC_BUCKET = 'qa-public-bucket'
  type Store = { objects: Set<string>; fail: Set<string>; requests: { method: string; url: string }[] }
  const mkStore = (...keys: string[]): Store => ({ objects: new Set(keys), fail: new Set(), requests: [] })
  /** Google token + GCS JSON API giả: chỉ nhận DELETE vào bucket riêng tư; mọi URL khác trả 599 và bị kiểm ở cuối ca. */
  const fakeGcs = (st: Store): Net => async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    st.requests.push({ method, url })
    if (url === 'https://oauth2.googleapis.com/token') return new Response(JSON.stringify({ access_token: 'qa-token', expires_in: 3600 }), { status: 200 })
    const m = /^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/?]+)\/o\/([^/?]+)$/.exec(url)
    if (method === 'DELETE' && m && decodeURIComponent(m[1]) === PRIVATE_BUCKET) {
      const k = decodeURIComponent(m[2])
      if (st.fail.has(k)) return new Response('qa', { status: 503 })
      return new Response(null, { status: st.objects.delete(k) ? 204 : 404 })
    }
    return new Response('qa: unexpected', { status: 599 })
  }
  const deletesOf = (st: Store) => st.requests.filter((q) => q.method === 'DELETE')
  /** Mọi request ra ngoài chỉ là token hoặc DELETE vào bucket riêng tư, key trong vùng task-photos/. Không có kho công khai / Supabase cũ. */
  function expectOnlyPrivateDeletes(st: Store) {
    for (const q of st.requests) {
      if (q.url === 'https://oauth2.googleapis.com/token') continue
      expect(q.method, q.url).toBe('DELETE')
      expect(q.url.startsWith(`https://storage.googleapis.com/storage/v1/b/${PRIVATE_BUCKET}/o/task-photos%2F`), 'chỉ xoá kho riêng tư, vùng task-photos/').toBe(true)
      expect(q.url).not.toContain(PUBLIC_BUCKET)
    }
  }
  const claimFrom = (db: FakeDb): RpcStub => () => ({
    data: db.rows('task_uploaded_files').filter((r) => r.bucket === 'gcs-private' && r.discarded_at && !r.deleted_at)
      .map((r) => ({ id: r.id, path: r.path, thumbnail_path: r.thumbnail_path })), error: null,
  })
  const privateRow = (id: string) => file({ id, bucket: 'gcs-private', path: `task-photos/${T1}/${id}/a_orig.jpg`, thumbnail_path: `task-photos/${T1}/${id}/a_thumb.jpg`, discarded_at: hoursAgo(1), photo_policy: 'live_geo_v1' })
  const publicSnapshot = (db: FakeDb) => JSON.stringify(db.rows('task_uploaded_files').filter((r) => r.bucket !== 'gcs-private'))
  async function withPrivateEnv(fn: () => Promise<void>) {
    const keys = ['GCS_PRIVATE_BUCKET', 'GCS_BUCKET', 'GCS_SA_KEY'] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
    process.env.GCS_PRIVATE_BUCKET = PRIVATE_BUCKET
    process.env.GCS_BUCKET = PUBLIC_BUCKET
    process.env.GCS_SA_KEY = JSON.stringify({ client_email: 'qa-cleanup@qa.invalid', private_key: privateKey, project_id: 'qa' })
    try { await fn() } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } }
  }
  const isMerged = () => fs.readFileSync(path.join(__dirname, '..', 'app/api/cron/cleanup-uploads/route.ts'), 'utf8').includes('cleanupLivePhotos')
  type Live = { deleted: number; failed: number; skipped?: string; errors: string[]; purge: { purged: number; failed: number; skipped?: string; errors: string[] } }

  test('ảnh riêng tư xoá một phần (hai chiều): 500, không đánh dấu cả cặp, không mất việc thử lại; lần sau hoàn tất đúng một lần', async () => {
    test.skip(!isMerged(), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1')
    await withPrivateEnv(async () => {
      for (const failing of ['orig', 'thumb'] as const) {
        const db = new FakeDb()
        const pub = file(), p = privateRow(`p-${failing}`)
        db.rows('task_uploaded_files').push(pub, p)
        const st = mkStore(p.path as string, p.thumbnail_path as string)
        const bad = (failing === 'orig' ? p.path : p.thumbnail_path) as string, good = (failing === 'orig' ? p.thumbnail_path : p.path) as string
        st.fail.add(bad)
        const pubBefore = publicSnapshot(db)

        const r1 = await run(db, undefined, claimFrom(db), fakeGcs(st))
        expect(r1.status, failing).toBe(500)
        expect(r1.body.errors, failing).toEqual(['storage_delete_failed:1'])
        expect(r1.body.live_photos as Live, failing).toMatchObject({ deleted: 0, failed: 1, purge: { purged: 0, failed: 0 } })
        expect(r1.body.public, 'lỗi riêng tư không che phần công khai').toMatchObject({ scanned: 1, eligible: 1 })
        expect(r1.body.deleted).toBe(0)
        expect(p.deleted_at, 'cặp chưa xong ⇒ không đánh dấu').toBeNull()
        expect(db.rows('task_photo_purge_queue'), 'chưa xong ⇒ chưa xếp lượt quét cuối').toEqual([])
        expect([...st.objects], 'tệp lỗi còn nguyên, tệp kia đã xoá').toEqual([bad])
        expect(deletesOf(st).length).toBe(2)

        st.fail.clear()
        const r2 = await run(db, undefined, claimFrom(db), fakeGcs(st))
        expect(r2.status, failing).toBe(200)
        expect(r2.body.ok).toBe(true)
        expect(r2.body.live_photos as Live).toMatchObject({ deleted: 1, failed: 0, errors: [], purge: { purged: 0, failed: 0 } })
        expect(typeof p.deleted_at).toBe('string')
        expect(db.rows('task_photo_purge_queue').map((q) => [q.path, q.thumbnail_path, q.final])).toEqual([[p.path, p.thumbnail_path, true]])
        expect(st.objects.size).toBe(0)
        expect(deletesOf(st).length, 'thử lại xoá cả cặp (tệp đã mất trả 404, vẫn tính là xong)').toBe(4)
        void good

        const markedAt = p.deleted_at
        const r3 = await run(db, undefined, claimFrom(db), fakeGcs(st))
        expect(r3.status).toBe(200)
        expect(r3.body.live_photos as Live).toMatchObject({ deleted: 0, failed: 0, purge: { purged: 0 } })
        expect(deletesOf(st).length, 'đã xong ⇒ không xoá lại').toBe(4)
        expect(p.deleted_at).toBe(markedAt)
        expect(db.rows('task_photo_purge_queue')).toHaveLength(1)
        expect(db.rows('task_logs').filter((l) => l.action === 'cleanup_live_photos')).toHaveLength(2)

        expectOnlyPrivateDeletes(st)
        expect(publicSnapshot(db), 'dòng công khai y nguyên').toBe(pubBefore)
      }
    })
  })

  test('hàng đợi quét cuối xoá một phần: giữ dòng, 500; thử lại dời lịch đúng một lần, lượt cuối bỏ dòng đúng một lần', async () => {
    test.skip(!isMerged(), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1')
    await withPrivateEnv(async () => {
      const db = new FakeDb()
      const q = { id: 'q1', path: `task-photos/${T2}/q1/a_orig.jpg`, thumbnail_path: `task-photos/${T2}/q1/a_thumb.jpg`, final: false, not_before: hoursAgo(1) }
      db.rows('task_photo_purge_queue').push(q)
      const st = mkStore(q.path, q.thumbnail_path)
      st.fail.add(q.thumbnail_path)

      const r1 = await run(db, undefined, NO_RPC, fakeGcs(st))
      expect(r1.status).toBe(500)
      expect(r1.body.errors).toEqual(['storage_delete_failed:1'])
      expect((r1.body.live_photos as Live).purge).toMatchObject({ purged: 0, failed: 1 })
      expect(q).toMatchObject({ final: false, not_before: q.not_before })
      expect([...st.objects]).toEqual([q.thumbnail_path])

      st.fail.clear()
      const r2 = await run(db, undefined, NO_RPC, fakeGcs(st))
      expect(r2.status).toBe(200)
      expect((r2.body.live_photos as Live).purge).toMatchObject({ purged: 1, failed: 0 })
      expect(q.final).toBe(true)
      expect(String(q.not_before) > new Date(Date.now() + 7 * 86_400_000).toISOString(), 'lượt cuối dời sau ~8 ngày').toBe(true)
      expect(db.rows('task_photo_purge_queue')).toHaveLength(1)

      const r3 = await run(db, undefined, NO_RPC, fakeGcs(st))
      expect((r3.body.live_photos as Live).purge.purged, 'chưa tới hạn lượt cuối ⇒ không làm gì').toBe(0)
      const before3 = deletesOf(st).length

      q.not_before = hoursAgo(1)
      const r4 = await run(db, undefined, NO_RPC, fakeGcs(st))
      expect(r4.status).toBe(200)
      expect((r4.body.live_photos as Live).purge).toMatchObject({ purged: 1, failed: 0 })
      expect(db.rows('task_photo_purge_queue'), 'lượt cuối xong ⇒ bỏ dòng').toEqual([])
      expect(deletesOf(st).length - before3).toBe(2)

      const r5 = await run(db, undefined, NO_RPC, fakeGcs(st))
      expect((r5.body.live_photos as Live).purge.purged).toBe(0)
      expect(deletesOf(st).length - before3, 'không xoá thêm').toBe(2)
      expectOnlyPrivateDeletes(st)
    })
  })

  test('ghi trạng thái dọn riêng tư hỏng (xếp lượt quét cuối / đánh dấu deleted_at): 500, không tính là xong, lượt sau hoàn tất', async () => {
    test.skip(!isMerged(), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1')
    await withPrivateEnv(async () => {
      for (const [table, op, code] of [['task_photo_purge_queue', 'insert', 'purge_queue_insert_failed'], ['task_uploaded_files', 'update', 'mark_deleted_failed']] as const) {
        const db = new FakeDb(); const p = privateRow(`p-${op}`)
        db.rows('task_uploaded_files').push(p)
        const st = mkStore(p.path as string, p.thumbnail_path as string)
        db.failOn = (c) => (c.table === table && c.op === op ? { code: '57014', message: 'qa' } : null)
        const r1 = await run(db, undefined, claimFrom(db), fakeGcs(st))
        expect(r1.status, code).toBe(500)
        expect(r1.body.errors, code).toEqual([code])
        expect(r1.body.live_photos as Live, code).toMatchObject({ deleted: 0, failed: 1 })
        expect(p.deleted_at, code).toBeNull()
        db.failOn = null
        const r2 = await run(db, undefined, claimFrom(db), fakeGcs(st))
        expect(r2.status, code).toBe(200)
        expect((r2.body.live_photos as Live).deleted, code).toBe(1)
        expect(typeof p.deleted_at, code).toBe('string')
        // Lượt quét cuối xoá lại object đã mất (404 = xong) nên một dòng thừa trong hàng đợi vô hại; dòng ảnh chỉ đánh dấu một lần.
        expect(db.rows('task_photo_purge_queue').length, code).toBe(op === 'insert' ? 1 : 2)
        const r3 = await run(db, undefined, claimFrom(db), fakeGcs(st))
        expect((r3.body.live_photos as Live).deleted, code).toBe(0)
        expect(deletesOf(st).length, code).toBe(4)
        expectOnlyPrivateDeletes(st)
      }
    })
  })

  test('ghi nhật ký riêng tư hỏng: 500 + mã, số đã dọn vẫn đúng; lượt sau không làm lại', async () => {
    test.skip(!isMerged(), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1')
    await withPrivateEnv(async () => {
      const db = new FakeDb(); const p = privateRow('p-log')
      db.rows('task_uploaded_files').push(p)
      const st = mkStore(p.path as string, p.thumbnail_path as string)
      db.failOn = (c) => (c.table === 'task_logs' && c.op === 'insert' ? { code: '23514', message: 'qa: check failed with tasks/secret/path' } : null)
      const r1 = await run(db, undefined, claimFrom(db), fakeGcs(st))
      expect(r1.status).toBe(500)
      expect(r1.body.errors).toEqual(['live_log_insert_failed'])
      expect(r1.body.live_photos as Live).toMatchObject({ deleted: 1, failed: 0 })
      expect(typeof p.deleted_at).toBe('string')
      expect(db.rows('task_photo_purge_queue')).toHaveLength(1)
      db.failOn = null
      const r2 = await run(db, undefined, claimFrom(db), fakeGcs(st))
      expect(r2.status).toBe(200)
      expect((r2.body.live_photos as Live).deleted).toBe(0)
      expect(deletesOf(st).length).toBe(2)
      expectOnlyPrivateDeletes(st)
    })
  })

  test('trước schema camera (không RPC, không bảng hàng đợi): 200, phần công khai vẫn thống kê, không gọi mạng', async () => {
    test.skip(!isMerged(), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1')
    const db = new FakeDb(); db.missing = { task_uploaded_files: ['photo_policy', 'expires_at', 'discarded_at'] }
    db.rows('task_uploaded_files').push(file())
    db.failOn = (c) => (c.table === 'task_photo_purge_queue' && c.op === 'select' ? { code: 'PGRST205', message: 'no table' } : null)
    const r = await run(db)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, mode: 'stats', deleted: 0, public: { scanned: 1, eligible: 1 } })
    expect(r.body.live_photos as Live).toMatchObject({ deleted: 0, skipped: 'no_rpc', purge: { purged: 0, skipped: 'no_table' } })
    expectNothingDeleted(db, r)
  })

  test('quét chạm trần khi cả trang là ảnh riêng tư: vẫn ghi nhật ký báo chưa đầy đủ', async () => {
    test.skip(!isMerged(), 'chỉ có ở bản hợp nhất với TASK-CAMERA-1')
    const db = new FakeDb()
    for (let i = 0; i < PUBLIC_SCAN_MAX_ROWS; i++) db.rows('task_uploaded_files').push(file({ bucket: 'gcs-private', path: `task-photos/${T1}/x${i}/o.jpg`, thumbnail_path: `task-photos/${T1}/x${i}/t.jpg` }))
    const r = await run(db)
    expect(r.status).toBe(200)
    expect(r.body.public).toEqual({ scanned: 0, eligible: 0, skipped: {}, truncated: true })
    const logs = db.rows('task_logs').filter((l) => l.action === 'cleanup_orphan_uploads') as { metadata: Row }[]
    expect(logs).toHaveLength(1)
    expect(logs[0].metadata).toMatchObject({ mode: 'stats', deleted: 0, scanned: 0, truncated: true })
    expectNothingDeleted(db, r)
  })
})
