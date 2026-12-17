// Nền + trợ giúp DÙNG CHUNG cho hai harness của migration 134 (TASK-CAMERA-1 r2.1):
//   scripts/qa-tasks-134.mjs        — PGlite, một kết nối
//   scripts/qa-tasks-134-pg15.mjs   — PostgreSQL 15 thật (embedded), hai phiên đồng thời
// Không đụng DB thật. `db` là bộ chuyển { query(sql, params) → { rows }, exec(sql) } (PGlite có sẵn; pg.Client bọc ở harness PG15).
// Nền dựng tay theo cột / policy / helper đọc từ prod 16/12/2026 (chỉ các bảng 134 chạm); hàm rpc_submit_task_result nền lấy
// NGUYÊN VĂN từ 044 và phải có md5 thân hàm = prod. Default privileges cấp EXECUTE cho anon / authenticated như prod (gate ACL).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const MIG = path.resolve(HERE, '..', '..', 'supabase', 'migrations')
export const read = (f) => fs.readFileSync(path.join(MIG, f), 'utf8')
// QA_134_SQL: đường dẫn tuyệt đối tới một BẢN SAO của 134 — chỉ dùng cho kiểm đột biến (không đột biến trên tệp thật).
export const M134 = process.env.QA_134_SQL ? fs.readFileSync(process.env.QA_134_SQL, 'utf8') : read('134_task_live_photo.sql')
export const RB134 = read(path.join('rollback', '134_task_live_photo_rollback.sql'))
const FN_RE = /CREATE OR REPLACE FUNCTION public\.rpc_submit_task_result\([\s\S]*?AS \$\$([\s\S]*?)\$\$;/
export const FN044 = FN_RE.exec(read('044_store_account_actual_performer.sql').replace(/\r/g, ''))
export const MD5_044 = '80c7760ff496a82898a56bad222545a3'
export const FN134 = FN_RE.exec(M134.replace(/\r/g, ''))
export const MD5_134_PINNED = (/'([0-9a-f]{32})' \/\* md5-134 \*\//.exec(M134) ?? [])[1]
export const md5 = (s) => crypto.createHash('md5').update(s).digest('hex')

export const S = JSON.stringify
export const uuid = () => crypto.randomUUID()
export const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0]
export const val = async (db, sql, params = []) => Object.values((await one(db, sql, params)) ?? {})[0]
/** true nếu promise ném lỗi có chứa `needle` (không needle ⇒ lỗi bất kỳ); ngược lại trả thông điệp / 'KHÔNG LỖI'. */
export const raises = async (p, needle) => {
  try { await p; return 'KHÔNG LỖI' } catch (e) { return !needle || String(e.message).includes(needle) ? true : String(e.message) }
}
export const setUid = (db, id) => db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [id ?? ''])
export async function as(db, id, fn, role = 'authenticated') {
  await setUid(db, id); await db.exec(`SET ROLE ${role}`)
  try { return await fn() } finally { await db.exec('RESET ROLE'); await setUid(db, null) }
}
export const svc = (db, fn) => as(db, null, fn, 'service_role')

// ── Dữ liệu giả ───────────────────────────────────────────────────────────────
export const ST_A = uuid(), ST_B = uuid(), ST_C = uuid(), ST_OFF = uuid(), ST_FS = uuid()
export const U = {
  super: uuid(), admin: uuid(), admin2: uuid(), collab: uuid(), staffA1: uuid(), staffA2: uuid(), smA: uuid(), staffB: uuid(), smB: uuid(),
  // CAM-02: tài khoản staff / QLCH KHÔNG có cửa hàng, và quản lý vùng (role 'sm').
  staffNone: uuid(), smNone: uuid(), region: uuid(),
}

export const BASE = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

  CREATE TABLE public.app_migrations (version text PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), applied_by text DEFAULT CURRENT_USER, checksum text, notes text);
  CREATE TABLE public.stores (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, code text UNIQUE, address text, created_at timestamptz DEFAULT now(), region text, is_active boolean NOT NULL DEFAULT true, store_type text NOT NULL DEFAULT 'os');
  CREATE TABLE public.users (id uuid PRIMARY KEY, email text NOT NULL, full_name text NOT NULL DEFAULT '', role text NOT NULL DEFAULT 'staff', store_id uuid REFERENCES public.stores(id), created_at timestamptz DEFAULT now(), department_id uuid, phone_number text);
  CREATE TABLE public.task_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, config jsonb NOT NULL DEFAULT '{}', created_by uuid, created_at timestamptz DEFAULT now(), is_active boolean NOT NULL DEFAULT true, updated_at timestamptz DEFAULT now());
  CREATE TABLE public.task_schedules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), template_id uuid NOT NULL REFERENCES public.task_templates(id) ON DELETE CASCADE, frequency text NOT NULL DEFAULT 'daily', timezone text NOT NULL DEFAULT 'Asia/Ho_Chi_Minh', run_time time NOT NULL DEFAULT '06:00', weekdays int[], month_day int, start_date date NOT NULL DEFAULT '2026-12-01', end_date date, deadline_offset_hours int NOT NULL DEFAULT 24, next_run_at timestamptz NOT NULL DEFAULT now(), last_run_at timestamptz, is_active boolean NOT NULL DEFAULT true, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), assignment_mode text NOT NULL DEFAULT 'store');
  CREATE TABLE public.task_schedule_stores (schedule_id uuid NOT NULL REFERENCES public.task_schedules(id) ON DELETE CASCADE, store_id uuid NOT NULL REFERENCES public.stores(id), PRIMARY KEY (schedule_id, store_id));
  CREATE TABLE public.task_schedule_collaborators (schedule_id uuid NOT NULL, admin_id uuid NOT NULL, permission text NOT NULL, invited_by uuid);
  CREATE TABLE public.task_generation_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid, scheduled_for date NOT NULL, status text NOT NULL, created_count int, error_message text, idempotency_key text NOT NULL UNIQUE, started_at timestamptz DEFAULT now(), finished_at timestamptz);
  CREATE TABLE public.tasks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, description text, priority text NOT NULL DEFAULT 'normal', status text NOT NULL DEFAULT 'todo', visibility text NOT NULL DEFAULT 'store', store_id uuid, assigned_to uuid, created_by uuid, input_data jsonb, required_outputs jsonb DEFAULT '[]', deadline timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), start_date timestamptz, category text DEFAULT 'other', broadcast_id uuid, resubmit_requested_at timestamptz, archived_at timestamptz, source_template_id uuid, source_schedule_id uuid, scheduled_for date, assignment_mode text DEFAULT 'store', overdue_at timestamptz, parent_task_id uuid, import_batch_id uuid, completed_by uuid, completed_at timestamptz, completed_by_account uuid, department_id uuid, source_type text NOT NULL DEFAULT 'task');
  CREATE TABLE public.task_results (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE, user_id uuid NOT NULL, output_data jsonb NOT NULL DEFAULT '{}', submitted_at timestamptz DEFAULT now(), performed_by uuid NOT NULL);
  CREATE TABLE public.task_uploaded_files (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE, result_id uuid REFERENCES public.task_results(id) ON DELETE SET NULL, bucket text NOT NULL DEFAULT 'task-uploads', path text NOT NULL UNIQUE, thumbnail_path text, mime_type text NOT NULL, size_bytes bigint NOT NULL DEFAULT 0, uploaded_by uuid REFERENCES public.users(id), created_at timestamptz NOT NULL DEFAULT now(), linked_at timestamptz, deleted_at timestamptz);
  CREATE TABLE public.task_status_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL, from_status text, to_status text NOT NULL, note text, actor_id uuid, source text NOT NULL DEFAULT 'admin', created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.task_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid, action text NOT NULL, user_id uuid, metadata jsonb, created_at timestamptz DEFAULT now());
  CREATE TABLE public.task_resubmit_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL, requested_by uuid NOT NULL, reason text, requested_at timestamptz NOT NULL DEFAULT now(), fulfilled_result_id uuid, fulfilled_at timestamptz, status text NOT NULL DEFAULT 'open');

  CREATE FUNCTION public.get_user_role() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT role FROM public.users WHERE id = auth.uid() $$;
  CREATE FUNCTION public.get_user_store_id() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT store_id FROM public.users WHERE id = auth.uid() $$;
  CREATE FUNCTION public.is_super_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (SELECT 1 FROM public.users WHERE id = auth.uid() AND role = 'admin' AND email = 'super@qa.invalid') $$;
  CREATE FUNCTION public.schedule_owner_id(p_schedule_id uuid) RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT t.created_by FROM public.task_schedules s JOIN public.task_templates t ON t.id = s.template_id WHERE s.id = p_schedule_id $$;
  CREATE FUNCTION public.is_schedule_editor(p_schedule_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (SELECT 1 FROM public.task_schedule_collaborators sc WHERE sc.schedule_id = p_schedule_id AND sc.admin_id = auth.uid() AND sc.permission = 'editor') $$;

  ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
  CREATE POLICY stores_select ON public.stores FOR SELECT TO authenticated USING (true);
  CREATE POLICY stores_write_super ON public.stores FOR ALL TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());
  ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tasks_select_qa ON public.tasks FOR SELECT TO authenticated USING (true);
  CREATE POLICY tasks_insert_admin ON public.tasks FOR INSERT TO authenticated WITH CHECK ((select public.get_user_role()) = 'admin' AND created_by = (select auth.uid()));
  CREATE POLICY tasks_update_admin ON public.tasks FOR UPDATE TO authenticated
    USING ((select public.is_super_admin()) OR ((select public.get_user_role()) = 'admin' AND created_by = (select auth.uid())))
    WITH CHECK ((select public.is_super_admin()) OR ((select public.get_user_role()) = 'admin' AND created_by = (select auth.uid())));
  ALTER TABLE public.task_templates ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tt_all_qa ON public.task_templates FOR ALL TO authenticated USING (true) WITH CHECK (true);
  ALTER TABLE public.task_schedules ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ts_select_admin ON public.task_schedules FOR SELECT TO authenticated USING (true);
  CREATE POLICY ts_insert_admin ON public.task_schedules FOR INSERT TO authenticated
    WITH CHECK (public.get_user_role() = 'admin' AND EXISTS (SELECT 1 FROM public.task_templates t WHERE t.id = task_schedules.template_id AND t.created_by = auth.uid()));
  CREATE POLICY ts_update_admin ON public.task_schedules FOR UPDATE TO authenticated
    USING ((select public.is_super_admin()) OR ((select public.get_user_role()) = 'admin' AND (public.schedule_owner_id(id) = (select auth.uid()) OR public.is_schedule_editor(id))))
    WITH CHECK ((select public.is_super_admin()) OR ((select public.get_user_role()) = 'admin' AND (public.schedule_owner_id(id) = (select auth.uid()) OR public.is_schedule_editor(id))));
  ALTER TABLE public.task_schedule_stores ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tss_select_qa ON public.task_schedule_stores FOR SELECT TO authenticated USING (true);
  CREATE POLICY tss_insert_admin ON public.task_schedule_stores FOR INSERT TO authenticated
    WITH CHECK (public.get_user_role() = 'admin' AND EXISTS (SELECT 1 FROM public.task_schedules s JOIN public.task_templates t ON t.id = s.template_id WHERE s.id = task_schedule_stores.schedule_id AND t.created_by = auth.uid()));
  ALTER TABLE public.task_results ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tr_select_qa ON public.task_results FOR SELECT TO authenticated USING (true);
  ALTER TABLE public.task_uploaded_files ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tuf_insert ON public.task_uploaded_files FOR INSERT TO authenticated WITH CHECK (
    uploaded_by = (select auth.uid()) AND EXISTS (
      SELECT 1 FROM public.tasks t JOIN public.users u ON u.id = (select auth.uid())
      WHERE t.id = task_uploaded_files.task_id AND t.archived_at IS NULL
        AND (t.assigned_to = (select auth.uid())
             OR (t.assigned_to IS NULL AND t.assignment_mode = 'store' AND t.store_id IS NOT NULL AND t.store_id = u.store_id AND u.role IN ('staff', 'store_manager')))));
  CREATE POLICY tuf_select ON public.task_uploaded_files FOR SELECT TO authenticated USING (
    uploaded_by = (select auth.uid()) OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = (select auth.uid()) AND u.role = 'admin'));
  ALTER TABLE public.task_logs ENABLE ROW LEVEL SECURITY;
  CREATE POLICY tl_insert ON public.task_logs FOR INSERT TO authenticated WITH CHECK (user_id = (select auth.uid()));
  ALTER TABLE public.task_generation_runs ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.task_status_events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.task_resubmit_requests ENABLE ROW LEVEL SECURITY;

  INSERT INTO public.app_migrations (version, name) VALUES ('044', 'store_account_actual_performer'), ('133', 'care_no_need_callback'), ('133b', 'adhoc');
`
export const SEED = `
  INSERT INTO public.stores (id, name, code, store_type, is_active) VALUES
    ('${ST_A}', 'Nhà thuốc QA A', 'POS9001', 'os', true), ('${ST_B}', 'Nhà thuốc QA B', 'POS9002', 'os', true),
    ('${ST_C}', 'Nhà thuốc QA C', 'POS9003', 'os', true), ('${ST_OFF}', 'Nhà thuốc QA đã tắt', 'POS9004', 'os', false),
    ('${ST_FS}', 'Cửa hàng FS QA', 'FS9005', 'fs', true);
  INSERT INTO public.users (id, email, full_name, role, store_id) VALUES
    ('${U.super}', 'super@qa.invalid', 'Super QA', 'admin', NULL), ('${U.admin}', 'admin@qa.invalid', 'Admin QA', 'admin', NULL),
    ('${U.admin2}', 'admin2@qa.invalid', 'Admin khác', 'admin', NULL), ('${U.collab}', 'collab@qa.invalid', 'Cộng tác viên', 'admin', NULL),
    ('${U.staffA1}', 'a1@qa.invalid', 'Dược sĩ A1', 'staff', '${ST_A}'), ('${U.staffA2}', 'a2@qa.invalid', 'Dược sĩ A2', 'staff', '${ST_A}'),
    ('${U.smA}', 'qlch-a@qa.invalid', 'QLCH A', 'store_manager', '${ST_A}'), ('${U.staffB}', 'b1@qa.invalid', 'Dược sĩ B1', 'staff', '${ST_B}'),
    ('${U.smB}', 'qlch-b@qa.invalid', 'QLCH B', 'store_manager', '${ST_B}'),
    ('${U.staffNone}', 'khong-ch@qa.invalid', 'Dược sĩ chưa gán cửa hàng', 'staff', NULL), ('${U.smNone}', 'qlch-none@qa.invalid', 'QLCH chưa gán cửa hàng', 'store_manager', NULL),
    ('${U.region}', 'vung@qa.invalid', 'Quản lý vùng', 'sm', NULL);
`


/** Dựng nền (+ hàm nộp 044 nguyên văn) rồi tuỳ chọn nạp dữ liệu giả và chạy 134. */
export async function applyBase(db, { apply = true, seed = true } = {}) {
  await db.exec(BASE)
  await db.exec(FN044[0])
  await db.exec(`GRANT EXECUTE ON FUNCTION public.rpc_submit_task_result(uuid, jsonb, uuid) TO authenticated`)
  if (seed) await db.exec(SEED)
  if (apply) await db.exec(M134)
  return db
}

/** Lịch của admin QA với các cửa hàng đã cho; trả { sid, tpl }. Ghi bằng owner DB (không qua RLS). */
export async function mkSchedule(db, { outputs = ['image'], stores = [ST_A, ST_B], owner = U.admin, mode = 'store', active = true } = {}) {
  const tpl = await val(db, `INSERT INTO public.task_templates (title, config, created_by) VALUES ('Lịch QA', $1, $2) RETURNING id`,
    [S({ required_outputs: outputs, category: 'display', priority: 'normal', visibility: 'store' }), owner])
  const sid = await val(db, `INSERT INTO public.task_schedules (template_id, assignment_mode, is_active) VALUES ($1, $2, $3) RETURNING id`, [tpl, mode, active])
  for (const s of stores) await db.query(`INSERT INTO public.task_schedule_stores (schedule_id, store_id) VALUES ($1, $2)`, [sid, s])
  return { sid, tpl }
}
/** rpc_set_schedule_photo_policy bằng service_role (đúng đường server action gọi). */
export const setPolicy = (db, actor, sid, policy, { isSuper = false, activate = false, role = 'service_role' } = {}) =>
  as(db, null, () => val(db, `SELECT public.rpc_set_schedule_photo_policy($1, $2, $3, $4, $5)`, [actor, isSuper, sid, policy, activate]), role)

/** Task do cron (service_role) sinh. */
export async function mkTask(db, o = {}) {
  const t = { store: ST_A, policy: 'live_geo_v1', mode: 'store', assigned: null, parent: null, outputs: ['image'], creator: U.admin, ...o }
  return svc(db, () => val(db, `INSERT INTO public.tasks (title, store_id, assigned_to, created_by, required_outputs, assignment_mode, parent_task_id, photo_policy, deadline)
    VALUES ('Task QA', $1, $2, $3, $4, $5, $6, $7, now() + interval '1 day') RETURNING id`,
    [t.store, t.assigned, t.creator, S(t.outputs), t.mode, t.parent, t.policy]))
}
export const iso = (deltaMs = 0) => new Date(Date.now() + deltaMs).toISOString()
/** Gọi rpc_task_photo_reserve bằng service_role; mặc định là một ảnh hợp lệ (chụp 5 giây trước, mẫu vị trí 2 giây trước lúc chụp). */
export async function reserve(db, o) {
  const p = { file: uuid(), cap: iso(-5_000), loc: null, acc: 24, rule: 'live_geo_v1.r2', role: 'service_role', ...o }
  const loc = p.loc ?? new Date(Date.parse(p.cap) - 2_000).toISOString()
  const pre = `task-photos/${p.task}/${p.file}/`
  const r = await as(db, null, () => val(db, `SELECT public.rpc_task_photo_reserve($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [p.user, p.task, p.file, p.path ?? `${pre}aaaa_orig.jpg`, p.thumb ?? `${pre}aaaa_thumb.jpg`, p.cap, loc, p.acc, p.rule]), p.role)
  return { ...r, file: p.file }
}
export const complete = (db, user, file, o = {}) => svc(db, () => val(db, `SELECT public.rpc_task_photo_complete($1, $2, $3, $4, $5, $6, $7, $8)`,
  [user, file, o.size ?? 345_678, o.thumbSize ?? 23_456, o.gen ?? '1765900000000001', o.thumbGen ?? '1765900000000002', o.w ?? 1080, o.h ?? 1920]))
/** Một ảnh đã hoàn tất; trả fileId. */
export async function photo(db, user, task, o = {}) {
  const r = await reserve(db, { user, task, ...o })
  if (!r.success) throw new Error('reserve: ' + S(r))
  const c = await complete(db, user, r.file)
  if (!c.success) throw new Error('complete: ' + S(c))
  return r.file
}
export const submit = (db, user, task, output, performer = null, role = 'authenticated') =>
  as(db, user, () => val(db, `SELECT public.rpc_submit_task_result($1, $2, $3)`, [task, S(output), performer]), role)
export const img = (...ids) => ({ image: ids.map((fileId) => ({ fileId })) })
export const fileRow = (db, id) => one(db, `SELECT * FROM public.task_uploaded_files WHERE id = $1`, [id])
export const taskRow = (db, id) => one(db, `SELECT * FROM public.tasks WHERE id = $1`, [id])
/** Tham chiếu file / video đúng mẫu createUploadUrl cấp cho task + loại. */
export const refUrl = (task, kind, name = 'bao-cao.pdf') => `https://storage.googleapis.com/duocsi-circa-vn/tasks/${task}/${kind}/1765900000000_0a1b2c3d_${name}`
/** Ảnh chụp trạng thái để khẳng định "lỗi ⇒ không đổi gì". */
export const snapshot = async (db, task) => S([
  await one(db, `SELECT status, completed_at, completed_by, overdue_at FROM public.tasks WHERE id = $1`, [task]),
  await val(db, `SELECT count(*)::int FROM public.task_results WHERE task_id = $1`, [task]),
  await val(db, `SELECT count(*)::int FROM public.task_uploaded_files WHERE task_id = $1 AND (linked_at IS NOT NULL OR result_id IS NOT NULL)`, [task]),
  await val(db, `SELECT count(*)::int FROM public.task_logs WHERE task_id = $1`, [task]),
  await val(db, `SELECT count(*)::int FROM public.task_status_events WHERE task_id = $1`, [task]),
])
