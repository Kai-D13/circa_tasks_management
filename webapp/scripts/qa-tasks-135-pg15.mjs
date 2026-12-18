// Migration 135 (TASK-CAMERA-1 · ảnh sạch ở kho chung, dấu trong DB — PM 18/12/2026) trên PostgreSQL 15 THẬT (embedded).
// KHÔNG chạm prod, không gọi kho ảnh nào.
//
//   node webapp/scripts/qa-tasks-135-pg15.mjs <thư mục đã cài embedded-postgres + pg>     # kỳ vọng: N đạt · 0 lỗi
//
// Kiểm:
//   1. Áp 134 → 135, chạy lại 135 (idempotent); ma trận ACL hàm + quyền bảng dấu với default privileges như prod.
//   2. Preflight: lần chạy đầu gặp dữ liệu Camera ngoài dự kiến ⇒ RAISE, không đổi gì.
//   3. Cấp chỗ: luồng cũ (r2) / key sai mẫu / toạ độ ngoài miền ⇒ từ chối, 0 dòng; luồng r3 ⇒ dòng ảnh 'gcs-pub-live' + dòng dấu
//      trong CÙNG giao dịch, dấu do DB dựng (vị trí 5 chữ số, nhà thuốc được giao). Không còn chữ ký 9 tham số.
//   4. Dấu bất biến; anon / authenticated không đọc / ghi; service_role chỉ đọc; GPS không nằm trong task_uploaded_files /
//      output_data / task_logs.
//   5. Xác nhận + nộp: complete đòi dấu + dấu kho mới; nộp (134) gắn ảnh; dòng thường không mang dấu kho ảnh trực tiếp.
//   6. Vòng đời: cron dọn nháp ⇒ xoá dấu của ĐÚNG ảnh nháp; ảnh đã nộp giữ dấu; xoá task ⇒ CASCADE + hàng đợi ghi dấu kho.
//   6b. CAM135-DEL: hàng đợi mang ID task / file GỐC + phiên bản đã ghim (NULL với nháp chưa complete); CHECK cặp ở hàng đợi và dòng
//       ảnh (ID lệch, cặp trộn, sai hậu tố, thiếu thumbnail, phiên bản lệch / không phải số ⇒ từ chối); complete từ chối phiên bản
//       không phải số.
//   7. Tranh chấp nộp × dọn (hai phiên thật): ảnh đang được nộp không bị dọn, dấu còn nguyên.
//   8. Rollback: từ chối khi có dữ liệu; DB sạch ⇒ thân hàm / ràng buộc về đúng bản 134 (md5 so với DB chỉ chạy 134); áp lại 135.
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { BASE, S, uuid, one, val, raises, as, svc, ST_B, U, mkTask, submit, img, fileRow, complete, applyBase } from './lib-tasks-134.mjs'
import {
  M134, M135, RB135, RULE_R3, SIG_RESERVE_134, SIG_RESERVE_135, applyBase135, reserve135, photo135, stampRow, md5Fn, keys, iso,
} from './lib-tasks-135.mjs'

const [modDir] = process.argv.slice(2)
if (!modDir) { console.error('dùng: node scripts/qa-tasks-135-pg15.mjs <thư mục đã cài embedded-postgres + pg>'); process.exit(2) }
const req = createRequire(path.join(path.resolve(modDir), 'package.json'))
const EmbeddedPostgres = (await import(pathToFileURL(req.resolve('embedded-postgres')).href)).default
const pg = (await import(pathToFileURL(req.resolve('pg')).href)).default

const PORT = 54362, PASS = 'qa-local-only'
const dataDir = path.join(path.resolve(modDir), `pgdata-cam135-${Date.now()}`)
const cluster = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: PASS, port: PORT, persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} })
let pass = 0, fail = 0
const ok = (c, name, extra = '') => { if (c) { pass++; console.log('  ✅ ' + name) } else { fail++; console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')) } }
const section = (t) => console.log('\n' + t)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const conns = []
let rolesMade = false
async function conn(dbname) {
  const c = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', password: PASS, database: dbname })
  c.on('error', () => {})
  await c.connect()
  const db = { query: (s, p) => c.query(s, p), exec: (s) => c.query(s), end: () => c.end() }
  db.pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p
  // Role là đối tượng cấp cluster: chỉ DB dựng nền đầu tiên tạo role; các DB sau bỏ dòng CREATE ROLE (default privileges theo từng DB).
  db.exec = (sql) => {
    if (sql !== BASE) return c.query(sql)
    if (!rolesMade) { rolesMade = true; return c.query(sql) }
    return c.query(BASE.replace(/CREATE ROLE anon[^\n]*\n/, ''))
  }
  conns.push(db)
  return db
}
const claim = (db, grace = 10, limit = 100) => svc(db, async () => (await db.query(`SELECT * FROM public.rpc_task_photo_cleanup_claim($1, $2)`, [grace, limit])).rows)
const expire = (db, ids) => db.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '25 hours', expires_at = now() - interval '1 hour',
  captured_at = now() - interval '25 hours', location_at = now() - interval '25 hours' WHERE id IN (${ids.map((x) => `'${x}'`).join()})`)
/** Đúng câu cron (service_role) chạy sau khi xoá object: đặt deleted_at cho các dòng chưa gắn kết quả. */
const markDeleted = (db, ids) => svc(db, () => db.query(`UPDATE public.task_uploaded_files SET deleted_at = now() WHERE id = ANY($1::uuid[]) AND linked_at IS NULL`, [ids]))
const count = (db, sql, p = []) => val(db, `SELECT count(*)::int FROM (${sql}) x`, p)
const LOC = '10.77689, 106.70081'

console.log('PostgreSQL thật (embedded) — migration 135 TASK-CAMERA-1 (ảnh sạch ở kho chung, dấu trong DB)…')
await cluster.initialise()
await cluster.start()
let exitCode = 1
try {
  const boot = await conn('postgres')
  for (const d of ['cam135', 'cam135pre', 'cam135rb', 'cam134only', 'cam135crlf']) await boot.exec(`CREATE DATABASE ${d} ENCODING 'UTF8' TEMPLATE template0`)
  const admin = await conn('cam135'), c1 = await conn('cam135'), c2 = await conn('cam135')
  ok(String(await val(admin, 'SHOW server_version')).startsWith('15.'), 'PostgreSQL 15')

  section('1. Áp 134 → 135, chạy lại 135, ma trận ACL')
  try { await applyBase135(admin); ok(true, 'nền + 134 + 135 chạy trên PG15') } catch (e) { ok(false, 'áp 135', e.message); throw e }
  try { await admin.exec(M135); ok(true, 'chạy lại 135 (idempotent)') } catch (e) { ok(false, 'chạy lại 135', e.message); await admin.exec('ROLLBACK') }
  ok(await val(admin, `SELECT count(*)::int FROM public.app_migrations WHERE version = '135'`) === 1, 'app_migrations có 135 (một dòng)')
  ok(await val(admin, `SELECT to_regprocedure($1) IS NULL`, [SIG_RESERVE_134]) === true, 'không còn chữ ký reserve 9 tham số của 134')
  ok(await val(admin, `SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'rpc_task_photo_reserve'`) === 1, 'reserve chỉ còn MỘT chữ ký')
  const acl = (await admin.query(`SELECT p.proname, p.prosecdef,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
      COALESCE((SELECT bool_or(a.grantee = 0) FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE'), false) AS pub
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND (p.proname LIKE 'rpc_task_photo_%' OR p.proname LIKE 'task_photo_%' OR p.proname IN ('rpc_set_schedule_photo_policy', 'rpc_submit_task_result')) ORDER BY 1`)).rows
  const svcOnly = ['rpc_set_schedule_photo_policy', 'rpc_task_photo_reserve', 'rpc_task_photo_complete', 'rpc_task_photo_discard', 'rpc_task_photo_cleanup_claim']
  ok(acl.length === 13, 'đúng 13 hàm (11 của 134 + task_photo_stamp_guard + task_photo_stamp_drop)', acl.map((r) => r.proname).join())
  for (const r of acl) {
    const want = r.proname === 'rpc_submit_task_result' ? [false, true, true] : svcOnly.includes(r.proname) ? [false, false, true] : [false, false, false]
    ok(r.anon === want[0] && r.auth === want[1] && r.svc === want[2] && r.pub === false, `${r.proname}: anon ${want[0] ? '✓' : '✗'} · auth ${want[1] ? '✓' : '✗'} · sr ${want[2] ? '✓' : '✗'} · PUBLIC ✗`, S(r))
  }
  const secdef = acl.filter((r) => r.prosecdef).map((r) => r.proname).sort()
  ok(S(secdef) === S(['rpc_set_schedule_photo_policy', 'rpc_submit_task_result', 'rpc_task_photo_cleanup_claim', 'rpc_task_photo_complete', 'rpc_task_photo_discard',
    'rpc_task_photo_reserve', 'task_photo_guard_templates', 'task_photo_queue_purge', 'task_photo_stamp_drop']), 'SECURITY DEFINER đúng 9 hàm', S(secdef))
  const tb = await one(admin, `SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'task_photo_stamps') AS pol,
      has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS anon,
      has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS auth,
      has_table_privilege('service_role', c.oid, 'SELECT') AS sr_sel,
      has_table_privilege('service_role', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') AS sr_write
    FROM pg_class c WHERE c.oid = 'public.task_photo_stamps'::regclass`)
  ok(tb.rls === true && tb.pol === 0 && !tb.anon && !tb.auth && tb.sr_sel && !tb.sr_write, 'bảng dấu: RLS bật · 0 policy · anon / authenticated không quyền · service_role chỉ SELECT', S(tb))
  ok(await val(admin, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`) === 'f7984b7e368483150878f5d477a8f2f2',
    'hàm nộp vẫn đúng bản 134 (135 không đổi)')

  section('2. Preflight dừng khi có dữ liệu Camera ngoài dự kiến (lần chạy đầu)')
  {
    const pre = await conn('cam135pre')
    await applyBase135(pre, { apply135: false })
    const t = await mkTask(pre)   // task live_geo_v1 (cron sinh) trước khi chạy 135
    const r = await raises(pre.exec(M135), 'đã có dữ liệu Camera')
    await pre.exec('ROLLBACK').catch(() => {})
    ok(r === true, 'có task live_geo_v1 ⇒ 135 RAISE', String(r))
    ok(await val(pre, `SELECT count(*)::int FROM public.app_migrations WHERE version = '135'`) === 0 && await val(pre, `SELECT to_regclass('public.task_photo_stamps') IS NULL`) === true,
      'không có gì được ghi (không marker, không bảng dấu)')
    await pre.exec(`DELETE FROM public.tasks WHERE id = '${t}'`)
    try { await pre.exec(M135); ok(true, 'dọn dữ liệu thử ⇒ 135 chạy được') } catch (e) { ok(false, 'chạy 135 sau khi dọn', e.message); await pre.exec('ROLLBACK') }
    // Studio lưu CRLF (sự cố 124 REL2): 134 được dán với CRLF ⇒ prosrc có CR; preflight md5 bỏ CR nên 135 vẫn nhận đúng bản 134.
    const crlf = await conn('cam135crlf')
    await applyBase(crlf, { apply: false })
    await crlf.exec(M134.replace(/\r?\n/g, '\r\n'))
    ok(await val(crlf, `SELECT position(E'\\r' in prosrc) > 0 FROM pg_proc WHERE oid = to_regprocedure('public.rpc_submit_task_result(uuid, jsonb, uuid)')`) === true, '134 dán CRLF ⇒ thân hàm nộp có CR (đúng tình huống Studio)')
    try { await crlf.exec(M135.replace(/\r?\n/g, '\r\n')); ok(true, '135 (cũng dán CRLF) chạy được trên 134 CRLF — preflight md5 bỏ CR') } catch (e) { ok(false, '135 trên 134 CRLF', e.message); await crlf.exec('ROLLBACK') }
  }

  section('3. Cấp chỗ: luồng cũ bị chặn, luồng r3 ghi ảnh + dấu trong một giao dịch')
  {
    const t = await mkTask(admin)
    const before = await count(admin, `SELECT 1 FROM public.task_uploaded_files WHERE task_id = '${t}'`)
    const old = await reserve135(admin, { user: U.staffA1, task: t, rule: 'live_geo_v1.r2' })
    ok(old.code === 'RELOAD', 'luồng cũ (live_geo_v1.r2) ⇒ RELOAD', S(old))
    const none = await reserve135(admin, { user: U.staffA1, task: t, rule: null })
    ok(none.code === 'RELOAD', 'thiếu phiên bản luồng ⇒ RELOAD', S(none))
    const f0 = uuid()
    const badKey = await reserve135(admin, { user: U.staffA1, task: t, file: f0, path: `task-photos/${t}/${f0}/aaaa_orig.jpg`, thumb: `task-photos/${t}/${f0}/aaaa_thumb.jpg` })
    ok(badKey.code === 'BAD_INPUT', 'key không đúng mẫu 16 hex ⇒ BAD_INPUT', S(badKey))
    const k1 = keys(t, f0), k2 = keys(t, f0)
    const mixed = await reserve135(admin, { user: U.staffA1, task: t, file: f0, path: k1.path, thumb: k2.thumb })
    ok(mixed.code === 'BAD_INPUT', 'ảnh lớn / thumbnail khác phần ngẫu nhiên ⇒ BAD_INPUT', S(mixed))
    const out = await reserve135(admin, { user: U.staffA1, task: t, lat: 91 })
    ok(out.code === 'BAD_INPUT', 'vĩ độ ngoài miền ⇒ BAD_INPUT', S(out))
    const nan = await reserve135(admin, { user: U.staffA1, task: t, lng: Number.NaN })
    ok(nan.code === 'BAD_INPUT', 'kinh độ NaN ⇒ BAD_INPUT', S(nan))
    ok(await count(admin, `SELECT 1 FROM public.task_uploaded_files WHERE task_id = '${t}'`) === before && await count(admin, `SELECT 1 FROM public.task_photo_stamps`) === 0,
      'mọi lượt bị từ chối: 0 dòng ảnh, 0 dòng dấu')
    const r = await reserve135(admin, { user: U.staffA1, task: t })
    ok(r.success === true, 'luồng r3 hợp lệ ⇒ cấp chỗ', S(r))
    const row = await fileRow(admin, r.file), st = await stampRow(admin, r.file)
    ok(row.bucket === 'gcs-pub-live' && row.rule_version === RULE_R3 && row.capture_status === 'reserved', 'dòng ảnh mang dấu kho gcs-pub-live + luồng r3', S([row.bucket, row.rule_version]))
    ok(st && st.location_text === LOC && st.store_label === 'POS9001 · Nhà thuốc QA A', 'dấu do DB dựng: vị trí 5 chữ số + nhà thuốc ĐƯỢC GIAO', S(st))
    const neg = await reserve135(admin, { user: U.staffA1, task: t, lat: -6.2, lng: -0.5 })
    ok((await stampRow(admin, neg.file))?.location_text === '-6.20000, -0.50000', 'toạ độ âm / < 1 định dạng đúng', S(await stampRow(admin, neg.file)))
    const dup = await reserve135(admin, { user: U.staffA1, task: t, file: r.file })
    ok(dup.code === 'DUPLICATE' && await count(admin, `SELECT 1 FROM public.task_photo_stamps WHERE file_id = '${r.file}'`) === 1, 'cấp lại cùng ID ⇒ DUPLICATE, vẫn đúng một dòng dấu')
    const forb = await reserve135(admin, { user: U.staffB, task: t })
    ok(forb.code === 'FORBIDDEN' && await count(admin, `SELECT 1 FROM public.task_photo_stamps WHERE file_id = '${forb.file}'`) === 0, 'người ngoài cửa hàng ⇒ FORBIDDEN, không có dấu')
    // Không lưu toạ độ dạng số ở bảng ảnh: không cột nào của dòng ảnh chứa chuỗi vị trí.
    ok(!S(row).includes('10.7768') && !S(row).includes('106.70'), 'dòng task_uploaded_files không chứa toạ độ', S(row))
    // Tên nhà thuốc lạ (nhiều khoảng trắng / xuống dòng) được chuẩn hoá về một dòng.
    await admin.exec(`UPDATE public.stores SET name = E'  Nhà   thuốc\\nQA   B  ' WHERE id = '${ST_B}'`)
    const tb2 = await mkTask(admin, { store: ST_B })
    const rb = await reserve135(admin, { user: U.staffB, task: tb2 })
    ok((await stampRow(admin, rb.file))?.store_label === 'POS9002 · Nhà thuốc QA B', 'nhãn nhà thuốc gộp khoảng trắng / xuống dòng', S(await stampRow(admin, rb.file)))
    await admin.exec(`UPDATE public.stores SET name = 'Nhà thuốc QA B' WHERE id = '${ST_B}'`)
  }

  section('4. Dấu bất biến + quyền đọc / ghi')
  {
    const t = await mkTask(admin), f = await photo135(admin, U.staffA1, t)
    const upd = await raises(admin.exec(`UPDATE public.task_photo_stamps SET location_text = '1.00000, 1.00000' WHERE file_id = '${f}'`), 'không sửa được')
    ok(upd === true, 'UPDATE dấu (kể cả owner DB) ⇒ bị chặn', String(upd))
    const srUpd = await raises(svc(admin, () => admin.query(`UPDATE public.task_photo_stamps SET store_label = 'x' WHERE file_id = $1`, [f])), 'permission denied')
    const srDel = await raises(svc(admin, () => admin.query(`DELETE FROM public.task_photo_stamps WHERE file_id = $1`, [f])), 'permission denied')
    const srIns = await raises(svc(admin, () => admin.query(`INSERT INTO public.task_photo_stamps (file_id, location_text, store_label) VALUES ($1, '1.00000, 1.00000', 'x')`, [uuid()])), 'permission denied')
    ok(srUpd === true && srDel === true && srIns === true, 'service_role không UPDATE / DELETE / INSERT được bảng dấu', S([srUpd, srDel, srIns]))
    ok((await svc(admin, () => admin.query(`SELECT location_text FROM public.task_photo_stamps WHERE file_id = $1`, [f]))).rows[0]?.location_text === LOC, 'service_role đọc được dấu (route sau khi kiểm quyền)')
    const au = await raises(as(admin, U.staffA1, () => admin.query(`SELECT * FROM public.task_photo_stamps`)), 'permission denied')
    const an = await raises(as(admin, null, () => admin.query(`SELECT * FROM public.task_photo_stamps`), 'anon'), 'permission denied')
    ok(au === true && an === true, 'authenticated (kể cả chính người chụp) / anon không đọc được bảng dấu', S([au, an]))
    const fake = await raises(as(admin, U.staffA1, () => admin.query(`INSERT INTO public.task_uploaded_files (task_id, bucket, path, mime_type, uploaded_by) VALUES ($1, 'gcs-pub-live', $2, 'image/jpeg', $3)`,
      [t, `task-photos/${t}/x.jpg`, U.staffA1])), 'chỉ được ghi nhận qua máy chủ')
    ok(fake === true, 'phiên người dùng không tự khai dòng mang dấu kho gcs-pub-live', String(fake))
    const plain = await raises(admin.exec(`INSERT INTO public.task_uploaded_files (task_id, bucket, path, mime_type) VALUES ('${t}', 'gcs-pub-live', 'tasks/${t}/image/x.jpg', 'image/jpeg')`), 'task_uploaded_files_live_check')
    ok(plain === true, 'dòng thường mang dấu kho ảnh trực tiếp ⇒ CHECK từ chối', String(plain))
  }

  section('5. Xác nhận + nộp')
  {
    const t = await mkTask(admin)
    const r = await reserve135(admin, { user: U.staffA1, task: t })
    // Giả lập dòng không có dấu (không thể qua RPC): owner DB xoá dấu ⇒ complete phải từ chối.
    await admin.exec(`DELETE FROM public.task_photo_stamps WHERE file_id = '${r.file}'`)
    const c0 = await complete(admin, U.staffA1, r.file)
    ok(c0.code === 'NO_STAMP' && (await fileRow(admin, r.file)).capture_status === 'reserved', 'thiếu dấu ⇒ complete từ chối (NO_STAMP), ảnh vẫn nháp', S(c0))
    const f1 = await photo135(admin, U.staffA1, t), f2 = await photo135(admin, U.staffA1, t)
    const s = await submit(admin, U.staffA1, t, img(f1, f2))
    ok(s.success === true, 'nộp 2 ảnh (rpc_submit_task_result của 134) thành công', S(s))
    const out = await val(admin, `SELECT output_data::text FROM public.task_results WHERE task_id = $1`, [t])
    ok(!out.includes('10.776') && !out.includes('106.70') && !out.includes('POS9001') && out.includes('/api/tasks/photos/'), 'output_data không chứa vị trí / nhãn dấu; ảnh trỏ route của app', out.slice(0, 200))
    const logs = await val(admin, `SELECT COALESCE(string_agg(metadata::text, ' '), '') FROM public.task_logs WHERE task_id = $1`, [t])
    ok(!logs.includes('10.776') && !logs.includes('106.70'), 'task_logs không chứa toạ độ')
    ok((await fileRow(admin, f1)).linked_at !== null && !!(await stampRow(admin, f1)), 'ảnh đã nộp: gắn kết quả, dấu còn')
  }

  section('6. Vòng đời dấu: dọn nháp, giữ ảnh đã nộp, xoá task')
  {
    const t = await mkTask(admin)
    const draft = await photo135(admin, U.staffA1, t), kept = await photo135(admin, U.staffA1, t)
    ok((await submit(admin, U.staffA1, t, img(kept))).success === true, 'nộp một ảnh, ảnh còn lại là nháp')
    await expire(admin, [draft])
    await claim(admin)
    await admin.exec(`UPDATE public.task_uploaded_files SET discarded_at = now() - interval '11 minutes' WHERE id = '${draft}'`)
    const got = await claim(admin)
    ok(got.some((x) => x.id === draft) && !got.some((x) => x.id === kept), 'cron nhận đúng ảnh nháp, không nhận ảnh đã nộp')
    await markDeleted(admin, [draft, kept])
    ok(!(await stampRow(admin, draft)) && (await fileRow(admin, draft)).deleted_at !== null, 'ảnh nháp đã dọn ⇒ dấu bị xoá cùng lúc')
    ok(!!(await stampRow(admin, kept)) && (await fileRow(admin, kept)).deleted_at === null, 'ảnh đã nộp: câu cron (lọc linked_at IS NULL) không đụng, dấu còn')
    // Đường lệch: ai đó đặt deleted_at cho ảnh ĐÃ NỘP ⇒ trigger không xoá dấu của kết quả.
    await admin.exec(`UPDATE public.task_uploaded_files SET deleted_at = now() WHERE id = '${kept}'`)
    ok(!!(await stampRow(admin, kept)), 'deleted_at trên ảnh đã nộp (đường lệch) ⇒ dấu kết quả vẫn giữ')
    const t2 = await mkTask(admin), f = await photo135(admin, U.staffA1, t2)
    const qBefore = await count(admin, `SELECT 1 FROM public.task_photo_purge_queue`)
    await admin.exec(`DELETE FROM public.tasks WHERE id = '${t2}'`)
    const q = (await admin.query(`SELECT bucket, path FROM public.task_photo_purge_queue ORDER BY queued_at DESC LIMIT 1`)).rows[0]
    ok(!(await stampRow(admin, f)) && await count(admin, `SELECT 1 FROM public.task_photo_purge_queue`) === qBefore + 1 && q.bucket === 'gcs-pub-live' && q.path.startsWith(`task-photos/${t2}/${f}/`),
      'xoá task ⇒ dấu xoá theo (CASCADE), hàng đợi ghi object key + dấu kho gcs-pub-live', S(q))
    const badQ = await raises(admin.exec(`INSERT INTO public.task_photo_purge_queue (bucket, path) VALUES ('gcs-private', 'task-photos/x/y.jpg')`), 'task_photo_purge_queue_bucket_check')
    ok(badQ === true, 'hàng đợi chỉ nhận dấu kho gcs-pub-live', String(badQ))
  }

  section('6b. CAM135-DEL: liên kết đáng tin cậy qua hàng đợi + CHECK cặp')
  {
    const t = await mkTask(admin)
    const done = await photo135(admin, U.staffA1, t)
    const draft = (await reserve135(admin, { user: U.staffA1, task: t })).file
    const doneRow = await fileRow(admin, done), draftRow = await fileRow(admin, draft)
    await admin.exec(`DELETE FROM public.tasks WHERE id = '${t}'`)
    const qs = (await admin.query(`SELECT task_id, file_id, path, thumbnail_path, object_generation, thumb_generation, bucket FROM public.task_photo_purge_queue WHERE task_id = $1 ORDER BY path`, [t])).rows
    const qDone = qs.find((q) => q.file_id === done), qDraft = qs.find((q) => q.file_id === draft)
    ok(qs.length === 2 && !!qDone && !!qDraft, 'xoá task ⇒ hàng đợi có đúng 2 dòng mang file ID GỐC (không phải ID hàng đợi)', S(qs.map((q) => q.file_id)))
    ok(qDone && qDone.path === doneRow.path && qDone.thumbnail_path === doneRow.thumbnail_path && qDone.object_generation === '1765900000000001' && qDone.thumb_generation === '1765900000000002' && qDone.bucket === 'gcs-pub-live',
      'ảnh đã complete: hàng đợi giữ nguyên cặp key + phiên bản đã ghim', S(qDone))
    ok(qDraft && qDraft.path === draftRow.path && qDraft.object_generation === null && qDraft.thumb_generation === null, 'nháp chưa complete: phiên bản NULL (cron đọc theo đúng cặp)', S(qDraft))

    const tq = uuid(), fq = uuid(), k = keys(tq, fq), k2 = keys(tq, fq), other = uuid()
    const ins = (o) => svc(admin, () => admin.query(`INSERT INTO public.task_photo_purge_queue (bucket, task_id, file_id, path, thumbnail_path, object_generation, thumb_generation, final)
      VALUES ('gcs-pub-live', $1, $2, $3, $4, $5, $6, true)`, [o.task ?? tq, o.file ?? fq, o.path ?? k.path, 'thumb' in o ? o.thumb : k.thumb, o.gen ?? null, o.tgen ?? null]))
    let okIns = true
    try { await ins({}); await ins({ gen: '1765900000000009', tgen: '1765900000000010' }) } catch (e) { okIns = false }
    ok(okIns, 'service_role ghi được dòng lượt quét cuối đúng cặp (có / không phiên bản ghim)')
    const bads = [
      ['file ID lệch', { file: other }], ['task ID lệch', { task: other }], ['cặp trộn (khác phần ngẫu nhiên)', { thumb: k2.thumb }],
      ['sai hậu tố (thumb ở chỗ ảnh lớn)', { path: k.thumb, thumb: k.path }], ['thiếu thumbnail', { thumb: null }],
      ['một bên phiên bản NULL', { gen: '1765900000000009' }], ['phiên bản không phải số', { gen: '12&x', tgen: '13' }],
    ]
    for (const [name, o] of bads) {
      const r = await raises(ins(o), 'task_photo_purge_queue_pair_check')
      ok(r === true, `hàng đợi từ chối: ${name}`, String(r))
    }
    const legacy = await raises(svc(admin, () => admin.query(`INSERT INTO public.task_photo_purge_queue (path, thumbnail_path, final) VALUES ($1, $2, true)`, [k.path, k.thumb])), 'task_photo_purge_queue_pair_check')
    ok(legacy === true, 'dòng kiểu 134 (không task_id / file_id) bị từ chối', String(legacy))

    const t2 = await mkTask(admin), f2 = await photo135(admin, U.staffA1, t2), f3 = await photo135(admin, U.staffA1, t2)
    // Key MỚI (chưa có dòng nào dùng — UNIQUE(path) không can thiệp) đúng mẫu nhưng thuộc file f3 / task khác ⇒ chỉ CHECK chặn.
    const k3 = keys(t2, f3), kt = keys(uuid(), f2)
    const moved = await raises(admin.exec(`UPDATE public.task_uploaded_files SET path = '${k3.path}', thumbnail_path = '${k3.thumb}' WHERE id = '${f2}'`), 'task_uploaded_files_live_check')
    ok(moved === true, 'dòng ảnh không mang được cặp key của file khác (kể cả owner DB)', String(moved))
    const movedT = await raises(admin.exec(`UPDATE public.task_uploaded_files SET path = '${kt.path}', thumbnail_path = '${kt.thumb}' WHERE id = '${f2}'`), 'task_uploaded_files_live_check')
    ok(movedT === true, 'dòng ảnh không mang được cặp key của task khác', String(movedT))
    const kMix = keys(t2, f2)
    const mixed = await raises(admin.exec(`UPDATE public.task_uploaded_files SET thumbnail_path = '${kMix.thumb}' WHERE id = '${f2}'`), 'task_uploaded_files_live_check')
    ok(mixed === true, 'dòng ảnh không mang được cặp trộn (thumbnail khác phần ngẫu nhiên)', String(mixed))
    const badGen = await raises(admin.exec(`UPDATE public.task_uploaded_files SET object_generation = '1&alt=media' WHERE id = '${f2}'`), 'task_uploaded_files_live_check')
    ok(badGen === true, 'dòng ảnh không mang được phiên bản không phải số', String(badGen))
    const r4 = await reserve135(admin, { user: U.staffA1, task: t2 })
    const c4 = await complete(admin, U.staffA1, r4.file, { gen: '17659&ifGenerationMatch=0' })
    ok(c4.code === 'BAD_INPUT' && (await fileRow(admin, r4.file)).capture_status === 'reserved', 'complete với phiên bản không phải số ⇒ BAD_INPUT, ảnh vẫn nháp', S(c4))
  }

  section('7. Tranh chấp nộp × dọn (hai phiên thật)')
  {
    const t = await mkTask(admin), f = await photo135(admin, U.staffA1, t)
    await admin.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '1500 milliseconds' WHERE id = '${f}'`)
    await c1.exec('BEGIN')
    const r = await submit(c1, U.staffA1, t, img(f))
    ok(r.success === true, 'phiên A: nộp, CHƯA commit', S(r))
    await sleep(1800)
    const t0 = Date.now(), got = await claim(c2)
    ok(Date.now() - t0 < 1500 && got.length === 0, 'phiên B (cron): không chờ khoá, không trả ảnh đang được nộp', `${Date.now() - t0} ms`)
    await c1.exec('COMMIT')
    await claim(c2)
    const row = await fileRow(admin, f)
    ok(row.linked_at !== null && row.discarded_at === null && !!(await stampRow(admin, f)), 'sau commit: ảnh gắn kết quả, không bị dọn, dấu còn')
  }

  section('8. Rollback')
  {
    const rbFail = await raises(admin.exec(RB135), 'đã có dữ liệu Camera')
    await admin.exec('ROLLBACK').catch(() => {})
    ok(rbFail === true && await val(admin, `SELECT count(*)::int FROM public.app_migrations WHERE version = '135'`) === 1, 'có dữ liệu ⇒ rollback TỪ CHỐI, 135 giữ nguyên', String(rbFail))
    const only134 = await conn('cam134only')
    await applyBase135(only134, { apply135: false })
    const rb = await conn('cam135rb')
    await applyBase135(rb)
    try { await rb.exec(RB135); ok(true, 'DB sạch ⇒ rollback chạy') } catch (e) { ok(false, 'rollback trên DB sạch', e.message); await rb.exec('ROLLBACK') }
    for (const sig of [SIG_RESERVE_134, 'public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)', 'public.task_photo_guard_files()', 'public.task_photo_queue_purge()']) {
      const a = await md5Fn(rb, sig), b = await md5Fn(only134, sig)
      ok(a && a === b, `sau rollback ${sig.split('(')[0].replace('public.', '')} = đúng bản 134`, `${a} / ${b}`)
    }
    const defs = async (db) => S((await db.query(`SELECT conname, pg_get_constraintdef(oid) d FROM pg_constraint WHERE conname IN ('task_uploaded_files_live_check', 'task_photo_purge_queue_path_check', 'task_photo_purge_queue_pair_check', 'task_photo_purge_queue_bucket_check') ORDER BY 1`)).rows)
    ok(await defs(rb) === await defs(only134), 'ràng buộc dòng ảnh + hàng đợi = đúng bản 134 (không còn CHECK cặp / dấu kho)')
    const cols = async (db) => S((await db.query(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'task_photo_purge_queue' ORDER BY ordinal_position`)).rows)
    ok(await cols(rb) === await cols(only134), 'cột hàng đợi = đúng bản 134')
    const trg = async (db) => S((await db.query(`SELECT tgname, pg_get_triggerdef(oid) d FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_%' ORDER BY 1`)).rows)
    ok(await trg(rb) === await trg(only134), 'trigger camera = đúng bộ của 134')
    ok(await val(rb, `SELECT to_regclass('public.task_photo_stamps') IS NULL AND to_regprocedure($1) IS NULL
        AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'task_photo_purge_queue' AND column_name IN ('bucket', 'task_id', 'file_id', 'object_generation', 'thumb_generation'))
        AND NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '135')`, [SIG_RESERVE_135]) === true, 'bỏ bảng dấu, chữ ký 11 tham số, 5 cột 135 của hàng đợi, marker 135')
    const aclRb = (await rb.query(`SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') a, has_function_privilege('authenticated', p.oid, 'EXECUTE') u,
        has_function_privilege('service_role', p.oid, 'EXECUTE') s FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('rpc_task_photo_reserve', 'rpc_task_photo_complete', 'task_photo_guard_files', 'task_photo_queue_purge') ORDER BY 1`)).rows
    ok(aclRb.length === 4 && aclRb.every((r) => !r.a && !r.u && r.s === r.proname.startsWith('rpc_')), 'ACL sau rollback: reserve / complete chỉ service_role; hàm trigger không ai', S(aclRb))
    try { await rb.exec(M135); ok(await val(rb, `SELECT count(*)::int FROM public.app_migrations WHERE version = '135'`) === 1, 'áp lại 135 sau rollback') } catch (e) { ok(false, 'áp lại 135', e.message) }
  }

  exitCode = fail === 0 ? 0 : 1
} catch (e) {
  fail++
  console.error('\nLỖI NGOÀI KỊCH BẢN:', e)
} finally {
  for (const c of conns) await c.end().catch(() => {})
  await cluster.stop().catch(() => {})
  console.log(`\n${pass} đạt · ${fail} lỗi`)
  process.exitCode = fail === 0 && exitCode === 0 ? 0 : 1
}
