// Harness migration 135 (TASK-CAMERA-1 · ảnh sạch ở kho chung, dấu trong DB) — dựng trên nền của lib-tasks-134.mjs.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { MIG, read, M134, S, uuid, val, as, svc, applyBase, complete } from './lib-tasks-134.mjs'

export const M135 = process.env.QA_135_SQL ? fs.readFileSync(process.env.QA_135_SQL, 'utf8') : read('135_task_live_photo_public.sql')
export const RB135 = read(path.join('rollback', '135_task_live_photo_public_rollback.sql'))
export { MIG, M134 }

export const RULE_R3 = 'live_geo_v1.r3'
export const SIG_RESERVE_135 = 'public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, double precision, double precision, text)'
export const SIG_RESERVE_134 = 'public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text)'

/** Nền + 044 + dữ liệu giả + 134 (+ 135 nếu apply135). */
export async function applyBase135(db, { apply135 = true, seed = true } = {}) {
  await applyBase(db, { apply: true, seed })
  if (apply135) await db.exec(M135)
  return db
}

export const iso = (deltaMs = 0) => new Date(Date.now() + deltaMs).toISOString()
/** Cặp key đúng mẫu của server (16 hex dùng chung cho ảnh lớn + thumbnail). */
export function keys(task, file, rand = crypto.randomBytes(8).toString('hex')) {
  const pre = `task-photos/${task}/${file}/${rand}`
  return { path: `${pre}_orig.jpg`, thumb: `${pre}_thumb.jpg` }
}

/** rpc_task_photo_reserve (chữ ký 135) bằng service_role; mặc định là một ảnh hợp lệ của luồng r3. */
export async function reserve135(db, o) {
  const p = { file: uuid(), cap: iso(-5_000), loc: null, lat: 10.776889, lng: 106.700806, acc: 24, rule: RULE_R3, role: 'service_role', ...o }
  const locAt = p.loc ?? new Date(Date.parse(p.cap) - 2_000).toISOString()
  const k = keys(p.task, p.file)
  const r = await as(db, null, () => val(db, `SELECT public.rpc_task_photo_reserve($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [p.user, p.task, p.file, p.path ?? k.path, p.thumb ?? k.thumb, p.cap, locAt, p.lat, p.lng, p.acc, p.rule]), p.role)
  return { ...r, file: p.file }
}
/** Một ảnh đã hoàn tất theo luồng 135; trả fileId. */
export async function photo135(db, user, task, o = {}) {
  const r = await reserve135(db, { user, task, ...o })
  if (!r.success) throw new Error('reserve135: ' + S(r))
  const c = await complete(db, user, r.file)
  if (!c.success) throw new Error('complete: ' + S(c))
  return r.file
}
export const stampRow = (db, file) => db.query(`SELECT * FROM public.task_photo_stamps WHERE file_id = $1`, [file]).then((r) => r.rows[0] ?? null)
export const md5Fn = (db, sig) => val(db, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = to_regprocedure($1)`, [sig])
export { svc }
