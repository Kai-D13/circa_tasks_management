import crypto from 'node:crypto'
import Module from 'node:module'
import { test, expect } from '@playwright/test'
import { NextRequest } from 'next/server'
import { PHOTO_CONFIG_ERROR_NO_IMAGE } from '../lib/tasks/photoPolicy'

// TASK-CAMERA-1 r2.1 (CAM-01) — chạy THẬT route cron sinh task định kỳ trên một Supabase GIẢ trong bộ nhớ (0 request mạng, không
// DB): ghim yêu cầu ảnh theo lịch × ngày, lỗi cấu hình của riêng một lịch, chạy lại qua cả hai chiều đổi cờ, staff_all cha + con,
// app chạy trước migration 134. Bảng `stores` giả KHÔNG có cột toạ độ nào — chứng minh lịch chạy được khi cửa hàng không có mốc.
// Trigger / RPC thật của DB được kiểm riêng ở scripts/qa-tasks-134.mjs (PGlite) và scripts/qa-tasks-134-pg15.mjs (PostgreSQL 15).

type Row = Record<string, unknown>
type Filter = (r: Row) => boolean
type PgErr = { code: string; message: string }

class FakeDb {
  tables: Record<string, Row[]> = {}
  /** Cột CHƯA có trong DB (mô phỏng app chạy trước migration 134). */
  missing: Record<string, string[]> = {}
  /** Lỗi chèn giả: trả PgErr để từ chối một dòng. */
  failInsert: ((table: string, row: Row) => PgErr | null) | null = null
  selects: { table: string; cols: string }[] = []
  rows(t: string): Row[] { return (this.tables[t] ??= []) }
}

function query(db: FakeDb, table: string) {
  const st = { op: 'select' as 'select' | 'insert' | 'update' | 'delete', cols: '*', filters: [] as Filter[], payload: null as Row | Row[] | null, returning: false, one: null as null | 'single' | 'maybe', limit: 0 }
  const missingCol = (keys: string[]) => (db.missing[table] ?? []).find((c) => keys.includes(c))
  const run = (): { data: unknown; error: PgErr | null } => {
    const all = db.rows(table)
    const match = (r: Row) => st.filters.every((f) => f(r))
    const shape = (rows: Row[]) => {
      if (st.one === 'single') return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'no single row' } }
      if (st.one === 'maybe') return { data: rows[0] ?? null, error: null }
      return { data: rows, error: null }
    }
    if (st.op === 'select') {
      db.selects.push({ table, cols: st.cols })
      const bad = missingCol(st.cols.split(/[\s,()]+/).filter(Boolean))
      if (bad) return { data: null, error: { code: '42703', message: `column ${table}.${bad} does not exist` } }
      let out = all.filter(match)
      if (table === 'task_schedules' && st.cols.includes('task_templates')) {
        out = out.map((r) => ({ ...r, task_templates: db.rows('task_templates').find((t) => t.id === r.template_id) ?? null }))
      }
      return shape(st.limit ? out.slice(0, st.limit) : out)
    }
    if (st.op === 'insert') {
      const list = (Array.isArray(st.payload) ? st.payload : [st.payload!]).map((r) => ({ id: crypto.randomUUID(), ...r }))
      for (const r of list) {
        const bad = missingCol(Object.keys(r))
        if (bad) return { data: null, error: { code: 'PGRST204', message: `column ${bad} not found` } }
        const e = db.failInsert?.(table, r)
        if (e) return { data: null, error: e }
      }
      all.push(...list)
      return st.returning ? shape(list) : { data: null, error: null }
    }
    if (st.op === 'update') {
      const bad = missingCol(Object.keys(st.payload as Row))
      if (bad) return { data: null, error: { code: 'PGRST204', message: `column ${bad} not found` } }
      const hit = all.filter(match)
      for (const r of hit) Object.assign(r, st.payload)
      return st.returning ? shape(hit) : { data: null, error: null }
    }
    db.tables[table] = all.filter((r) => !match(r))
    return { data: null, error: null }
  }
  const q = {
    select(cols = '*') { if (st.op === 'select') st.cols = cols; else st.returning = true; return q },
    insert(p: Row | Row[]) { st.op = 'insert'; st.payload = p; return q },
    update(p: Row) { st.op = 'update'; st.payload = p; return q },
    delete() { st.op = 'delete'; return q },
    eq(k: string, v: unknown) { st.filters.push((r) => r[k] === v); return q },
    neq(k: string, v: unknown) { st.filters.push((r) => r[k] !== v); return q },
    in(k: string, v: unknown[]) { st.filters.push((r) => v.includes(r[k])); return q },
    is(k: string, v: unknown) { st.filters.push((r) => (r[k] ?? null) === v); return q },
    lte(k: string, v: string) { st.filters.push((r) => String(r[k]) <= v); return q },
    lt(k: string, v: string) { st.filters.push((r) => String(r[k]) < v); return q },
    order() { return q },
    limit(n: number) { st.limit = n; return q },
    single() { st.one = 'single'; return q },
    maybeSingle() { st.one = 'maybe'; return q },
    then<T>(ok: (v: { data: unknown; error: PgErr | null }) => T) { return Promise.resolve(run()).then(ok) },
  }
  return q
}

// Nạp route sau khi đặt env giả (supabaseAdmin được tạo lúc nạp module; mọi lời gọi được thay bằng bản giả bên dưới).
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://supabase.invalid'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'qa-not-a-real-key'
type ResolveFn = (this: unknown, request: string, ...rest: unknown[]) => string
const M = Module as unknown as { _resolveFilename: ResolveFn }
const origResolve = M._resolveFilename
const SERVER_ONLY_STUB = require.resolve('next/dist/compiled/server-only/empty')
M._resolveFilename = function (request, ...rest) { return request === 'server-only' ? SERVER_ONLY_STUB : origResolve.call(this, request, ...rest) }
/* eslint-disable @typescript-eslint/no-require-imports */
const { supabaseAdmin } = require('../lib/supabase/admin') as typeof import('../lib/supabase/admin')
const { GET } = require('../app/api/cron/generate-recurring-tasks/route') as typeof import('../app/api/cron/generate-recurring-tasks/route')
/* eslint-enable @typescript-eslint/no-require-imports */
M._resolveFilename = origResolve

const TODAY = () => new Date().toISOString().slice(0, 10)
const S1 = 'store-1', S2 = 'store-2'

function seed(db: FakeDb, opts: { id: string; policy?: string | null; outputs?: string[]; mode?: 'store' | 'staff_all'; stores?: string[] }) {
  const tpl = `tpl-${opts.id}`
  db.rows('task_templates').push({ id: tpl, title: `Lịch ${opts.id}`, created_by: 'admin-1', config: { category: 'other', priority: 'medium', visibility: 'store', required_outputs: opts.outputs ?? ['image'] } })
  const sched: Row = {
    id: opts.id, template_id: tpl, frequency: 'daily', run_time: '08:00', weekdays: null, month_day: null, start_date: '2026-01-01', end_date: null,
    deadline_offset_hours: 24, is_active: true, next_run_at: new Date(Date.now() - 60_000).toISOString(), assignment_mode: opts.mode ?? 'store',
  }
  if (opts.policy !== undefined) sched.photo_policy = opts.policy
  db.rows('task_schedules').push(sched)
  for (const s of opts.stores ?? [S1, S2]) db.rows('task_schedule_stores').push({ schedule_id: opts.id, store_id: s })
}

function freshDb(): FakeDb {
  const db = new FakeDb()
  // Cửa hàng KHÔNG có cột toạ độ.
  db.tables.stores = [{ id: S1, code: 'QAOS01', name: 'QA 01', is_active: true, store_type: 'os' }, { id: S2, code: 'QAOS02', name: 'QA 02', is_active: true, store_type: 'os' }]
  db.tables.users = [
    { id: 'staff-1a', role: 'staff', store_id: S1 }, { id: 'staff-1b', role: 'staff', store_id: S1 }, { id: 'staff-2a', role: 'staff', store_id: S2 },
    { id: 'mgr-1', role: 'store_manager', store_id: S1 },
  ]
  return db
}

type CronBody = { ok?: boolean; error?: string; results?: { scheduleId: string; created: number; error?: string }[] }
async function tick(db: FakeDb, flag: boolean): Promise<{ status: number; body: CronBody }> {
  const admin = supabaseAdmin as unknown as { from: unknown; rpc: unknown }
  const saved = { from: admin.from, rpc: admin.rpc, flag: process.env.TASKS_LIVE_PHOTO_ENABLED, secret: process.env.CRON_SECRET }
  admin.from = (t: string) => query(db, t)
  admin.rpc = () => { throw new Error('cron sinh task không được gọi RPC') }
  process.env.TASKS_LIVE_PHOTO_ENABLED = flag ? 'true' : 'false'
  process.env.CRON_SECRET = 'qa-cron'
  try {
    const res = await GET(new NextRequest('http://localhost/api/cron/generate-recurring-tasks', { headers: { authorization: 'Bearer qa-cron' } }))
    return { status: res.status, body: await res.json() as CronBody }
  } finally {
    admin.from = saved.from; admin.rpc = saved.rpc
    if (saved.flag === undefined) delete process.env.TASKS_LIVE_PHOTO_ENABLED; else process.env.TASKS_LIVE_PHOTO_ENABLED = saved.flag
    if (saved.secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved.secret
  }
}
const tasksOf = (db: FakeDb, sid: string) => db.rows('tasks').filter((t) => t.source_schedule_id === sid)
const runOf = (db: FakeDb, sid: string) => db.rows('task_generation_runs').find((r) => r.schedule_id === sid)
const resultOf = (body: CronBody, sid: string) => body.results?.find((r) => r.scheduleId === sid)

test.describe('TASK-CAMERA-1 · cron sinh task định kỳ (CAM-01, Supabase giả) @desktop', () => {
  test.describe.configure({ mode: 'serial' })

  test('thiếu / sai CRON_SECRET ⇒ 401, không đọc gì', async () => {
    const res = await GET(new NextRequest('http://localhost/api/cron/generate-recurring-tasks'))
    expect(res.status).toBe(401)
  })

  test('cửa hàng không có toạ độ: lịch yêu cầu chụp trực tiếp vẫn sinh task trực tiếp cho mọi cửa hàng; cron không đọc toạ độ', async () => {
    const db = freshDb()
    seed(db, { id: 'A', policy: 'live_geo_v1', outputs: ['image', 'text'] })
    const { status, body } = await tick(db, true)
    expect(status).toBe(200)
    expect(resultOf(body, 'A')).toEqual({ scheduleId: 'A', created: 2 })
    const tasks = tasksOf(db, 'A')
    expect(tasks.map((t) => t.store_id).sort()).toEqual([S1, S2])
    expect(tasks.every((t) => t.photo_policy === 'live_geo_v1')).toBe(true)
    for (const t of tasks) expect(Object.keys(t).filter((k) => /anchor|radius|latitude|longitude|_lat$|_lng$|distance/i.test(k))).toEqual([])
    expect(runOf(db, 'A')).toMatchObject({ status: 'success', photo_policy: 'live_geo_v1', created_count: 2 })
    expect(Object.keys(runOf(db, 'A')!).filter((k) => /radius|anchor/i.test(k))).toEqual([])
    for (const s of db.selects.filter((x) => x.table === 'stores')) expect(s.cols).not.toMatch(/latitude|longitude|anchor/)
    expect(String(db.rows('task_schedules')[0].next_run_at) > new Date().toISOString()).toBe(true)
  })

  test('mẫu của lịch mất kết quả Ảnh ⇒ lỗi rõ của RIÊNG lịch đó: không task thường thay thế, lịch khác vẫn chạy, không ngập nhật ký', async () => {
    const db = freshDb()
    seed(db, { id: 'A', policy: 'live_geo_v1', outputs: ['text'] })
    seed(db, { id: 'B', policy: 'standard', outputs: ['image'] })
    const before = db.rows('task_schedules').find((s) => s.id === 'A')!.next_run_at
    const first = await tick(db, true)
    expect(first.status).toBe(200)
    expect(resultOf(first.body, 'A')).toEqual({ scheduleId: 'A', created: 0, error: PHOTO_CONFIG_ERROR_NO_IMAGE })
    expect(tasksOf(db, 'A')).toEqual([])
    expect(runOf(db, 'A')).toMatchObject({ status: 'failed', error_message: PHOTO_CONFIG_ERROR_NO_IMAGE, created_count: 0 })
    expect(runOf(db, 'A')!.photo_policy ?? null).toBeNull()                                    // lượt lỗi cấu hình KHÔNG ghim
    expect(db.rows('task_schedules').find((s) => s.id === 'A')!.next_run_at).toBe(before)     // không dời lịch ⇒ lượt sau xét lại
    // Lịch B không bị ảnh hưởng.
    expect(resultOf(first.body, 'B')).toEqual({ scheduleId: 'B', created: 2 })
    expect(tasksOf(db, 'B').every((t) => !('photo_policy' in t))).toBe(true)
    expect(runOf(db, 'B')).toMatchObject({ status: 'success', photo_policy: 'standard' })
    const cfgLogs = () => db.rows('task_logs').filter((l) => l.action === 'cron_run_failed' && (l.metadata as Row).schedule_id === 'A')
    expect(cfgLogs()).toHaveLength(1)
    expect((cfgLogs()[0].metadata as Row)).toMatchObject({ error_message: PHOTO_CONFIG_ERROR_NO_IMAGE, photo_policy_config_error: true })

    // Lượt cron kế tiếp, cấu hình chưa sửa: vẫn lỗi, vẫn 0 task, KHÔNG ghi thêm nhật ký trùng.
    const second = await tick(db, true)
    expect(resultOf(second.body, 'A')?.error).toBe(PHOTO_CONFIG_ERROR_NO_IMAGE)
    expect(tasksOf(db, 'A')).toEqual([])
    expect(cfgLogs()).toHaveLength(1)
    expect(db.rows('task_generation_runs').filter((r) => r.schedule_id === 'A')).toHaveLength(1)

    // Admin bổ sung lại kết quả Ảnh cho mẫu ⇒ lượt sau sinh task TRỰC TIẾP và ghim lại lượt.
    ;(db.rows('task_templates').find((t) => t.id === 'tpl-A')!.config as Row).required_outputs = ['text', 'image']
    const third = await tick(db, true)
    expect(resultOf(third.body, 'A')).toEqual({ scheduleId: 'A', created: 2 })
    expect(tasksOf(db, 'A').every((t) => t.photo_policy === 'live_geo_v1')).toBe(true)
    expect(runOf(db, 'A')).toMatchObject({ status: 'success', photo_policy: 'live_geo_v1', error_message: null })
  })

  test('sau lỗi cấu hình, admin TẮT yêu cầu trên lịch ⇒ lượt sau sinh task thường và ghim standard', async () => {
    const db = freshDb()
    seed(db, { id: 'A', policy: 'live_geo_v1', outputs: ['text'] })
    await tick(db, true)
    expect(tasksOf(db, 'A')).toEqual([])
    db.rows('task_schedules')[0].photo_policy = 'standard'
    const r = await tick(db, true)
    expect(resultOf(r.body, 'A')).toEqual({ scheduleId: 'A', created: 2 })
    expect(tasksOf(db, 'A').every((t) => !('photo_policy' in t))).toBe(true)
    expect(runOf(db, 'A')).toMatchObject({ status: 'success', photo_policy: 'standard' })
  })

  test('chạy lại lượt đã ghim TRỰC TIẾP sau khi cờ tắt + lịch bị tắt yêu cầu ⇒ cửa hàng còn lại vẫn là task trực tiếp', async () => {
    const db = freshDb()
    seed(db, { id: 'A', policy: 'live_geo_v1' })
    // Lượt đầu hỏng ở cửa hàng thứ hai (lỗi chèn giả) ⇒ đã có 1 task trực tiếp, lượt 'failed', đã ghim.
    db.failInsert = (table, row) => (table === 'tasks' && row.store_id === S2 ? { code: 'XX000', message: 'lỗi giả khi chèn' } : null)
    const first = await tick(db, true)
    db.failInsert = null
    const run = runOf(db, 'A')!
    expect(run.photo_policy).toBe('live_geo_v1')
    if (run.status !== 'failed') {
      // Route chèn theo lô ⇒ lô hỏng toàn bộ; dựng trạng thái "đã có 1 task" bằng tay cho ca chạy lại.
      expect(resultOf(first.body, 'A')?.created).toBe(0)
    }
    db.tables.tasks = [{ id: 't-s1', source_schedule_id: 'A', scheduled_for: TODAY(), store_id: S1, photo_policy: 'live_geo_v1' }]
    run.status = 'failed'
    db.rows('task_schedules')[0].photo_policy = 'standard'
    const second = await tick(db, false)                                       // cờ TẮT, lịch đã về standard
    expect(resultOf(second.body, 'A')).toEqual({ scheduleId: 'A', created: 1 })
    const all = tasksOf(db, 'A')
    expect(all.map((t) => t.store_id).sort()).toEqual([S1, S2])
    expect(all.every((t) => t.photo_policy === 'live_geo_v1')).toBe(true)      // một lịch × ngày = một yêu cầu
    expect(runOf(db, 'A')).toMatchObject({ status: 'success', photo_policy: 'live_geo_v1' })
  })

  test('chạy lại lượt đã ghim THƯỜNG sau khi lịch vừa bật yêu cầu ⇒ cửa hàng còn lại vẫn là task thường', async () => {
    const db = freshDb()
    seed(db, { id: 'A', policy: 'live_geo_v1' })
    db.tables.task_generation_runs = [{ id: 'run-1', schedule_id: 'A', scheduled_for: TODAY(), status: 'failed', idempotency_key: `A_${TODAY()}`, photo_policy: 'standard', error_message: 'lỗi mạng' }]
    db.tables.tasks = [{ id: 't-s1', source_schedule_id: 'A', scheduled_for: TODAY(), store_id: S1 }]
    const r = await tick(db, true)
    expect(resultOf(r.body, 'A')).toEqual({ scheduleId: 'A', created: 1 })
    expect(tasksOf(db, 'A').every((t) => !('photo_policy' in t))).toBe(true)
    expect(runOf(db, 'A')).toMatchObject({ status: 'success', photo_policy: 'standard' })
    // Lượt chạy lại ghim null (tạo khi cờ tắt) cũng là thường.
    const db2 = freshDb()
    seed(db2, { id: 'A', policy: 'live_geo_v1' })
    db2.tables.task_generation_runs = [{ id: 'run-1', schedule_id: 'A', scheduled_for: TODAY(), status: 'running', idempotency_key: `A_${TODAY()}`, photo_policy: null, error_message: null }]
    await tick(db2, true)
    expect(tasksOf(db2, 'A')).toHaveLength(2)
    expect(tasksOf(db2, 'A').every((t) => !('photo_policy' in t))).toBe(true)
  })

  test('staff_all: task cha và mọi task con của cùng lịch × ngày mang CÙNG yêu cầu trực tiếp', async () => {
    const db = freshDb()
    seed(db, { id: 'A', policy: 'live_geo_v1', mode: 'staff_all' })
    const r = await tick(db, true)
    expect(r.status).toBe(200)
    expect(resultOf(r.body, 'A')?.error).toBeUndefined()
    const tasks = tasksOf(db, 'A')
    const parents = tasks.filter((t) => t.assignment_mode === 'staff_all'), children = tasks.filter((t) => t.assigned_to)
    expect(parents).toHaveLength(2)
    expect(children.map((t) => t.assigned_to).sort()).toEqual(['staff-1a', 'staff-1b', 'staff-2a'])
    expect(tasks.every((t) => t.photo_policy === 'live_geo_v1')).toBe(true)
  })

  test('cờ TẮT: lượt mới luôn là task thường dù lịch đang yêu cầu; không đọc / ghi cột nào của 134 (chạy được trước migration)', async () => {
    const db = freshDb()
    seed(db, { id: 'A' })                                                        // DB chưa có cột photo_policy
    db.missing = { task_schedules: ['photo_policy'], task_generation_runs: ['photo_policy'], tasks: ['photo_policy'] }
    const r = await tick(db, false)
    expect(r.status).toBe(200)
    expect(resultOf(r.body, 'A')).toEqual({ scheduleId: 'A', created: 2 })
    expect(tasksOf(db, 'A').every((t) => !('photo_policy' in t))).toBe(true)
    expect('photo_policy' in runOf(db, 'A')!).toBe(false)
    expect(db.selects.some((s) => s.cols.includes('photo_policy') && s.table === 'task_schedules')).toBe(false)

    // Chạy lại một lượt dở trên DB chưa có cột: đọc ghim lỗi 42703 + cờ tắt ⇒ coi là chưa ghim ⇒ task thường.
    const db2 = freshDb()
    seed(db2, { id: 'A' })
    db2.missing = { task_schedules: ['photo_policy'], task_generation_runs: ['photo_policy'], tasks: ['photo_policy'] }
    db2.tables.task_generation_runs = [{ id: 'run-1', schedule_id: 'A', scheduled_for: TODAY(), status: 'failed', idempotency_key: `A_${TODAY()}`, error_message: 'x' }]
    const r2 = await tick(db2, false)
    expect(resultOf(r2.body, 'A')).toEqual({ scheduleId: 'A', created: 2 })

    // Cờ tắt trên DB ĐÃ có cột, lịch đang live: lượt mới vẫn thường (luật r1), không ghim gì.
    const db3 = freshDb()
    seed(db3, { id: 'A', policy: 'live_geo_v1' })
    await tick(db3, false)
    expect(tasksOf(db3, 'A').every((t) => !('photo_policy' in t))).toBe(true)
    expect('photo_policy' in runOf(db3, 'A')!).toBe(false)
  })

  test('cờ BẬT trên DB chưa có 134 ⇒ dừng rõ ràng (500), không âm thầm sinh task thường', async () => {
    const db = freshDb()
    seed(db, { id: 'A' })
    db.missing = { task_schedules: ['photo_policy'] }
    const r = await tick(db, true)
    expect(r.status).toBe(500)
    expect(r.body.error).toMatch(/photo_policy query failed/)
    expect(db.rows('tasks')).toEqual([])
  })
})
