// QA EXECUTABLE cho migration 134 (TASK-CAMERA-1, Q-242 r2.1 — phạm vi đã rút gọn 16/12/2026) trên PGlite (Postgres 16 WASM).
// Không đụng DB thật.
//
//   cd webapp
//   npm i --no-save @electric-sql/pglite@0.2.17     # một lần
//   node scripts/qa-tasks-134.mjs                   # kỳ vọng: N đạt · 0 lỗi
//
// Nền + trợ giúp: scripts/lib-tasks-134.mjs (dùng chung với harness PostgreSQL 15 hai phiên qa-tasks-134-pg15.mjs).
// Bao phủ: preflight · chạy lại · ràng buộc · trigger khoá sửa trực tiếp (task, lịch, MẪU, dòng ảnh) · bật / tắt yêu cầu của lịch
// qua RPC chỉ-service_role (CAM-01) · cấp chỗ / xác nhận / bỏ ảnh · hạn ảnh nháp + làm lại (CAM-03) · nộp + đủ đầu ra (CAM-05) ·
// quyền theo cửa hàng với store_id NULL (CAM-02) · quyền đọc trực tiếp dòng ảnh (CAM-02) · dọn · ma trận ACL · rollback.
// KHÔNG còn mốc toạ độ nhà thuốc / khoảng cách / nhãn gần–xa (operator bỏ 16/12/2026) — có ca khẳng định các cột đó không tồn tại.
// PGlite một kết nối ⇒ tranh chấp thật giữa hai phiên kiểm ở qa-tasks-134-pg15.mjs.
import {
  M134, RB134, FN044, MD5_044, FN134, MD5_134_PINNED, md5, S, uuid, one, val, raises, as, svc, applyBase,
  ST_A, ST_B, ST_C, ST_OFF, ST_FS, U, mkSchedule, setPolicy, mkTask, iso, reserve, complete, photo, submit, img, fileRow, taskRow,
  refUrl, snapshot,
} from './lib-tasks-134.mjs'

let PGlite
try { ({ PGlite } = await import('@electric-sql/pglite')) } catch {
  console.error('FAIL: thiếu @electric-sql/pglite — chạy: npm i --no-save @electric-sql/pglite@0.2.17 (trong webapp/)')
  process.exit(2)
}
const M134_CRLF = M134.replace(/\r?\n/g, '\r\n')

let pass = 0, fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  ✅ ' + name) } else { fail++; console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')) }
}
const section = (t) => console.log('\n' + t)
async function freshDb(opts) {
  const db = new PGlite()
  await db.exec(`SET enable_seqscan = on`)
  return applyBase(db, opts)
}
const errOf = (r) => (r && typeof r === 'object' ? r.error ?? '' : String(r))
const liveSchedule = async (d, o = {}) => {
  const s = await mkSchedule(d, o)
  const r = await setPolicy(d, o.owner ?? U.admin, s.sid, 'live_geo_v1')
  if (!r.success) throw new Error('setPolicy: ' + S(r))
  return s
}
/** Dòng ảnh trực tiếp ghi thẳng bằng owner DB (không qua RPC) — cho ca CHECK / trần / hạn. */
const LIVE_COLS = 'task_id, bucket, path, thumbnail_path, mime_type, size_bytes, uploaded_by, photo_policy, rule_version, capture_status, captured_at, location_at, received_at, expires_at, accuracy_m'
const liveInsert = (task, user, o = {}) => {
  const v = { status: `'reserved'`, cap: 'now()', loc: 'now()', rec: 'now()', exp: `now() + interval '24 hours'`, acc: '24', extraCols: '', extraVals: '', ...o }
  const k = uuid()
  return `INSERT INTO public.task_uploaded_files (${LIVE_COLS}${v.extraCols}) VALUES ('${task}', 'gcs-private', 'task-photos/qa/${k}_orig.jpg', 'task-photos/qa/${k}_thumb.jpg', 'image/jpeg', 0, '${user}',
    'live_geo_v1', 'live_geo_v1.r2', ${v.status}, ${v.cap}, ${v.loc}, ${v.rec}, ${v.exp}, ${v.acc}${v.extraVals})`
}

// ════════════════════════════════════════════════════════════════════════════
section('MIGRATION 134 — nền, preflight, chạy lại')
{
  ok(md5(FN044[1]) === MD5_044, 'hàm nộp nền (044 trong repo) có md5 thân hàm = prod')
  const d = await freshDb({ apply: false })
  await d.exec(`DELETE FROM public.app_migrations WHERE version = '133'`)
  ok(await raises(d.exec(M134), 'thiếu migration 133') === true, 'DB chưa có 133 ⇒ RAISE')
  await d.exec('ROLLBACK')
  await d.exec(`INSERT INTO public.app_migrations (version, name) VALUES ('133', 'x'), ('135', 'qa_sau')`)
  ok(await raises(d.exec(M134), 'migration số > 134') === true, 'DB có bản số > 134 ⇒ RAISE')
  await d.exec('ROLLBACK')
  await d.exec(`DELETE FROM public.app_migrations WHERE version = '135'`)
  await d.exec(`ALTER TABLE public.task_uploaded_files DISABLE ROW LEVEL SECURITY`)
  ok(await raises(d.exec(M134), 'chưa bật RLS') === true, 'task_uploaded_files tắt RLS ⇒ RAISE (policy RESTRICTIVE sẽ vô nghĩa)')
  await d.exec('ROLLBACK')
  await d.exec(`ALTER TABLE public.task_uploaded_files ENABLE ROW LEVEL SECURITY`)
  {
    const t0 = await val(d, `INSERT INTO public.tasks (title, store_id, created_by, required_outputs, assignment_mode, deadline) VALUES ('Task QA trước 134', '${ST_A}', '${U.admin}', '["image"]', 'store', now() + interval '1 day') RETURNING id`)
    await d.exec(`INSERT INTO public.task_uploaded_files (task_id, bucket, path, mime_type) VALUES ('${t0}', 'gcs-private', 'task-photos/la/x.jpg', 'image/jpeg')`)
    ok(await raises(d.exec(M134), 'gcs-private trước khi chạy 134') === true, 'đã có dòng bucket gcs-private trước lần chạy đầu ⇒ RAISE rõ (không để ràng buộc mới lỗi khó hiểu)')
    await d.exec('ROLLBACK')
    await d.exec(`DELETE FROM public.tasks WHERE id = '${t0}'`)
  }
  await d.exec(FN044[0].replace('Chưa đăng nhập', 'Chua dang nhap'))
  ok(await raises(d.exec(M134), 'không còn là nguyên văn 044') === true, 'rpc_submit_task_result bị sửa lạ ⇒ RAISE (không đè lên bản không rõ)')
  await d.exec('ROLLBACK')
  // Studio lưu CRLF: thân hàm 044 có CR vẫn phải qua preflight.
  await d.exec(FN044[0].replace(/\n/g, '\r\n'))
  try { await d.exec(M134_CRLF); ok(true, 'nền 044 lưu CRLF + dán 134 dạng CRLF ⇒ chạy được') } catch (e) { ok(false, 'chạy 134 dạng CRLF', e.message) }
  ok(await val(d, `SELECT count(*)::int FROM public.app_migrations WHERE version = '134' AND name = 'task_live_photo'`) === 1, 'app_migrations có 134')
  try { await d.exec(M134); ok(true, 'chạy lại 134 (idempotent) thành công') } catch (e) { ok(false, 'chạy lại 134', e.message) }
  ok(await val(d, `SELECT count(*)::int FROM public.app_migrations WHERE version = '134'`) === 1, 'chạy lại không nhân đôi dòng app_migrations')
  ok(await val(d, `SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'rpc_submit_task_result'`) === 1, 'rpc_submit_task_result vẫn một chữ ký')
  ok(await val(d, `SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_guard_%' AND tgenabled = 'O'`) === 4, '4 trigger khoá đang bật (task, lịch, mẫu, dòng ảnh — không nhân đôi sau chạy lại)')
  ok(await val(d, `SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_%' AND tgenabled = 'O'`) === 5, '5 trigger của 134 (4 khoá + 1 hàng đợi xoá object)')
  ok(await val(d, `SELECT count(*)::int FROM pg_policies WHERE tablename = 'task_uploaded_files' AND policyname = 'tuf_select_live_guard' AND permissive = 'RESTRICTIVE' AND cmd = 'SELECT'`) === 1, 'policy tuf_select_live_guard: RESTRICTIVE cho SELECT, đúng một bản sau chạy lại')
  const md5Now = await val(d, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`)
  ok(!!MD5_134_PINNED && md5Now === MD5_134_PINNED, 'md5 thân hàm nộp sau khi áp = giá trị ghim trong preflight (pin-134-md5.cjs)', `${md5Now} ≠ ${MD5_134_PINNED}`)
  ok(md5(FN134[1]) === MD5_134_PINNED, 'md5 ghim = md5 thân hàm nộp trong tệp 134')
  await d.exec(FN134[0].replace('Vui lòng chụp ít nhất 1 ảnh', 'Vui long chup it nhat 1 anh'))
  ok(await raises(d.exec(M134), 'hay bản 134 của tệp này') === true, 'hàm nộp là bản 134 đã bị sửa tay (md5 khác) ⇒ chạy lại RAISE')
  await d.exec('ROLLBACK')
  await d.exec(FN134[0])
  try { await d.exec(M134); ok(true, 'trả đúng bản 134 ⇒ chạy lại được') } catch (e) { ok(false, 'chạy lại sau khi trả bản 134', e.message) }
  await d.exec(`CREATE ROLE mig_plain NOLOGIN; GRANT ALL ON SCHEMA public TO mig_plain; GRANT SELECT ON public.app_migrations TO mig_plain; SET ROLE mig_plain`)
  const plain = await raises(d.exec(M134), 'không phải superuser / BYPASSRLS')
  await d.exec('ROLLBACK'); await d.exec('RESET ROLE')
  ok(plain === true, 'role chạy không phải superuser / BYPASSRLS ⇒ RAISE', String(plain))
  ok(await val(d, `SELECT (SELECT count(*) FROM public.tasks WHERE photo_policy <> 'standard') + (SELECT count(*) FROM public.task_schedules WHERE photo_policy <> 'standard')
        + (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL)`) == 0, 'không dòng dữ liệu nào bị đổi (không backfill)')
  // Phạm vi r2.1: KHÔNG còn cột nào phục vụ đối chiếu với nhà thuốc.
  ok(await val(d, `SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND (
        (table_name = 'stores' AND column_name IN ('latitude', 'longitude'))
     OR column_name IN ('photo_anchor_lat', 'photo_anchor_lng', 'photo_radius_m', 'distance_m', 'location_status'))`) === 0,
    'KHÔNG có cột mốc / bán kính / khoảng cách / trạng thái gần–xa (stores, tasks, lượt sinh, dòng ảnh)')
  ok(await val(d, `SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND (
        (table_name IN ('task_schedules', 'tasks', 'task_generation_runs') AND column_name = 'photo_policy')
     OR (table_name = 'task_uploaded_files' AND column_name IN ('photo_policy', 'rule_version', 'capture_status', 'captured_at', 'location_at', 'received_at',
          'expires_at', 'completed_at', 'accuracy_m', 'thumb_size_bytes', 'object_generation', 'thumb_generation', 'width', 'height', 'discarded_at')))`) === 18,
    'đúng 18 cột mới (VERIFY V2)')
  ok(await val(d, `SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'task_photo_guard_schedule_stores'`) === 0, 'không còn trigger kiểm mốc khi thêm cửa hàng vào lịch')
  await d.exec(`CREATE FUNCTION public.rpc_task_photo_discard(p text) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`)
  ok(await raises(d.exec(M134), 'chữ ký khác') === true, 'đã có hàm cùng tên với chữ ký khác ⇒ RAISE (không tạo overload)')
  await d.exec('ROLLBACK')
}

// ════════════════════════════════════════════════════════════════════════════
section('RÀNG BUỘC — task, lượt sinh, dòng ảnh')
{
  const d = await freshDb()
  const t = await mkTask(d)
  ok(await raises(d.exec(`UPDATE public.tasks SET photo_policy = 'gps_v9' WHERE id = '${t}'`), 'tasks_photo_policy_check') === true, 'tasks.photo_policy lạ ⇒ CHECK')
  ok(await raises(d.exec(`INSERT INTO public.task_generation_runs (scheduled_for, status, idempotency_key, photo_policy) VALUES (current_date, 'running', 'k1', 'x')`), 'task_generation_runs_photo_policy_check') === true, 'lượt sinh: photo_policy lạ ⇒ CHECK')
  try { await d.exec(`INSERT INTO public.task_generation_runs (scheduled_for, status, idempotency_key, photo_policy) VALUES (current_date, 'running', 'k2', 'live_geo_v1'), (current_date, 'running', 'k3', NULL)`); ok(true, 'lượt sinh: live_geo_v1 / NULL hợp lệ (không cần bán kính)') } catch (e) { ok(false, 'lượt sinh hợp lệ', e.message) }
  const bad = async (name, o, needle = 'task_uploaded_files_live_check') => ok(await raises(d.exec(liveInsert(t, U.staffA1, o)), needle) === true, name)
  try { await d.exec(liveInsert(t, U.staffA1)); ok(true, 'dòng ảnh trực tiếp đủ metadata ⇒ hợp lệ') } catch (e) { ok(false, 'dòng ảnh hợp lệ', e.message) }
  await bad('dòng ảnh: thiếu hạn nháp (expires_at NULL) ⇒ CHECK', { exp: 'NULL' })
  await bad('dòng ảnh: hạn nháp không sau giờ cấp chỗ ⇒ CHECK', { exp: 'now()' })
  await bad('dòng ảnh: sai số NULL ⇒ CHECK (không lọt qua NULL)', { acc: 'NULL' })
  await bad('dòng ảnh: sai số 0 ⇒ CHECK', { acc: '0' })
  await bad('dòng ảnh: mẫu vị trí lấy SAU lúc chụp ⇒ CHECK', { loc: `now() + interval '1 second'` })
  await bad('dòng ảnh: mẫu vị trí cũ 31 giây lúc chụp ⇒ CHECK', { loc: `now() - interval '31 seconds'` })
  try { await d.exec(liveInsert(t, U.staffA1, { loc: `now() - interval '30 seconds'` })); ok(true, 'dòng ảnh: mẫu vị trí cũ ĐÚNG 30 giây ⇒ hợp lệ') } catch (e) { ok(false, 'mẫu 30 giây', e.message) }
  await bad('dòng ảnh: completed mà thiếu phiên bản object ⇒ CHECK', { status: `'completed'`, extraCols: ', completed_at', extraVals: ', now()' })
  ok(await raises(d.exec(`INSERT INTO public.task_uploaded_files (task_id, bucket, path, mime_type) VALUES ('${t}', 'gcs-private', 'task-photos/x/y.jpg', 'image/jpeg')`), 'task_uploaded_files_live_check') === true, 'dòng thường không được nằm ở kho riêng tư')
  ok(await raises(d.exec(`INSERT INTO public.task_uploaded_files (task_id, path, mime_type, expires_at) VALUES ('${t}', 'tasks/x/z.jpg', 'image/jpeg', now())`), 'task_uploaded_files_live_check') === true, 'dòng thường không mang hạn nháp')
  try { await d.exec(`INSERT INTO public.task_uploaded_files (task_id, path, mime_type) VALUES ('${t}', 'tasks/x/ok.jpg', 'image/jpeg')`); ok(true, 'dòng thường vẫn ghi được như trước') } catch (e) { ok(false, 'dòng thường', e.message) }
}

// ════════════════════════════════════════════════════════════════════════════
section('TRIGGER — khoá sửa trực tiếp qua REST (task, lịch, mẫu, dòng ảnh)')
{
  const d = await freshDb()
  const ins = (policy) => `INSERT INTO public.tasks (title, store_id, created_by, required_outputs, photo_policy) VALUES ('x', '${ST_A}', '${U.admin}', '["image"]', '${policy}')`
  ok(await raises(as(d, U.admin, () => d.exec(ins('live_geo_v1'))), 'không đặt trực tiếp') === true, 'admin (REST) tự tạo task live_geo_v1 ⇒ chặn')
  try { await as(d, U.admin, () => d.exec(ins('standard'))); ok(true, 'admin (REST) tạo task thường ⇒ được') } catch (e) { ok(false, 'tạo task thường', e.message) }
  const tStd = await mkTask(d, { policy: 'standard' })
  ok(await raises(as(d, U.admin, () => d.exec(`UPDATE public.tasks SET photo_policy = 'live_geo_v1' WHERE id = '${tStd}'`)), 'không sửa trực tiếp') === true, 'admin (REST) tự nâng task thường lên live ⇒ chặn')
  const tLive = await mkTask(d, { outputs: ['image', 'text'] })
  ok(await raises(as(d, U.admin, () => d.exec(`UPDATE public.tasks SET photo_policy = 'standard' WHERE id = '${tLive}'`)), 'không sửa trực tiếp') === true, 'admin (REST) tự hạ task live về thường ⇒ chặn')
  ok(await raises(as(d, U.admin, () => d.exec(`UPDATE public.tasks SET store_id = '${ST_B}' WHERE id = '${tLive}'`)), 'không đổi cửa hàng được') === true, 'task live: đổi cửa hàng ⇒ chặn (dấu ảnh ghi nhà thuốc được giao)')
  ok(await raises(as(d, U.admin, () => d.exec(`UPDATE public.tasks SET required_outputs = '["text"]' WHERE id = '${tLive}'`)), 'không bỏ được kết quả Ảnh') === true, 'task live: bỏ output Ảnh ⇒ chặn')
  try {
    await as(d, U.admin, () => d.exec(`UPDATE public.tasks SET title = 'đổi tên', required_outputs = '["image", "text", "file"]', deadline = now() + interval '2 days' WHERE id = '${tLive}'`))
    ok((await taskRow(d, tLive)).title === 'đổi tên', 'task live: sửa tiêu đề / hạn / thêm output khác vẫn được')
  } catch (e) { ok(false, 'sửa task live hợp lệ', e.message) }
  try { await as(d, U.admin, () => d.exec(`UPDATE public.tasks SET store_id = '${ST_B}', required_outputs = '["text"]' WHERE id = '${tStd}'`)); ok(true, 'task thường: đổi cửa hàng / bỏ Ảnh không bị ảnh hưởng') } catch (e) { ok(false, 'task thường không đổi hành vi', e.message) }

  // Lịch
  const a = await mkSchedule(d)
  ok(await raises(d.exec(`INSERT INTO public.task_schedules (template_id, photo_policy) VALUES ('${a.tpl}', 'live_geo_v1')`), 'Lịch mới phải tạo') === true, 'INSERT lịch với live_geo_v1 ⇒ chặn cho mọi role (bật sau bằng RPC)')
  ok(await raises(as(d, U.admin, () => d.exec(`UPDATE public.task_schedules SET photo_policy = 'live_geo_v1' WHERE id = '${a.sid}'`)), 'phải qua rpc_set_schedule_photo_policy') === true, 'chủ lịch UPDATE thẳng photo_policy qua REST ⇒ chặn')
  const noImg = await mkSchedule(d, { outputs: ['text'] })
  ok(await raises(svc(d, () => d.exec(`UPDATE public.task_schedules SET photo_policy = 'live_geo_v1' WHERE id = '${noImg.sid}'`)), 'PHOTO_POLICY_NO_IMAGE_OUTPUT') === true, 'service_role bật live cho lịch không có output Ảnh ⇒ chặn (fail-closed mọi đường ghi)')
  const noStore = await mkSchedule(d, { stores: [ST_OFF, ST_FS] })
  ok(await raises(svc(d, () => d.exec(`UPDATE public.task_schedules SET photo_policy = 'live_geo_v1' WHERE id = '${noStore.sid}'`)), 'PHOTO_POLICY_NO_STORE') === true, 'lịch chỉ có cửa hàng đã tắt / FS ⇒ chặn')

  // Mẫu (CAM-01)
  const live = await liveSchedule(d, { outputs: ['image', 'text'] })
  const dropImg = (tpl) => `UPDATE public.task_templates SET config = jsonb_set(config, '{required_outputs}', '["text"]') WHERE id = '${tpl}'`
  ok(await raises(as(d, U.admin, () => d.exec(dropImg(live.tpl))), 'hãy tắt yêu cầu trên lịch trước') === true, 'chủ lịch bỏ Ảnh khỏi MẪU của lịch đang yêu cầu chụp ⇒ chặn, có hướng dẫn tắt trước')
  ok(await raises(svc(d, () => d.exec(dropImg(live.tpl))), 'hãy tắt yêu cầu trên lịch trước') === true, 'service_role bỏ Ảnh khỏi mẫu ⇒ cũng chặn')
  ok(await raises(d.exec(`UPDATE public.task_templates SET config = config - 'required_outputs' WHERE id = '${live.tpl}'`), 'hãy tắt yêu cầu trên lịch trước') === true, 'xoá hẳn khoá required_outputs của mẫu ⇒ chặn')
  try { await as(d, U.admin, () => d.exec(`UPDATE public.task_templates SET title = 'Tên mới', config = jsonb_set(config, '{required_outputs}', '["image", "file"]') WHERE id = '${live.tpl}'`)); ok(true, 'sửa mẫu mà vẫn giữ Ảnh ⇒ được') } catch (e) { ok(false, 'sửa mẫu giữ Ảnh', e.message) }
  // Mẫu dùng chung: một lịch thường + một lịch live cùng mẫu.
  const shared = await mkSchedule(d)
  const second = await val(d, `INSERT INTO public.task_schedules (template_id) VALUES ('${shared.tpl}') RETURNING id`)
  await d.exec(`INSERT INTO public.task_schedule_stores (schedule_id, store_id) VALUES ('${second}', '${ST_C}')`)
  ok((await setPolicy(d, U.admin, second, 'live_geo_v1')).success === true, 'bật live cho lịch thứ hai của mẫu dùng chung (cửa hàng không có toạ độ nào) ⇒ được')
  ok(await raises(as(d, U.admin, () => d.exec(dropImg(shared.tpl))), 'hãy tắt yêu cầu trên lịch trước') === true, 'mẫu DÙNG CHUNG: còn một lịch live ⇒ không bỏ được Ảnh')
  ok((await setPolicy(d, U.admin, second, 'standard')).success === true, 'tắt yêu cầu trên lịch bằng đúng quyền')
  try { await as(d, U.admin, () => d.exec(dropImg(shared.tpl))); ok(true, 'sau khi tắt yêu cầu ⇒ bỏ Ảnh khỏi mẫu được') } catch (e) { ok(false, 'bỏ Ảnh sau khi tắt', e.message) }
  ok(String((await setPolicy(d, U.admin, second, 'live_geo_v1')).code) === 'NO_IMAGE_OUTPUT', 'mẫu đã mất Ảnh ⇒ bật lại bị từ chối NO_IMAGE_OUTPUT')
  // Chuyển lịch live sang mẫu thiếu Ảnh.
  const other = await mkSchedule(d, { outputs: ['text'] }), withImg = await mkSchedule(d, { outputs: ['image'] })
  ok(await raises(as(d, U.admin, () => d.exec(`UPDATE public.task_schedules SET template_id = '${other.tpl}' WHERE id = '${live.sid}'`)), 'PHOTO_POLICY_NO_IMAGE_OUTPUT') === true, 'chuyển lịch live sang mẫu THIẾU Ảnh (REST) ⇒ chặn')
  ok(await raises(svc(d, () => d.exec(`UPDATE public.task_schedules SET template_id = '${other.tpl}' WHERE id = '${live.sid}'`)), 'PHOTO_POLICY_NO_IMAGE_OUTPUT') === true, 'chuyển lịch live sang mẫu thiếu Ảnh (service_role) ⇒ chặn')
  try { await svc(d, () => d.exec(`UPDATE public.task_schedules SET template_id = '${withImg.tpl}' WHERE id = '${live.sid}'`)); ok(true, 'chuyển lịch live sang mẫu CÓ Ảnh ⇒ được') } catch (e) { ok(false, 'chuyển sang mẫu có Ảnh', e.message) }
  try { await as(d, U.admin, () => d.exec(`UPDATE public.task_schedules SET is_active = false, run_time = '07:00' WHERE id = '${live.sid}'`)); ok(true, 'tạm dừng / đổi giờ lịch live không bị chặn') } catch (e) { ok(false, 'sửa lịch live hợp lệ', e.message) }

  // Dòng ảnh
  const t = await mkTask(d)
  ok(await raises(as(d, U.staffA1, () => d.exec(liveInsert(t, U.staffA1))), 'chỉ được ghi nhận qua máy chủ') === true, 'staff (REST) tự khai dòng ảnh trực tiếp ⇒ chặn')
  ok(await raises(as(d, U.staffA1, () => d.exec(`INSERT INTO public.task_uploaded_files (task_id, path, mime_type, uploaded_by, expires_at) VALUES ('${t}', 'tasks/k/1.jpg', 'image/jpeg', '${U.staffA1}', now() + interval '1 day')`)), 'chỉ được ghi nhận qua máy chủ') === true, 'staff (REST) gắn hạn nháp cho dòng thường ⇒ chặn')
  const f = await photo(d, U.staffA1, t)
  await d.exec(`CREATE POLICY tuf_update_qa ON public.task_uploaded_files FOR UPDATE TO authenticated USING (true) WITH CHECK (true)`)
  ok(await raises(as(d, U.staffA1, () => d.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '9 days' WHERE id = '${f}'`)), 'chỉ được ghi nhận qua máy chủ') === true, 'staff (REST) tự nới hạn ảnh nháp ⇒ chặn (kể cả khi có policy UPDATE)')
  ok(await raises(as(d, U.staffA1, () => d.exec(`UPDATE public.task_uploaded_files SET linked_at = now() WHERE id = '${f}'`)), 'chỉ được ghi nhận qua máy chủ') === true, 'staff (REST) tự đánh dấu ảnh đã liên kết ⇒ chặn')
  try { await as(d, U.staffA1, () => d.exec(`INSERT INTO public.task_uploaded_files (task_id, path, mime_type, uploaded_by) VALUES ('${t}', 'tasks/k/2.pdf', 'application/pdf', '${U.staffA1}')`)); ok(true, 'staff (REST) ghi dòng thường như trước') } catch (e) { ok(false, 'dòng thường qua REST', e.message) }
}

// ════════════════════════════════════════════════════════════════════════════
section('LỊCH — rpc_set_schedule_photo_policy chỉ-service_role (AC01, CAM-01, CAM-02)')
{
  const d = await freshDb()
  const s = await mkSchedule(d)
  const direct = await raises(as(d, U.admin, () => val(d, `SELECT public.rpc_set_schedule_photo_policy($1, $2, $3, $4, $5)`, [U.admin, false, s.sid, 'live_geo_v1', false])), 'permission denied')
  ok(direct === true, 'chủ lịch gọi THẲNG RPC bằng phiên của mình ⇒ permission denied (không vòng qua cờ / kiểm kho của app)', String(direct))
  ok(await raises(as(d, null, () => val(d, `SELECT public.rpc_set_schedule_photo_policy($1, $2, $3, $4, $5)`, [U.admin, true, s.sid, 'live_geo_v1', false]), 'anon'), 'permission denied') === true, 'anon gọi RPC ⇒ permission denied')
  ok((await as(d, U.admin, () => val(d, `SELECT photo_policy FROM public.task_schedules WHERE id = $1`, [s.sid]))) === 'standard', 'sau các lượt gọi thẳng: lịch vẫn standard (không có cấu hình ngoài ý muốn khi cờ tắt)')
  ok(errOf(await setPolicy(d, U.staffA1, s.sid, 'live_geo_v1')).includes('Chỉ chủ lịch'), 'actor là staff ⇒ từ chối')
  ok(errOf(await setPolicy(d, U.staffA1, s.sid, 'live_geo_v1', { isSuper: true })).includes('Chỉ chủ lịch'), 'actor không phải admin dù app khai super ⇒ vẫn từ chối (DB kiểm vai)')
  ok(errOf(await setPolicy(d, U.admin2, s.sid, 'live_geo_v1')).includes('Chỉ chủ lịch'), 'admin khác (không phải chủ lịch) ⇒ từ chối')
  await d.exec(`INSERT INTO public.task_schedule_collaborators (schedule_id, admin_id, permission) VALUES ('${s.sid}', '${U.collab}', 'editor')`)
  ok(errOf(await setPolicy(d, U.collab, s.sid, 'live_geo_v1')).includes('Chỉ chủ lịch'), 'cộng tác viên quyền sửa ⇒ từ chối')
  ok(errOf(await setPolicy(d, U.admin, uuid(), 'live_geo_v1')).includes('Lịch không tồn tại'), 'lịch không tồn tại ⇒ lỗi rõ')
  ok(errOf(await setPolicy(d, U.admin, s.sid, 'bogus')).includes('không hợp lệ'), 'giá trị lạ ⇒ từ chối')
  const on = await setPolicy(d, U.admin, s.sid, 'live_geo_v1')
  ok(on.success === true && on.previous === 'standard', 'chủ lịch bật ⇒ thành công — cửa hàng KHÔNG cần toạ độ (AC07 r2.1)', S(on))
  const log = await one(d, `SELECT user_id, metadata FROM public.task_logs WHERE action = 'schedule_photo_policy_changed' ORDER BY created_at DESC LIMIT 1`)
  ok(log?.user_id === U.admin && log.metadata.from === 'standard' && log.metadata.to === 'live_geo_v1' && log.metadata.schedule_id === s.sid, 'nhật ký ghi ai / trước / sau', S(log))
  const again = await setPolicy(d, U.admin, s.sid, 'live_geo_v1')
  ok(again.unchanged === true && await val(d, `SELECT count(*)::int FROM public.task_logs WHERE action = 'schedule_photo_policy_changed'`) === 1, 'bật lần nữa ⇒ unchanged, không ghi thêm nhật ký')
  ok((await setPolicy(d, U.super, s.sid, 'standard', { isSuper: true })).success === true, 'super admin tắt lịch của người khác ⇒ được')
  ok(await val(d, `SELECT count(*)::int FROM public.task_logs WHERE action = 'schedule_photo_policy_changed' AND user_id = '${U.super}'`) === 1, 'nhật ký ghi đúng super là người đổi')
  // Chủ lịch không xác định (mẫu không có created_by) không được coi là khớp.
  const orphan = await mkSchedule(d, { owner: null })
  ok(errOf(await setPolicy(d, U.admin, orphan.sid, 'live_geo_v1')).includes('Chỉ chủ lịch'), 'mẫu không có chủ: admin thường KHÔNG được coi là chủ lịch (so sánh NULL không lọt)')
  ok((await setPolicy(d, U.super, orphan.sid, 'live_geo_v1', { isSuper: true })).success === true, 'mẫu không có chủ: super vẫn bật được')
  ok(String((await setPolicy(d, U.admin, (await mkSchedule(d, { outputs: ['text'] })).sid, 'live_geo_v1')).code) === 'NO_IMAGE_OUTPUT', 'lịch không có output Ảnh ⇒ NO_IMAGE_OUTPUT')
  ok(String((await setPolicy(d, U.admin, (await mkSchedule(d, { stores: [ST_OFF, ST_FS] })).sid, 'live_geo_v1')).code) === 'NO_STORE', 'lịch không có cửa hàng OS đang hoạt động ⇒ NO_STORE')
  ok(String((await setPolicy(d, U.admin, (await mkSchedule(d, { stores: [] })).sid, 'live_geo_v1')).code) === 'NO_STORE', 'lịch chưa gắn cửa hàng nào ⇒ NO_STORE')

  // Lịch MỚI yêu cầu camera: tạo ở trạng thái tạm dừng, bật cùng lúc với yêu cầu (không có khoảng trống cho cron).
  const draft = await mkSchedule(d, { active: false })
  const due = () => val(d, `SELECT count(*)::int FROM public.task_schedules WHERE id = '${draft.sid}' AND is_active AND next_run_at <= now()`)
  ok(await due() === 0, 'lịch mới đang thiết lập: cron (lọc is_active) KHÔNG thấy')
  ok(errOf(await setPolicy(d, U.admin, draft.sid, 'standard', { activate: true })).includes('không hợp lệ'), 'p_activate chỉ đi cùng live_geo_v1')
  const act = await setPolicy(d, U.admin, draft.sid, 'live_geo_v1', { activate: true })
  const row = await one(d, `SELECT photo_policy, is_active FROM public.task_schedules WHERE id = $1`, [draft.sid])
  ok(act.success === true && act.activated === true && row.photo_policy === 'live_geo_v1' && row.is_active === true, 'bật yêu cầu + kích hoạt trong MỘT câu lệnh', S([act, row]))
  ok(await due() === 1, 'sau khi thiết lập xong cron mới thấy lịch — và thấy luôn live_geo_v1')
  // Lỗi giữa chừng: thiết lập thất bại ⇒ lịch vẫn tạm dừng, không chạy như lịch thường.
  const broken = await mkSchedule(d, { active: false, stores: [ST_OFF] })
  const failAct = await setPolicy(d, U.admin, broken.sid, 'live_geo_v1', { activate: true })
  const brow = await one(d, `SELECT photo_policy, is_active FROM public.task_schedules WHERE id = $1`, [broken.sid])
  ok(String(failAct.code) === 'NO_STORE' && brow.is_active === false && brow.photo_policy === 'standard', 'thiết lập lỗi ⇒ lịch KHÔNG được kích hoạt (không có lịch thường chạy thay)', S([failAct, brow]))
  // Đã live nhưng còn tạm dừng (vd. lượt trước chỉ bật yêu cầu) ⇒ activate vẫn kích hoạt.
  const half = await mkSchedule(d, { active: false })
  await setPolicy(d, U.admin, half.sid, 'live_geo_v1')
  const act2 = await setPolicy(d, U.admin, half.sid, 'live_geo_v1', { activate: true })
  ok(act2.success === true && act2.activated === true && await val(d, `SELECT is_active FROM public.task_schedules WHERE id = '${half.sid}'`) === true, 'lịch đã live còn tạm dừng + activate ⇒ kích hoạt, không báo unchanged')
}

// ════════════════════════════════════════════════════════════════════════════
section('ẢNH — cấp chỗ, xác nhận, bỏ (server-only) + hạn nháp (CAM-03)')
{
  const d = await freshDb()
  const t = await mkTask(d)
  const viaUser = await raises(as(d, U.staffA1, () => val(d, `SELECT public.rpc_task_photo_reserve($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [U.staffA1, t, uuid(), 'task-photos/a/b/c', 'task-photos/a/b/d', iso(), iso(-1000), 10, 'r'])), 'permission denied')
  ok(viaUser === true, 'authenticated gọi thẳng rpc_task_photo_reserve ⇒ permission denied', String(viaUser))
  const r = await reserve(d, { user: U.staffA1, task: t })
  const row = await fileRow(d, r.file)
  ok(r.success === true && row.capture_status === 'reserved' && row.bucket === 'gcs-private' && Number(row.accuracy_m) === 24, 'cấp chỗ hợp lệ ⇒ dòng reserved ở kho riêng tư', S(r))
  ok(Math.abs((new Date(row.expires_at) - new Date(row.received_at)) - 24 * 3600_000) < 5 && new Date(r.expires_at).getTime() === new Date(row.expires_at).getTime(), 'hạn nháp = giờ DB cấp chỗ + 24 giờ, trả về cho app')
  ok(!('latitude' in row) && !('distance_m' in row) && !('location_status' in row), 'dòng ảnh KHÔNG có toạ độ / khoảng cách / trạng thái dạng số')
  const bad = async (name, o, code) => { const x = await reserve(d, { user: U.staffA1, task: t, ...o }); ok(x.code === code, `${name} ⇒ ${code}`, S(x)) }
  await bad('sai số 0', { acc: 0 }, 'BAD_INPUT')
  await bad('sai số vô hạn', { acc: 'Infinity' }, 'BAD_INPUT')
  await bad('thiếu phiên bản quy tắc', { rule: ' ' }, 'BAD_INPUT')
  await bad('giờ chụp đi trước giờ DB 61 giây', { cap: iso(61_000) }, 'BAD_TIME')
  await bad('giờ chụp cũ hơn 10 phút', { cap: iso(-601_000) }, 'BAD_TIME')
  await bad('mẫu vị trí lấy sau lúc chụp', { cap: iso(-5_000), loc: iso(-4_000) }, 'BAD_TIME')
  await bad('mẫu vị trí cũ 31 giây lúc chụp (CAM-04 phía DB)', { cap: iso(-5_000), loc: iso(-36_000) }, 'BAD_TIME')
  const cap30 = iso(-5_000)
  ok((await reserve(d, { user: U.staffA1, task: t, cap: cap30, loc: new Date(Date.parse(cap30) - 30_000).toISOString() })).success === true, 'mẫu vị trí cũ ĐÚNG 30 giây lúc chụp ⇒ nhận')
  await bad('đường dẫn ngoài thư mục của ảnh', { path: 'task-photos/khac/x_orig.jpg' }, 'BAD_INPUT')
  await bad('đường dẫn có ..', { path: `task-photos/${t}/../x_orig.jpg` }, 'BAD_INPUT')
  ok((await reserve(d, { user: U.staffA1, task: await mkTask(d, { policy: 'standard' }) })).code === 'NOT_LIVE', 'task thường ⇒ NOT_LIVE')
  ok((await reserve(d, { user: U.staffA1, task: uuid() })).code === 'NO_TASK', 'task không tồn tại ⇒ NO_TASK')
  const arch = await mkTask(d); await d.exec(`UPDATE public.tasks SET archived_at = now() WHERE id = '${arch}'`)
  ok((await reserve(d, { user: U.staffA1, task: arch })).code === 'NO_TASK', 'task đã lưu trữ ⇒ NO_TASK')
  ok((await reserve(d, { user: U.staffA1, task: await mkTask(d, { mode: 'staff_all' }) })).code === 'PARENT', 'task cha staff_all ⇒ PARENT')
  // Quyền theo cửa hàng — chỉ nhận khi ĐÚNG tường minh (CAM-02).
  ok((await reserve(d, { user: U.staffB, task: t })).code === 'FORBIDDEN', 'dược sĩ cửa hàng khác ⇒ FORBIDDEN')
  ok((await reserve(d, { user: U.staffNone, task: t })).code === 'FORBIDDEN', 'dược sĩ KHÔNG có cửa hàng (store_id NULL) ⇒ FORBIDDEN')
  ok((await reserve(d, { user: U.smNone, task: t })).code === 'FORBIDDEN', 'QLCH KHÔNG có cửa hàng ⇒ FORBIDDEN')
  ok((await reserve(d, { user: U.admin, task: t })).code === 'FORBIDDEN', 'admin không phải người nộp ⇒ FORBIDDEN')
  ok((await reserve(d, { user: U.smA, task: t })).success === true, 'QLCH đúng cửa hàng ⇒ được')
  const tDirect = await mkTask(d, { assigned: U.staffNone, mode: 'staff' })
  ok((await reserve(d, { user: U.staffNone, task: tDirect })).success === true, 'task giao ĐÍCH DANH: người được giao (kể cả chưa gán cửa hàng) vẫn chụp được — giữ hành vi hợp lệ')
  ok((await reserve(d, { user: U.staffA1, task: tDirect })).code === 'FORBIDDEN', 'task giao đích danh: người khác ⇒ FORBIDDEN')
  ok((await reserve(d, { user: U.staffA1, task: t, file: r.file })).code === 'DUPLICATE', 'trùng ID ảnh ⇒ DUPLICATE')

  // Xác nhận
  ok((await complete(d, U.staffA2, r.file)).code === 'NO_FILE', 'người khác xác nhận ảnh ⇒ NO_FILE')
  ok((await complete(d, U.staffA1, r.file, { size: 0 })).code === 'BAD_INPUT', 'cỡ 0 ⇒ BAD_INPUT')
  ok((await complete(d, U.staffA1, r.file)).success === true && (await fileRow(d, r.file)).capture_status === 'completed', 'xác nhận ⇒ completed')
  ok((await complete(d, U.staffA1, r.file)).already === true, 'gọi lại cùng phiên bản object ⇒ already')
  ok((await complete(d, U.staffA1, r.file, { gen: '999' })).code === 'GENERATION_MISMATCH', 'gọi lại với phiên bản khác ⇒ GENERATION_MISMATCH')
  const exp = await reserve(d, { user: U.staffA1, task: t })
  await d.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '25 hours', expires_at = now() - interval '1 hour', captured_at = now() - interval '25 hours', location_at = now() - interval '25 hours' WHERE id = '${exp.file}'`)
  ok((await complete(d, U.staffA1, exp.file)).code === 'EXPIRED', 'ảnh nháp quá hạn (cron CHƯA chạy) ⇒ xác nhận bị từ chối EXPIRED')
  const soon = await reserve(d, { user: U.staffA1, task: t })
  await d.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '30 seconds' WHERE id = '${soon.file}'`)
  ok((await complete(d, U.staffA1, soon.file)).success === true, 'ảnh nháp còn 30 giây trước hạn ⇒ vẫn xác nhận được')

  // Bỏ ảnh
  const dis = await reserve(d, { user: U.staffA1, task: t })
  ok((await svc(d, () => val(d, `SELECT public.rpc_task_photo_discard($1, $2)`, [U.staffA2, dis.file]))).code === 'NO_FILE', 'người khác bỏ ảnh ⇒ NO_FILE')
  ok((await svc(d, () => val(d, `SELECT public.rpc_task_photo_discard($1, $2)`, [U.staffA1, dis.file]))).success === true && (await fileRow(d, dis.file)).discarded_at !== null, 'người chụp bỏ ảnh ⇒ discarded_at')
  ok((await complete(d, U.staffA1, dis.file)).code === 'GONE', 'ảnh đã bỏ ⇒ xác nhận GONE')

  // Trần 50 ảnh nháp CÒN HẠN — ảnh quá hạn không chiếm chỗ dù cron chưa dọn.
  const t50 = await mkTask(d)
  for (let i = 0; i < 50; i++) await d.exec(liveInsert(t50, U.staffA1))
  ok((await reserve(d, { user: U.staffA1, task: t50 })).code === 'TOO_MANY', 'đã 50 ảnh nháp còn hạn ⇒ TOO_MANY')
  await d.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '25 hours', expires_at = now() - interval '1 hour', captured_at = now() - interval '25 hours', location_at = now() - interval '25 hours'
                 WHERE id IN (SELECT id FROM public.task_uploaded_files WHERE task_id = '${t50}' LIMIT 10)`)
  ok((await reserve(d, { user: U.staffA1, task: t50 })).success === true, '10 ảnh trong đó quá hạn ⇒ không còn chiếm chỗ, cấp tiếp được (cron tắt)')
  ok((await reserve(d, { user: U.staffA2, task: t50 })).success === true, 'trần tính theo từng người chụp')
  const t200 = await mkTask(d)
  await d.exec(`INSERT INTO public.task_uploaded_files (${LIVE_COLS}, discarded_at)
    SELECT '${t200}', 'gcs-private', 'task-photos/qa200/' || g || '_o.jpg', 'task-photos/qa200/' || g || '_t.jpg', 'image/jpeg', 0, '${U.staffA1}', 'live_geo_v1', 'live_geo_v1.r2', 'reserved', now(), now(), now(), now() + interval '24 hours', 24, now()
      FROM generate_series(1, 200) g`)
  ok((await reserve(d, { user: U.staffA1, task: t200 })).code === 'TOO_MANY_ATTEMPTS', '200 lượt / 24 giờ (tính cả ảnh đã bỏ) ⇒ TOO_MANY_ATTEMPTS — trần riêng, không phụ thuộc hạn nháp')
}

// ════════════════════════════════════════════════════════════════════════════
section('NỘP — rpc_submit_task_result (AC04, CAM-02, CAM-03, CAM-05)')
{
  const d = await freshDb()
  const t = await mkTask(d)
  ok(await raises(as(d, null, () => val(d, `SELECT public.rpc_submit_task_result($1, $2, $3)`, [t, '{}', null]), 'anon'), 'permission denied') === true, 'anon ⇒ permission denied (REVOKE có chủ ý)')
  const f1 = await photo(d, U.staffA1, t, { acc: 12 }), f2 = await photo(d, U.staffA1, t, { acc: 800 }), f3 = await photo(d, U.staffA1, t)
  const before = await snapshot(d, t)
  const rejects = async (name, out, needle, user = U.staffA1, performer = null, task = t) => {
    const b = await snapshot(d, task)
    const r = await submit(d, user, task, out, performer)
    ok(errOf(r).includes(needle) && await snapshot(d, task) === b, `${name} ⇒ từ chối, không đổi task / kết quả / liên kết ảnh`, S(r))
  }
  await rejects('không có mảng ảnh', {}, 'yêu cầu ảnh chụp trực tiếp')
  await rejects('mảng ảnh rỗng', { image: [] }, 'ít nhất 1 ảnh')
  await rejects('gửi URL thay ID (ảnh thư viện)', { image: [{ url: 'https://storage.googleapis.com/duocsi-circa-vn/tasks/x/image/1.jpg' }] }, 'không nhận ảnh thư viện')
  await rejects('phần tử ảnh là chuỗi', { image: ['abc'] }, 'không nhận ảnh thư viện')
  await rejects('ID trùng', img(f1, f1), 'bị trùng')
  await rejects('ảnh của người khác cùng cửa hàng', img(f1), 'không thuộc lần nộp này', U.staffA2)
  await rejects('output_data không phải object', [1], 'không hợp lệ')
  await rejects('thừa khoá ngoài yêu cầu của task (ghi chú)', { ...img(f1), text: 'x' }, 'không thuộc yêu cầu')
  await rejects('thừa khoá ngoài yêu cầu của task (file)', { ...img(f1), file: refUrl(t, 'file') }, 'không thuộc yêu cầu')
  const tOther = await mkTask(d), fOther = await photo(d, U.staffA1, tOther)
  await rejects('ảnh của task khác', img(fOther), 'không thuộc lần nộp này')
  const fRes = (await reserve(d, { user: U.staffA1, task: t })).file
  await rejects('ảnh chưa tải xong (reserved)', img(f1, fRes), 'chưa tải xong')
  await svc(d, () => val(d, `SELECT public.rpc_task_photo_discard($1, $2)`, [U.staffA1, fRes]))
  await rejects('ảnh đã bỏ', img(f1, fRes), 'không thuộc lần nộp này')
  // Hạn nháp — cron KHÔNG chạy trong suốt nhóm ca này.
  const fExp = await photo(d, U.staffA1, t)
  await d.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '20 seconds' WHERE id = '${fExp}'`)
  ok(await snapshot(d, t) === before, 'chưa có gì được ghi trước lượt nộp hợp lệ')
  await d.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '24 hours 1 second', expires_at = now() - interval '1 second', captured_at = now() - interval '24 hours 5 seconds', location_at = now() - interval '24 hours 6 seconds' WHERE id = '${fExp}'`)
  await rejects('ảnh nháp vừa quá hạn 1 giây (cron chưa dọn)', img(f1, fExp), 'quá hạn 24 giờ')
  await d.exec(`UPDATE public.task_uploaded_files SET expires_at = now() + interval '20 seconds' WHERE id = '${fExp}'`)
  await rejects('51 ảnh', { image: Array.from({ length: 51 }, () => ({ fileId: uuid() })) }, 'Tối đa 50')
  // QLCH nộp thay
  await rejects('QLCH không chọn người thực hiện', img(f1), 'chọn nhân viên', U.smA)
  const fSm = await photo(d, U.smA, t)
  await rejects('QLCH chọn nhân viên cửa hàng KHÁC', img(fSm), 'cùng cửa hàng', U.smA, U.staffB)
  await rejects('QLCH chọn nhân viên KHÔNG có cửa hàng (store_id NULL)', img(fSm), 'cùng cửa hàng', U.smA, U.staffNone)
  await rejects('QLCH chọn một QLCH khác làm người thực hiện', img(fSm), 'phải là nhân viên', U.smA, U.smB)
  await rejects('dược sĩ KHÔNG có cửa hàng nộp task cửa hàng', img(f1), 'không có quyền nộp', U.staffNone)
  await rejects('QLCH KHÔNG có cửa hàng nộp task cửa hàng', img(f1), 'không có quyền nộp', U.smNone, U.staffA1)
  await rejects('dược sĩ cửa hàng khác', img(f1), 'không có quyền nộp', U.staffB)
  await rejects('admin nộp thay', img(f1), 'không có quyền nộp', U.admin)

  // Hợp lệ: 4 ảnh — sai số rất khác nhau đều nộp như nhau, không có cảnh báo (AC07 r2.1).
  const okr = await submit(d, U.staffA1, t, img(f2, f1, f3, fExp))
  ok(okr.success === true, 'nộp 4 ảnh hợp lệ (có ảnh còn 20 giây trước hạn) ⇒ thành công', S(okr))
  const res = await one(d, `SELECT * FROM public.task_results WHERE id = $1`, [okr.result_id])
  const im = res.output_data.image
  ok(im.length === 4 && im.map((x) => x.fileId).join() === [f2, f1, f3, fExp].join(), 'mảng image do DB dựng, GIỮ thứ tự người nộp')
  ok(im.every((x) => x.url === `/api/tasks/photos/${x.fileId}` && x.thumbnailUrl === `${x.url}?v=thumb` && x.type === 'image/jpeg' && x.live.policy === 'live_geo_v1' && x.live.ruleVersion === 'live_geo_v1.r2'), 'mỗi ảnh mang URL có kiểm quyền của app + metadata server (không URL kho, không URL phiên upload)')
  ok(im[0].live.accuracyM === 800 && im[1].live.accuracyM === 12 && !!im[0].live.capturedAt, 'metadata đúng từng ảnh (giờ chụp, sai số)')
  ok(im.every((x) => !('distanceM' in x.live) && !('locationStatus' in x.live) && !('latitude' in x.live) && !('anchor' in x.live)), 'KHÔNG có khoảng cách / nhãn gần–xa / toạ độ trong kết quả')
  ok(await val(d, `SELECT count(*)::int FROM public.task_uploaded_files WHERE result_id = $1 AND linked_at IS NOT NULL`, [okr.result_id]) === 4 && (await taskRow(d, t)).status === 'done', 'liên kết đủ 4 ảnh + task done trong cùng giao dịch')
  const lg = await one(d, `SELECT metadata FROM public.task_logs WHERE task_id = $1 AND action = 'submitted'`, [t])
  ok(lg.metadata.photo_policy === 'live_geo_v1' && lg.metadata.photo_count === 4 && !('photo_review_flagged' in lg.metadata), 'nhật ký nộp: số ảnh, không còn bộ đếm "cần xem lại vị trí"')
  await rejects('nộp lần hai', img(fSm), 'đã có kết quả', U.smA, U.staffA1)
  ok((await svc(d, () => val(d, `SELECT public.rpc_task_photo_discard($1, $2)`, [U.staffA1, f1]))).code === 'LINKED', 'ảnh đã nộp không bỏ được (LINKED)')
  // Ảnh đã gắn kết quả không chịu hạn nháp.
  await d.exec(`UPDATE public.task_uploaded_files SET expires_at = received_at + interval '1 second' WHERE id = '${f1}'`)
  ok((await complete(d, U.staffA1, f1)).already === true, 'ảnh đã gắn kết quả: qua hạn nháp vẫn nguyên (không chịu hạn nháp)')

  // QLCH nộp thay hợp lệ
  const t2 = await mkTask(d, { store: ST_B }), g = await photo(d, U.smB, t2)
  const viaSm = await submit(d, U.smB, t2, img(g), U.staffB)
  const r2 = await one(d, `SELECT user_id, performed_by FROM public.task_results WHERE id = $1`, [viaSm.result_id])
  ok(viaSm.success === true && r2.user_id === U.smB && r2.performed_by === U.staffB, 'QLCH chọn đúng nhân viên cửa hàng mình ⇒ được; lưu tài khoản nộp + người thực hiện')

  // Làm lại (CAM-03)
  await d.exec(`UPDATE public.tasks SET status = 'todo', resubmit_requested_at = now() WHERE id = '${t2}'`)
  await d.exec(`INSERT INTO public.task_resubmit_requests (task_id, requested_by) VALUES ('${t2}', '${U.admin}')`)
  const stale = await photo(d, U.smB, await mkTask(d, { store: ST_B }))   // chỉ để có ID hợp lệ của task khác
  await rejects('làm lại: dùng lại ảnh của lần nộp trước', img(g), 'không thuộc lần nộp này', U.smB, U.staffB, t2)
  const capOld = iso(-60_000)
  const early = await reserve(d, { user: U.smB, task: t2, cap: capOld })
  ok(early.code === 'BEFORE_RESUBMIT', 'làm lại: ảnh CHỤP trước yêu cầu nhưng bấm "Dùng ảnh" sau ⇒ không cấp chỗ (BEFORE_RESUBMIT)', S(early))
  // Dòng lách qua bước cấp chỗ (giờ chụp trước yêu cầu, giờ cấp chỗ sau) ⇒ lượt nộp vẫn loại.
  const sneak = uuid()
  await d.exec(`INSERT INTO public.task_uploaded_files (id, ${LIVE_COLS}, completed_at, object_generation, thumb_generation, thumb_size_bytes)
    VALUES ('${sneak}', '${t2}', 'gcs-private', 'task-photos/s/o.jpg', 'task-photos/s/t.jpg', 'image/jpeg', 10, '${U.smB}', 'live_geo_v1', 'live_geo_v1.r2', 'completed',
            now() - interval '1 minute', now() - interval '1 minute', now() + interval '1 second', now() + interval '24 hours', 24, now(), '1', '2', 5)`)
  await rejects('làm lại: ảnh chụp trước yêu cầu (dù giờ cấp chỗ sau)', img(sneak), 'không thuộc lần nộp này', U.smB, U.staffB, t2)
  const fresh = await photo(d, U.smB, t2, { cap: iso(1_000) })   // chụp SAU yêu cầu làm lại
  const re = await submit(d, U.smB, t2, img(fresh), U.staffB)
  ok(re.success === true && re.result_id !== viaSm.result_id, 'làm lại: ảnh chụp mới ⇒ nộp được, kết quả mới', S(re))
  ok((await fileRow(d, g)).result_id === viaSm.result_id && (await fileRow(d, g)).deleted_at === null && await val(d, `SELECT count(*)::int FROM public.task_results WHERE task_id = '${t2}'`) === 2, 'ảnh + kết quả của lần nộp trước GIỮ NGUYÊN (không xoá lịch sử)')
  ok(await val(d, `SELECT status FROM public.task_resubmit_requests WHERE task_id = '${t2}'`) === 'fulfilled', 'yêu cầu làm lại được đánh dấu fulfilled')
  void stale

  // Đủ đầu ra (CAM-05)
  const tAll = await mkTask(d, { outputs: ['image', 'text', 'file', 'video'] }), p = await photo(d, U.staffA1, tAll)
  const full = (o = {}) => ({ ...img(p), text: 'Đã trưng bày đủ', file: refUrl(tAll, 'file'), video: refUrl(tAll, 'video', 'quay.mp4'), ...o })
  const without = (k) => { const o = full(); delete o[k]; return o }
  const R5 = (name, out, needle) => rejects(name, out, needle, U.staffA1, null, tAll)
  await R5('thiếu ghi chú', without('text'), 'Ghi chú văn bản')
  await R5('ghi chú chỉ có dấu cách / xuống dòng', full({ text: '  \n\t ' }), 'Ghi chú văn bản')
  await R5('ghi chú chỉ có dấu cách không ngắt', full({ text: ' ​' }), 'Ghi chú văn bản')
  await R5('ghi chú không phải chuỗi', full({ text: { a: 1 } }), 'Ghi chú văn bản')
  await R5('thiếu file', without('file'), 'File đính kèm')
  await R5('thiếu video', without('video'), 'Video')
  await R5('thừa khoá lạ', full({ note: 'x' }), 'không thuộc yêu cầu')
  await R5('file là URL tuỳ ý', full({ file: 'https://example.com/a.pdf' }), 'File đính kèm không hợp lệ')
  await R5('file là tham chiếu của TASK KHÁC', full({ file: refUrl(t, 'file') }), 'File đính kèm không hợp lệ')
  await R5('file trỏ sang thư mục loại khác (video)', full({ file: refUrl(tAll, 'video', 'a.pdf') }), 'File đính kèm không hợp lệ')
  await R5('ẢNH đi vòng qua ô file', full({ file: refUrl(tAll, 'file', 'anh-thu-vien.JPG') }), 'File đính kèm không hợp lệ')
  await R5('ảnh đi vòng qua ô video', full({ video: refUrl(tAll, 'video', 'a.heic') }), 'Video không hợp lệ')
  await R5('tham chiếu có đường dẫn con', full({ file: refUrl(tAll, 'file', 'a/b.pdf') }), 'File đính kèm không hợp lệ')
  await R5('tham chiếu có query', full({ file: refUrl(tAll, 'file') + '?x=1' }), 'File đính kèm không hợp lệ')
  await R5('tham chiếu sai mẫu tên do app cấp', full({ file: `https://storage.googleapis.com/duocsi-circa-vn/tasks/${tAll}/file/bao-cao.pdf` }), 'File đính kèm không hợp lệ')
  const okAll = await submit(d, U.staffA1, tAll, full())
  const outAll = (await one(d, `SELECT output_data FROM public.task_results WHERE id = $1`, [okAll.result_id]))?.output_data
  ok(okAll.success === true && outAll.text === 'Đã trưng bày đủ' && outAll.file === refUrl(tAll, 'file') && outAll.image.length === 1, 'bộ hợp lệ nhiều đầu ra ⇒ nộp được, giữ nguyên ghi chú / file / video', S(okAll))

  // Cha / con
  const parent = await mkTask(d, { mode: 'staff_all' })
  const child = await mkTask(d, { mode: 'staff', assigned: U.staffA2, parent })
  ok(errOf(await submit(d, U.staffA2, parent, img(uuid()))).includes('task cha'), 'task cha staff_all ⇒ từ chối')
  ok((await submit(d, U.staffA2, child, img(await photo(d, U.staffA2, child)))).success === true, 'task con giao đích danh ⇒ chụp + nộp được')

  // Task THƯỜNG: giữ hành vi 044, trừ lỗ hổng store_id NULL.
  const std = await mkTask(d, { policy: 'standard', outputs: ['text'] })
  await rejects('task THƯỜNG: dược sĩ không có cửa hàng nộp task cửa hàng (044 cho lọt)', { text: 'x' }, 'không có quyền nộp', U.staffNone, null, std)
  const sr = await submit(d, U.staffA1, std, { text: 'xong', image: [{ url: 'https://x/y.jpg' }], khac: 1 })
  ok(sr.success === true, 'task THƯỜNG: nộp như trước (không áp kiểm đầu ra của nhánh trực tiếp)', S(sr))
  ok(S((await one(d, `SELECT output_data FROM public.task_results WHERE id = $1`, [sr.result_id])).output_data.image) === S([{ url: 'https://x/y.jpg' }]), 'task thường: output_data giữ nguyên của client')
}
{
  // Bằng chứng lỗi có sẵn ở 044 (prod trước 134): tài khoản staff store_id NULL nộp được task cấp cửa hàng.
  const d = await freshDb({ apply: false })
  const t = await val(d, `INSERT INTO public.tasks (title, store_id, created_by, required_outputs, assignment_mode) VALUES ('044', '${ST_A}', '${U.admin}', '["text"]', 'store') RETURNING id`)
  const r = await submit(d, U.staffNone, t, { text: 'lọt' })
  ok(r.success === true, 'ĐỐI CHỨNG 044 (trước 134): dược sĩ store_id NULL nộp ĐƯỢC task cửa hàng — lỗi có sẵn mà 134 đóng lại', S(r))
}

// ════════════════════════════════════════════════════════════════════════════
section('QUYỀN ĐỌC TRỰC TIẾP dòng ảnh — tuf_select_live_guard (CAM-02)')
{
  const d = await freshDb()
  const t = await mkTask(d)
  const draft = await photo(d, U.staffA1, t), reservedOnly = (await reserve(d, { user: U.staffA1, task: t })).file
  await d.exec(`INSERT INTO public.task_uploaded_files (task_id, path, mime_type, uploaded_by) VALUES ('${t}', 'tasks/n/1.pdf', 'application/pdf', '${U.staffA1}')`)
  const seen = (user, role = 'authenticated') => as(d, user, () => val(d, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = '${t}' AND photo_policy IS NOT NULL`), role)
  const normal = (user) => as(d, user, () => val(d, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = '${t}' AND photo_policy IS NULL`))
  ok(await seen(U.staffA1) === 2, 'người chụp đọc được ảnh NHÁP còn hạn của mình')
  ok(await seen(U.staffA2) === 0, 'đồng nghiệp cùng cửa hàng không đọc được ảnh nháp của người khác')
  ok(await seen(U.smA) === 0, 'QLCH cùng cửa hàng không đọc được ảnh nháp của người khác')
  ok(await seen(U.admin) === 0 && await normal(U.admin) === 1, 'admin: KHÔNG đọc trực tiếp metadata ảnh trực tiếp; dòng thường vẫn đọc như trước')
  ok(await seen(U.admin2) === 0 && await seen(U.super) === 0, 'admin khác / super: cũng không đọc trực tiếp')
  ok(await seen(U.region) === 0, 'quản lý vùng: không đọc trực tiếp')
  ok(await raises(seen(null, 'anon')) === true || await seen(null, 'anon') === 0, 'anon: không đọc được')
  ok(await seen(null, 'service_role') === 2, 'server (service_role) vẫn đọc đủ để kiểm quyền + phục vụ ảnh')
  await d.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '25 hours', expires_at = now() - interval '1 hour', captured_at = now() - interval '25 hours', location_at = now() - interval '25 hours' WHERE id = '${reservedOnly}'`)
  ok(await seen(U.staffA1) === 1, 'ảnh nháp QUÁ HẠN: chính người chụp cũng không đọc được nữa (cron chưa dọn)')
  await svc(d, () => val(d, `SELECT public.rpc_task_photo_discard($1, $2)`, [U.staffA1, draft]))
  ok(await seen(U.staffA1) === 0, 'ảnh đã bỏ: không đọc được')
  const sub = await photo(d, U.staffA1, t)
  const r = await submit(d, U.staffA1, t, img(sub))
  ok(r.success === true && await seen(U.staffA1) === 0 && await seen(U.admin) === 0, 'ảnh ĐÃ NỘP: không ai đọc trực tiếp dòng ảnh — metadata đi qua kết quả')
  const viaResult = await as(d, U.admin, () => val(d, `SELECT output_data -> 'image' -> 0 -> 'live' ->> 'capturedAt' FROM public.task_results WHERE id = $1`, [r.result_id]))
  ok(!!viaResult, 'người đọc được KẾT QUẢ (RLS của task_results) thấy metadata cần thiết trong output_data')
  ok(await val(d, `SELECT count(*)::int FROM pg_policies WHERE tablename = 'task_uploaded_files' AND policyname = 'tuf_select'`) === 1, 'policy tuf_select cũ không bị sửa')
}

// ════════════════════════════════════════════════════════════════════════════
section('DỌN — rpc_task_photo_cleanup_claim + hàng đợi xoá object')
{
  const d = await freshDb()
  const t = await mkTask(d)
  const claim = (grace = 10, limit = 100) => svc(d, async () => (await d.query(`SELECT * FROM public.rpc_task_photo_cleanup_claim($1, $2)`, [grace, limit])).rows)
  ok(await raises(claim(4, 100), 'ngoài miền') === true && await raises(claim(10, 501), 'ngoài miền') === true, 'tham số ngoài miền ⇒ RAISE')
  ok(await raises(as(d, U.admin, () => d.query(`SELECT * FROM public.rpc_task_photo_cleanup_claim(10, 10)`)), 'permission denied') === true, 'authenticated không gọi được')
  const fresh = await photo(d, U.staffA1, t), old1 = await photo(d, U.staffA1, t), old2 = (await reserve(d, { user: U.staffA1, task: t })).file, linked = await photo(d, U.staffA1, t)
  await submit(d, U.staffA1, t, img(linked))
  const age = (ids) => d.exec(`UPDATE public.task_uploaded_files SET received_at = now() - interval '25 hours', expires_at = now() - interval '1 hour', captured_at = now() - interval '25 hours', location_at = now() - interval '25 hours' WHERE id IN (${ids.map((x) => `'${x}'`).join()})`)
  await age([old1, old2]); await d.exec(`UPDATE public.task_uploaded_files SET expires_at = received_at + interval '1 minute' WHERE id = '${linked}'`)
  ok((await claim()).length === 0, 'lượt 1: chỉ đánh dấu, chưa trả gì để xoá (chờ thời gian ân hạn)')
  ok((await fileRow(d, old1)).discarded_at !== null && (await fileRow(d, old2)).discarded_at !== null, 'ảnh nháp quá hạn (completed lẫn reserved) được đánh dấu')
  ok((await fileRow(d, fresh)).discarded_at === null && (await fileRow(d, linked)).discarded_at === null, 'ảnh còn hạn và ảnh ĐÃ NỘP không bị đụng')
  const t2 = await mkTask(d, { store: ST_A })
  void t2
  await d.exec(`UPDATE public.task_uploaded_files SET discarded_at = now() - interval '11 minutes' WHERE id IN ('${old1}', '${old2}')`)
  const got = await claim()
  ok(got.length === 2 && got.every((x) => x.path.startsWith('task-photos/')) && got.map((x) => x.id).sort().join() === [old1, old2].sort().join(), 'lượt 2: trả đúng 2 ảnh đã đánh dấu quá ân hạn kèm object key')
  ok((await claim(10, 1)).length === 1, 'tôn trọng p_limit')
  // Xoá task ⇒ object riêng tư vào hàng đợi; dòng thường không vào.
  await d.exec(`INSERT INTO public.task_uploaded_files (task_id, path, mime_type) VALUES ('${t}', 'tasks/n/9.pdf', 'application/pdf')`)
  const nLive = await val(d, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = '${t}' AND bucket = 'gcs-private'`)
  await d.exec(`DELETE FROM public.tasks WHERE id = '${t}'`)
  ok(await val(d, `SELECT count(*)::int FROM public.task_photo_purge_queue`) === nLive && nLive >= 4, 'xoá task ⇒ mọi object riêng tư của task vào hàng đợi xoá (dòng thường không vào)')
  ok(await raises(as(d, U.admin, () => d.query(`SELECT * FROM public.task_photo_purge_queue`)), 'permission denied') === true, 'authenticated không đọc được hàng đợi')
  // Vùng key của hàng đợi: cron dọn xoá THEO hàng đợi ⇒ DB không được nhận key ngoài task-photos/ hoặc có ".." (kho công khai dùng chung SA).
  for (const [bad, why] of [['tasks/a/image/x.jpg', 'ngoài vùng task-photos/'], ['task-photos/../tasks/a/image/x.jpg', 'có ".."'], ['task-photosx/a/b/c_orig.jpg', 'tiền tố gần giống']]) {
    const n0 = await val(d, `SELECT count(*)::int FROM public.task_photo_purge_queue`)
    ok(await raises(d.exec(`INSERT INTO public.task_photo_purge_queue (path) VALUES ('${bad}')`), 'task_photo_purge_queue_path_check') === true
      && await val(d, `SELECT count(*)::int FROM public.task_photo_purge_queue`) === n0, `hàng đợi: key ${why} ⇒ CHECK chặn, không thêm dòng`)
  }
}

// ════════════════════════════════════════════════════════════════════════════
section('GATE ACL — ma trận quyền EXECUTE (AGENTS §4.2)')
{
  const d = await freshDb()
  const rows = (await d.query(`SELECT p.proname, p.prosecdef,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
      COALESCE((SELECT bool_or(a.grantee = 0) FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE'), false) AS pub,
      COALESCE(array_to_string(p.proconfig, ','), '') AS cfg
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
     AND (p.proname LIKE 'rpc_task_photo_%' OR p.proname LIKE 'task_photo_guard_%' OR p.proname IN ('rpc_set_schedule_photo_policy', 'rpc_submit_task_result', 'task_photo_queue_purge')) ORDER BY 1`)).rows
  const want = {
    rpc_submit_task_result: [false, true, true, true],
    rpc_set_schedule_photo_policy: [false, false, true, true], rpc_task_photo_reserve: [false, false, true, true], rpc_task_photo_complete: [false, false, true, true],
    rpc_task_photo_discard: [false, false, true, true], rpc_task_photo_cleanup_claim: [false, false, true, true],
    task_photo_guard_tasks: [false, false, false, false], task_photo_guard_schedules: [false, false, false, false], task_photo_guard_files: [false, false, false, false],
    task_photo_guard_templates: [false, false, false, true], task_photo_queue_purge: [false, false, false, true],
  }
  ok(rows.length === 11 && rows.map((r) => r.proname).sort().join() === Object.keys(want).sort().join(), 'đúng 11 hàm của 134', rows.map((r) => r.proname).join())
  for (const r of rows) {
    const w = want[r.proname] ?? []
    ok(r.anon === w[0] && r.auth === w[1] && r.svc === w[2] && r.pub === false && r.prosecdef === w[3] && r.cfg.includes('search_path=public'),
      `${r.proname}: anon ${w[0] ? '✓' : '✗'} · authenticated ${w[1] ? '✓' : '✗'} · service_role ${w[2] ? '✓' : '✗'} · PUBLIC ✗ · SECDEF ${w[3]} · search_path=public`, S(r))
  }
  const tp = await one(d, `SELECT has_table_privilege('anon', 'public.task_photo_purge_queue', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS anon,
      has_table_privilege('authenticated', 'public.task_photo_purge_queue', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS auth,
      has_table_privilege('service_role', 'public.task_photo_purge_queue', 'SELECT') AS svc,
      (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.task_photo_purge_queue'::regclass) AS rls,
      (SELECT count(*)::int FROM pg_policies WHERE tablename = 'task_photo_purge_queue') AS pol`)
  ok(tp.anon === false && tp.auth === false && tp.svc === true && tp.rls === true && tp.pol === 0, 'hàng đợi xoá object: RLS bật, 0 policy, anon / authenticated không quyền, service_role đọc được', S(tp))
}

// ════════════════════════════════════════════════════════════════════════════
section('ROLLBACK 134')
{
  const refuse = async (name, prep) => {
    const d = await freshDb()
    await prep(d)
    const r = await raises(d.exec(RB134), 'chỉ sửa tiến')
    await d.exec('ROLLBACK')
    ok(r === true, `${name} ⇒ rollback TỪ CHỐI`, String(r))
  }
  await refuse('đã có lịch live', (d) => liveSchedule(d))
  await refuse('đã có task live', (d) => mkTask(d))
  await refuse('đã có dòng ảnh trực tiếp', async (d) => { const t = await mkTask(d, { policy: 'standard' }); await d.exec(`UPDATE public.tasks SET photo_policy = 'live_geo_v1' WHERE id = '${t}'`); await reserve(d, { user: U.staffA1, task: t }); await d.exec(`UPDATE public.tasks SET photo_policy = 'standard' WHERE id = '${t}'`) })
  await refuse('đã có lượt sinh ghim live', (d) => d.exec(`INSERT INTO public.task_generation_runs (scheduled_for, status, idempotency_key, photo_policy) VALUES (current_date, 'success', 'rb', 'live_geo_v1')`))
  await refuse('hàng đợi xoá object còn dòng', (d) => d.exec(`INSERT INTO public.task_photo_purge_queue (path) VALUES ('task-photos/a/b/c_orig.jpg')`))
  {
    // Hàm nộp đã bị sửa sau 134 (hotfix không ghi app_migrations) ⇒ rollback KHÔNG đè; trả đúng bản 134 thì chạy được.
    const dh = await freshDb()
    await dh.exec(FN134[0].replace('Vui lòng chụp ít nhất 1 ảnh', 'Vui long chup it nhat 1 anh'))
    ok(await raises(dh.exec(RB134), 'không phải bản của 134') === true, 'hàm nộp đã bị sửa sau 134 ⇒ rollback TỪ CHỐI, không đè')
    await dh.exec('ROLLBACK')
    ok(await val(dh, `SELECT count(*)::int FROM public.app_migrations WHERE version = '134'`) === 1 && await val(dh, `SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_%'`) === 5, 'rollback bị từ chối ⇒ không gỡ gì (134 + 5 trigger còn nguyên)')
    // Studio lưu CRLF: thân hàm 134 trên DB có CR ⇒ rollback vẫn nhận đúng bản (md5 đã bỏ CR).
    await dh.exec(FN134[0].replace(/\n/g, '\r\n'))
    ok(/\r/.test(await val(dh, `SELECT prosrc FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`)), '(đối chứng) thân hàm nộp trên DB đang có CR')
    try { await dh.exec(RB134.replace(/\r?\n/g, '\r\n')); ok(true, 'hàm nộp 134 lưu CRLF + dán rollback dạng CRLF ⇒ rollback chạy được') } catch (e) { ok(false, 'rollback dạng CRLF', e.message); await dh.exec('ROLLBACK') }
    ok(await val(dh, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`) === MD5_044, 'sau rollback dạng CRLF: hàm nộp = 044 (md5 bỏ CR)')
  }
  const d = await freshDb()
  // Lịch / task thường + lượt sinh ghim 'standard' không cản rollback.
  await mkSchedule(d); await mkTask(d, { policy: 'standard' })
  await d.exec(`INSERT INTO public.task_generation_runs (scheduled_for, status, idempotency_key, photo_policy) VALUES (current_date, 'success', 'rb2', 'standard')`)
  try { await d.exec(RB134); ok(true, 'DB chưa phát sinh dữ liệu trực tiếp ⇒ rollback chạy được (không còn điều kiện theo mốc cửa hàng)') } catch (e) { ok(false, 'rollback', e.message); await d.exec('ROLLBACK') }
  ok(await val(d, `SELECT md5(replace(prosrc, E'\\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure`) === MD5_044, 'sau rollback: hàm nộp = nguyên văn 044')
  ok(await val(d, `SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND (column_name IN ('photo_policy', 'expires_at', 'capture_status', 'discarded_at', 'accuracy_m', 'rule_version'))`) === 0, 'sau rollback: không còn cột của 134')
  ok(await val(d, `SELECT (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND (proname LIKE 'rpc_task_photo_%' OR proname LIKE 'task_photo_%' OR proname = 'rpc_set_schedule_photo_policy'))
        + (SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_%') + (SELECT count(*) FROM pg_policies WHERE policyname = 'tuf_select_live_guard')
        + (SELECT count(*) FROM pg_class WHERE relname IN ('task_photo_purge_queue', 'idx_tuf_live_open'))`) == 0, 'sau rollback: không còn hàm / trigger / policy / bảng / index của 134')
  ok(await val(d, `SELECT count(*)::int FROM public.app_migrations WHERE version = '134'`) === 0, 'sau rollback: app_migrations không còn 134')
  const acl = await one(d, `SELECT has_function_privilege('anon', 'public.rpc_submit_task_result(uuid, jsonb, uuid)', 'EXECUTE') AS anon, has_function_privilege('authenticated', 'public.rpc_submit_task_result(uuid, jsonb, uuid)', 'EXECUTE') AS auth`)
  ok(acl.anon === false && acl.auth === true, 'sau rollback: hàm nộp anon ✗ · authenticated ✓')
  ok(await raises(d.exec(RB134), 'chưa có migration 134') === true, 'rollback lần hai ⇒ RAISE rõ')
  await d.exec('ROLLBACK')
  try { await d.exec(M134); ok(true, 'áp lại 134 sau rollback ⇒ chạy được') } catch (e) { ok(false, 'áp lại 134', e.message) }
}

console.log(`\n${fail === 0 ? 'ĐẠT' : 'KHÔNG ĐẠT'}: ${pass} đạt · ${fail} lỗi`)
process.exit(fail === 0 ? 0 : 1)
