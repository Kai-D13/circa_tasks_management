// Migration 134 (TASK-CAMERA-1 r2.1) trên PostgreSQL 15 THẬT (embedded) — KHÔNG chạm prod, không gọi kho ảnh nào.
// Bổ sung cho scripts/qa-tasks-134.mjs (PGlite, một kết nối): ở đây kiểm TRANH CHẤP giữa hai phiên thật + ACL với default
// privileges như prod + rollback.
//
//   mkdir <thư mục ngoài repo> && cd <thư mục đó> && npm i embedded-postgres@15.17.0-beta.17 pg@8     # một lần
//   node webapp/scripts/qa-tasks-134-pg15.mjs <thư mục đó>                                              # kỳ vọng: N đạt · 0 lỗi
//
// Kiểm:
//   1. Áp 134 trên PG15, ma trận ACL 11 hàm (has_function_privilege + aclexplode) với default privileges cấp cho anon / authenticated.
//   2. nộp × dọn, nộp giữ khoá trước: cron KHÔNG chờ khoá (SKIP LOCKED), không đánh dấu ảnh đang được nộp.
//   3. dọn × nộp, dọn giữ khoá trước: lượt nộp CHỜ rồi bị từ chối — không có kết quả trỏ vào ảnh đã bị đánh dấu.
//   4. Ảnh đã được trả về để xoá object: không lượt nộp nào nhận.
//   5. Hai người cùng nộp task cấp cửa hàng: đúng MỘT kết quả.
//   6. cấp chỗ × nộp: cấp chỗ chờ khoá task rồi nhận ALREADY_SUBMITTED.
//   7. bật yêu cầu × sửa mẫu, cả hai thứ tự: không bao giờ còn "lịch live + mẫu thiếu Ảnh".
//   8. Lặp nộp nhiều ảnh × dọn song song: không deadlock, bất biến dữ liệu giữ nguyên.
//   9. Rollback: từ chối khi đã có dữ liệu; DB sạch ⇒ về nguyên văn 044; áp lại được.
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  M134, RB134, MD5_044, MD5_134_PINNED, BASE, S, uuid, one, val, raises, as, svc, applyBase,
  ST_A, U, mkSchedule, setPolicy, mkTask, reserve, photo, submit, img, fileRow, taskRow,
} from './lib-tasks-134.mjs'

const [modDir] = process.argv.slice(2)
if (!modDir) { console.error('dùng: node scripts/qa-tasks-134-pg15.mjs <thư mục đã cài embedded-postgres + pg>'); process.exit(2) }
const req = createRequire(path.join(path.resolve(modDir), 'package.json'))
const EmbeddedPostgres = (await import(pathToFileURL(req.resolve('embedded-postgres')).href)).default
const pg = (await import(pathToFileURL(req.resolve('pg')).href)).default

const PORT = 54361, PASS = 'qa-local-only'
const dataDir = path.join(path.resolve(modDir), `pgdata-cam134-${Date.now()}`)
const cluster = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: PASS, port: PORT, persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} })
let pass = 0, fail = 0
const ok = (c, name, extra = '') => { if (c) { pass++; console.log('  ✅ ' + name) } else { fail++; console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')) } }
const section = (t) => console.log('\n' + t)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Bộ chuyển pg.Client → { query, exec } như PGlite, kèm pid để theo dõi chờ khoá. */
async function conn(dbname) {
  const c = new pg.Client({ host: '127.0.0.1', port: PORT, user: 'postgres', password: PASS, database: dbname })
  c.on('error', () => {})
  await c.connect()
  const db = { query: (s, p) => c.query(s, p), exec: (s) => c.query(s), end: () => c.end() }
  db.pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p
  return db
}
const settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, err: e.message, code: e.code }))
async function waitingOnLock(admin, pid, limit = 5000) {
  const t = Date.now()
  while (Date.now() - t < limit) {
    if ((await one(admin, `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid]))?.wait_event_type === 'Lock') return true
    await sleep(25)
  }
  return false
}
const errOf = (r) => (r && typeof r === 'object' ? r.error ?? '' : String(r))
const claim = (db, grace = 10, limit = 100) => svc(db, async () => (await db.query(`SELECT * FROM public.rpc_task_photo_cleanup_claim($1, $2)`, [grace, limit])).rows)
const expire = (db, ids) => db.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '25 hours', expires_at = now() - interval '1 hour',
  captured_at = now() - interval '25 hours', location_at = now() - interval '25 hours' WHERE id IN (${ids.map((x) => `'${x}'`).join()})`)
const results = (db, task) => val(db, `SELECT count(*)::int FROM public.task_results WHERE task_id = $1`, [task])

console.log('PostgreSQL thật (embedded) — migration 134 TASK-CAMERA-1 r2.1: ACL + tranh chấp hai phiên + rollback…')
await cluster.initialise()
await cluster.start()
let exitCode = 1
try {
  const boot = await conn('postgres')
  await boot.exec(`CREATE DATABASE cam134 ENCODING 'UTF8' TEMPLATE template0`)
  await boot.exec(`CREATE DATABASE cam134rb ENCODING 'UTF8' TEMPLATE template0`)
  await boot.end()
  const admin = await conn('cam134'), c1 = await conn('cam134'), c2 = await conn('cam134')
  const ver = await val(admin, 'SHOW server_version')
  console.log(`  (server_version ${ver})`)
  ok(String(ver).startsWith('15.'), 'PostgreSQL 15')

  section('1. Áp 134 + ma trận ACL với default privileges như prod')
  try { await applyBase(admin); ok(true, 'nền + 044 nguyên văn + 134 chạy trên PG15 (trong giao dịch của tệp)') } catch (e) { ok(false, 'áp 134', e.message); throw e }
  try { await admin.exec(M134); ok(true, 'chạy lại 134 trên PG15 (idempotent)') } catch (e) { ok(false, 'chạy lại 134', e.message); await admin.exec('ROLLBACK') }
  ok(await val(admin, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`) === MD5_134_PINNED, 'md5 thân hàm nộp = giá trị ghim')
  const rows = (await admin.query(`SELECT p.proname, p.prosecdef,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
      COALESCE((SELECT bool_or(a.grantee = 0) FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE'), false) AS pub
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND (p.proname LIKE 'rpc_task_photo_%' OR p.proname LIKE 'task_photo_guard_%' OR p.proname IN ('rpc_set_schedule_photo_policy', 'rpc_submit_task_result', 'task_photo_queue_purge')) ORDER BY 1`)).rows
  const svcOnly = ['rpc_set_schedule_photo_policy', 'rpc_task_photo_reserve', 'rpc_task_photo_complete', 'rpc_task_photo_discard', 'rpc_task_photo_cleanup_claim']
  ok(rows.length === 11, 'đúng 11 hàm của 134', rows.map((r) => r.proname).join())
  for (const r of rows) {
    const want = r.proname === 'rpc_submit_task_result' ? [false, true, true] : svcOnly.includes(r.proname) ? [false, false, true] : [false, false, false]
    ok(r.anon === want[0] && r.auth === want[1] && r.svc === want[2] && r.pub === false, `${r.proname}: anon ${want[0] ? '✓' : '✗'} · authenticated ${want[1] ? '✓' : '✗'} · service_role ${want[2] ? '✓' : '✗'} · PUBLIC ✗`, S(r))
  }
  ok(await val(admin, `SELECT count(*)::int FROM pg_default_acl`) > 0, 'DB thử có default privileges cấp cho anon / authenticated (như prod) — ma trận trên là sau REVOKE đích danh')
  const tp = await one(admin, `SELECT has_table_privilege('anon', 'public.task_photo_purge_queue', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS anon,
      has_table_privilege('authenticated', 'public.task_photo_purge_queue', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS auth`)
  ok(tp.anon === false && tp.auth === false, 'hàng đợi xoá object: anon / authenticated không có quyền nào')

  section('2. nộp × dọn — lượt nộp giữ khoá trước')
  {
    const t = await mkTask(admin), f = await photo(admin, U.staffA1, t)
    await admin.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '1500 milliseconds' WHERE id = '${f}'`)
    await c1.exec('BEGIN')
    const r = await submit(c1, U.staffA1, t, img(f))
    ok(r.success === true, 'phiên A: nộp thành công, CHƯA commit (đang giữ khoá task + dòng ảnh)', S(r))
    await sleep(1800)   // ảnh đã qua hạn nháp theo đồng hồ
    const t0 = Date.now()
    const got = await claim(c2)
    ok(Date.now() - t0 < 1500 && got.length === 0, 'phiên B (cron): KHÔNG chờ khoá, không trả gì', `${Date.now() - t0} ms`)
    ok((await fileRow(admin, f)).discarded_at === null, 'ảnh đang được nộp không bị đánh dấu bỏ dù đã qua hạn nháp')
    await c1.exec('COMMIT')
    await claim(c2)
    const row = await fileRow(admin, f)
    ok(row.linked_at !== null && row.discarded_at === null && await results(admin, t) === 1 && (await taskRow(admin, t)).status === 'done', 'sau commit: ảnh đã gắn kết quả, lượt dọn sau không đụng tới (ảnh đã nộp không chịu hạn nháp)')
  }

  section('3. dọn × nộp — lượt dọn giữ khoá trước')
  {
    const t = await mkTask(admin), f = await photo(admin, U.staffA1, t), g = await photo(admin, U.staffA1, t)
    await expire(admin, [f])
    await c2.exec('BEGIN')
    await claim(c2)
    ok(true, 'phiên B (cron): đã đánh dấu ảnh quá hạn, CHƯA commit')
    const p = settle(submit(c1, U.staffA1, t, img(g, f)))
    ok(await waitingOnLock(admin, c1.pid), 'phiên A (nộp 2 ảnh, một ảnh đang bị cron khoá): CHỜ khoá dòng ảnh')
    await c2.exec('COMMIT')
    const r = await p
    ok(r.ok && errOf(r.v).includes('quá hạn 24 giờ'), 'sau khi cron commit: lượt nộp bị TỪ CHỐI vì ảnh quá hạn', S(r))
    ok(await results(admin, t) === 0 && (await taskRow(admin, t)).status === 'todo' && (await fileRow(admin, g)).linked_at === null && (await fileRow(admin, f)).discarded_at !== null,
      'không có kết quả, task giữ nguyên, ảnh còn hạn không bị liên kết dở')
    ok((await submit(c1, U.staffA1, t, img(g))).success === true, 'nộp lại chỉ với ảnh còn hạn ⇒ được')
  }

  section('4. Ảnh đã được trả về để xoá object không bao giờ được nộp')
  {
    const t = await mkTask(admin), f = await photo(admin, U.staffA1, t)
    await expire(admin, [f]); await claim(c2)
    await admin.exec(`UPDATE public.task_uploaded_files SET discarded_at = now() - interval '11 minutes' WHERE id = '${f}'`)
    const got = await claim(c2)
    ok(got.some((x) => x.id === f), 'cron nhận ảnh để xoá object')
    // Kể cả khi hạn nháp bị kéo dài lại bằng tay, dòng đã có discarded_at vẫn không nộp được.
    await admin.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '1 day' WHERE id = '${f}'`)
    const r = await submit(c1, U.staffA1, t, img(f))
    ok(!!errOf(r) && await results(admin, t) === 0, 'lượt nộp sau đó bị từ chối ⇒ không có kết quả trỏ vào object đã được nhận để xoá', S(r))
    ok(await val(admin, `SELECT count(*)::int FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL AND linked_at IS NOT NULL AND discarded_at IS NOT NULL`) === 0, 'bất biến: không dòng nào vừa liên kết vừa bị bỏ')
  }

  section('5. Hai người cùng nộp một task cấp cửa hàng')
  {
    const t = await mkTask(admin), a = await photo(admin, U.staffA1, t), b = await photo(admin, U.staffA2, t)
    await c1.exec('BEGIN')
    const ra = await submit(c1, U.staffA1, t, img(a))
    const pb = settle(submit(c2, U.staffA2, t, img(b)))
    ok(ra.success === true && await waitingOnLock(admin, c2.pid), 'người thứ hai CHỜ khoá task trong lúc người thứ nhất chưa commit')
    await c1.exec('COMMIT')
    const rb = await pb
    ok(rb.ok && errOf(rb.v).includes('đã có kết quả'), 'người thứ hai nhận "đã có kết quả nộp rồi"', S(rb))
    ok(await results(admin, t) === 1 && (await fileRow(admin, b)).linked_at === null && (await fileRow(admin, a)).linked_at !== null, 'đúng MỘT kết quả; ảnh của người thứ hai không bị liên kết')
    // Không giao dịch tường minh: bắn hai lượt cùng lúc.
    const t2 = await mkTask(admin), a2 = await photo(admin, U.staffA1, t2), b2 = await photo(admin, U.smA, t2)
    const both = await Promise.all([settle(submit(c1, U.staffA1, t2, img(a2))), settle(submit(c2, U.smA, t2, img(b2), U.staffA2))])
    ok(both.every((x) => x.ok) && both.filter((x) => x.v.success === true).length === 1 && await results(admin, t2) === 1, 'bắn đồng thời (dược sĩ + QLCH): đúng một lượt thành công', S(both))
    ok(await val(admin, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = '${t2}' AND linked_at IS NOT NULL`) === 1, 'chỉ ảnh của lượt thành công được liên kết')
  }

  section('6. cấp chỗ × nộp')
  {
    const t = await mkTask(admin), a = await photo(admin, U.staffA1, t)
    await c1.exec('BEGIN')
    await submit(c1, U.staffA1, t, img(a))
    const p = settle(reserve(c2, { user: U.staffA2, task: t }))
    ok(await waitingOnLock(admin, c2.pid), 'cấp chỗ ảnh mới CHỜ khoá task của lượt nộp')
    await c1.exec('COMMIT')
    const r = await p
    ok(r.ok && r.v.code === 'ALREADY_SUBMITTED' && await val(admin, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = '${t}'`) === 1, 'sau commit: ALREADY_SUBMITTED, không sinh dòng ảnh mồ côi', S(r))
  }

  section('7. bật yêu cầu × sửa mẫu (CAM-01)')
  {
    const dropImg = (db, tpl) => as(db, U.admin, () => db.query(`UPDATE public.task_templates SET config = jsonb_set(config, '{required_outputs}', '["text"]') WHERE id = $1`, [tpl]))
    const state = (s) => one(admin, `SELECT sc.photo_policy AS pol, (tt.config -> 'required_outputs') ? 'image' AS has_img FROM public.task_schedules sc JOIN public.task_templates tt ON tt.id = sc.template_id WHERE sc.id = $1`, [s.sid])
    // Thứ tự 1: bật trước (chưa commit) rồi sửa mẫu.
    const s1 = await mkSchedule(admin)
    await c1.exec('BEGIN')
    const on = await setPolicy(c1, U.admin, s1.sid, 'live_geo_v1')
    const p1 = settle(dropImg(c2, s1.tpl))
    ok(on.success === true && await waitingOnLock(admin, c2.pid), 'bật yêu cầu chưa commit ⇒ câu sửa mẫu CHỜ khoá dòng mẫu')
    await c1.exec('COMMIT')
    const r1 = await p1
    const st1 = await state(s1)
    ok(!r1.ok && String(r1.err).includes('hãy tắt yêu cầu trên lịch trước') && st1.pol === 'live_geo_v1' && st1.has_img === true, 'sau commit: sửa mẫu bị chặn; lịch live, mẫu còn Ảnh', S([r1, st1]))
    // Thứ tự 2: sửa mẫu trước (chưa commit) rồi bật.
    const s2 = await mkSchedule(admin)
    await c2.exec('BEGIN')
    await dropImg(c2, s2.tpl)
    const p2 = settle(setPolicy(c1, U.admin, s2.sid, 'live_geo_v1'))
    ok(await waitingOnLock(admin, c1.pid), 'sửa mẫu chưa commit ⇒ lượt bật yêu cầu CHỜ')
    await c2.exec('COMMIT')
    const r2 = await p2
    const st2 = await state(s2)
    ok(r2.ok && r2.v.code === 'NO_IMAGE_OUTPUT' && st2.pol === 'standard' && st2.has_img === false, 'sau commit: bật bị từ chối NO_IMAGE_OUTPUT; lịch vẫn standard', S([r2, st2]))
    // Thứ tự 2b: sửa mẫu rồi ROLLBACK ⇒ lượt bật đang chờ đi tiếp và thành công.
    const s3 = await mkSchedule(admin)
    await c2.exec('BEGIN'); await dropImg(c2, s3.tpl)
    const p3 = settle(setPolicy(c1, U.admin, s3.sid, 'live_geo_v1'))
    await waitingOnLock(admin, c1.pid)
    await c2.exec('ROLLBACK')
    const r3 = await p3
    ok(r3.ok && r3.v.success === true && (await state(s3)).pol === 'live_geo_v1', 'sửa mẫu bị huỷ ⇒ lượt bật đang chờ thành công')
    // Chuyển lịch live sang mẫu khác × bỏ Ảnh khỏi mẫu đó.
    const tgt = await mkSchedule(admin)
    await c1.exec('BEGIN')
    await svc(c1, () => c1.query(`UPDATE public.task_schedules SET template_id = $1 WHERE id = $2`, [tgt.tpl, s1.sid]))
    const p4 = settle(dropImg(c2, tgt.tpl))
    ok(await waitingOnLock(admin, c2.pid), 'chuyển lịch live sang mẫu B chưa commit ⇒ câu bỏ Ảnh khỏi mẫu B CHỜ')
    await c1.exec('COMMIT')
    const r4 = await p4
    ok(!r4.ok && String(r4.err).includes('hãy tắt yêu cầu trên lịch trước'), 'sau commit: bỏ Ảnh khỏi mẫu B bị chặn')
    ok(await val(admin, `SELECT count(*)::int FROM public.task_schedules sc JOIN public.task_templates tt ON tt.id = sc.template_id
        WHERE sc.photo_policy = 'live_geo_v1' AND NOT COALESCE((tt.config -> 'required_outputs') ? 'image', false)`) === 0, 'bất biến (VERIFY V11): không lịch live nào dùng mẫu thiếu Ảnh')
  }

  section('8. Lặp nộp nhiều ảnh × dọn song song — không deadlock')
  {
    let deadlocks = 0, bad = 0
    const N = 24
    for (let i = 0; i < N; i++) {
      const t = await mkTask(admin)
      const ids = []
      for (let k = 0; k < 6; k++) ids.push(await photo(admin, U.staffA1, t))
      const stale = i % 2 === 0
      if (stale) await expire(admin, ids.slice(0, 3))
      // Thứ tự ID gửi lên bị đảo ngẫu nhiên: hàm nộp tự khoá theo thứ tự id.
      const shuffled = [...ids].sort(() => Math.random() - 0.5)
      const [rs, rc] = await Promise.all([settle(submit(c1, U.staffA1, t, img(...shuffled))), settle(claim(c2))])
      for (const r of [rs, rc]) if (!r.ok && r.code === '40P01') deadlocks++
      const n = await results(admin, t)
      const linked = await val(admin, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = $1 AND linked_at IS NOT NULL`, [t])
      const linkedDiscarded = await val(admin, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = $1 AND linked_at IS NOT NULL AND discarded_at IS NOT NULL`, [t])
      const expect = stale ? (n === 0 && linked === 0) : (n === 1 && linked === 6)
      if (!rs.ok || !rc.ok || !expect || linkedDiscarded !== 0) bad++
    }
    ok(deadlocks === 0, `${N} vòng nộp 6 ảnh × dọn song song: 0 deadlock`)
    ok(bad === 0, 'mỗi vòng: hoặc có kết quả với đủ 6 ảnh liên kết, hoặc không có gì (lô có ảnh quá hạn) — không trạng thái nửa vời', `${bad} vòng lệch`)
  }

  section('9. Rollback trên PG15')
  {
    const r = await raises(admin.exec(RB134), 'chỉ sửa tiến')
    await admin.exec('ROLLBACK')
    ok(r === true, 'DB đã có task / ảnh trực tiếp ⇒ rollback TỪ CHỐI', String(r))
    const rb = await conn('cam134rb')
    // Role là đối tượng cấp cluster (đã tạo ở DB đầu) ⇒ bỏ dòng CREATE ROLE của nền; default privileges là theo từng DB.
    const origExec = rb.exec
    rb.exec = (s) => origExec(s === BASE ? BASE.replace(/CREATE ROLE anon[^\n]*\n/, '') : s)
    await applyBase(rb)
    await mkSchedule(rb); await mkTask(rb, { policy: 'standard' })
    try { await rb.exec(RB134); ok(true, 'DB chưa phát sinh dữ liệu trực tiếp ⇒ rollback chạy được') } catch (e) { ok(false, 'rollback', e.message); await rb.exec('ROLLBACK') }
    ok(await val(rb, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`) === MD5_044, 'sau rollback: hàm nộp = nguyên văn 044')
    ok(await val(rb, `SELECT (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND (proname LIKE 'rpc_task_photo_%' OR proname LIKE 'task_photo_%' OR proname = 'rpc_set_schedule_photo_policy'))
          + (SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_%') + (SELECT count(*) FROM pg_policies WHERE policyname = 'tuf_select_live_guard')
          + (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('photo_policy', 'expires_at', 'capture_status'))`) == 0, 'sau rollback: không còn hàm / trigger / policy / cột của 134')
    try { await rb.exec(M134); ok(true, 'áp lại 134 sau rollback') } catch (e) { ok(false, 'áp lại 134', e.message) }
    await rb.end()
  }
  void ST_A; void uuid
  await Promise.all([admin.end(), c1.end(), c2.end()])
  console.log(`\n${fail === 0 ? 'ĐẠT' : 'KHÔNG ĐẠT'}: ${pass} đạt · ${fail} lỗi`)
  exitCode = fail === 0 ? 0 : 1
} catch (e) {
  console.error('LỖI HARNESS:', e?.message ?? e)
} finally {
  try { await cluster.stop() } catch { /* Windows có thể EBUSY khi dọn thư mục dữ liệu — không ảnh hưởng kết quả */ }
}
process.exit(exitCode)
