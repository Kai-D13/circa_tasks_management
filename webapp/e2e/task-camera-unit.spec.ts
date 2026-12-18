import { test, expect } from '@playwright/test'
import {
  LIVE_GEO, LIVE_GEO_RULE_VERSION, PHOTO_CONFIG_ERROR_NO_IMAGE, PHOTO_CONFIG_ERROR_PREFIX, SAMPLE_PROBLEM_VI,
  captureTimeProblem, clocksDiverged, fitWithin, formatAccuracy, formatCoords, formatStampTime, isLivePhotoPolicy, layoutStamp,
  liveOutputProblem, makeServerClock, normalizePhotoPolicy, photoPolicyConfigError, resolveRunPhotoPin, sampleAgeMs, sampleProblem,
  sampleReceiptLagMs, serverNowAt, stampLines, taskResultRefPrefix, wrapLine,
  type LocationSample,
} from '../lib/tasks/photoPolicy'
import * as photoPolicy from '../lib/tasks/photoPolicy'

// TASK-CAMERA-1 (Q-242, phạm vi r2.1 — PM 16/12/2026) — luật thuần: mẫu vị trí 30 giây + tuổi mẫu (CAM-04), giờ, dấu ba dòng,
// ghim theo lượt (CAM-01), đủ đầu ra khi nộp (CAM-05). Không DOM, không mạng. Toạ độ trong tệp này là GIẢ.

const sample = (accuracyM: number, ageMs = 1_000, at = { latitude: 10.5, longitude: 106.5 }): LocationSample => ({ ...at, accuracyM, ageMs })

test.describe('TASK-CAMERA-1 · không còn đối chiếu nhà thuốc @desktop', () => {
  test('module luật không còn hàm / hằng tính khoảng cách, bán kính, mốc hay nhãn gần / xa', () => {
    for (const gone of ['haversineM', 'classifyLocation', 'LOCATION_STATUS_VI', 'locationNeedsReview', 'reviewSummary', 'storesMissingAnchor',
      'isValidGeoPoint', 'formatDistance']) expect(gone in photoPolicy, gone).toBe(false)
    for (const key of ['defaultRadiusM', 'goodAccuracyM', 'radiusM']) expect(key in LIVE_GEO, key).toBe(false)
    expect(LIVE_GEO_RULE_VERSION).toBe('live_geo_v1.r3')                  // PM 18/12 — mig 135: ảnh sạch + dấu lưu riêng
  })

  test('hai vị trí máy hợp lệ cách nhau rất xa được xét GIỐNG NHAU (không có nhãn theo vị trí)', () => {
    const a = sample(24, 1_000, { latitude: 10.5, longitude: 106.5 })
    const b = sample(24, 1_000, { latitude: 21.03, longitude: 105.85 })   // cách ~1.100 km
    expect(sampleProblem(a)).toBeNull()
    expect(sampleProblem(b)).toBeNull()
    // Sai số lớn cũng không bị chặn hay gắn cờ — chỉ in đúng con số máy báo.
    expect(sampleProblem(sample(1_500))).toBeNull()
  })
})

test.describe('TASK-CAMERA-1 · mẫu vị trí và tuổi mẫu (CAM-04) @desktop', () => {
  test('mẫu 30 giây: đúng 30.000 ms còn dùng được, quá thì chặn; tuổi âm / NaN / thiếu đều chặn', () => {
    expect(sampleProblem(sample(10, 30_000))).toBeNull()
    expect(sampleProblem(sample(10, 30_001))).toBe('STALE')
    expect(sampleProblem(sample(10, -1))).toBe('BAD_AGE')
    expect(sampleProblem({ ...sample(10), ageMs: Number.NaN })).toBe('NOT_FINITE')
    expect(sampleProblem(null)).toBe('MISSING')
    expect(sampleProblem(undefined)).toBe('MISSING')
  })

  test('mẫu sai miền hoặc sai số không hợp lệ ⇒ chưa lấy được vị trí', () => {
    expect(sampleProblem({ latitude: 91, longitude: 106, accuracyM: 5, ageMs: 0 })).toBe('OUT_OF_RANGE')
    expect(sampleProblem({ latitude: 10, longitude: -181, accuracyM: 5, ageMs: 0 })).toBe('OUT_OF_RANGE')
    expect(sampleProblem({ latitude: 10, longitude: 106, accuracyM: 0, ageMs: 0 })).toBe('BAD_ACCURACY')
    expect(sampleProblem({ latitude: 10, longitude: 106, accuracyM: -3, ageMs: 0 })).toBe('BAD_ACCURACY')
    expect(sampleProblem({ latitude: 10, longitude: 106, accuracyM: Infinity, ageMs: 0 })).toBe('NOT_FINITE')
    expect(sampleProblem({ latitude: '10' as unknown as number, longitude: 106, accuracyM: 5, ageMs: 0 })).toBe('NOT_FINITE')
    for (const k of ['MISSING', 'NOT_FINITE', 'OUT_OF_RANGE', 'BAD_ACCURACY', 'BAD_AGE', 'STALE', 'CLOCK'] as const) expect(SAMPLE_PROBLEM_VI[k]).toBeTruthy()
  })

  test('độ trễ nhận mẫu = đồng hồ MÁY lúc callback − pos.timestamp; máy lệch giờ so với máy chủ không ảnh hưởng', () => {
    const device = Date.UTC(2026, 11, 16, 1, 0, 0)
    expect(sampleReceiptLagMs(device - 4_000, device)).toBe(4_000)
    expect(sampleReceiptLagMs(device, device)).toBe(0)
    // Máy đặt giờ sai 3 tiếng: cả hai mốc cùng lệch ⇒ độ trễ vẫn đúng.
    const skew = 3 * 3600_000
    expect(sampleReceiptLagMs(device - 4_000 + skew, device + skew)).toBe(4_000)
  })

  test('callback trả mẫu 31 giây ⇒ loại NGAY; đúng 30 giây còn hợp lệ', () => {
    const now = 1_800_000_000_000
    const stale = sampleReceiptLagMs(now - 31_000, now)!
    expect(stale).toBe(31_000)
    expect(stale > LIVE_GEO.maxSampleAgeMs).toBe(true)
    expect(sampleProblem(sample(10, stale))).toBe('STALE')
    const edge = sampleReceiptLagMs(now - 30_000, now)!
    expect(edge > LIVE_GEO.maxSampleAgeMs).toBe(false)
    expect(sampleProblem(sample(10, edge))).toBeNull()
  })

  test('mẫu 29 giây lúc nhận + chờ 2 giây rồi mới bấm ⇒ 31 giây tại lúc bấm ⇒ chặn; chờ 1 giây ⇒ đúng 30 giây ⇒ hợp lệ', () => {
    const t = { lagMs: 29_000, perfMs: 5_000 }
    expect(sampleAgeMs(t, 5_000)).toBe(29_000)
    expect(sampleProblem(sample(10, sampleAgeMs(t, 7_000)))).toBe('STALE')
    expect(sampleProblem(sample(10, sampleAgeMs(t, 6_000)))).toBeNull()
    expect(sampleProblem(sample(10, sampleAgeMs(t, 6_001)))).toBe('STALE')
  })

  test('thời điểm của mẫu không đối chiếu được ⇒ null (phải lấy mẫu mới)', () => {
    const now = 1_800_000_000_000
    expect(sampleReceiptLagMs(now + 500, now)).toBe(0)                 // lệch làm tròn mốc giờ trong dung sai 1 giây
    expect(sampleReceiptLagMs(now + 1_000, now)).toBe(0)
    expect(sampleReceiptLagMs(now + 1_001, now)).toBeNull()            // mẫu "đến từ tương lai"
    expect(sampleReceiptLagMs(now + 3600_000, now)).toBeNull()
    for (const bad of [Number.NaN, Infinity, 0, -1, null, undefined, '1']) expect(sampleReceiptLagMs(bad, now)).toBeNull()
    expect(sampleReceiptLagMs(now, Number.NaN)).toBeNull()
  })

  test('đồng hồ máy và đồng hồ đơn điệu lệch nhau quá 2 giây (ngủ máy, phục hồi từ nền, chỉnh giờ) ⇒ bỏ mẫu', () => {
    const t = { perfMs: 10_000, wallMs: 1_800_000_000_000 }
    expect(clocksDiverged(t, 15_000, t.wallMs + 5_000)).toBe(false)
    expect(clocksDiverged(t, 15_000, t.wallMs + 7_000)).toBe(false)     // lệch đúng 2 giây: còn trong dung sai
    expect(clocksDiverged(t, 15_000, t.wallMs + 7_001)).toBe(true)
    // Máy ngủ 5 phút: đồng hồ đơn điệu chỉ trôi 2 giây nhưng giờ máy trôi 302 giây ⇒ tuổi mẫu tính theo đơn điệu là SAI ⇒ bỏ.
    expect(clocksDiverged(t, 12_000, t.wallMs + 302_000)).toBe(true)
    // Người dùng kéo giờ máy lùi lại.
    expect(clocksDiverged(t, 15_000, t.wallMs - 60_000)).toBe(true)
    expect(clocksDiverged(t, 9_000, t.wallMs)).toBe(true)               // đơn điệu đi lùi = dữ liệu hỏng
    expect(clocksDiverged(t, Number.NaN, t.wallMs)).toBe(true)
  })
})

test.describe('TASK-CAMERA-1 · giờ và dấu ảnh @desktop', () => {
  test('giờ in theo GMT+7 cố định, 24 giờ, qua nửa đêm và qua năm', () => {
    expect(formatStampTime(Date.UTC(2026, 11, 16, 1, 42, 15))).toBe('16/12/2026  08:42:15  (GMT+7)')
    expect(formatStampTime(Date.UTC(2026, 11, 16, 17, 0, 0))).toBe('17/12/2026  00:00:00  (GMT+7)')
    expect(formatStampTime(Date.UTC(2026, 11, 31, 18, 30, 5))).toBe('01/01/2027  01:30:05  (GMT+7)')
    expect(formatStampTime(Date.UTC(2026, 11, 16, 6, 5, 9))).toBe('16/12/2026  13:05:09  (GMT+7)')
  })

  test('đồng hồ server: bù nửa vòng mạng, sau đó chỉ cộng thời gian trôi đơn điệu (giờ máy sai không đổi giờ chụp)', () => {
    const c = makeServerClock(1_000_000, 500, 700)!
    expect(serverNowAt(c, 700)).toBe(1_000_100)
    expect(serverNowAt(c, 5_700)).toBe(1_005_100)
    expect(makeServerClock(Number.NaN, 0, 1)).toBeNull()
    expect(makeServerClock(1, 10, 5)).toBeNull()
  })

  test('giờ chụp client khai: quá 60 giây ở tương lai hoặc quá 10 phút trước lúc xác nhận ⇒ từ chối', () => {
    const now = Date.UTC(2026, 11, 16, 2, 0, 0)
    expect(captureTimeProblem(now, now)).toBeNull()
    expect(captureTimeProblem(now + 60_000, now)).toBeNull()
    expect(captureTimeProblem(now + 60_001, now)).toBe('FUTURE')
    expect(captureTimeProblem(now - 600_000, now)).toBeNull()
    expect(captureTimeProblem(now - 600_001, now)).toBe('TOO_OLD')
    for (const bad of [null, '1', 1.5, 0, -5, Number.NaN]) expect(captureTimeProblem(bad, now)).toBe('BAD_TIME')
  })

  test('định dạng: sai số làm tròn lên, toạ độ 5 chữ số', () => {
    expect(formatAccuracy(23.1)).toBe('±24 m')
    expect(formatAccuracy(0.2)).toBe('±1 m')
    expect(formatCoords({ latitude: 10.123456, longitude: 106.1 })).toBe('10.12346, 106.10000')
  })

  test('BA dòng của dấu đúng mẫu work order r2.1; không có dòng khoảng cách / gần / xa', () => {
    const lines = stampLines({
      capturedAtMs: Date.UTC(2026, 11, 16, 1, 42, 15),
      sample: { latitude: 10.12345, longitude: 106.12345, accuracyM: 24 },
      storeCode: 'POSxxxx', storeName: '  Tên   nhà thuốc ',
    })
    expect(lines).toEqual([
      '16/12/2026  08:42:15  (GMT+7)',
      'Vị trí máy  10.12345, 106.12345  ·  ±24 m',
      'Task giao tại POSxxxx · Tên nhà thuốc',
    ])
    expect(lines.join(' ')).not.toMatch(/Cách nhà thuốc|Gần nhà thuốc|Xa nhà thuốc|Chưa xác định/)
    expect(stampLines({ capturedAtMs: 0, sample: { latitude: 1, longitude: 1, accuracyM: 1 }, storeCode: null, storeName: null })[2]).toBe('Task giao tại —')
  })

  test('dấu phản ánh ĐÚNG vị trí của từng ảnh: hai ảnh ở hai nơi khác nhau cho hai dòng vị trí khác nhau, cùng dòng nhà thuốc', () => {
    const base = { capturedAtMs: Date.UTC(2026, 11, 16, 1, 0, 0), storeCode: 'POS9001', storeName: 'Nhà thuốc Thử' }
    const a = stampLines({ ...base, sample: { latitude: 10.5, longitude: 106.5, accuracyM: 12 } })
    const b = stampLines({ ...base, sample: { latitude: 21.03, longitude: 105.85, accuracyM: 48.2 } })
    expect(a[1]).toBe('Vị trí máy  10.50000, 106.50000  ·  ±12 m')
    expect(b[1]).toBe('Vị trí máy  21.03000, 105.85000  ·  ±49 m')
    expect(a[2]).toBe(b[2])
  })

  // Bộ đo giả: mỗi ký tự rộng 0,6 × cỡ chữ (không cần Canvas).
  const measureAt = (fontPx: number, s: string) => Array.from(s).length * fontPx * 0.6
  const LINES = stampLines({
    capturedAtMs: Date.UTC(2026, 11, 16, 1, 42, 15),
    sample: { latitude: 10.12345, longitude: 106.12345, accuracyM: 24 },
    storeCode: 'POS9001', storeName: 'Nhà thuốc Thử Nghiệm Có Tên Rất Dài Để Kiểm Tra Việc Ngắt Dòng Trên Ảnh Dọc Của Điện Thoại',
  })

  test('ngắt dòng: tên dài được ngắt theo từ, không dòng nào vượt bề rộng; từ dài hơn cả dòng bị cắt theo ký tự', () => {
    const m = (s: string) => s.length * 10
    const out = wrapLine('một hai ba bốn năm sáu', 80, m)
    expect(out.join(' ')).toBe('một hai ba bốn năm sáu')
    for (const l of out) expect(m(l)).toBeLessThanOrEqual(80)
    expect(wrapLine('abcdefghijkl', 50, m)).toEqual(['abcde', 'fghij', 'kl'])
    expect(wrapLine('', 50, m)).toEqual([''])
  })

  for (const [name, w, h] of [['ảnh dọc 1080 × 1920', 1080, 1920], ['ảnh ngang 1920 × 1080', 1920, 1080], ['ảnh nhỏ 480 × 640', 480, 640]] as const) {
    test(`bố cục dấu · ${name}: giữ đủ giờ, toạ độ, sai số, nhà thuốc; mọi dòng vừa khung; dải nền không quá nửa ảnh`, () => {
      const lay = layoutStamp(w, h, LINES, measureAt)
      const text = lay.lines.join(' ')
      expect(text).toContain('16/12/2026  08:42:15  (GMT+7)')
      expect(text).toContain('10.12345, 106.12345')
      expect(text).toContain('±24 m')
      expect(text).toContain('Task giao tại POS9001')
      for (const l of lay.lines) expect(measureAt(lay.fontPx, l)).toBeLessThanOrEqual(w - 2 * lay.padding)
      expect(lay.fontPx).toBeGreaterThanOrEqual(11)
      expect(lay.bandHeight).toBe(lay.lines.length * lay.lineHeight + 2 * lay.padding)
      expect(lay.bandHeight).toBeLessThan(h / 2)
    })
  }

  test('tên nhà thuốc quá dài: tối đa 3 dòng, dòng cuối kết thúc bằng dấu ba chấm; hai dòng bắt buộc vẫn nguyên', () => {
    const veryLong = stampLines({
      capturedAtMs: 0, sample: { latitude: 10, longitude: 106, accuracyM: 5 }, storeCode: 'POS9001',
      storeName: Array.from({ length: 60 }, (_, i) => `từ${i}`).join(' '),
    })
    const lay = layoutStamp(480, 640, veryLong, measureAt)
    expect(lay.lines[0]).toBe(veryLong[0])
    expect(lay.lines[1]).toBe(veryLong[1])
    expect(lay.lines.length).toBeLessThanOrEqual(5)
    expect(lay.lines[2].startsWith('Task giao tại POS9001')).toBe(true)
    expect(lay.lines[lay.lines.length - 1].endsWith('…')).toBe(true)
  })

  test('kích thước xuất: cạnh dài tối đa 1.920, giữ tỉ lệ, không phóng to', () => {
    expect(fitWithin(4032, 3024, 1920)).toEqual({ width: 1920, height: 1440 })
    expect(fitWithin(3024, 4032, 1920)).toEqual({ width: 1440, height: 1920 })
    expect(fitWithin(1280, 720, 1920)).toEqual({ width: 1280, height: 720 })
    expect(fitWithin(0, 720, 1920)).toEqual({ width: 0, height: 0 })
  })
})

test.describe('TASK-CAMERA-1 · chính sách ảnh và ghim theo lượt (CAM-01) @desktop', () => {
  test('giá trị lạ / thiếu ⇒ standard; chỉ live_geo_v1 mới là ảnh trực tiếp', () => {
    expect(normalizePhotoPolicy(undefined)).toBe('standard')
    expect(normalizePhotoPolicy('LIVE_GEO_V1')).toBe('standard')
    expect(normalizePhotoPolicy('live_geo_v1')).toBe('live_geo_v1')
    expect(isLivePhotoPolicy('live_geo_v1')).toBe(true)
    expect(isLivePhotoPolicy('standard')).toBe(false)
    expect(isLivePhotoPolicy(null)).toBe(false)
  })

  const fresh = (flagOn: boolean, schedulePolicy: string | null, outputs: string[] | null) =>
    resolveRunPhotoPin({ flagOn, pinned: null, schedulePolicy, templateOutputs: outputs })
  const retry = (flagOn: boolean, photoPolicy: string | null, schedulePolicy: string | null, outputs: string[] | null = ['image']) =>
    resolveRunPhotoPin({ flagOn, pinned: { photoPolicy }, schedulePolicy, templateOutputs: outputs })

  test('lượt MỚI: theo cờ + lịch; không cần toạ độ cửa hàng', () => {
    expect(fresh(true, 'live_geo_v1', ['text', 'image'])).toEqual({ policy: 'live_geo_v1' })
    expect(fresh(false, 'live_geo_v1', ['image'])).toEqual({ policy: 'standard' })           // cờ tắt ⇒ không sinh yêu cầu mới
    expect(fresh(true, 'standard', ['image'])).toEqual({ policy: 'standard' })
    expect(fresh(true, null, ['image'])).toEqual({ policy: 'standard' })
  })

  test('lịch đang yêu cầu nhưng mẫu mất kết quả Ảnh ⇒ LỖI CẤU HÌNH của lịch, KHÔNG hạ ngầm xuống task thường', () => {
    for (const outputs of [['text'], [], null]) {
      const pin = fresh(true, 'live_geo_v1', outputs)
      expect(pin).toEqual({ policy: 'config_error', message: PHOTO_CONFIG_ERROR_NO_IMAGE })
    }
    expect(PHOTO_CONFIG_ERROR_NO_IMAGE.startsWith(PHOTO_CONFIG_ERROR_PREFIX)).toBe(true)
    // Cờ tắt thì lịch không được xét yêu cầu ⇒ không có lỗi cấu hình, lượt mới là task thường (luật r1).
    expect(fresh(false, 'live_geo_v1', ['text'])).toEqual({ policy: 'standard' })
  })

  test('lượt CHẠY LẠI giữ giá trị đã ghim theo CẢ HAI chiều đổi cờ / đổi lịch', () => {
    // Đã ghim trực tiếp: cờ tắt giữa chừng hoặc lịch vừa bị tắt yêu cầu ⇒ các cửa hàng còn lại VẪN là task trực tiếp.
    expect(retry(false, 'live_geo_v1', 'standard')).toEqual({ policy: 'live_geo_v1' })
    expect(retry(true, 'live_geo_v1', 'standard')).toEqual({ policy: 'live_geo_v1' })
    // Đã ghim thường (hoặc cột trống — lượt tạo khi cờ tắt): lịch vừa bật yêu cầu ⇒ lượt này VẪN thường ("áp dụng từ lượt tiếp theo").
    expect(retry(true, 'standard', 'live_geo_v1')).toEqual({ policy: 'standard' })
    expect(retry(true, null, 'live_geo_v1')).toEqual({ policy: 'standard' })
    expect(retry(false, null, 'live_geo_v1')).toEqual({ policy: 'standard' })
    // Đã ghim thường thì mẫu thiếu Ảnh không phải lỗi.
    expect(retry(true, 'standard', 'live_geo_v1', ['text'])).toEqual({ policy: 'standard' })
  })

  test('lượt đã ghim trực tiếp mà mẫu không còn Ảnh ⇒ lỗi cấu hình (không sinh task trực tiếp thiếu ô Ảnh, không hạ xuống thường)', () => {
    expect(retry(true, 'live_geo_v1', 'live_geo_v1', ['text'])).toEqual({ policy: 'config_error', message: PHOTO_CONFIG_ERROR_NO_IMAGE })
    expect(retry(false, 'live_geo_v1', 'standard', null)).toEqual({ policy: 'config_error', message: PHOTO_CONFIG_ERROR_NO_IMAGE })
  })

  test('lịch không có output Ảnh thì không bật được yêu cầu chụp trực tiếp', () => {
    expect(photoPolicyConfigError('live_geo_v1', ['text', 'file'])).toMatch(/Ảnh/)
    expect(photoPolicyConfigError('live_geo_v1', ['image'])).toBeNull()
    expect(photoPolicyConfigError('standard', ['text'])).toBeNull()
  })
})

test.describe('TASK-CAMERA-1 · đủ đầu ra khi nộp task trực tiếp (CAM-05) @desktop', () => {
  const BASE = 'https://storage.googleapis.com/duocsi-circa-vn'
  const TASK = '00000000-0000-4000-8000-00000000c001'
  const OTHER = '00000000-0000-4000-8000-00000000c009'
  const ref = (kind: 'file' | 'video', name: string, task = TASK) => `${BASE}/tasks/${task}/${kind}/${name}`
  const img = [{ fileId: 'x' }]
  const check = (outputs: string[], data: unknown) => liveOutputProblem(outputs, data as Record<string, unknown>, TASK, BASE)

  test('tiền tố tham chiếu của task', () => {
    expect(taskResultRefPrefix(`${BASE}/`, TASK, 'file')).toBe(`${BASE}/tasks/${TASK}/file/`)
    expect(taskResultRefPrefix(BASE, TASK, 'video')).toBe(`${BASE}/tasks/${TASK}/video/`)
  })

  test('bộ nhiều đầu ra hợp lệ ⇒ null', () => {
    expect(check(['image'], { image: img })).toBeNull()
    expect(check(['image', 'text', 'file', 'video'], {
      image: img, text: 'Đã kiểm quầy', file: ref('file', '1765848135000_ab12cd34_bao-cao.pdf'), video: ref('video', '1765848135999_0f0f0f0f_quay.mp4'),
    })).toBeNull()
  })

  test('thiếu đầu ra bắt buộc; ghi chú chỉ có khoảng trắng (kể cả NBSP / zero-width) ⇒ từ chối', () => {
    expect(check(['image', 'text'], { image: img })).toMatch(/Ghi chú/)
    for (const blank of ['', '   ', '\n\t', '  ', '​', '﻿ ']) expect(check(['image', 'text'], { image: img, text: blank }), JSON.stringify(blank)).toMatch(/Ghi chú/)
    expect(check(['image', 'file'], { image: img })).toMatch(/File/)
    expect(check(['image', 'video'], { image: img, video: 123 })).toMatch(/Video/)
    expect(check(['image'], { image: [] })).toMatch(/ít nhất 1 ảnh/)
    expect(check(['image'], {})).toMatch(/ít nhất 1 ảnh/)
    expect(check(['image'], null)).toMatch(/không hợp lệ/)
    expect(check(['image'], [])).toMatch(/không hợp lệ/)
  })

  test('khoá thừa (đầu ra không thuộc task) ⇒ từ chối', () => {
    expect(check(['image'], { image: img, text: 'thừa' })).toMatch(/không thuộc yêu cầu/)
    expect(check(['image', 'text'], { image: img, text: 'ok', file: ref('file', '1765848135000_ab12cd34_a.pdf') })).toMatch(/không thuộc yêu cầu/)
    expect(check(['image'], { image: img, note: 'x' })).toMatch(/không thuộc yêu cầu/)
  })

  test('file / video: tham chiếu của task khác, URL tuỳ ý, sai ô loại, sai định dạng tên ⇒ từ chối', () => {
    const bad = (v: string, kind: 'file' | 'video' = 'file') => check(['image', kind], { image: img, [kind]: v })
    expect(bad(ref('file', '1765848135000_ab12cd34_a.pdf', OTHER))).toMatch(/không hợp lệ/)          // task khác
    expect(bad('https://example.com/a.pdf')).toMatch(/không hợp lệ/)                                    // URL tuỳ ý
    expect(bad(`https://storage.googleapis.com/kho-khac/tasks/${TASK}/file/1765848135000_ab12cd34_a.pdf`)).toMatch(/không hợp lệ/)
    expect(bad(ref('video', '1765848135000_ab12cd34_a.mp4'))).toMatch(/không hợp lệ/)                  // video đặt vào ô file
    expect(bad(ref('file', '1765848135000_ab12cd34_a.pdf'), 'video')).toMatch(/không hợp lệ/)          // file đặt vào ô video
    expect(bad(ref('file', 'a.pdf'))).toMatch(/không hợp lệ/)                                           // không đúng tên do app cấp
    expect(bad(ref('file', '1765848135000_ab12cd34_a.pdf') + '?x=1')).toMatch(/không hợp lệ/)
    expect(bad(ref('file', '../file/1765848135000_ab12cd34_a.pdf'))).toMatch(/không hợp lệ/)
    expect(bad(`/api/tasks/photos/${TASK}`)).toMatch(/không hợp lệ/)
  })

  test('ảnh thư viện đưa qua ô file / video ⇒ từ chối', () => {
    for (const name of ['1765848135000_ab12cd34_anh.jpg', '1765848135000_ab12cd34_anh.JPEG', '1765848135000_ab12cd34_anh.png', '1765848135000_ab12cd34_anh.heic', '1765848135000_ab12cd34_anh.webp']) {
      expect(check(['image', 'file'], { image: img, file: ref('file', name) }), name).toMatch(/không hợp lệ/)
      expect(check(['image', 'video'], { image: img, video: ref('video', name) }), name).toMatch(/không hợp lệ/)
    }
  })

  test('quá 50 ảnh; task có loại đầu ra chưa hỗ trợ ⇒ từ chối', () => {
    expect(check(['image'], { image: Array.from({ length: 51 }, () => ({ fileId: 'x' })) })).toMatch(/Tối đa 50/)
    expect(check(['image'], { image: Array.from({ length: 50 }, () => ({ fileId: 'x' })) })).toBeNull()
    expect(check(['image', 'audio'], { image: img, audio: 'x' })).toMatch(/chưa được hỗ trợ/)
  })
})
