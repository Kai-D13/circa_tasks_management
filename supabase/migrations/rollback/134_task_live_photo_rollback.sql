-- ============================================================================
-- rollback/134_task_live_photo_rollback.sql — HOÀN TÁC migration 134 (chỉ operator chạy, khi PM / operator quyết rollback DB).
-- KHÔNG nằm trong luồng migration tuần tự (thư mục rollback/). Đã kiểm trên PGlite (webapp/scripts/qa-tasks-134.mjs).
-- Tệp này SINH từ 044 (khối hàm rpc_submit_task_result chép nguyên văn, md5 thân hàm 80c7760ff496a82898a56bad222545a3 = prod trước 134) — không sửa tay khối hàm.
--
-- Thứ tự: TẮT cờ TASKS_LIVE_PHOTO_ENABLED và deploy app về bản trước batch rồi mới chạy file này.
--
-- TỪ CHỐI khi đã có dữ liệu phát sinh theo 134: task hoặc lịch 'live_geo_v1', dòng ảnh trực tiếp, lượt sinh task đã ghim
-- 'live_geo_v1', hoặc hàng đợi xoá object còn dòng (object riêng tư chưa xoá xong). r2.1: 134 không còn mốc toạ độ nhà thuốc nên
-- không có điều kiện rollback theo mốc.
-- Đếm dưới khoá ACCESS EXCLUSIVE của 6 bảng (lock_timeout 3 s) ⇒ cron / người dùng không ghi xen giữa lúc đếm và lúc DROP. Khi đó chỉ sửa tiến: tắt cờ (task đã ghim vẫn nộp / đọc được theo policy của nó),
-- PM quyết cách xử lý dữ liệu. KHÔNG xoá dữ liệu để vượt rào. Kiểm trước bằng câu R0 cuối file.
--
-- Việc làm: trả rpc_submit_task_result về nguyên văn 044; DROP 5 RPC + 5 hàm trigger + 5 trigger + policy tuf_select_live_guard của 134; DROP bảng
-- task_photo_purge_queue; DROP các cột / ràng buộc / index của 134; DELETE FROM app_migrations WHERE version = '134'.
-- Trước khi đè, kiểm md5 thân hàm nộp hiện hành = bản của 134 (f7984b7e368483150878f5d477a8f2f2, đã bỏ CR). Khác ⇒ đã có bản sửa sau 134 không ghi
-- app_migrations ⇒ RAISE, không đè (báo Dev sinh lại rollback từ bản đó).
--
-- ROLLBACK APP (không phải tệp này) khi đã có ảnh trực tiếp: cron cleanup-uploads của bản app trước batch không biết kho riêng tư —
-- nó đánh dấu deleted_at cho ảnh NHÁP 'gcs-private' mà không xoá object ⇒ object nằm lại kho riêng tư. Vì vậy: tắt cờ là đường lùi
-- chính; nếu buộc phải lùi app thì TẠM DỪNG Scheduled Task cleanup-uploads trước, hoặc sau đó chạy câu R3 cuối file và báo Dev.
--
-- ACL sau rollback của rpc_submit_task_result: authenticated ✓ · service_role ✓ · anon ✗ (KHÔNG mở lại anon như trước 134 — trạng
-- thái trước 134 là do default privileges, không phải chủ ý).
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  v_n bigint;
  v_md5 text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '134') THEN
    RAISE EXCEPTION 'rollback 134: chưa có migration 134';
  END IF;
  SELECT md5(replace(p.prosrc, E'\r', '')) INTO v_md5 FROM pg_catalog.pg_proc p
   WHERE p.oid = to_regprocedure('public.rpc_submit_task_result(uuid, jsonb, uuid)');
  IF v_md5 IS DISTINCT FROM 'f7984b7e368483150878f5d477a8f2f2' THEN
    RAISE EXCEPTION 'rollback 134: rpc_submit_task_result không phải bản của 134 (md5 %) — đã bị sửa sau 134; dừng, không đè', v_md5;
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_migrations WHERE (CASE WHEN version ~ '^[0-9]+$' THEN version::int END) > 134) THEN
    RAISE EXCEPTION 'rollback 134: đã có migration số > 134 — rollback bản đó trước';
  END IF;
  LOCK TABLE public.task_schedules, public.tasks, public.task_generation_runs, public.task_uploaded_files, public.task_templates,
             public.task_photo_purge_queue IN ACCESS EXCLUSIVE MODE;
  SELECT (SELECT count(*) FROM public.tasks WHERE photo_policy <> 'standard')
       + (SELECT count(*) FROM public.task_schedules WHERE photo_policy <> 'standard')
       + (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL OR discarded_at IS NOT NULL)
       + (SELECT count(*) FROM public.task_generation_runs WHERE photo_policy = 'live_geo_v1')
       + (SELECT count(*) FROM public.task_photo_purge_queue)
    INTO v_n;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'rollback 134: đã có % dòng dữ liệu theo 134 (task / lịch / ảnh trực tiếp / lượt sinh / hàng đợi xoá object) — dừng, chỉ sửa tiến', v_n;
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_task_photo_guard_tasks ON public.tasks;
DROP TRIGGER IF EXISTS trg_task_photo_guard_schedules ON public.task_schedules;
DROP TRIGGER IF EXISTS trg_task_photo_guard_templates ON public.task_templates;
DROP TRIGGER IF EXISTS trg_task_photo_guard_files ON public.task_uploaded_files;
DROP TRIGGER IF EXISTS trg_task_photo_queue_purge ON public.task_uploaded_files;
DROP POLICY IF EXISTS tuf_select_live_guard ON public.task_uploaded_files;

-- Nguyên văn 044 ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_submit_task_result(
  p_task_id       uuid,
  p_output_data   jsonb,
  p_performed_by  uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid              uuid := auth.uid();
  v_role             text;
  v_store_id         uuid;
  v_task             record;
  v_is_direct        boolean;
  v_is_store         boolean;
  v_has_result       boolean;
  v_late             boolean;
  v_result_id        uuid;
  v_now              timestamptz := now();
  v_performed_by     uuid;
  v_performer_role   text;
  v_performer_store  uuid;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('error', 'Chưa đăng nhập');
  END IF;

  SELECT role, store_id INTO v_role, v_store_id FROM public.users WHERE id = v_uid;
  IF v_role IS NULL THEN
    RETURN jsonb_build_object('error', 'Không tìm thấy hồ sơ người dùng');
  END IF;

  -- Row lock: concurrent submits serialize here
  SELECT * INTO v_task FROM public.tasks WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Task không tồn tại');
  END IF;

  IF v_task.assignment_mode = 'staff_all' THEN
    RETURN jsonb_build_object('error', 'Đây là task cha — vui lòng nộp kết quả trên task con của bạn.');
  END IF;

  v_is_direct := (v_task.assigned_to IS NOT DISTINCT FROM v_uid);
  v_is_store  := (v_task.assigned_to IS NULL
                  AND v_task.assignment_mode = 'store'
                  AND v_task.store_id IS NOT NULL
                  AND v_task.store_id = v_store_id
                  AND v_role IN ('staff', 'store_manager'));

  IF NOT v_is_direct AND NOT v_is_store THEN
    RETURN jsonb_build_object('error', 'Bạn không có quyền nộp kết quả cho task này');
  END IF;

  -- Xác định người thực hiện thật:
  -- store_manager submit task store-level → phải chọn staff thực hiện
  -- staff submit (mọi mode) hoặc SM submit task giao trực tiếp cho SM → performer = chính họ
  IF v_role = 'store_manager' AND v_is_store THEN
    IF p_performed_by IS NULL THEN
      RETURN jsonb_build_object('error', 'Vui lòng chọn nhân viên đã thực hiện ca này');
    END IF;

    SELECT role, store_id INTO v_performer_role, v_performer_store
      FROM public.users WHERE id = p_performed_by;

    IF v_performer_role IS NULL THEN
      RETURN jsonb_build_object('error', 'Không tìm thấy nhân viên được chọn');
    END IF;
    IF v_performer_role <> 'staff' THEN
      RETURN jsonb_build_object('error', 'Người thực hiện phải là nhân viên (staff)');
    END IF;
    IF v_performer_store <> v_store_id THEN
      RETURN jsonb_build_object('error', 'Nhân viên phải thuộc cùng cửa hàng với task');
    END IF;

    v_performed_by := p_performed_by;
  ELSE
    v_performed_by := v_uid;
  END IF;

  -- Dup check (bên trong lock): direct → per user; store-level → per task
  SELECT EXISTS (
    SELECT 1 FROM public.task_results tr
    WHERE tr.task_id = p_task_id
      AND (NOT v_is_direct OR tr.user_id = v_uid)
      AND (v_task.resubmit_requested_at IS NULL OR tr.submitted_at > v_task.resubmit_requested_at)
  ) INTO v_has_result;

  IF v_has_result THEN
    RETURN jsonb_build_object('error', 'Task này đã có kết quả nộp rồi');
  END IF;

  v_late := (v_task.status = 'overdue')
            OR (v_task.deadline IS NOT NULL AND v_task.deadline < v_now AND v_task.status <> 'done');

  INSERT INTO public.task_results (task_id, user_id, performed_by, output_data)
  VALUES (p_task_id, v_uid, v_performed_by, p_output_data)
  RETURNING id INTO v_result_id;

  UPDATE public.tasks
     SET status                = 'done',
         completed_by          = v_performed_by,
         completed_by_account  = v_uid,
         completed_at          = v_now,
         overdue_at            = CASE WHEN v_late THEN COALESCE(v_task.overdue_at, v_now) ELSE v_task.overdue_at END
   WHERE id = p_task_id;

  INSERT INTO public.task_status_events (task_id, from_status, to_status, actor_id, source)
  VALUES (p_task_id, v_task.status, 'done', v_uid,
          CASE WHEN v_role = 'store_manager' THEN 'store_manager' ELSE 'staff' END);

  INSERT INTO public.task_logs (task_id, action, user_id, metadata)
  VALUES (p_task_id, 'submitted', v_uid,
          jsonb_build_object(
            'output_types',             (SELECT COALESCE(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(p_output_data) AS k),
            'submitted_after_deadline', v_late,
            'performed_by',             v_performed_by,
            'submitted_by_account',     v_uid
          ));

  UPDATE public.task_resubmit_requests
     SET status              = 'fulfilled',
         fulfilled_result_id = v_result_id,
         fulfilled_at        = v_now
   WHERE id = (
     SELECT id FROM public.task_resubmit_requests
     WHERE task_id = p_task_id AND status = 'open'
     ORDER BY requested_at DESC
     LIMIT 1
   );

  RETURN jsonb_build_object('success', true, 'result_id', v_result_id, 'submitted_late', v_late);
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.rpc_set_schedule_photo_policy(uuid, boolean, uuid, text, boolean);
DROP FUNCTION IF EXISTS public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text);
DROP FUNCTION IF EXISTS public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer);
DROP FUNCTION IF EXISTS public.rpc_task_photo_discard(uuid, uuid);
DROP FUNCTION IF EXISTS public.rpc_task_photo_cleanup_claim(integer, integer);
DROP FUNCTION IF EXISTS public.task_photo_guard_tasks();
DROP FUNCTION IF EXISTS public.task_photo_guard_schedules();
DROP FUNCTION IF EXISTS public.task_photo_guard_templates();
DROP FUNCTION IF EXISTS public.task_photo_guard_files();
DROP FUNCTION IF EXISTS public.task_photo_queue_purge();
DROP TABLE IF EXISTS public.task_photo_purge_queue;

REVOKE ALL ON FUNCTION public.rpc_submit_task_result(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_submit_task_result(uuid, jsonb, uuid) TO authenticated, service_role;

DROP INDEX IF EXISTS public.idx_tuf_live_open;
ALTER TABLE public.task_uploaded_files DROP CONSTRAINT IF EXISTS task_uploaded_files_live_check;
ALTER TABLE public.task_uploaded_files
  DROP COLUMN IF EXISTS photo_policy, DROP COLUMN IF EXISTS rule_version, DROP COLUMN IF EXISTS capture_status,
  DROP COLUMN IF EXISTS captured_at, DROP COLUMN IF EXISTS location_at, DROP COLUMN IF EXISTS received_at,
  DROP COLUMN IF EXISTS expires_at, DROP COLUMN IF EXISTS completed_at, DROP COLUMN IF EXISTS accuracy_m,
  DROP COLUMN IF EXISTS thumb_size_bytes, DROP COLUMN IF EXISTS object_generation,
  DROP COLUMN IF EXISTS thumb_generation, DROP COLUMN IF EXISTS width, DROP COLUMN IF EXISTS height, DROP COLUMN IF EXISTS discarded_at;
ALTER TABLE public.task_generation_runs DROP CONSTRAINT IF EXISTS task_generation_runs_photo_policy_check;
ALTER TABLE public.task_generation_runs DROP COLUMN IF EXISTS photo_policy;
ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_photo_policy_check;
ALTER TABLE public.tasks DROP COLUMN IF EXISTS photo_policy;
ALTER TABLE public.task_schedules DROP CONSTRAINT IF EXISTS task_schedules_photo_policy_check;
ALTER TABLE public.task_schedules DROP COLUMN IF EXISTS photo_policy;

DELETE FROM public.app_migrations WHERE version = '134';

COMMIT;

NOTIFY pgrst, 'reload schema';

-- R0) Kiểm TRƯỚC khi quyết rollback (chỉ đọc) — mọi số phải = 0:
--     SELECT (SELECT count(*) FROM public.tasks WHERE photo_policy <> 'standard') AS task_live,
--            (SELECT count(*) FROM public.task_schedules WHERE photo_policy <> 'standard') AS lich_live,
--            (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL OR discarded_at IS NOT NULL) AS anh_live,
--            (SELECT count(*) FROM public.task_generation_runs WHERE photo_policy = 'live_geo_v1') AS luot_live,
--            (SELECT count(*) FROM public.task_photo_purge_queue) AS hang_doi_xoa_object;
-- R1) Sau rollback: SELECT md5(replace(prosrc, E'\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure;
--     -- kỳ vọng 80c7760ff496a82898a56bad222545a3
-- R2) Quyền sau rollback (kỳ vọng anon = f · authenticated = t · service_role = t):
--     SELECT r, has_function_privilege(r, 'public.rpc_submit_task_result(uuid, jsonb, uuid)', 'EXECUTE')
--       FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r;
-- R3) Chỉ khi đã LÙI APP lúc còn ảnh trực tiếp (DB vẫn có 134): dòng nháp bị bản app cũ đánh dấu xoá mà object còn trong kho riêng
--     tư — kỳ vọng 0; khác 0 thì báo Dev (đường dẫn object còn trong cột path / thumbnail_path):
--     SELECT count(*) FROM public.task_uploaded_files WHERE bucket = 'gcs-private' AND deleted_at IS NOT NULL AND discarded_at IS NULL;
