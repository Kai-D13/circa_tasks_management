-- ============================================================================
-- rollback/135_task_live_photo_public_rollback.sql — HOÀN TÁC migration 135 (chỉ operator chạy, khi PM / operator quyết rollback DB).
-- KHÔNG nằm trong luồng migration tuần tự (thư mục rollback/). Đã kiểm trên PG15 cô lập (webapp/scripts/qa-tasks-135-pg15.mjs).
-- Các khối hàm / ràng buộc / trigger được trả về được CHÉP NGUYÊN VĂN từ 134_task_live_photo.sql (harness so md5 thân hàm sau
-- rollback với bản chỉ chạy 134) — không sửa tay.
--
-- Thứ tự (db-reviewer CAM135-DEL P2): chạy R0 (CHỈ ĐỌC, cuối tệp) TRƯỚC KHI đụng app.
--   R0 khác 0 ⇒ KHÔNG deploy 479e2cd và KHÔNG chạy file này: chỉ sửa tiến — giữ app luồng ảnh sạch với cờ TASKS_LIVE_PHOTO_ENABLED
--   OFF (cron của 479e2cd không hiểu dấu kho 'gcs-pub-live' / cột liên kết của hàng đợi).
--   R0 = 0 ⇒ TẮT cờ, deploy app về 479e2cd, chạy file này, rồi chạy RV.
--
-- TỪ CHỐI khi đã có dữ liệu phát sinh theo 135: dòng ảnh 'gcs-pub-live', dòng dấu, hàng đợi xoá object còn dòng, hoặc task / lịch /
-- lượt sinh 'live_geo_v1'. Khi đó chỉ sửa tiến (tắt cờ — task đã ghim vẫn nộp / xem được), PM quyết cách xử lý ảnh đã lên kho chung.
-- KHÔNG xoá dữ liệu để vượt rào. Đếm dưới khoá ACCESS EXCLUSIVE (lock_timeout 3 s).
--
-- Việc làm: DROP bảng task_photo_stamps + 2 trigger / 2 hàm của 135; trả task_uploaded_files_live_check, task_photo_guard_files,
-- task_photo_queue_purge + trigger, rpc_task_photo_reserve (9 tham số) và rpc_task_photo_complete về bản 134; bỏ ràng buộc
-- task_photo_purge_queue_pair_check và các cột bucket / task_id / file_id / object_generation / thumb_generation của hàng đợi
-- (CAM135-DEL); DELETE FROM app_migrations WHERE version = '135'. Không đụng rpc_submit_task_result (135 không đổi hàm này).
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.task_uploaded_files, public.task_photo_purge_queue, public.task_photo_stamps, public.tasks, public.task_schedules,
  public.task_generation_runs IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '135') THEN
    RAISE EXCEPTION 'rollback 135: chưa có migration 135';
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_migrations WHERE (CASE WHEN version ~ '^[0-9]+$' THEN version::int END) > 135) THEN
    RAISE EXCEPTION 'rollback 135: DB đã có migration số > 135 — rollback bản mới hơn trước';
  END IF;
  IF EXISTS (SELECT 1 FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL OR bucket IN ('gcs-private', 'gcs-pub-live'))
     OR EXISTS (SELECT 1 FROM public.task_photo_stamps)
     OR EXISTS (SELECT 1 FROM public.task_photo_purge_queue)
     OR EXISTS (SELECT 1 FROM public.tasks WHERE photo_policy <> 'standard')
     OR EXISTS (SELECT 1 FROM public.task_schedules WHERE photo_policy <> 'standard')
     OR EXISTS (SELECT 1 FROM public.task_generation_runs WHERE photo_policy IS NOT NULL AND photo_policy <> 'standard') THEN
    RAISE EXCEPTION 'rollback 135: đã có dữ liệu Camera (ảnh / dấu / hàng đợi / task / lịch / lượt sinh) — chỉ sửa tiến, tắt cờ app';
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_task_photo_stamp_drop ON public.task_uploaded_files;
DROP FUNCTION IF EXISTS public.task_photo_stamp_drop();
DROP TABLE IF EXISTS public.task_photo_stamps;          -- kéo theo trg_task_photo_stamp_guard
DROP FUNCTION IF EXISTS public.task_photo_stamp_guard();

-- ── Trả về bản 134 (chép nguyên văn) ─────────────────────────────────────────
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

ALTER TABLE public.task_photo_purge_queue DROP CONSTRAINT IF EXISTS task_photo_purge_queue_bucket_check;
ALTER TABLE public.task_photo_purge_queue DROP CONSTRAINT IF EXISTS task_photo_purge_queue_pair_check;
ALTER TABLE public.task_photo_purge_queue DROP COLUMN IF EXISTS bucket;
ALTER TABLE public.task_photo_purge_queue DROP COLUMN IF EXISTS task_id;
ALTER TABLE public.task_photo_purge_queue DROP COLUMN IF EXISTS file_id;
ALTER TABLE public.task_photo_purge_queue DROP COLUMN IF EXISTS object_generation;
ALTER TABLE public.task_photo_purge_queue DROP COLUMN IF EXISTS thumb_generation;
COMMENT ON TABLE public.task_photo_purge_queue IS 'TASK-CAMERA-1: object key ở kho riêng tư đang chờ cron cleanup-uploads xoá (chỉ service_role)';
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

DROP FUNCTION IF EXISTS public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, double precision, double precision, text);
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

REVOKE ALL ON FUNCTION
  public.task_photo_guard_files(), public.task_photo_queue_purge(),
  public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text),
  public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text),
  public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)
  TO service_role;

DELETE FROM public.app_migrations WHERE version = '135';

COMMIT;

NOTIFY pgrst, 'reload schema';

-- R0) Kiểm trước (CHỈ ĐỌC) — mọi số phải = 0 thì rollback mới chạy:
--     SELECT (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL OR bucket IN ('gcs-private', 'gcs-pub-live')) AS anh,
--            (SELECT count(*) FROM public.task_photo_stamps) AS dau,
--            (SELECT count(*) FROM public.task_photo_purge_queue) AS hang_doi,
--            (SELECT count(*) FROM public.tasks WHERE photo_policy <> 'standard') AS task_live,
--            (SELECT count(*) FROM public.task_schedules WHERE photo_policy <> 'standard') AS lich_live,
--            (SELECT count(*) FROM public.task_generation_runs WHERE photo_policy IS NOT NULL AND photo_policy <> 'standard') AS luot_live;
--
-- RV) VERIFY sau rollback (CHỈ ĐỌC):
--     SELECT to_regclass('public.task_photo_stamps') IS NULL AS het_bang_dau,
--            (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'rpc_task_photo_reserve') AS so_reserve,
--            to_regprocedure('public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text)') IS NOT NULL AS reserve_134,
--            NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'task_photo_purge_queue'
--                        AND column_name IN ('bucket', 'task_id', 'file_id', 'object_generation', 'thumb_generation')) AS het_cot_135,
--            to_regclass('public.task_photo_purge_queue') IS NOT NULL
--              AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_photo_purge_queue_pair_check') AS het_check_cap,
--            NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '135') AS het_marker_135;           -- t / 1 / t / t / t / t
--     ACL: chạy lại khối V5 của 134 (verify-134.mjs, mốc sau DDL) ⇒ phải ĐẠT như 17/12.
