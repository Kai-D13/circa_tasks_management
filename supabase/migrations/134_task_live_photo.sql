-- ============================================================================
-- 134_task_live_photo.sql — TASK-CAMERA-1: ảnh kết quả chụp trực tiếp trong ứng dụng, đóng dấu giờ + vị trí CỦA THIẾT BỊ
-- Chạy SAU 133 (bản số mới nhất trên prod 16/12/2026; adhoc 133a / 133b không ảnh hưởng).
--
-- Contract: planning/reviews/2026-12-16-tasks-camera-r2.1-pham-vi-pm.md (PM 16/12/2026, Q-242, phạm vi r2.1 đã rút gọn) +
--   planning/reviews/2026-12-16-tasks-camera-r2-audit-pm.md (CAM-01…05, phần còn hiệu lực).
--   KHÔNG có mốc toạ độ nhà thuốc, khoảng cách, bán kính hay nhãn gần / xa — operator đã bỏ 16/12/2026.
--
-- Nội dung:
--   1. task_schedules.photo_policy ('standard' | 'live_geo_v1', mặc định 'standard').
--   2. tasks.photo_policy — yêu cầu GHIM theo từng task lúc sinh (đổi cấu hình lịch về sau không đổi task đã sinh).
--   3. task_generation_runs.photo_policy — ghim MỘT giá trị cho mỗi lịch × ngày chạy (cron chạy lại vẫn dùng giá trị đã ghim).
--   4. task_uploaded_files: metadata ảnh trực tiếp do SERVER xác nhận (giờ chụp, giờ lấy mẫu vị trí, giờ nhận, hạn ảnh nháp,
--      sai số, phiên bản quy tắc, phiên bản object) + discarded_at. KHÔNG lưu toạ độ thiết bị dạng số — toạ độ chỉ nằm trên dấu
--      của JPEG.
--   5. Policy RESTRICTIVE tuf_select_live_guard (CAM-02): phiên người dùng chỉ đọc trực tiếp được dòng ảnh trực tiếp là ảnh NHÁP
--      còn hạn do chính mình chụp. Ảnh đã nộp: metadata đi qua task_results.output_data (đã lọc bằng RLS của kết quả), nội dung
--      ảnh đi qua route của app có kiểm quyền đọc kết quả. Dòng thường (photo_policy IS NULL) không đổi quyền đọc.
--   6. Trigger khoá sửa trực tiếp (kể cả qua REST):
--        tasks            — phiên người dùng không tự đặt / đổi photo_policy; task 'live_geo_v1' không đổi được store_id (dấu trên
--                           ảnh ghi nhà thuốc được giao) và không bỏ được output Ảnh.
--        task_schedules   — lịch mới luôn 'standard'; đổi photo_policy chỉ qua RPC; lịch 'live_geo_v1' phải có output Ảnh và ít
--                           nhất một cửa hàng OS đang hoạt động — kiểm cả khi đổi template_id (CAM-01).
--        task_templates   — không bỏ output Ảnh khỏi mẫu khi còn lịch 'live_geo_v1' dùng mẫu đó, kể cả mẫu dùng chung (CAM-01).
--        task_uploaded_files — phiên người dùng không tự khai / sửa dòng ảnh trực tiếp.
--   7. RPC:
--        rpc_set_schedule_photo_policy(uuid, boolean, uuid, text, boolean) — chủ lịch hoặc super; ghi task_logs ai / trước /
--            sau. CHỈ service_role: server action kiểm phiên + cờ + cấu hình kho riêng tư rồi truyền p_actor ⇒ gọi thẳng REST
--            không bật được khi cờ tắt (CAM-01). p_activate: lịch mới tạo ở trạng thái tạm dừng được bật CÙNG câu lệnh với
--            photo_policy ⇒ không có lúc nào lịch chạy mà thiếu yêu cầu.                                    service_role ✓
--        rpc_task_photo_reserve(...)                    — cấp ID + cặp object key + hạn nháp 24 giờ cho một ảnh đã chụp; trần 50
--            ảnh nháp còn hạn + 200 lượt / 24 giờ.                                                             service_role ✓
--        rpc_task_photo_complete(...)                   — xác nhận hai object đã lên kho (từ chối ảnh quá hạn).  service_role ✓
--        rpc_task_photo_discard(uuid, uuid)             — người nộp bỏ ảnh nháp.                                  service_role ✓
--        rpc_task_photo_cleanup_claim(int, int)         — cron đánh dấu ảnh nháp hết hạn + trả ảnh được phép xoá. service_role ✓
--        rpc_submit_task_result(uuid, jsonb, uuid)      — CREATE OR REPLACE từ nguyên văn 044, hai thay đổi:
--            (a) quyền nộp task cửa hàng và người thực hiện chỉ nhận khi biểu thức ĐÚNG tường minh: tài khoản / nhân viên được
--                chọn có store_id NULL không còn lọt qua phép so sánh NULL (CAM-02 — lỗi có sẵn từ 044, áp cho MỌI task);
--            (b) nhánh 'live_geo_v1': dưới khoá task kiểm output đúng danh sách của task (không thừa khoá, ghi chú không trắng,
--                file / video đúng tham chiếu do app cấp cho task + loại đó, không phải ảnh — CAM-05); 1–50 ảnh riêng biệt đã
--                hoàn tất, đúng task, đúng người nộp, còn hạn nháp, chụp VÀ cấp chỗ sau yêu cầu làm lại gần nhất (CAM-03), chưa
--                liên kết / bỏ / xoá; tự dựng output_data.image từ dòng đã xác minh; tạo kết quả + liên kết đủ ảnh trong MỘT
--                giao dịch.                                                              authenticated ✓ · service_role ✓ · anon ✗
--   8. task_photo_purge_queue + trigger AFTER DELETE trên task_uploaded_files: dòng ảnh ở kho riêng tư bị xoá (xoá task ⇒
--      ON DELETE CASCADE) thì object key được ghi vào hàng đợi để cron cleanup-uploads xoá object. Bảng bật RLS, KHÔNG policy.
--
-- Thay đổi ACL có chủ ý (AGENTS §4.2): rpc_submit_task_result trên prod đang EXECUTE được bởi anon (đọc 16/12/2026; hàm trả
--   "Chưa đăng nhập" khi không có uid). 134 REVOKE anon — app chỉ gọi hàm này bằng phiên đã đăng nhập.
--
-- KHÔNG BACKFILL: mọi task / lịch / dòng ảnh hiện có giữ 'standard' / NULL. Không sửa dữ liệu. Không đụng bảng stores.
--
-- Giới hạn đã biết (review DB 17/12/2026, không mở lỗ hổng):
--   * task_photo_guard_schedules chạy bằng quyền người gọi và đọc mẫu FOR SHARE dưới RLS của họ. Người có quyền sửa lịch nhưng
--     KHÔNG phải người tạo mẫu mà đổi template_id của lịch đang yêu cầu chụp qua REST sẽ bị chặn (báo thiếu kết quả Ảnh) dù mẫu
--     mới có Ảnh. App không có đường đổi template_id; bật / tắt yêu cầu đi qua RPC của service_role nên không vướng.
--   * rpc_set_schedule_photo_policy khoá lịch rồi mới khoá mẫu; xoá mẫu (CASCADE xuống lịch) khoá theo thứ tự ngược ⇒ hai thao tác
--     trùng thời điểm trên cùng một lịch có thể khiến MỘT bên nhận lỗi deadlock (40P01) và phải thử lại. Không hỏng dữ liệu.
--   * Rollback APP về bản trước batch khi đã có ảnh trực tiếp: xem ghi chú đầu tệp rollback (cron cleanup-uploads của bản cũ).
--
-- Phối hợp với app: chạy 134 TRƯỚC khi bật cờ TASKS_LIVE_PHOTO_ENABLED. App cũ trên DB mới: không đổi hành vi ngoài (a) ở mục 7.
--   App mới trên DB cũ: cờ OFF ⇒ không đọc cột mới ở đường nộp.
--
-- Khoá: ALTER TABLE lấy ACCESS EXCLUSIVE trên task_schedules / tasks / task_generation_runs / task_uploaded_files và GIỮ tới
--   COMMIT; CREATE TRIGGER trên task_templates lấy SHARE ROW EXCLUSIVE. ADD COLUMN có DEFAULT hằng không viết lại bảng; mỗi CHECK
--   quét bảng một lượt, index mới quét task_uploaded_files một lượt. Đo prod 16/12/2026 (chỉ đọc): tasks ≈ 9,8 nghìn dòng / 17 MB,
--   task_uploaded_files ≈ 30,8 nghìn dòng / 23 MB ⇒ ước lượng cả giao dịch dưới 1 giây. lock_timeout 3 s — quá thì chạy lại.
--   Chạy T0 (cuối file) trước; nếu bảng lớn hơn nhiều lần số trên thì tách CHECK thành NOT VALID + VALIDATE.
--
-- Idempotent: chạy lại an toàn (ADD COLUMN / CREATE TABLE / INDEX IF NOT EXISTS, DROP CONSTRAINT / TRIGGER / POLICY IF EXISTS rồi
--   tạo lại, CREATE OR REPLACE, REVOKE / GRANT lặp lại được, ON CONFLICT DO NOTHING).
-- Preflight: role chạy là superuser hoặc BYPASSRLS; app_migrations có 133, không có bản số > 134; task_uploaded_files đang bật
--   RLS; rpc_submit_task_result đang ĐÚNG nguyên văn 044 hoặc ĐÚNG bản của tệp này (hai md5 thân hàm sau khi bỏ CR — Studio lưu
--   CRLF; md5 của bản 134 do pin-134-md5.cjs ghi, harness kiểm khớp) ⇒ không đè im lặng lên một bản hotfix; có đủ helper
--   get_user_role / is_super_admin / schedule_owner_id.
--
-- ROLLBACK: supabase/migrations/rollback/134_task_live_photo_rollback.sql — TỪ CHỐI khi đã có task / lịch / lượt sinh
--   'live_geo_v1', dòng ảnh trực tiếp, hoặc hàng đợi xoá object còn dòng (dữ liệu đã phát sinh ⇒ chỉ sửa tiến; tắt cờ app thay vì
--   rollback).
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '3s';

-- ── Preflight ────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_md5 text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
    RAISE EXCEPTION '134: role % không phải superuser / BYPASSRLS — hàm SECURITY DEFINER tạo ra sẽ không đọc được bảng dưới RLS', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '133') THEN
    RAISE EXCEPTION '134: thiếu migration 133 — chạy đúng thứ tự';
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_migrations WHERE (CASE WHEN version ~ '^[0-9]+$' THEN version::int END) > 134) THEN
    RAISE EXCEPTION '134: DB đã có migration số > 134 — dừng';
  END IF;
  IF to_regprocedure('public.get_user_role()') IS NULL OR to_regprocedure('public.is_super_admin()') IS NULL
     OR to_regprocedure('public.schedule_owner_id(uuid)') IS NULL THEN
    RAISE EXCEPTION '134: thiếu helper get_user_role / is_super_admin / schedule_owner_id';
  END IF;
  -- Policy RESTRICTIVE của mục 5 chỉ có nghĩa khi bảng đang bật RLS.
  IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.task_uploaded_files'::regclass) THEN
    RAISE EXCEPTION '134: task_uploaded_files chưa bật RLS — dừng';
  END IF;
  IF to_regprocedure('public.rpc_submit_task_result(uuid, jsonb, uuid)') IS NULL THEN
    RAISE EXCEPTION '134: thiếu rpc_submit_task_result(uuid, jsonb, uuid) của 044';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'rpc_submit_task_result') <> 1 THEN
    RAISE EXCEPTION '134: rpc_submit_task_result có nhiều hơn một chữ ký — dừng';
  END IF;
  -- 'gcs-private' là dấu của ảnh trực tiếp. Lần chạy ĐẦU mà đã có dòng mang dấu này ⇒ dữ liệu lạ, ràng buộc mới sẽ lỗi khó hiểu.
  IF NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '134')
     AND EXISTS (SELECT 1 FROM public.task_uploaded_files WHERE bucket = 'gcs-private') THEN
    RAISE EXCEPTION '134: task_uploaded_files đã có dòng bucket = gcs-private trước khi chạy 134 — dừng, báo Dev';
  END IF;
  SELECT md5(replace(p.prosrc, E'\r', '')) INTO v_md5 FROM pg_catalog.pg_proc p
   WHERE p.oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure;
  -- 80c7760f… = nguyên văn 044 (khớp prod, đọc 16/12/2026). Giá trị thứ hai = thân hàm nộp của CHÍNH tệp này (chạy lại);
  -- do pin-134-md5.cjs ghi sau mỗi lần sửa thân hàm — KHÔNG sửa tay. Thân hàm khác cả hai (hotfix lạ) ⇒ dừng, không đè.
  IF v_md5 <> '80c7760ff496a82898a56bad222545a3'
     AND v_md5 <> 'f7984b7e368483150878f5d477a8f2f2' /* md5-134 */ THEN
    RAISE EXCEPTION '134: rpc_submit_task_result không còn là nguyên văn 044 hay bản 134 của tệp này (md5 %) — đối chiếu rồi sửa migration', v_md5;
  END IF;
  -- Hàm cùng tên với chữ ký khác ⇒ dừng (không tạo overload mơ hồ cho PostgREST).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('rpc_set_schedule_photo_policy', 'rpc_task_photo_reserve', 'rpc_task_photo_complete',
                                'rpc_task_photo_discard', 'rpc_task_photo_cleanup_claim')
              AND p.oid NOT IN (
                COALESCE(to_regprocedure('public.rpc_set_schedule_photo_policy(uuid, boolean, uuid, text, boolean)')::oid, 0),
                COALESCE(to_regprocedure('public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text)')::oid, 0),
                COALESCE(to_regprocedure('public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)')::oid, 0),
                COALESCE(to_regprocedure('public.rpc_task_photo_discard(uuid, uuid)')::oid, 0),
                COALESCE(to_regprocedure('public.rpc_task_photo_cleanup_claim(integer, integer)')::oid, 0))) THEN
    RAISE EXCEPTION '134: đã có hàm rpc_*photo* với chữ ký khác — dừng';
  END IF;
END $$;

-- ── 1. Lịch ──────────────────────────────────────────────────────────────────
ALTER TABLE public.task_schedules ADD COLUMN IF NOT EXISTS photo_policy text NOT NULL DEFAULT 'standard';
ALTER TABLE public.task_schedules DROP CONSTRAINT IF EXISTS task_schedules_photo_policy_check;
ALTER TABLE public.task_schedules ADD CONSTRAINT task_schedules_photo_policy_check CHECK (photo_policy IN ('standard', 'live_geo_v1'));

-- ── 2. Task ──────────────────────────────────────────────────────────────────
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS photo_policy text NOT NULL DEFAULT 'standard';
ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_photo_policy_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_photo_policy_check CHECK (photo_policy IN ('standard', 'live_geo_v1'));

-- ── 3. Lượt sinh task ────────────────────────────────────────────────────────
ALTER TABLE public.task_generation_runs ADD COLUMN IF NOT EXISTS photo_policy text;
ALTER TABLE public.task_generation_runs DROP CONSTRAINT IF EXISTS task_generation_runs_photo_policy_check;
ALTER TABLE public.task_generation_runs ADD CONSTRAINT task_generation_runs_photo_policy_check CHECK (
  photo_policy IS NULL OR photo_policy IN ('standard', 'live_geo_v1'));

-- ── 4. Metadata ảnh trực tiếp ────────────────────────────────────────────────
ALTER TABLE public.task_uploaded_files
  ADD COLUMN IF NOT EXISTS photo_policy     text,
  ADD COLUMN IF NOT EXISTS rule_version     text,
  ADD COLUMN IF NOT EXISTS capture_status   text,
  ADD COLUMN IF NOT EXISTS captured_at      timestamptz,
  ADD COLUMN IF NOT EXISTS location_at      timestamptz,
  ADD COLUMN IF NOT EXISTS received_at      timestamptz,
  ADD COLUMN IF NOT EXISTS expires_at       timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at     timestamptz,
  ADD COLUMN IF NOT EXISTS accuracy_m       double precision,
  ADD COLUMN IF NOT EXISTS thumb_size_bytes bigint,
  ADD COLUMN IF NOT EXISTS object_generation text,
  ADD COLUMN IF NOT EXISTS thumb_generation  text,
  ADD COLUMN IF NOT EXISTS width            integer,
  ADD COLUMN IF NOT EXISTS height           integer,
  ADD COLUMN IF NOT EXISTS discarded_at     timestamptz;
COMMENT ON COLUMN public.task_uploaded_files.expires_at IS 'TASK-CAMERA-1: hạn của ảnh NHÁP (chưa gắn kết quả), tính từ giờ DB cấp chỗ; quá hạn thì không tải lên / xác nhận / xem / nộp được dù cron chưa dọn. Ảnh đã gắn kết quả không chịu hạn này';
ALTER TABLE public.task_uploaded_files DROP CONSTRAINT IF EXISTS task_uploaded_files_live_check;
ALTER TABLE public.task_uploaded_files ADD CONSTRAINT task_uploaded_files_live_check CHECK (
  CASE WHEN photo_policy IS NULL THEN
    -- Dòng thường (thư viện / file / video): không mang metadata trực tiếp, không nằm ở kho riêng tư.
    bucket IS DISTINCT FROM 'gcs-private' AND rule_version IS NULL AND capture_status IS NULL AND captured_at IS NULL AND location_at IS NULL
    AND received_at IS NULL AND expires_at IS NULL AND completed_at IS NULL AND accuracy_m IS NULL
    AND object_generation IS NULL AND thumb_generation IS NULL AND discarded_at IS NULL
  ELSE
    -- COALESCE(…, false): CHECK coi NULL là ĐẠT — cột nào trong nhánh này NULL (trạng thái, sai số, hạn, cỡ thumbnail…) thì cả
    -- biểu thức phải KHÔNG đạt.
    COALESCE(
      photo_policy = 'live_geo_v1' AND bucket = 'gcs-private' AND rule_version IS NOT NULL
      AND capture_status IN ('reserved', 'completed') AND uploaded_by IS NOT NULL AND thumbnail_path IS NOT NULL
      AND captured_at IS NOT NULL AND location_at IS NOT NULL AND received_at IS NOT NULL AND expires_at > received_at
      AND location_at <= captured_at AND captured_at - location_at <= interval '30 seconds'
      AND accuracy_m > 0 AND accuracy_m < 'Infinity'::double precision
      AND ((capture_status = 'completed') = (completed_at IS NOT NULL))
      AND (capture_status = 'reserved' OR (object_generation IS NOT NULL AND thumb_generation IS NOT NULL AND size_bytes > 0 AND thumb_size_bytes > 0)),
      false)
  END);
CREATE INDEX IF NOT EXISTS idx_tuf_live_open ON public.task_uploaded_files (task_id, uploaded_by)
  WHERE photo_policy IS NOT NULL AND linked_at IS NULL AND deleted_at IS NULL;

-- ── 5. Quyền đọc trực tiếp dòng ảnh (CAM-02) ─────────────────────────────────
-- tuf_select (045) cho MỌI admin + SM theo cửa hàng đọc metadata, rộng hơn quyền đọc kết quả task. Policy RESTRICTIVE được AND
-- với các policy sẵn có ⇒ không sửa policy cũ, rollback chỉ cần DROP. Chỉ dùng cột của chính bảng + auth.uid() (AGENTS §4.1:
-- không tham chiếu bảng RLS khác). Dòng thường qua nguyên; dòng ảnh trực tiếp chỉ còn ảnh NHÁP còn hạn của chính người chụp.
-- Không ghi TO ⇒ áp cho mọi role chịu RLS. Server (service_role, BYPASSRLS) không bị ảnh hưởng.
DROP POLICY IF EXISTS tuf_select_live_guard ON public.task_uploaded_files;
CREATE POLICY tuf_select_live_guard ON public.task_uploaded_files AS RESTRICTIVE FOR SELECT
  USING (photo_policy IS NULL
         OR (uploaded_by = (select auth.uid()) AND linked_at IS NULL AND discarded_at IS NULL AND deleted_at IS NULL
             AND expires_at > now()));

-- ── 6. Trigger khoá sửa trực tiếp ────────────────────────────────────────────
-- current_user = 'anon' / 'authenticated' ⇔ câu lệnh đi thẳng từ REST bằng phiên người dùng. Trong hàm SECURITY DEFINER
-- current_user là owner của hàm; cron / server dùng service_role ⇒ hai đường đó được ghi.
CREATE OR REPLACE FUNCTION public.task_photo_guard_tasks() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.photo_policy <> 'standard' THEN
        RAISE EXCEPTION 'Yêu cầu ảnh của task do hệ thống ghim khi sinh task — không đặt trực tiếp' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.photo_policy IS DISTINCT FROM OLD.photo_policy THEN
      RAISE EXCEPTION 'Yêu cầu ảnh của task do hệ thống ghim khi sinh task — không sửa trực tiếp' USING ERRCODE = '42501';
    ELSIF OLD.photo_policy = 'live_geo_v1' THEN
      -- Dấu trên ảnh ghi "Task giao tại <nhà thuốc>" theo task lúc chụp: đổi cửa hàng sau khi đã có ảnh nháp sẽ để lại ảnh mang
      -- tên nhà thuốc khác. Thông điệp hiện thẳng cho admin ở form sửa task.
      IF NEW.store_id IS DISTINCT FROM OLD.store_id THEN
        RAISE EXCEPTION 'Task yêu cầu ảnh chụp trực tiếp ghi tên nhà thuốc được giao lên ảnh — không đổi cửa hàng được; hãy tạo task mới cho cửa hàng khác'
          USING ERRCODE = '23514';
      END IF;
      -- Bỏ output Ảnh: form nộp hết ô chụp nhưng RPC nộp vẫn đòi ảnh ⇒ task kẹt tới quá hạn.
      IF to_jsonb(NEW.required_outputs) IS DISTINCT FROM to_jsonb(OLD.required_outputs)
         AND NOT COALESCE(to_jsonb(NEW.required_outputs) ? 'image', false) THEN
        RAISE EXCEPTION 'Task yêu cầu ảnh chụp trực tiếp — không bỏ được kết quả Ảnh' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Lịch 'live_geo_v1' phải có output Ảnh + ít nhất một cửa hàng OS đang hoạt động. Kiểm khi ĐỔI photo_policy và khi ĐỔI template_id
-- của lịch đang yêu cầu (CAM-01: chuyển sang mẫu thiếu Ảnh). Áp cho MỌI đường ghi (kể cả service_role / SQL editor): fail-closed.
-- FOR SHARE trên dòng mẫu: xếp hàng với câu UPDATE mẫu (task_photo_guard_templates) ⇒ không có khe "bật yêu cầu đọc mẫu còn Ảnh /
-- sửa mẫu đọc lịch còn standard" cùng lúc.
CREATE OR REPLACE FUNCTION public.task_photo_guard_schedules() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_outputs jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Lịch mới luôn 'standard': cửa hàng đích chưa được gắn lúc INSERT. Bật sau bằng RPC.
    IF NEW.photo_policy <> 'standard' THEN
      RAISE EXCEPTION 'Lịch mới phải tạo với photo_policy = standard rồi bật bằng rpc_set_schedule_photo_policy' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.photo_policy IS DISTINCT FROM OLD.photo_policy AND current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'Đổi yêu cầu ảnh của lịch phải qua rpc_set_schedule_photo_policy' USING ERRCODE = '42501';
  END IF;
  IF NEW.photo_policy = 'live_geo_v1'
     AND (NEW.photo_policy IS DISTINCT FROM OLD.photo_policy OR NEW.template_id IS DISTINCT FROM OLD.template_id) THEN
    SELECT tt.config -> 'required_outputs' INTO v_outputs FROM public.task_templates tt WHERE tt.id = NEW.template_id FOR SHARE;
    IF v_outputs IS NULL OR jsonb_typeof(v_outputs) <> 'array' OR NOT (v_outputs ? 'image') THEN
      RAISE EXCEPTION 'PHOTO_POLICY_NO_IMAGE_OUTPUT: lịch yêu cầu chụp ảnh trực tiếp phải dùng mẫu có kết quả Ảnh — hãy tắt yêu cầu trên lịch trước'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.task_schedule_stores x JOIN public.stores s ON s.id = x.store_id
                    WHERE x.schedule_id = NEW.id AND s.is_active AND s.store_type = 'os') THEN
      RAISE EXCEPTION 'PHOTO_POLICY_NO_STORE: lịch chưa có cửa hàng OS đang hoạt động' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- SECURITY DEFINER: hàm phải thấy mọi lịch dùng mẫu dù RLS của người sửa mẫu không cho thấy (nếu không EXISTS trả false ⇒ guard
-- cho qua). Hàm không dùng current_user và không nhận tham số từ người dùng. Chỉ chặn khi mẫu ĐANG có Ảnh mà bản mới thì không.
CREATE OR REPLACE FUNCTION public.task_photo_guard_templates() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF COALESCE(jsonb_typeof(OLD.config -> 'required_outputs') = 'array' AND (OLD.config -> 'required_outputs') ? 'image', false)
     AND NOT COALESCE(jsonb_typeof(NEW.config -> 'required_outputs') = 'array' AND (NEW.config -> 'required_outputs') ? 'image', false)
     AND EXISTS (SELECT 1 FROM public.task_schedules sc WHERE sc.template_id = OLD.id AND sc.photo_policy = 'live_geo_v1') THEN
    RAISE EXCEPTION 'Lịch dùng mẫu này đang yêu cầu chụp ảnh trực tiếp — hãy tắt yêu cầu trên lịch trước khi bỏ kết quả Ảnh'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.task_photo_guard_files() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.photo_policy IS NOT NULL OR NEW.bucket = 'gcs-private' OR NEW.capture_status IS NOT NULL OR NEW.rule_version IS NOT NULL
         OR NEW.captured_at IS NOT NULL OR NEW.location_at IS NOT NULL OR NEW.received_at IS NOT NULL OR NEW.expires_at IS NOT NULL
         OR NEW.completed_at IS NOT NULL OR NEW.accuracy_m IS NOT NULL
         OR NEW.object_generation IS NOT NULL OR NEW.thumb_generation IS NOT NULL OR NEW.discarded_at IS NOT NULL THEN
        RAISE EXCEPTION 'Ảnh chụp trực tiếp chỉ được ghi nhận qua máy chủ' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.photo_policy IS NOT NULL THEN
      -- Dòng ảnh trực tiếp: mọi cột (kể cả result_id / linked_at / deleted_at / cỡ / kích thước) chỉ server ghi.
      RAISE EXCEPTION 'Ảnh chụp trực tiếp chỉ được ghi nhận qua máy chủ' USING ERRCODE = '42501';
    ELSIF (NEW.photo_policy, NEW.bucket, NEW.capture_status, NEW.rule_version, NEW.captured_at, NEW.location_at, NEW.received_at,
           NEW.expires_at, NEW.completed_at, NEW.accuracy_m, NEW.object_generation, NEW.thumb_generation,
           NEW.discarded_at, NEW.path, NEW.thumbnail_path, NEW.task_id, NEW.uploaded_by)
          IS DISTINCT FROM
          (OLD.photo_policy, OLD.bucket, OLD.capture_status, OLD.rule_version, OLD.captured_at, OLD.location_at, OLD.received_at,
           OLD.expires_at, OLD.completed_at, OLD.accuracy_m, OLD.object_generation, OLD.thumb_generation,
           OLD.discarded_at, OLD.path, OLD.thumbnail_path, OLD.task_id, OLD.uploaded_by) THEN
      RAISE EXCEPTION 'Ảnh chụp trực tiếp chỉ được ghi nhận qua máy chủ' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_task_photo_guard_tasks ON public.tasks;
CREATE TRIGGER trg_task_photo_guard_tasks BEFORE INSERT OR UPDATE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.task_photo_guard_tasks();
DROP TRIGGER IF EXISTS trg_task_photo_guard_schedules ON public.task_schedules;
CREATE TRIGGER trg_task_photo_guard_schedules BEFORE INSERT OR UPDATE ON public.task_schedules
  FOR EACH ROW EXECUTE FUNCTION public.task_photo_guard_schedules();
DROP TRIGGER IF EXISTS trg_task_photo_guard_templates ON public.task_templates;
CREATE TRIGGER trg_task_photo_guard_templates BEFORE UPDATE ON public.task_templates
  FOR EACH ROW EXECUTE FUNCTION public.task_photo_guard_templates();
DROP TRIGGER IF EXISTS trg_task_photo_guard_files ON public.task_uploaded_files;
CREATE TRIGGER trg_task_photo_guard_files BEFORE INSERT OR UPDATE ON public.task_uploaded_files
  FOR EACH ROW EXECUTE FUNCTION public.task_photo_guard_files();

-- ── 6b. Hàng đợi xoá object ở kho riêng tư ───────────────────────────────────
-- task_uploaded_files.task_id ON DELETE CASCADE: xoá task ⇒ dòng ảnh mất, object (JPEG có in toạ độ thiết bị) nằm lại và không còn gì trỏ
-- tới. Trigger ghi object key vào hàng đợi; cron cleanup-uploads xoá object rồi xoá dòng hàng đợi. Cron cũng tự thêm dòng
-- (final = true, not_before = +8 ngày) cho ảnh chưa nộp đã dọn: phiên upload nối tiếp của GCS sống ~7 ngày nên một lượt tải muộn
-- có thể tạo lại object sau khi đã xoá — lượt quét cuối xoá nốt.
CREATE TABLE IF NOT EXISTS public.task_photo_purge_queue (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  path           text NOT NULL,
  thumbnail_path text,
  not_before     timestamptz NOT NULL DEFAULT now(),
  final          boolean NOT NULL DEFAULT false,
  queued_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_photo_purge_queue_path_check CHECK (left(path, 12) = 'task-photos/' AND path !~ '\.\.'
    AND (thumbnail_path IS NULL OR (left(thumbnail_path, 12) = 'task-photos/' AND thumbnail_path !~ '\.\.')))
);
CREATE INDEX IF NOT EXISTS idx_task_photo_purge_due ON public.task_photo_purge_queue (not_before);
ALTER TABLE public.task_photo_purge_queue ENABLE ROW LEVEL SECURITY;   -- KHÔNG policy: anon / authenticated không đọc / ghi được
COMMENT ON TABLE public.task_photo_purge_queue IS 'TASK-CAMERA-1: object key ở kho ảnh riêng tư đang chờ cron cleanup-uploads xoá (chỉ service_role)';

CREATE OR REPLACE FUNCTION public.task_photo_queue_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.task_photo_purge_queue (path, thumbnail_path) VALUES (OLD.path, OLD.thumbnail_path);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_task_photo_queue_purge ON public.task_uploaded_files;
CREATE TRIGGER trg_task_photo_queue_purge AFTER DELETE ON public.task_uploaded_files
  FOR EACH ROW WHEN (OLD.bucket = 'gcs-private' AND OLD.path IS NOT NULL)
  EXECUTE FUNCTION public.task_photo_queue_purge();

-- ── 7a. Đổi yêu cầu ảnh của lịch (server action gọi bằng service_role) ───────
-- p_actor = người dùng đã được server action xác thực phiên; p_actor_is_super = kết quả allowlist super của app (lib/authz.ts —
-- một trong hai nơi giữ allowlist, test ép khớp với is_super_admin()). Hàm KHÔNG cấp cho authenticated: bật yêu cầu còn phụ thuộc
-- cờ TASKS_LIVE_PHOTO_ENABLED và cấu hình kho riêng tư mà DB không biết ⇒ không để đường gọi thẳng REST vòng qua.
CREATE OR REPLACE FUNCTION public.rpc_set_schedule_photo_policy(
  p_actor          uuid,
  p_actor_is_super boolean,
  p_schedule_id    uuid,
  p_policy         text,
  p_activate       boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role     text;
  v_owner    uuid;
  v_sched    record;
  v_outputs  jsonb;
  v_activate boolean := COALESCE(p_activate, false);
BEGIN
  IF p_actor IS NULL OR p_schedule_id IS NULL THEN RETURN jsonb_build_object('error', 'Chưa đăng nhập'); END IF;
  IF p_policy IS NULL OR p_policy NOT IN ('standard', 'live_geo_v1') THEN
    RETURN jsonb_build_object('error', 'Giá trị yêu cầu ảnh không hợp lệ');
  END IF;
  IF v_activate AND p_policy <> 'live_geo_v1' THEN
    RETURN jsonb_build_object('error', 'Giá trị yêu cầu ảnh không hợp lệ');
  END IF;

  -- Kiểm vai TRƯỚC khi khoá dòng: tài khoản không phải admin không giữ được khoá lịch.
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = p_actor;
  IF v_role IS DISTINCT FROM 'admin' THEN
    RETURN jsonb_build_object('error', 'Chỉ chủ lịch hoặc super admin được đổi yêu cầu ảnh');
  END IF;

  SELECT * INTO v_sched FROM public.task_schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Lịch không tồn tại'); END IF;

  -- Chủ lịch hoặc super. Cộng tác viên (kể cả quyền sửa) KHÔNG đổi được yêu cầu này. Chủ lịch không xác định (mẫu không có
  -- created_by) KHÔNG được coi là khớp — chỉ nhận khi so sánh ĐÚNG tường minh (CAM-02).
  IF NOT COALESCE(p_actor_is_super, false) THEN
    v_owner := public.schedule_owner_id(p_schedule_id);
    IF v_owner IS NULL OR v_owner <> p_actor THEN
      RETURN jsonb_build_object('error', 'Chỉ chủ lịch hoặc super admin được đổi yêu cầu ảnh');
    END IF;
  END IF;

  IF v_sched.photo_policy = p_policy AND NOT (v_activate AND NOT v_sched.is_active) THEN
    RETURN jsonb_build_object('success', true, 'unchanged', true, 'photo_policy', p_policy);
  END IF;

  IF p_policy = 'live_geo_v1' THEN
    -- FOR SHARE: câu UPDATE mẫu đang chạy song song phải chờ (hoặc hàm này chờ nó rồi đọc bản mới) — xem task_photo_guard_templates.
    SELECT tt.config -> 'required_outputs' INTO v_outputs FROM public.task_templates tt WHERE tt.id = v_sched.template_id FOR SHARE;
    IF v_outputs IS NULL OR jsonb_typeof(v_outputs) <> 'array' OR NOT (v_outputs ? 'image') THEN
      RETURN jsonb_build_object('error', 'Yêu cầu chụp trực tiếp chỉ áp dụng cho lịch có kết quả Ảnh', 'code', 'NO_IMAGE_OUTPUT');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.task_schedule_stores x JOIN public.stores s ON s.id = x.store_id
                    WHERE x.schedule_id = p_schedule_id AND s.is_active AND s.store_type = 'os') THEN
      RETURN jsonb_build_object('error', 'Lịch chưa có cửa hàng đang hoạt động', 'code', 'NO_STORE');
    END IF;
  END IF;

  UPDATE public.task_schedules
     SET photo_policy = p_policy,
         is_active    = CASE WHEN v_activate THEN true ELSE is_active END,
         updated_at   = now()
   WHERE id = p_schedule_id;

  IF v_sched.photo_policy <> p_policy THEN
    INSERT INTO public.task_logs (task_id, action, user_id, metadata)
    VALUES (NULL, 'schedule_photo_policy_changed', p_actor,
            jsonb_build_object('schedule_id', p_schedule_id, 'from', v_sched.photo_policy, 'to', p_policy));
  END IF;

  RETURN jsonb_build_object('success', true, 'photo_policy', p_policy, 'previous', v_sched.photo_policy,
                            'activated', v_activate AND NOT v_sched.is_active);
END;
$$;

-- ── 7b. Cấp chỗ cho một ảnh đã chụp (server action gọi bằng service_role) ────
CREATE OR REPLACE FUNCTION public.rpc_task_photo_reserve(
  p_user_id         uuid,
  p_task_id         uuid,
  p_file_id         uuid,
  p_path            text,
  p_thumbnail_path  text,
  p_captured_at     timestamptz,
  p_location_at     timestamptz,
  p_accuracy_m      double precision,
  p_rule_version    text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now        timestamptz := clock_timestamp();
  v_expires    timestamptz;
  v_role       text;
  v_store_id   uuid;
  v_task       record;
  v_is_direct  boolean;
  v_is_store   boolean;
  v_has_result boolean;
  v_open       integer;
  v_attempts   integer;
  v_prefix     text;
BEGIN
  IF p_user_id IS NULL OR p_task_id IS NULL OR p_file_id IS NULL OR p_path IS NULL OR p_thumbnail_path IS NULL
     OR p_captured_at IS NULL OR p_location_at IS NULL OR p_accuracy_m IS NULL
     OR p_rule_version IS NULL OR btrim(p_rule_version) = '' THEN
    RETURN jsonb_build_object('error', 'Thiếu dữ liệu ảnh', 'code', 'BAD_INPUT');
  END IF;
  IF NOT (p_accuracy_m > 0 AND p_accuracy_m < 'Infinity'::double precision) THEN
    RETURN jsonb_build_object('error', 'Dữ liệu vị trí không hợp lệ', 'code', 'BAD_INPUT');
  END IF;
  -- Bất biến về giờ (server action đã kiểm bằng cùng ngưỡng; đây là lớp chặn thứ hai): giờ chụp không đi trước giờ DB quá 60 giây,
  -- không cũ quá 10 phút; mẫu vị trí lấy không sau lúc chụp và không cũ quá 30 giây tại lúc chụp.
  IF p_captured_at > v_now + interval '60 seconds' OR p_captured_at < v_now - interval '10 minutes'
     OR p_location_at > p_captured_at OR p_captured_at - p_location_at > interval '30 seconds' THEN
    RETURN jsonb_build_object('error', 'Giờ chụp hoặc mẫu vị trí không còn hiệu lực — vui lòng chụp lại', 'code', 'BAD_TIME');
  END IF;
  v_prefix := 'task-photos/' || p_task_id::text || '/' || p_file_id::text || '/';
  IF left(p_path, length(v_prefix)) <> v_prefix OR left(p_thumbnail_path, length(v_prefix)) <> v_prefix
     OR p_path = p_thumbnail_path OR p_path ~ '\.\.' OR p_thumbnail_path ~ '\.\.' THEN
    RETURN jsonb_build_object('error', 'Đường dẫn ảnh không hợp lệ', 'code', 'BAD_INPUT');
  END IF;

  SELECT role, store_id INTO v_role, v_store_id FROM public.users WHERE id = p_user_id;
  IF v_role IS NULL THEN RETURN jsonb_build_object('error', 'Không tìm thấy hồ sơ người dùng', 'code', 'NO_USER'); END IF;

  SELECT * INTO v_task FROM public.tasks WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND OR v_task.archived_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Task không hợp lệ', 'code', 'NO_TASK');
  END IF;
  IF v_task.photo_policy <> 'live_geo_v1' THEN
    RETURN jsonb_build_object('error', 'Task này không yêu cầu ảnh chụp trực tiếp', 'code', 'NOT_LIVE');
  END IF;
  IF v_task.assignment_mode = 'staff_all' THEN
    RETURN jsonb_build_object('error', 'Đây là task cha — vui lòng nộp kết quả trên task con của bạn.', 'code', 'PARENT');
  END IF;

  -- Quyền nộp: cùng điều kiện với rpc_submit_task_result của tệp này — chỉ nhận khi ĐÚNG tường minh (store_id NULL không lọt).
  v_is_direct := (v_task.assigned_to IS NOT NULL AND v_task.assigned_to = p_user_id);
  v_is_store  := COALESCE((v_task.assigned_to IS NULL
                  AND v_task.assignment_mode = 'store'
                  AND v_task.store_id IS NOT NULL
                  AND v_task.store_id = v_store_id
                  AND v_role IN ('staff', 'store_manager')), false);
  IF NOT v_is_direct AND NOT v_is_store THEN
    RETURN jsonb_build_object('error', 'Bạn không có quyền nộp kết quả cho task này', 'code', 'FORBIDDEN');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.task_results tr
    WHERE tr.task_id = p_task_id
      AND (NOT v_is_direct OR tr.user_id = p_user_id)
      AND (v_task.resubmit_requested_at IS NULL OR tr.submitted_at > v_task.resubmit_requested_at)
  ) INTO v_has_result;
  IF v_has_result THEN
    RETURN jsonb_build_object('error', 'Task này đã có kết quả nộp rồi', 'code', 'ALREADY_SUBMITTED');
  END IF;

  -- CAM-03: ảnh chụp TRƯỚC yêu cầu làm lại gần nhất không được cấp chỗ, dù bấm "Dùng ảnh" sau yêu cầu.
  IF v_task.resubmit_requested_at IS NOT NULL AND p_captured_at <= v_task.resubmit_requested_at THEN
    RETURN jsonb_build_object('error', 'Ảnh này chụp trước yêu cầu làm lại — vui lòng chụp ảnh mới', 'code', 'BEFORE_RESUBMIT');
  END IF;

  -- Trần lượt chụp / người / task / 24 giờ, TÍNH CẢ ảnh đã bỏ hoặc hết hạn: chặn vòng lặp cấp chỗ — bỏ làm phình bảng và kho.
  -- TODO(Q-242): 200 = 4 lần trần 50 ảnh của một lượt nộp (chụp lại + làm lại); đổi tại đây.
  SELECT count(*) INTO v_attempts FROM public.task_uploaded_files f
   WHERE f.task_id = p_task_id AND f.uploaded_by = p_user_id AND f.photo_policy IS NOT NULL
     AND f.created_at > v_now - interval '24 hours';
  IF v_attempts >= 200 THEN
    RETURN jsonb_build_object('error', 'Bạn đã chụp quá nhiều ảnh cho task này trong 24 giờ — vui lòng báo quản trị', 'code', 'TOO_MANY_ATTEMPTS');
  END IF;

  -- Trần 50 ảnh nháp CÒN HẠN (CAM-03: ảnh quá hạn không chiếm chỗ dù cron chưa dọn).
  SELECT count(*) INTO v_open FROM public.task_uploaded_files f
   WHERE f.task_id = p_task_id AND f.uploaded_by = p_user_id AND f.photo_policy IS NOT NULL
     AND f.linked_at IS NULL AND f.deleted_at IS NULL AND f.discarded_at IS NULL
     AND f.expires_at > v_now
     AND (v_task.resubmit_requested_at IS NULL
          OR (f.received_at > v_task.resubmit_requested_at AND f.captured_at > v_task.resubmit_requested_at));
  IF v_open >= 50 THEN
    RETURN jsonb_build_object('error', 'Tối đa 50 ảnh cho một lần nộp', 'code', 'TOO_MANY');
  END IF;

  -- TODO(Q-242): hạn ảnh nháp 24 giờ từ giờ DB cấp chỗ (PM 16/12, chờ operator xác nhận trước pilot); đổi tại đây.
  v_expires := v_now + interval '24 hours';
  INSERT INTO public.task_uploaded_files (
    id, task_id, bucket, path, thumbnail_path, mime_type, size_bytes, uploaded_by,
    photo_policy, rule_version, capture_status, captured_at, location_at, received_at, expires_at, accuracy_m)
  VALUES (
    p_file_id, p_task_id, 'gcs-private', p_path, p_thumbnail_path, 'image/jpeg', 0, p_user_id,
    'live_geo_v1', p_rule_version, 'reserved', p_captured_at, p_location_at, v_now, v_expires, p_accuracy_m);

  RETURN jsonb_build_object('success', true, 'file_id', p_file_id, 'received_at', v_now, 'expires_at', v_expires);
EXCEPTION WHEN unique_violation THEN
  RETURN jsonb_build_object('error', 'Ảnh đã được ghi nhận — vui lòng thử lại', 'code', 'DUPLICATE');
END;
$$;

-- ── 7c. Xác nhận hai object đã lên kho ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_task_photo_complete(
  p_user_id          uuid,
  p_file_id          uuid,
  p_size_bytes       bigint,
  p_thumb_size_bytes bigint,
  p_generation       text,
  p_thumb_generation text,
  p_width            integer,
  p_height           integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_f record;
BEGIN
  IF p_user_id IS NULL OR p_file_id IS NULL OR p_size_bytes IS NULL OR p_size_bytes <= 0 OR p_thumb_size_bytes IS NULL OR p_thumb_size_bytes <= 0
     OR p_generation IS NULL OR btrim(p_generation) = '' OR p_thumb_generation IS NULL OR btrim(p_thumb_generation) = ''
     OR (p_width IS NOT NULL AND p_width <= 0) OR (p_height IS NOT NULL AND p_height <= 0) THEN
    RETURN jsonb_build_object('error', 'Thiếu dữ liệu xác nhận ảnh', 'code', 'BAD_INPUT');
  END IF;
  SELECT * INTO v_f FROM public.task_uploaded_files WHERE id = p_file_id FOR UPDATE;
  IF NOT FOUND OR v_f.photo_policy IS NULL OR v_f.uploaded_by IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('error', 'Không tìm thấy ảnh', 'code', 'NO_FILE');
  END IF;
  IF v_f.deleted_at IS NOT NULL OR v_f.discarded_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Ảnh đã bị bỏ hoặc hết hạn — vui lòng chụp lại', 'code', 'GONE');
  END IF;
  -- CAM-03: ảnh nháp quá hạn không được xác nhận dù cron chưa đánh dấu. Ảnh đã gắn kết quả không chịu hạn nháp.
  IF v_f.linked_at IS NULL AND v_f.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('error', 'Ảnh đã quá hạn 24 giờ — vui lòng chụp lại', 'code', 'EXPIRED');
  END IF;
  IF v_f.capture_status = 'completed' THEN
    -- Gọi lại (mạng chập chờn): chỉ coi là thành công khi đúng cùng phiên bản object ⇒ không cho thay ảnh sau khi đã xác nhận.
    IF v_f.object_generation = p_generation AND v_f.thumb_generation = p_thumb_generation THEN
      RETURN jsonb_build_object('success', true, 'file_id', p_file_id, 'already', true);
    END IF;
    RETURN jsonb_build_object('error', 'Ảnh đã được xác nhận với nội dung khác', 'code', 'GENERATION_MISMATCH');
  END IF;
  UPDATE public.task_uploaded_files
     SET capture_status = 'completed', completed_at = clock_timestamp(), size_bytes = p_size_bytes, thumb_size_bytes = p_thumb_size_bytes,
         object_generation = p_generation, thumb_generation = p_thumb_generation, width = p_width, height = p_height
   WHERE id = p_file_id;
  RETURN jsonb_build_object('success', true, 'file_id', p_file_id);
END;
$$;

-- ── 7d. Người nộp bỏ ảnh khỏi hàng đợi ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rpc_task_photo_discard(p_user_id uuid, p_file_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_f record;
BEGIN
  SELECT * INTO v_f FROM public.task_uploaded_files WHERE id = p_file_id FOR UPDATE;
  IF NOT FOUND OR v_f.photo_policy IS NULL OR v_f.uploaded_by IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('error', 'Không tìm thấy ảnh', 'code', 'NO_FILE');
  END IF;
  IF v_f.linked_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Ảnh đã thuộc một kết quả đã nộp', 'code', 'LINKED');
  END IF;
  IF v_f.discarded_at IS NULL AND v_f.deleted_at IS NULL THEN
    UPDATE public.task_uploaded_files SET discarded_at = clock_timestamp() WHERE id = p_file_id;
  END IF;
  RETURN jsonb_build_object('success', true, 'file_id', p_file_id);
END;
$$;

-- ── 7e. Dọn ảnh nháp hết hạn (cron cleanup-uploads) ─────────────────────────
-- Hai bước để không tranh chấp với submit: (1) đánh dấu discarded_at cho ảnh nháp đã qua expires_at — chọn dòng bằng FOR UPDATE
-- SKIP LOCKED theo thứ tự id: dòng đang bị một lượt nộp khoá thì BỎ QUA (lượt sau xét lại) ⇒ cron không chờ khoá, không thể
-- deadlock với lượt nộp nhiều ảnh; submit thấy discarded_at / quá hạn ⇒ từ chối. (2) chỉ trả về ảnh đã bị đánh dấu trước đó ít
-- nhất p_grace_minutes (upload dở kịp dừng) để cron xoá object rồi tự ghi deleted_at. Một dòng đã có discarded_at không bao giờ
-- được nộp ⇒ không có kết quả nào trỏ vào object đã được trả về để xoá.
CREATE OR REPLACE FUNCTION public.rpc_task_photo_cleanup_claim(p_grace_minutes integer, p_limit integer)
RETURNS TABLE (id uuid, path text, thumbnail_path text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_grace_minutes IS NULL OR p_grace_minutes < 5 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'rpc_task_photo_cleanup_claim: tham số ngoài miền';
  END IF;
  UPDATE public.task_uploaded_files f
     SET discarded_at = clock_timestamp()
   WHERE f.id IN (
           SELECT x.id FROM public.task_uploaded_files x
            WHERE x.photo_policy IS NOT NULL AND x.linked_at IS NULL AND x.deleted_at IS NULL AND x.discarded_at IS NULL
              AND x.expires_at <= now()
            ORDER BY x.id
            LIMIT 2000
            FOR UPDATE SKIP LOCKED)
     AND f.linked_at IS NULL;
  RETURN QUERY
    SELECT f.id, f.path, f.thumbnail_path
      FROM public.task_uploaded_files f
     WHERE f.photo_policy IS NOT NULL AND f.linked_at IS NULL AND f.deleted_at IS NULL
       AND f.discarded_at < now() - make_interval(mins => p_grace_minutes)
     ORDER BY f.discarded_at, f.id
     LIMIT p_limit;
END;
$$;

-- ── 7f. Nộp kết quả — nguyên văn 044 + so sánh cửa hàng tường minh + nhánh ảnh trực tiếp ──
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
  -- [134:live_geo_v1]
  v_output           jsonb := p_output_data;
  v_img              jsonb;
  v_elem             jsonb;
  v_ids              uuid[] := ARRAY[]::uuid[];
  v_n                integer;
  v_ok               integer;
  v_req              jsonb;
  v_key              text;
  v_txt              text;
  v_prefix           text;
  v_chk              timestamptz;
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

  -- [134:CAM-02] 044 để v_is_store = NULL khi tài khoản staff / QLCH không có cửa hàng (store_id NULL) ⇒ "NOT NULL" không chặn.
  -- Chỉ nhận quyền khi biểu thức ĐÚNG tường minh.
  v_is_direct := (v_task.assigned_to IS NOT DISTINCT FROM v_uid);
  v_is_store  := COALESCE((v_task.assigned_to IS NULL
                  AND v_task.assignment_mode = 'store'
                  AND v_task.store_id IS NOT NULL
                  AND v_task.store_id = v_store_id
                  AND v_role IN ('staff', 'store_manager')), false);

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
    -- [134:CAM-02] IS DISTINCT FROM: nhân viên được chọn không có cửa hàng (NULL) cũng bị từ chối. v_is_store đúng ⇒
    -- v_store_id = cửa hàng của task ⇒ người thực hiện phải thuộc đúng cửa hàng của task.
    IF v_performer_store IS DISTINCT FROM v_store_id THEN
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

  -- [134:live_geo_v1] Task yêu cầu ảnh chụp trực tiếp: đây là biên ghi cuối (hàm chạy bằng phiên người dùng, gọi thẳng REST được)
  -- ⇒ KHÔNG tin output_data của client. Mọi kiểm tra + liên kết nằm trong giao dịch này (dưới khoá task); lỗi ⇒ RETURN trước
  -- mọi câu ghi nên trạng thái task, kết quả và liên kết ảnh không đổi.
  IF v_task.photo_policy = 'live_geo_v1' THEN
    IF p_output_data IS NULL OR jsonb_typeof(p_output_data) <> 'object' THEN
      RETURN jsonb_build_object('error', 'Dữ liệu kết quả không hợp lệ');
    END IF;
    v_req := to_jsonb(v_task.required_outputs);
    IF v_req IS NULL OR jsonb_typeof(v_req) <> 'array' THEN v_req := '[]'::jsonb; END IF;

    -- CAM-05: chỉ nhận đúng output của task (Ảnh luôn bắt buộc với task trực tiếp).
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_output_data) AS k WHERE k <> 'image' AND NOT (v_req ? k)) THEN
      RETURN jsonb_build_object('error', 'Kết quả có mục không thuộc yêu cầu của task — vui lòng tải lại trang rồi nộp lại');
    END IF;
    FOR v_key IN SELECT e FROM jsonb_array_elements_text(v_req) AS t(e) LOOP
      CONTINUE WHEN v_key = 'image';
      IF v_key NOT IN ('text', 'file', 'video') THEN
        RETURN jsonb_build_object('error', 'Task có loại kết quả chưa được hỗ trợ khi yêu cầu ảnh chụp trực tiếp');
      END IF;
      IF jsonb_typeof(p_output_data -> v_key) IS DISTINCT FROM 'string' THEN
        RETURN jsonb_build_object('error', 'Vui lòng nộp đủ: ' || CASE v_key WHEN 'text' THEN 'Ghi chú văn bản' WHEN 'file' THEN 'File đính kèm' ELSE 'Video' END);
      END IF;
      v_txt := p_output_data ->> v_key;
      IF v_key = 'text' THEN
        -- Ghi chú chỉ gồm khoảng trắng (kể cả dấu cách không ngắt / ký tự rỗng) = chưa nhập.
        IF regexp_replace(v_txt, '[[:space:]\u00A0\u200B\uFEFF]', '', 'g') = '' THEN
          RETURN jsonb_build_object('error', 'Vui lòng nộp đủ: Ghi chú văn bản');
        END IF;
      ELSE
        -- File / video: đúng tham chiếu do createUploadUrl cấp cho CHÍNH task này và ĐÚNG loại này
        -- (tasks/<task>/<loại>/<mốc giờ>_<8 hex>_<tên>), cùng kho công khai mà mig 114 đã ghim cho ảnh CSKH. Không nhận URL tuỳ
        -- ý, tham chiếu của task khác, hay tệp ảnh đi vòng qua ô khác (ảnh chỉ đi đường chụp trong ứng dụng).
        v_prefix := 'https://storage.googleapis.com/duocsi-circa-vn/tasks/' || p_task_id::text || '/' || v_key || '/';
        IF left(v_txt, length(v_prefix)) <> v_prefix
           OR substr(v_txt, length(v_prefix) + 1) !~ '^[0-9]{10,}_[0-9a-f]{8}_[^/?#]+$'
           OR lower(v_txt) ~ '\.(jpe?g|png|gif|webp|heic|heif|bmp|avif|tiff?|svg)$' THEN
          RETURN jsonb_build_object('error', CASE v_key WHEN 'file' THEN 'File đính kèm' ELSE 'Video' END
                                             || ' không hợp lệ — vui lòng tải lại tệp trong ứng dụng rồi nộp lại');
        END IF;
      END IF;
    END LOOP;

    -- Ảnh: chỉ lấy danh sách fileId, kiểm từng dòng đã được server xác nhận, rồi tự dựng lại mảng image.
    v_img := p_output_data -> 'image';
    IF v_img IS NULL OR jsonb_typeof(v_img) <> 'array' THEN
      RETURN jsonb_build_object('error', 'Task này yêu cầu ảnh chụp trực tiếp trong ứng dụng');
    END IF;
    v_n := jsonb_array_length(v_img);
    IF v_n < 1 THEN
      RETURN jsonb_build_object('error', 'Vui lòng chụp ít nhất 1 ảnh');
    END IF;
    IF v_n > 50 THEN
      RETURN jsonb_build_object('error', 'Tối đa 50 ảnh cho một lần nộp');
    END IF;
    FOR v_elem IN SELECT e FROM jsonb_array_elements(v_img) AS t(e) LOOP
      IF jsonb_typeof(v_elem) <> 'object'
         OR COALESCE(v_elem ->> 'fileId', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RETURN jsonb_build_object('error', 'Chỉ nhận ảnh chụp trực tiếp trong ứng dụng — không nhận ảnh thư viện hoặc đường dẫn');
      END IF;
      v_ids := v_ids || (v_elem ->> 'fileId')::uuid;
    END LOOP;
    IF (SELECT count(DISTINCT x) FROM unnest(v_ids) AS x) <> v_n THEN
      RETURN jsonb_build_object('error', 'Danh sách ảnh bị trùng — vui lòng tải lại trang và chụp lại');
    END IF;

    -- Khoá các dòng ảnh theo thứ tự id (cron dọn dùng SKIP LOCKED ⇒ không deadlock), SAU ĐÓ mới lấy giờ và kiểm: một lượt dọn
    -- vừa đánh dấu xong trước khi ta lấy được khoá sẽ được nhìn thấy ở câu kiểm bên dưới (CAM-03).
    PERFORM 1 FROM public.task_uploaded_files f WHERE f.id = ANY (v_ids) ORDER BY f.id FOR UPDATE;
    v_chk := clock_timestamp();
    SELECT count(*) INTO v_ok
      FROM public.task_uploaded_files f
     WHERE f.id = ANY (v_ids)
       AND f.task_id = p_task_id
       AND f.uploaded_by = v_uid
       AND f.photo_policy = 'live_geo_v1'
       AND f.capture_status = 'completed'
       AND f.deleted_at IS NULL AND f.discarded_at IS NULL
       AND f.linked_at IS NULL AND f.result_id IS NULL
       AND f.expires_at > v_chk
       AND (v_task.resubmit_requested_at IS NULL
            OR (f.received_at > v_task.resubmit_requested_at AND f.captured_at > v_task.resubmit_requested_at));
    IF v_ok <> v_n THEN
      IF EXISTS (SELECT 1 FROM public.task_uploaded_files f
                  WHERE f.id = ANY (v_ids) AND f.task_id = p_task_id AND f.uploaded_by = v_uid AND f.linked_at IS NULL
                    AND f.expires_at <= v_chk) THEN
        RETURN jsonb_build_object('error', 'Có ảnh đã quá hạn 24 giờ — vui lòng chụp lại rồi nộp');
      END IF;
      RETURN jsonb_build_object('error', 'Có ảnh chưa tải xong, đã hết hạn hoặc không thuộc lần nộp này — vui lòng chụp lại');
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
             'fileId',       f.id,
             'url',          '/api/tasks/photos/' || f.id::text,
             'thumbnailUrl', '/api/tasks/photos/' || f.id::text || '?v=thumb',
             'name',         'anh-' || u.ord::text || '.jpg',
             'type',         'image/jpeg',
             'size',         f.size_bytes,
             'width',        f.width,
             'height',       f.height,
             'live', jsonb_build_object(
               'policy',      f.photo_policy,
               'ruleVersion', f.rule_version,
               'capturedAt',  f.captured_at,
               'locationAt',  f.location_at,
               'receivedAt',  f.received_at,
               'accuracyM',   f.accuracy_m)) ORDER BY u.ord)
      INTO v_img
      FROM unnest(v_ids) WITH ORDINALITY AS u(id, ord)
      JOIN public.task_uploaded_files f ON f.id = u.id;
    v_output := jsonb_set(p_output_data, '{image}', v_img);
  END IF;

  v_late := (v_task.status = 'overdue')
            OR (v_task.deadline IS NOT NULL AND v_task.deadline < v_now AND v_task.status <> 'done');

  INSERT INTO public.task_results (task_id, user_id, performed_by, output_data)
  VALUES (p_task_id, v_uid, v_performed_by, v_output)
  RETURNING id INTO v_result_id;

  IF v_task.photo_policy = 'live_geo_v1' THEN
    UPDATE public.task_uploaded_files SET result_id = v_result_id, linked_at = v_now WHERE id = ANY (v_ids);
  END IF;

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
          ) || CASE WHEN v_task.photo_policy = 'live_geo_v1'
                    THEN jsonb_build_object('photo_policy', v_task.photo_policy, 'photo_count', v_n)
                    ELSE '{}'::jsonb END);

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

-- ── Quyền — REVOKE đích danh rồi GRANT đúng role (AGENTS.md §4.2) ─────────────
REVOKE ALL ON FUNCTION
  public.task_photo_guard_tasks(), public.task_photo_guard_schedules(), public.task_photo_guard_templates(), public.task_photo_guard_files(),
  public.task_photo_queue_purge(),
  public.rpc_set_schedule_photo_policy(uuid, boolean, uuid, text, boolean),
  public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text),
  public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer),
  public.rpc_task_photo_discard(uuid, uuid),
  public.rpc_task_photo_cleanup_claim(integer, integer),
  public.rpc_submit_task_result(uuid, jsonb, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_submit_task_result(uuid, jsonb, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.rpc_set_schedule_photo_policy(uuid, boolean, uuid, text, boolean),
  public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text),
  public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer),
  public.rpc_task_photo_discard(uuid, uuid),
  public.rpc_task_photo_cleanup_claim(integer, integer)
  TO service_role;
-- Bảng mới: default privileges của prod tự cấp ALL cho anon / authenticated ⇒ thu hồi đích danh.
REVOKE ALL ON TABLE public.task_photo_purge_queue FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.task_photo_purge_queue TO service_role;

INSERT INTO public.app_migrations (version, name, notes)
VALUES ('134', 'task_live_photo',
        'TASK-CAMERA-1 (Q-242 r2.1): photo_policy tren task_schedules / tasks / task_generation_runs; metadata anh truc tiep + han nhap tren task_uploaded_files; policy RESTRICTIVE tuf_select_live_guard; trigger khoa sua truc tiep (tasks, task_schedules, task_templates, task_uploaded_files); task_photo_purge_queue + trigger xoa object; RPC set policy / reserve / complete / discard / cleanup; rpc_submit_task_result: so sanh cua hang tuong minh + nhanh live_geo_v1, REVOKE anon. Khong co moc toa do nha thuoc')
ON CONFLICT (version) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ── TRƯỚC KHI CHẠY (CHỈ ĐỌC) ────────────────────────────────────────────────────────────────────────────────────
-- T0) Kích thước bảng (ước lượng thời gian giữ khoá; 16/12/2026: tasks ≈ 9,8 nghìn dòng, task_uploaded_files ≈ 30,8 nghìn):
--     SELECT s.relname, s.n_live_tup, pg_size_pretty(pg_total_relation_size(s.relid)) FROM pg_stat_user_tables s
--      WHERE s.schemaname = 'public' AND s.relname IN ('tasks', 'task_uploaded_files', 'task_schedules', 'task_templates', 'task_generation_runs');
-- T1) Role chạy + hàm nộp hiện hành — kỳ vọng rolsuper hoặc rolbypassrls = t, md5 = 80c7760ff496a82898a56bad222545a3:
--     SELECT current_user, r.rolsuper, r.rolbypassrls, pg_get_userbyid(p.proowner) AS owner_submit, md5(replace(p.prosrc, E'\r', '')) AS md5_submit
--       FROM pg_roles r, pg_proc p WHERE r.rolname = current_user AND p.oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure;
-- T2) Giả định của trigger khoá + policy mới — task_uploaded_files bật RLS và KHÔNG có policy UPDATE / DELETE cho authenticated
--     (16/12/2026: chỉ INSERT + SELECT):
--     SELECT tablename, policyname, permissive, cmd, roles FROM pg_policies WHERE schemaname = 'public'
--      AND tablename IN ('task_uploaded_files', 'task_generation_runs', 'task_templates') ORDER BY 1, 4, 2;
-- T3) Tài khoản staff / QLCH KHÔNG có cửa hàng — sau 134 các tài khoản này không còn nộp được task cấp cửa hàng (đúng thiết kế;
--     trước 134 lọt qua phép so sánh NULL). Kỳ vọng 0; khác 0 thì báo PM trước khi chạy:
--     SELECT role, count(*) FROM public.users WHERE role IN ('staff', 'store_manager') AND store_id IS NULL GROUP BY 1;
--     (đọc prod 17/12/2026: tổng 4 tài khoản — PM / operator quyết gán cửa hàng hoặc chấp nhận trước khi chạy.)
-- T4) Chưa có dòng mang dấu kho riêng tư (kỳ vọng 0 — khác 0 thì preflight RAISE):
--     SELECT count(*) FROM public.task_uploaded_files WHERE bucket = 'gcs-private';
-- T5) Task cấp cửa hàng không có assignment_mode — 044 để lọt qua phép so sánh NULL, 134 từ chối (cùng thay đổi (a) ở mục 7).
--     Kỳ vọng 0 (cột có DEFAULT 'store'; đọc prod 17/12/2026: 0). Khác 0 thì báo PM trước khi chạy:
--     SELECT count(*) FROM public.tasks WHERE assigned_to IS NULL AND assignment_mode IS NULL AND status <> 'done';
-- T6) Gốc URL công khai mà app cấp cho file / video phải = hằng trong nhánh trực tiếp của rpc_submit_task_result
--     ('https://storage.googleapis.com/duocsi-circa-vn'): operator đối chiếu env GCS_PUBLIC_BASE_URL trên Coolify TRƯỚC khi bật cờ.
--     Lệch ⇒ task trực tiếp có đầu ra file / video không nộp được (chặn, không lộ dữ liệu).
--
-- ── VERIFY (chạy sau COMMIT, CHỈ ĐỌC — bọc BEGIN; SET TRANSACTION READ ONLY; … ROLLBACK;) ──────────────────────
-- V1) SELECT version, name FROM public.app_migrations WHERE version IN ('133', '134') ORDER BY 1;                  -- 2 dòng
-- V2) Cột mới (kỳ vọng 1 + 1 + 1 + 15 = 18 dòng). Bộ lọc cố ý kèm stores.latitude / longitude và distance_m / location_status
--     để BẮT cột thừa của bản nháp cũ: kỳ vọng KHÔNG dòng nào mang các tên đó, KHÔNG có cột nào trên stores:
--     SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
--      WHERE table_schema = 'public' AND (
--            (table_name = 'stores' AND column_name IN ('latitude', 'longitude'))
--         OR (table_name = 'task_schedules' AND column_name = 'photo_policy')
--         OR (table_name = 'tasks' AND column_name LIKE 'photo\_%')
--         OR (table_name = 'task_generation_runs' AND column_name LIKE 'photo\_%')
--         OR (table_name = 'task_uploaded_files' AND column_name IN ('photo_policy', 'rule_version', 'capture_status', 'captured_at',
--               'location_at', 'received_at', 'expires_at', 'completed_at', 'accuracy_m', 'distance_m', 'location_status',
--               'thumb_size_bytes', 'object_generation', 'thumb_generation', 'width', 'height', 'discarded_at')))
--      ORDER BY 1, 2;
-- V3) Không có dữ liệu nào bị đổi (kỳ vọng mọi số = 0):
--     SELECT (SELECT count(*) FROM public.tasks WHERE photo_policy <> 'standard') AS task_live,
--            (SELECT count(*) FROM public.task_schedules WHERE photo_policy <> 'standard') AS lich_live,
--            (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL) AS anh_live;
-- V4) Ràng buộc + trigger + index + policy (kỳ vọng 5 ràng buộc đều convalidated = t; 5 trigger đang bật — tgenabled = 'O';
--     2 index; 1 policy RESTRICTIVE cho SELECT):
--     SELECT conrelid::regclass, conname, convalidated FROM pg_constraint WHERE conname IN ('task_schedules_photo_policy_check',
--            'tasks_photo_policy_check', 'task_generation_runs_photo_policy_check', 'task_uploaded_files_live_check',
--            'task_photo_purge_queue_path_check') ORDER BY 2;
--     SELECT tgrelid::regclass, tgname, tgenabled FROM pg_trigger WHERE tgname LIKE 'trg_task_photo_%' ORDER BY 2;
--     SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('idx_tuf_live_open', 'idx_task_photo_purge_due') ORDER BY 1;
--     SELECT policyname, permissive, cmd, roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'task_uploaded_files' ORDER BY 1;
--       -- có tuf_select_live_guard · RESTRICTIVE · SELECT · {public}
-- V5) MA TRẬN ACL (gate bắt buộc, lưu kết quả vào report). Kỳ vọng:
--       rpc_submit_task_result          anon ✗ · authenticated ✓ · service_role ✓
--       rpc_set_schedule_photo_policy / rpc_task_photo_reserve / complete / discard / cleanup_claim   anon ✗ · authenticated ✗ · service_role ✓
--       task_photo_guard_* (4 hàm trigger) + task_photo_queue_purge   anon ✗ · authenticated ✗ · service_role ✗
--     Kỳ vọng 11 dòng; SECURITY DEFINER = 6 RPC + task_photo_guard_templates + task_photo_queue_purge.
--     SELECT p.oid::regprocedure AS fn, p.prosecdef,
--            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
--            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
--            has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
--            (SELECT bool_or(a.grantee = 0) FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') AS public_grant
--       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
--        AND (p.proname LIKE 'rpc_task_photo_%' OR p.proname LIKE 'task_photo_guard_%'
--             OR p.proname IN ('rpc_set_schedule_photo_policy', 'rpc_submit_task_result', 'task_photo_queue_purge')) ORDER BY 1;
-- V6) Thân hàm nộp là bản 134 và chỉ có một chữ ký:
--     SELECT count(*) AS so_chu_ky, bool_and(prosrc LIKE '%[134:live_geo_v1]%') AS la_ban_134
--       FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'rpc_submit_task_result';        -- 1 / true
-- V7) Owner / SECURITY DEFINER / search_path (11 dòng): owner không phải anon / authenticated và có rolsuper hoặc rolbypassrls;
--     mọi hàm có proconfig chứa search_path=public:
--     SELECT p.oid::regprocedure AS fn, pg_get_userbyid(p.proowner) AS owner, r.rolsuper, r.rolbypassrls, p.prosecdef, p.proconfig
--       FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.pronamespace = 'public'::regnamespace
--        AND (p.proname LIKE 'rpc_task_photo_%' OR p.proname LIKE 'task_photo_guard_%'
--             OR p.proname IN ('rpc_set_schedule_photo_policy', 'rpc_submit_task_result', 'task_photo_queue_purge')) ORDER BY 1;
-- V8) Membership (kỳ vọng f, f, f — anon / authenticated không thừa hưởng service_role):
--     SELECT pg_has_role('anon', 'service_role', 'MEMBER'), pg_has_role('authenticated', 'service_role', 'MEMBER'), pg_has_role('anon', 'authenticated', 'MEMBER');
-- V9) Hàng đợi xoá object: RLS bật, 0 policy, anon / authenticated không có quyền nào, service_role có SELECT:
--     SELECT c.relrowsecurity AS rls,
--            (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'task_photo_purge_queue') AS so_policy,
--            has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS anon,
--            has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS authenticated,
--            has_table_privilege('service_role', c.oid, 'SELECT') AS service_role
--       FROM pg_class c WHERE c.oid = 'public.task_photo_purge_queue'::regclass;                                  -- t / 0 / f / f / t
-- V10) Thân hàm nộp đúng bản của tệp này (md5 ở dòng "md5-134" trong preflight):
--     SELECT md5(replace(prosrc, E'\r', '')) FROM pg_proc WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure;
-- ── SAU PILOT (CHỈ ĐỌC) — bất biến dữ liệu, mọi số kỳ vọng = 0 ─────────────────────────────────────────────────────
-- V11) SELECT (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL AND linked_at IS NOT NULL
--               AND (discarded_at IS NOT NULL OR deleted_at IS NOT NULL OR capture_status <> 'completed')) AS anh_lien_ket_sai,
--             (SELECT count(*) FROM public.tasks WHERE photo_policy = 'live_geo_v1' AND NOT COALESCE(to_jsonb(required_outputs) ? 'image', false)) AS task_live_mat_output_anh,
--             (SELECT count(*) FROM public.task_schedules sc JOIN public.task_templates tt ON tt.id = sc.template_id
--               WHERE sc.photo_policy = 'live_geo_v1' AND NOT COALESCE((tt.config -> 'required_outputs') ? 'image', false)) AS lich_live_mau_mat_anh,
--             (SELECT count(*) FROM public.task_photo_purge_queue WHERE queued_at < now() - interval '10 days') AS hang_doi_ton_qua_10_ngay;
