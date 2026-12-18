-- ============================================================================
-- 135_task_live_photo_public.sql — TASK-CAMERA-1: ảnh chụp trực tiếp lưu ở KHO CHUNG (bucket công khai hiện tại), ảnh SẠCH;
--   dấu giờ / vị trí máy / nhà thuốc lưu trong DB và chỉ ghép trên server khi người có quyền xem / tải qua app.
-- Chạy SAU 134 (đã chạy prod 17/12/2026 16:23 UTC, VERIFY đạt). KHÔNG sửa / chạy lại 134.
--
-- Contract: planning/reviews/2026-12-18-task-camera-public-photo-gps-pm.md (PM 18/12/2026, thay phần kho riêng tư + cách đóng dấu
--   của các review trước; giữ các tiêu chí còn lại của Q-242 r2.1). Không đối chiếu khoảng cách nhà thuốc.
--
-- Nội dung:
--   1. Bảng task_photo_stamps (1 dòng / ảnh, khoá = ID ảnh): chuỗi vị trí ĐÃ ĐỊNH DẠNG (5 chữ số thập phân — đúng độ chính xác
--      hiển thị trên dấu) + nhãn nhà thuốc ĐƯỢC GIAO tại lúc chụp. Do rpc_task_photo_reserve tự dựng từ mẫu vị trí đã kiểm + dữ
--      liệu task, trong CÙNG giao dịch cấp chỗ — không nhận chuỗi dấu từ client. Bất biến sau khi cấp (trigger chặn UPDATE).
--      RLS bật, KHÔNG policy; anon / authenticated không có quyền nào; service_role chỉ SELECT (route đọc dấu sau khi kiểm quyền).
--      Không có toạ độ dạng số ở bất kỳ bảng nào; GPS không vào task_uploaded_files, output_data hay task_logs.
--   2. Dấu kho mới 'gcs-pub-live' cho dòng ảnh trực tiếp (task_uploaded_files.bucket), tách khỏi 'gcs-private' của 134:
--        ràng buộc task_uploaded_files_live_check — dòng ảnh trực tiếp phải mang 'gcs-pub-live'; dòng thường không mang dấu nào
--        trong hai dấu;
--        trigger task_photo_guard_files — phiên người dùng không tự khai dòng mang một trong hai dấu.
--   3. Hàng đợi xoá object: thêm cột bucket (chỉ 'gcs-pub-live') + task_id / file_id / object_generation / thumb_generation
--      (CAM135-DEL, PM 18/12): trigger AFTER DELETE ghi object key + dấu kho + ID task / file gốc + phiên bản đã ghim của dòng bị
--      xoá; CHECK task_photo_purge_queue_pair_check — cặp key khớp đúng task / file, cùng phần ngẫu nhiên, đúng hai hậu tố, phiên
--      bản cùng có / cùng vắng và là số. Cron xoá object bằng ifGenerationMatch theo các cột này, không dùng ID hàng đợi.
--      Dòng ảnh trực tiếp (task_uploaded_files_live_check) cũng phải mang cặp key khớp (task_id, id) và phiên bản dạng số.
--   4. Vòng đời dấu: ảnh NHÁP bị cron dọn (đặt deleted_at khi linked_at IS NULL) ⇒ xoá dòng dấu cùng lúc (trigger). Ảnh đã nộp giữ
--      dấu theo vòng đời kết quả; xoá task ⇒ ON DELETE CASCADE xoá dòng ảnh ⇒ CASCADE xoá dấu.
--   5. RPC:
--        rpc_task_photo_reserve — chữ ký MỚI (thêm p_latitude, p_longitude); DROP chữ ký 9 tham số của 134. Chỉ nhận
--          p_rule_version = 'live_geo_v1.r3' (luồng ảnh sạch) — client cũ ⇒ code RELOAD, không cấp chỗ. Key phải đúng mẫu
--          task-photos/<task>/<file>/<16 hex>_(orig|thumb).jpg. Ghi dòng ảnh ('gcs-pub-live') + dòng dấu trong một giao dịch.
--                                                                                                       service_role ✓
--        rpc_task_photo_complete — CREATE OR REPLACE (cùng chữ ký 134): thêm điều kiện dòng ảnh là 'gcs-pub-live', đúng phiên bản
--          luồng r3, có dòng dấu và phiên bản object dạng số (1–20 chữ số).                            service_role ✓
--      rpc_submit_task_result / discard / cleanup_claim / set_schedule_photo_policy KHÔNG đổi (giữ nguyên thân 134).
--
-- KHÔNG BACKFILL, KHÔNG di chuyển dữ liệu. Preflight dừng khi gặp dữ liệu Camera ngoài dự kiến (lần chạy đầu: mọi số liệu camera
--   phải = 0 — prod 17/12/2026 V3 = 0/0/0, cờ OFF).
--
-- Phối hợp với app: chạy 135 TRƯỚC khi deploy bản app luồng ảnh sạch. App 479e2cd (cờ OFF) trên DB 135: không gọi reserve (cờ tắt);
--   cron cleanup-uploads 479e2cd vẫn gọi rpc_task_photo_cleanup_claim (không đổi) và đọc hàng đợi (cột mới có DEFAULT / NULL) ⇒ không
--   lỗi; nhánh ghi lượt quét cuối của 479e2cd (không mang task_id / file_id) chỉ chạy khi có ảnh nháp camera — không có khi cờ OFF.
--   App mới trên DB 134: reserve trả PGRST202 (chưa có chữ ký mới) ⇒ không cấp chỗ được — fail-closed; cron cleanup-uploads đọc
--   các cột 135 của hàng đợi ⇒ 42703 ⇒ phần ảnh trực tiếp báo query_error (HTTP 500, không xoá gì) cho tới khi chạy 135. Vì vậy
--   giữ đúng thứ tự: chạy 135 TRƯỚC khi deploy app mới.
--
-- Khoá: lấy ACCESS EXCLUSIVE trên task_uploaded_files + task_photo_purge_queue NGAY ĐẦU giao dịch (không nâng khoá dần ⇒ không
--   deadlock với lượt nộp đang đọc rồi ghi bảng ảnh); thay CHECK quét bảng một lượt (≈ 31 nghìn dòng / 23 MB, đo 17/12/2026) ⇒
--   ước lượng dưới 1 giây; hàng đợi rỗng. lock_timeout 3 s — hết giờ chờ khoá thì giao dịch huỷ, không đổi gì, chạy lại được.
--
-- Idempotent: chạy lại an toàn (CREATE TABLE / ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT / TRIGGER IF EXISTS rồi tạo lại, DROP
--   FUNCTION IF EXISTS chữ ký cũ, CREATE OR REPLACE, REVOKE / GRANT lặp lại được, ON CONFLICT DO NOTHING).
-- Preflight: role superuser / BYPASSRLS; có 134, không có bản số > 135; hàm nộp vẫn là bản 134 (md5); không có hàm *photo* chữ ký
--   lạ; lần chạy đầu không có dữ liệu camera nào.
--
-- ROLLBACK: supabase/migrations/rollback/135_task_live_photo_public_rollback.sql — TỪ CHỐI khi đã có dòng ảnh 'gcs-pub-live',
--   dòng dấu, hàng đợi còn dòng hoặc task / lịch / lượt sinh 'live_geo_v1' (dữ liệu đã phát sinh ⇒ chỉ sửa tiến; tắt cờ app).
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.task_uploaded_files, public.task_photo_purge_queue IN ACCESS EXCLUSIVE MODE;

-- ── Preflight ────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_md5   text;
  v_first boolean := NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '135');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)) THEN
    RAISE EXCEPTION '135: role % không phải superuser / BYPASSRLS — hàm SECURITY DEFINER tạo ra sẽ không đọc được bảng dưới RLS', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.app_migrations WHERE version = '134') THEN
    RAISE EXCEPTION '135: thiếu migration 134 — chạy đúng thứ tự';
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_migrations WHERE (CASE WHEN version ~ '^[0-9]+$' THEN version::int END) > 135) THEN
    RAISE EXCEPTION '135: DB đã có migration số > 135 — dừng';
  END IF;
  IF to_regclass('public.task_photo_purge_queue') IS NULL
     OR to_regprocedure('public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)') IS NULL THEN
    RAISE EXCEPTION '135: thiếu đối tượng của 134 (hàng đợi / rpc_task_photo_complete) — dừng';
  END IF;
  -- Hàm nộp phải còn đúng bản 134 (135 không đổi hàm này nhưng dựa vào nhánh live của nó).
  SELECT md5(replace(p.prosrc, E'\r', '')) INTO v_md5 FROM pg_catalog.pg_proc p
   WHERE p.oid = to_regprocedure('public.rpc_submit_task_result(uuid, jsonb, uuid)');
  IF v_md5 IS DISTINCT FROM 'f7984b7e368483150878f5d477a8f2f2' THEN
    RAISE EXCEPTION '135: rpc_submit_task_result không còn là bản 134 (md5 %) — dừng, báo Dev', v_md5;
  END IF;
  -- Hàm cùng tên với chữ ký lạ ⇒ dừng (không tạo overload mơ hồ cho PostgREST). Chữ ký hợp lệ: reserve 9 tham số (134) hoặc
  -- 11 tham số (135, chạy lại).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('rpc_task_photo_reserve', 'rpc_task_photo_complete')
              AND p.oid NOT IN (
                COALESCE(to_regprocedure('public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text)')::oid, 0),
                COALESCE(to_regprocedure('public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, double precision, double precision, text)')::oid, 0),
                COALESCE(to_regprocedure('public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)')::oid, 0))) THEN
    RAISE EXCEPTION '135: đã có hàm rpc_task_photo_* với chữ ký lạ — dừng';
  END IF;
  -- Dữ liệu Camera ngoài dự kiến (PM 18/12 §2.3): lần chạy đầu mọi số liệu camera phải = 0 (cờ OFF, chưa pilot).
  IF v_first AND (
       EXISTS (SELECT 1 FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL OR bucket IN ('gcs-private', 'gcs-pub-live'))
    OR EXISTS (SELECT 1 FROM public.task_photo_purge_queue)
    OR EXISTS (SELECT 1 FROM public.tasks WHERE photo_policy <> 'standard')
    OR EXISTS (SELECT 1 FROM public.task_schedules WHERE photo_policy <> 'standard')
    OR EXISTS (SELECT 1 FROM public.task_generation_runs WHERE photo_policy IS NOT NULL AND photo_policy <> 'standard')) THEN
    RAISE EXCEPTION '135: đã có dữ liệu Camera (ảnh / hàng đợi / task / lịch / lượt sinh live_geo_v1) trước khi chạy 135 — dừng, báo Dev';
  END IF;
  -- Chạy lại: không được có dòng ảnh trực tiếp mang dấu kho riêng tư cũ.
  IF EXISTS (SELECT 1 FROM public.task_uploaded_files WHERE bucket = 'gcs-private') THEN
    RAISE EXCEPTION '135: có dòng bucket = gcs-private — dữ liệu lạ, dừng';
  END IF;
END $$;

-- ── 1. Dấu ảnh ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.task_photo_stamps (
  file_id       uuid PRIMARY KEY REFERENCES public.task_uploaded_files(id) ON DELETE CASCADE,
  location_text text NOT NULL,
  store_label   text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_photo_stamps_location_check CHECK (location_text ~ '^-?[0-9]{1,2}\.[0-9]{5}, -?[0-9]{1,3}\.[0-9]{5}$'),
  CONSTRAINT task_photo_stamps_store_check CHECK (length(store_label) BETWEEN 1 AND 300 AND store_label !~ '[\r\n]')
);
ALTER TABLE public.task_photo_stamps ENABLE ROW LEVEL SECURITY;   -- KHÔNG policy: anon / authenticated không đọc / ghi được
COMMENT ON TABLE public.task_photo_stamps IS 'TASK-CAMERA-1 (mig 135): dấu của ảnh chụp trực tiếp — vị trí máy đã định dạng + nhà thuốc được giao lúc chụp. Chỉ rpc_task_photo_reserve ghi; bất biến; chỉ server đọc sau khi kiểm quyền xem kết quả';

CREATE OR REPLACE FUNCTION public.task_photo_stamp_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'Dấu ảnh không sửa được sau khi cấp' USING ERRCODE = '42501';
END $$;
DROP TRIGGER IF EXISTS trg_task_photo_stamp_guard ON public.task_photo_stamps;
CREATE TRIGGER trg_task_photo_stamp_guard BEFORE UPDATE ON public.task_photo_stamps
  FOR EACH ROW EXECUTE FUNCTION public.task_photo_stamp_guard();

-- ── 2. Dấu kho mới trên dòng ảnh ────────────────────────────────────────────
ALTER TABLE public.task_uploaded_files DROP CONSTRAINT IF EXISTS task_uploaded_files_live_check;
ALTER TABLE public.task_uploaded_files ADD CONSTRAINT task_uploaded_files_live_check CHECK (
  CASE WHEN photo_policy IS NULL THEN
    -- Dòng thường (thư viện / file / video): không mang metadata trực tiếp, không mang dấu kho của ảnh trực tiếp (cũ hay mới).
    COALESCE(bucket NOT IN ('gcs-private', 'gcs-pub-live'), true)
    AND rule_version IS NULL AND capture_status IS NULL AND captured_at IS NULL AND location_at IS NULL
    AND received_at IS NULL AND expires_at IS NULL AND completed_at IS NULL AND accuracy_m IS NULL
    AND object_generation IS NULL AND thumb_generation IS NULL AND discarded_at IS NULL
  ELSE
    -- COALESCE(…, false): CHECK coi NULL là ĐẠT — cột nào trong nhánh này NULL thì cả biểu thức phải KHÔNG đạt.
    COALESCE(
      photo_policy = 'live_geo_v1' AND bucket = 'gcs-pub-live' AND rule_version IS NOT NULL
      AND capture_status IN ('reserved', 'completed') AND uploaded_by IS NOT NULL AND thumbnail_path IS NOT NULL
      AND captured_at IS NOT NULL AND location_at IS NOT NULL AND received_at IS NOT NULL AND expires_at > received_at
      AND location_at <= captured_at AND captured_at - location_at <= interval '30 seconds'
      AND accuracy_m > 0 AND accuracy_m < 'Infinity'::double precision
      AND ((capture_status = 'completed') = (completed_at IS NOT NULL))
      AND (capture_status = 'reserved' OR (object_generation IS NOT NULL AND thumb_generation IS NOT NULL AND size_bytes > 0 AND thumb_size_bytes > 0))
      -- CAM135-DEL: cặp key khớp đúng (task_id, id) — task-photos/<task>/<file>/<16 hex>_orig.jpg + cùng phần ngẫu nhiên _thumb.jpg;
      -- phiên bản object cùng có / cùng vắng và là số (truyền nguyên chuỗi vào ifGenerationMatch khi xoá).
      AND task_id IS NOT NULL
      AND path ~ ('^task-photos/' || task_id::text || '/' || id::text || '/[0-9a-f]{16}_orig\.jpg$')
      AND thumbnail_path = left(path, length(path) - 9) || '_thumb.jpg'
      AND ((object_generation IS NULL) = (thumb_generation IS NULL))
      AND (object_generation IS NULL OR (object_generation ~ '^[0-9]{1,20}$' AND thumb_generation ~ '^[0-9]{1,20}$')),
      false)
  END);

CREATE OR REPLACE FUNCTION public.task_photo_guard_files() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.photo_policy IS NOT NULL OR NEW.bucket IN ('gcs-private', 'gcs-pub-live') OR NEW.capture_status IS NOT NULL OR NEW.rule_version IS NOT NULL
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

-- ── 3. Hàng đợi xoá object: ghi dấu kho ──────────────────────────────────────
ALTER TABLE public.task_photo_purge_queue ADD COLUMN IF NOT EXISTS bucket text NOT NULL DEFAULT 'gcs-pub-live';
ALTER TABLE public.task_photo_purge_queue DROP CONSTRAINT IF EXISTS task_photo_purge_queue_bucket_check;
ALTER TABLE public.task_photo_purge_queue ADD CONSTRAINT task_photo_purge_queue_bucket_check CHECK (bucket = 'gcs-pub-live');
-- CAM135-DEL: liên kết đáng tin cậy qua hàng đợi — ID task / file GỐC + phiên bản đã ghim (NULL = nháp chưa từng complete).
ALTER TABLE public.task_photo_purge_queue ADD COLUMN IF NOT EXISTS task_id uuid;
ALTER TABLE public.task_photo_purge_queue ADD COLUMN IF NOT EXISTS file_id uuid;
ALTER TABLE public.task_photo_purge_queue ADD COLUMN IF NOT EXISTS object_generation text;
ALTER TABLE public.task_photo_purge_queue ADD COLUMN IF NOT EXISTS thumb_generation text;
ALTER TABLE public.task_photo_purge_queue DROP CONSTRAINT IF EXISTS task_photo_purge_queue_pair_check;
ALTER TABLE public.task_photo_purge_queue ADD CONSTRAINT task_photo_purge_queue_pair_check CHECK (COALESCE(
  task_id IS NOT NULL AND file_id IS NOT NULL AND thumbnail_path IS NOT NULL
  AND path ~ ('^task-photos/' || task_id::text || '/' || file_id::text || '/[0-9a-f]{16}_orig\.jpg$')
  AND thumbnail_path = left(path, length(path) - 9) || '_thumb.jpg'
  AND ((object_generation IS NULL) = (thumb_generation IS NULL))
  AND (object_generation IS NULL OR (object_generation ~ '^[0-9]{1,20}$' AND thumb_generation ~ '^[0-9]{1,20}$')),
  false));
COMMENT ON TABLE public.task_photo_purge_queue IS 'TASK-CAMERA-1: object key ảnh trực tiếp (kho chung, dấu gcs-pub-live — mig 135) + ID task / file gốc + phiên bản đã ghim, đang chờ cron cleanup-uploads xoá có điều kiện (chỉ service_role)';

CREATE OR REPLACE FUNCTION public.task_photo_queue_purge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.task_photo_purge_queue (bucket, task_id, file_id, path, thumbnail_path, object_generation, thumb_generation)
  VALUES (OLD.bucket, OLD.task_id, OLD.id, OLD.path, OLD.thumbnail_path, OLD.object_generation, OLD.thumb_generation);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_task_photo_queue_purge ON public.task_uploaded_files;
CREATE TRIGGER trg_task_photo_queue_purge AFTER DELETE ON public.task_uploaded_files
  FOR EACH ROW WHEN (OLD.bucket = 'gcs-pub-live' AND OLD.path IS NOT NULL)
  EXECUTE FUNCTION public.task_photo_queue_purge();

-- ── 4. Vòng đời dấu: ảnh nháp đã dọn object ⇒ xoá dấu ───────────────────────
-- Cron đặt deleted_at cho ảnh nháp (linked_at IS NULL) SAU khi đã xoá object. Ảnh đã gắn kết quả không bao giờ vào nhánh này.
-- SECURITY DEFINER: service_role không có quyền DELETE trên task_photo_stamps.
CREATE OR REPLACE FUNCTION public.task_photo_stamp_drop() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  DELETE FROM public.task_photo_stamps WHERE file_id = NEW.id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_task_photo_stamp_drop ON public.task_uploaded_files;
CREATE TRIGGER trg_task_photo_stamp_drop AFTER UPDATE OF deleted_at ON public.task_uploaded_files
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.linked_at IS NULL AND NEW.photo_policy IS NOT NULL)
  EXECUTE FUNCTION public.task_photo_stamp_drop();

-- ── 5a. Cấp chỗ cho một ảnh đã chụp (server action gọi bằng service_role) ────
DROP FUNCTION IF EXISTS public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, text);
CREATE OR REPLACE FUNCTION public.rpc_task_photo_reserve(
  p_user_id         uuid,
  p_task_id         uuid,
  p_file_id         uuid,
  p_path            text,
  p_thumbnail_path  text,
  p_captured_at     timestamptz,
  p_location_at     timestamptz,
  p_latitude        double precision,
  p_longitude       double precision,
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
  v_location   text;
  v_label      text;
BEGIN
  -- Luồng ảnh sạch (PM 18/12): chỉ nhận đúng phiên bản quy tắc r3. Trình duyệt bản cũ (in dấu vào ảnh) ⇒ không cấp chỗ.
  IF p_rule_version IS DISTINCT FROM 'live_geo_v1.r3' THEN
    RETURN jsonb_build_object('error', 'Ứng dụng vừa được cập nhật — vui lòng tải lại trang rồi chụp lại', 'code', 'RELOAD');
  END IF;
  IF p_user_id IS NULL OR p_task_id IS NULL OR p_file_id IS NULL OR p_path IS NULL OR p_thumbnail_path IS NULL
     OR p_captured_at IS NULL OR p_location_at IS NULL OR p_accuracy_m IS NULL OR p_latitude IS NULL OR p_longitude IS NULL THEN
    RETURN jsonb_build_object('error', 'Thiếu dữ liệu ảnh', 'code', 'BAD_INPUT');
  END IF;
  IF NOT (p_accuracy_m > 0 AND p_accuracy_m < 'Infinity'::double precision)
     OR NOT (p_latitude BETWEEN -90 AND 90) OR NOT (p_longitude BETWEEN -180 AND 180) THEN
    RETURN jsonb_build_object('error', 'Dữ liệu vị trí không hợp lệ', 'code', 'BAD_INPUT');
  END IF;
  -- Bất biến về giờ (server action đã kiểm bằng cùng ngưỡng; đây là lớp chặn thứ hai).
  IF p_captured_at > v_now + interval '60 seconds' OR p_captured_at < v_now - interval '10 minutes'
     OR p_location_at > p_captured_at OR p_captured_at - p_location_at > interval '30 seconds' THEN
    RETURN jsonb_build_object('error', 'Giờ chụp hoặc mẫu vị trí không còn hiệu lực — vui lòng chụp lại', 'code', 'BAD_TIME');
  END IF;
  -- Key do server cấp, đúng mẫu: task-photos/<task>/<file>/<16 hex>_orig.jpg | _thumb.jpg (cùng phần ngẫu nhiên).
  v_prefix := 'task-photos/' || p_task_id::text || '/' || p_file_id::text || '/';
  IF left(p_path, length(v_prefix)) <> v_prefix OR left(p_thumbnail_path, length(v_prefix)) <> v_prefix
     OR substr(p_path, length(v_prefix) + 1) !~ '^[0-9a-f]{16}_orig\.jpg$'
     OR substr(p_thumbnail_path, length(v_prefix) + 1) !~ '^[0-9a-f]{16}_thumb\.jpg$'
     OR left(substr(p_path, length(v_prefix) + 1), 16) <> left(substr(p_thumbnail_path, length(v_prefix) + 1), 16) THEN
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

  -- Quyền nộp: cùng điều kiện với rpc_submit_task_result (134) — chỉ nhận khi ĐÚNG tường minh (store_id NULL không lọt).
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

  IF v_task.resubmit_requested_at IS NOT NULL AND p_captured_at <= v_task.resubmit_requested_at THEN
    RETURN jsonb_build_object('error', 'Ảnh này chụp trước yêu cầu làm lại — vui lòng chụp ảnh mới', 'code', 'BEFORE_RESUBMIT');
  END IF;

  -- TODO(Q-242): 200 lượt / người / task / 24 giờ, tính cả ảnh đã bỏ hoặc hết hạn.
  SELECT count(*) INTO v_attempts FROM public.task_uploaded_files f
   WHERE f.task_id = p_task_id AND f.uploaded_by = p_user_id AND f.photo_policy IS NOT NULL
     AND f.created_at > v_now - interval '24 hours';
  IF v_attempts >= 200 THEN
    RETURN jsonb_build_object('error', 'Bạn đã chụp quá nhiều ảnh cho task này trong 24 giờ — vui lòng báo quản trị', 'code', 'TOO_MANY_ATTEMPTS');
  END IF;

  SELECT count(*) INTO v_open FROM public.task_uploaded_files f
   WHERE f.task_id = p_task_id AND f.uploaded_by = p_user_id AND f.photo_policy IS NOT NULL
     AND f.linked_at IS NULL AND f.deleted_at IS NULL AND f.discarded_at IS NULL
     AND f.expires_at > v_now
     AND (v_task.resubmit_requested_at IS NULL
          OR (f.received_at > v_task.resubmit_requested_at AND f.captured_at > v_task.resubmit_requested_at));
  IF v_open >= 50 THEN
    RETURN jsonb_build_object('error', 'Tối đa 50 ảnh cho một lần nộp', 'code', 'TOO_MANY');
  END IF;

  -- Dấu do DB dựng: vị trí 5 chữ số thập phân (độ chính xác hiển thị), nhà thuốc ĐƯỢC GIAO của task tại lúc cấp chỗ.
  v_location := to_char(round(p_latitude::numeric, 5), 'FM990.00000') || ', ' || to_char(round(p_longitude::numeric, 5), 'FM9990.00000');
  SELECT NULLIF(concat_ws(' · ',
           NULLIF(btrim(regexp_replace(s.code, '\s+', ' ', 'g')), ''),
           NULLIF(btrim(regexp_replace(s.name, '\s+', ' ', 'g')), '')), '')
    INTO v_label FROM public.stores s WHERE s.id = v_task.store_id;
  v_label := left(COALESCE(v_label, '—'), 300);

  -- TODO(Q-242): hạn ảnh nháp 24 giờ từ giờ DB cấp chỗ.
  v_expires := v_now + interval '24 hours';
  INSERT INTO public.task_uploaded_files (
    id, task_id, bucket, path, thumbnail_path, mime_type, size_bytes, uploaded_by,
    photo_policy, rule_version, capture_status, captured_at, location_at, received_at, expires_at, accuracy_m)
  VALUES (
    p_file_id, p_task_id, 'gcs-pub-live', p_path, p_thumbnail_path, 'image/jpeg', 0, p_user_id,
    'live_geo_v1', p_rule_version, 'reserved', p_captured_at, p_location_at, v_now, v_expires, p_accuracy_m);
  INSERT INTO public.task_photo_stamps (file_id, location_text, store_label) VALUES (p_file_id, v_location, v_label);

  RETURN jsonb_build_object('success', true, 'file_id', p_file_id, 'received_at', v_now, 'expires_at', v_expires);
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('error', 'Ảnh đã được ghi nhận — vui lòng thử lại', 'code', 'DUPLICATE');
  -- Vi phạm CHECK (dòng ảnh / dòng dấu): trả lỗi chung, KHÔNG để lỗi nổi lên — DETAIL "Failing row contains (…)" sẽ mang chuỗi vị trí
  -- vào log Postgres / PostgREST.
  WHEN check_violation THEN
    RETURN jsonb_build_object('error', 'Dữ liệu ảnh không hợp lệ — vui lòng chụp lại', 'code', 'BAD_INPUT');
END;
$$;

-- ── 5b. Xác nhận hai object đã lên kho ───────────────────────────────────────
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
  -- CAM135-DEL: phiên bản object là số nguyên dạng chuỗi (được dùng nguyên văn trong ifGenerationMatch khi xoá).
  IF p_generation !~ '^[0-9]{1,20}$' OR p_thumb_generation !~ '^[0-9]{1,20}$' THEN
    RETURN jsonb_build_object('error', 'Phiên bản ảnh không hợp lệ', 'code', 'BAD_INPUT');
  END IF;
  SELECT * INTO v_f FROM public.task_uploaded_files WHERE id = p_file_id FOR UPDATE;
  IF NOT FOUND OR v_f.photo_policy IS NULL OR v_f.uploaded_by IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('error', 'Không tìm thấy ảnh', 'code', 'NO_FILE');
  END IF;
  -- 135: chỉ ảnh của luồng ảnh sạch ở kho chung, có dấu do DB dựng.
  IF v_f.bucket IS DISTINCT FROM 'gcs-pub-live' OR v_f.rule_version IS DISTINCT FROM 'live_geo_v1.r3' THEN
    RETURN jsonb_build_object('error', 'Ứng dụng vừa được cập nhật — vui lòng tải lại trang rồi chụp lại', 'code', 'RELOAD');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.task_photo_stamps s WHERE s.file_id = p_file_id) THEN
    RETURN jsonb_build_object('error', 'Không tìm thấy ảnh', 'code', 'NO_STAMP');
  END IF;
  IF v_f.deleted_at IS NOT NULL OR v_f.discarded_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Ảnh đã bị bỏ hoặc hết hạn — vui lòng chụp lại', 'code', 'GONE');
  END IF;
  IF v_f.linked_at IS NULL AND v_f.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('error', 'Ảnh đã quá hạn 24 giờ — vui lòng chụp lại', 'code', 'EXPIRED');
  END IF;
  IF v_f.capture_status = 'completed' THEN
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

-- ── Quyền — REVOKE đích danh rồi GRANT đúng role (AGENTS.md §4.2) ─────────────
REVOKE ALL ON FUNCTION
  public.task_photo_stamp_guard(), public.task_photo_stamp_drop(), public.task_photo_queue_purge(), public.task_photo_guard_files(),
  public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, double precision, double precision, text),
  public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.rpc_task_photo_reserve(uuid, uuid, uuid, text, text, timestamptz, timestamptz, double precision, double precision, double precision, text),
  public.rpc_task_photo_complete(uuid, uuid, bigint, bigint, text, text, integer, integer)
  TO service_role;
-- Bảng mới: default privileges của prod tự cấp ALL cho anon / authenticated ⇒ thu hồi đích danh. Server chỉ ĐỌC dấu.
REVOKE ALL ON TABLE public.task_photo_stamps FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.task_photo_stamps TO service_role;

INSERT INTO public.app_migrations (version, name, notes)
VALUES ('135', 'task_live_photo_public',
        'TASK-CAMERA-1 (PM 18/12): anh chup truc tiep o kho chung, anh sach; task_photo_stamps (vi tri da dinh dang + nha thuoc, bat bien, chi service_role doc); dau kho gcs-pub-live trong constraint / trigger / hang doi; hang doi mang task_id / file_id / generation + CHECK khop cap (CAM135-DEL); rpc_task_photo_reserve chu ky moi (lat/lng, chi nhan live_geo_v1.r3); rpc_task_photo_complete doi dau kho + dau anh. Khong doi rpc_submit_task_result')
ON CONFLICT (version) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ── TRƯỚC KHI CHẠY (CHỈ ĐỌC) ────────────────────────────────────────────────────────────────────────────────────
-- T1) Dữ liệu camera (kỳ vọng mọi số = 0; khác 0 thì preflight RAISE):
--     SELECT (SELECT count(*) FROM public.task_uploaded_files WHERE photo_policy IS NOT NULL OR bucket IN ('gcs-private', 'gcs-pub-live')) AS anh,
--            (SELECT count(*) FROM public.task_photo_purge_queue) AS hang_doi,
--            (SELECT count(*) FROM public.tasks WHERE photo_policy <> 'standard') AS task_live,
--            (SELECT count(*) FROM public.task_schedules WHERE photo_policy <> 'standard') AS lich_live,
--            (SELECT count(*) FROM public.task_generation_runs WHERE photo_policy IS NOT NULL AND photo_policy <> 'standard') AS luot_live;
-- T2) Hàm nộp còn bản 134: SELECT md5(replace(prosrc, E'\r', '')) FROM pg_proc
--       WHERE oid = 'public.rpc_submit_task_result(uuid, jsonb, uuid)'::regprocedure;                 -- f7984b7e368483150878f5d477a8f2f2
--
-- ── VERIFY (chạy sau COMMIT, CHỈ ĐỌC) ──────────────────────────────────────────────────────────────────────────
-- W1) SELECT version FROM public.app_migrations WHERE version IN ('134', '135') ORDER BY 1;                         -- 2 dòng
-- W2) Bảng dấu: RLS t · 0 policy · anon / authenticated không quyền nào · service_role SELECT t, INSERT / UPDATE / DELETE f:
--     SELECT c.relrowsecurity, (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'task_photo_stamps'),
--            has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'),
--            has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'),
--            has_table_privilege('service_role', c.oid, 'SELECT'),
--            has_table_privilege('service_role', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
--       FROM pg_class c WHERE c.oid = 'public.task_photo_stamps'::regclass;                                         -- t/0/f/f/t/f
-- W3) MA TRẬN ACL hàm của 135 (gate bắt buộc, AGENTS §4.2) — lưu nguyên kết quả vào report:
--     SELECT p.oid::regprocedure AS fn, p.prosecdef AS secdef,
--            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
--            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
--            has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role, p.proconfig
--       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
--        AND p.proname IN ('rpc_task_photo_reserve', 'rpc_task_photo_complete', 'task_photo_stamp_guard', 'task_photo_stamp_drop',
--                          'task_photo_queue_purge', 'task_photo_guard_files') ORDER BY 1;
--     Kỳ vọng 6 dòng: rpc_task_photo_reserve (11 tham số) / rpc_task_photo_complete  secdef t · f / f / t;
--                     task_photo_stamp_drop, task_photo_queue_purge                      secdef t · f / f / f;
--                     task_photo_stamp_guard, task_photo_guard_files                     secdef f · f / f / f;
--                     proconfig mọi dòng có search_path=public.
--     SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'rpc_task_photo_reserve';   -- 1
-- W4) Ràng buộc / trigger:
--     SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('task_uploaded_files_live_check',
--       'task_photo_purge_queue_bucket_check', 'task_photo_purge_queue_pair_check', 'task_photo_stamps_location_check',
--       'task_photo_stamps_store_check') ORDER BY 1;                                                                       -- 5 dòng, t
--     SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'task_photo_purge_queue'
--        AND column_name IN ('bucket', 'task_id', 'file_id', 'object_generation', 'thumb_generation');                 -- 5
--     SELECT tgname, tgenabled FROM pg_trigger WHERE tgname IN ('trg_task_photo_stamp_guard', 'trg_task_photo_stamp_drop',
--       'trg_task_photo_queue_purge') ORDER BY 1;                                                                        -- 3 dòng, O
--     Bản đầy đủ (W1–W7, tự so kỳ vọng, lưu JSON): C:/circa-gate-logs/task-camera-1/rollout/verify-135.mjs (chỉ đọc qua pg-meta).
-- W5) Hàm nộp vẫn bản 134 (md5 f7984b7e…) — 135 không đổi.
