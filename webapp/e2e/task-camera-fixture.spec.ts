import { test, expect, type Page } from '@playwright/test'

// TASK-CAMERA-1 (Q-242, phạm vi r2.1) — luồng chụp trực tiếp trên fixture /login/ui-catalog/task-camera (UI_CATALOG=1, dữ liệu giả,
// mọi lời gọi server được thay bằng bản chạy trong trình duyệt ⇒ 0 request ghi). Camera = thiết bị giả của Chromium; vị trí =
// setGeolocation hoặc bản thay của getCurrentPosition (để dựng mẫu cũ / mẫu sai thời điểm).
// Kiểm: AC02 (không có nguồn ảnh nào ngoài camera, thiếu quyền ⇒ chặn chụp + chặn nộp), AC03 (dấu ba dòng: giờ · vị trí máy +
// sai số · nhà thuốc được giao), AC04 (nhiều ảnh, lỗi / thử lại / huỷ, khoá nộp, chỉ gửi fileId, QLCH chọn người thực hiện),
// AC05 (màn duyệt: giờ chụp + sai số từng ảnh, tải ảnh), AC07 mới (hai vị trí máy rất khác nhau nộp như nhau, không cảnh báo
// khoảng cách; từ chối quyền vị trí hoặc mẫu cũ vẫn bị chặn), CAM-04 (tuổi mẫu), AC01 (ô cấu hình lịch), form sửa task trực tiếp.
// Server không chạy với UI_CATALOG=1 ⇒ cả file tự skip (fixture 404).

const FIX = '/login/ui-catalog/task-camera'
const HERE = { latitude: 10.7774, longitude: 106.7009, accuracy: 20 }
/** Cách HERE hơn 1.100 km — với phạm vi r2.1 không được tạo ra khác biệt nào ngoài chính dòng toạ độ trên ảnh. */
const ELSEWHERE = { latitude: 21.0285, longitude: 105.8542, accuracy: 80 }
const NO_DISTANCE = /Cách nhà thuốc|Gần nhà thuốc|Xa nhà thuốc|Chưa xác định rõ|Cần xem lại vị trí|cảnh báo vị trí|toạ độ mốc/

test.use({
  storageState: { cookies: [], origins: [] },
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
  permissions: ['camera', 'geolocation'],
  geolocation: HERE,
})

type Call = { op: string; fileId?: string; variant?: string; bytes?: number; count?: number; performedBy?: string | null; policy?: string; ageMs?: number; capturedAtMs?: number }
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __liveCalls?: Call[] }).__liveCalls ?? []) as Promise<Call[]>
const ops = async (page: Page, op: string) => (await calls(page)).filter((c) => c.op === op)

const dialog = (page: Page) => page.getByTestId('task-camera-dialog')

/** Mọi request ghi của trang (trừ chính fixture không có) — phải rỗng ở cuối mỗi ca. */
function trackWrites(page: Page): string[] {
  const writes: string[] = []
  page.on('request', (r) => { if (!['GET', 'HEAD', 'OPTIONS'].includes(r.method()) && !r.url().startsWith('blob:')) writes.push(`${r.method()} ${new URL(r.url()).pathname}`) })
  return writes
}

/** Ghi lại mọi dòng chữ được vẽ lên canvas (dấu ảnh) — đọc nội dung dấu mà không cần OCR. */
async function recordStampText(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __stampTexts: string[] }
    w.__stampTexts = []
    const orig = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text: string, ...rest: [number, number, number?]) { w.__stampTexts.push(String(text)); return orig.call(this, text, ...rest) }
  })
}
const stampTexts = (page: Page) => page.evaluate(() => (window as unknown as { __stampTexts: string[] }).__stampTexts)

/**
 * Thay getCurrentPosition: lần gọi thứ n trả mẫu có pos.timestamp = Date.now() − lags[n] (hết danh sách ⇒ dùng phần tử cuối);
 * 'timeout' ⇒ gọi callback lỗi code 3; 'hang' ⇒ không bao giờ trả lời.
 */
async function fakeGeo(page: Page, lags: (number | 'timeout' | 'hang')[], accuracy = 20) {
  await page.addInitScript(({ lags, accuracy }) => {
    let n = 0
    navigator.geolocation.getCurrentPosition = (ok, err) => {
      const lag = lags[Math.min(n++, lags.length - 1)]
      if (lag === 'hang') return
      setTimeout(() => {
        if (lag === 'timeout') { err?.({ code: 3, message: 'timeout', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError); return }
        ok({ coords: { latitude: 10.7774, longitude: 106.7009, accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() - lag } as GeolocationPosition)
      }, 10)
    }
  }, { lags, accuracy })
}

async function open(page: Page, query = '') {
  const res = await page.goto(`${FIX}${query}`)
  test.skip(res?.status() === 404, 'Fixture cần server chạy với UI_CATALOG=1')
  await page.getByTestId('task-camera-fixture').waitFor({ state: 'visible', timeout: 20_000 })
}

async function openCamera(page: Page, state: 'ok' | 'unavailable' = 'ok') {
  await page.getByTestId('live-photo-open').click()
  await expect(dialog(page)).toHaveAttribute('data-camera-state', 'ready', { timeout: 20_000 })
  await expect(dialog(page)).toHaveAttribute('data-location-state', state, { timeout: 20_000 })
}

const coordText = (p: { latitude: number; longitude: number }) => `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`

async function relocate(page: Page, point: { latitude: number; longitude: number; accuracy: number }) {
  await page.context().setGeolocation(point)
  await page.getByTestId('task-camera-relocate').click()
  await expect(page.getByTestId('task-camera-location')).toContainText(coordText(point), { timeout: 20_000 })
  await expect(dialog(page)).toHaveAttribute('data-location-state', 'ok')
}

/** Bấm chụp → màn xem lại (đã in dấu) → "Dùng ảnh"; chờ ảnh vào hàng đợi. */
async function shoot(page: Page) {
  const before = (await ops(page, 'reserve')).length
  await expect(page.getByTestId('task-camera-shutter')).toBeEnabled()
  await page.getByTestId('task-camera-shutter').click()
  await expect(page.getByTestId('task-camera-preview')).toBeVisible()
  await expect(page.getByTestId('task-camera-shot-status')).toContainText('Ảnh đã in giờ chụp, vị trí máy')
  await page.getByTestId('task-camera-use').click()
  await expect.poll(async () => (await ops(page, 'reserve')).length).toBe(before + 1)
  await expect(page.getByTestId('task-camera-shutter')).toBeVisible()   // quay lại xem trực tiếp để chụp tiếp
}

const closeCamera = async (page: Page) => {
  await dialog(page).getByRole('button', { name: 'Đóng camera' }).click()
  await expect(dialog(page)).toHaveCount(0)
}

test.describe('task camera — chụp trực tiếp @mobile', () => {
  test('chỉ có camera trong app: không input tệp, không nhận kéo-thả / dán; chưa có ảnh thì không nộp được', async ({ page }) => {
    const writes = trackWrites(page)
    await open(page)
    const box = page.getByTestId('live-photo-upload')
    await expect(box).toBeVisible()
    await expect(page.locator('input[type="file"]')).toHaveCount(0)
    await expect(page.locator('[capture]')).toHaveCount(0)
    await expect(page.getByTestId('live-photo-open')).toHaveText(/Chụp ảnh có vị trí/)
    await expect(page.getByTestId('live-photo-open')).toBeEnabled()
    await expect(box).toContainText('Chỉ nhận ảnh chụp trực tiếp tại đây')
    await expect(box).toContainText('tên nhà thuốc được giao')
    await expect(box).not.toContainText(NO_DISTANCE)
    await expect(page.getByTestId('task-submit')).toBeDisabled()

    // Thả tệp và dán ảnh vào vùng ảnh: không sinh ảnh nào, không gọi server.
    await box.evaluate((el) => {
      const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'co-san.jpg', { type: 'image/jpeg' })
      const dt = new DataTransfer(); dt.items.add(file)
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }))
    })
    await expect(page.getByTestId('live-photo-done')).toHaveCount(0)
    await expect(page.getByTestId('live-photo-slot')).toHaveCount(0)
    expect(await calls(page)).toEqual([])
    expect(writes).toEqual([])
  })

  test('chụp → xem lại có dấu BA dòng → dùng ảnh → tải thumb rồi ảnh gốc → nộp chỉ gửi fileId; ảnh là JPEG có dải dấu', async ({ page }) => {
    const writes = trackWrites(page)
    await recordStampText(page)
    await open(page)
    await openCamera(page)
    const loc = page.getByTestId('task-camera-location')
    await expect(loc).toContainText('Đã có vị trí')
    await expect(loc).toContainText(`Vị trí máy ${coordText(HERE)} · ±20 m`)
    await expect(dialog(page)).toContainText('Task giao tại QAOS01')
    await expect(dialog(page)).not.toContainText(NO_DISTANCE)

    // Hộp chụp phủ kín màn hình, nút chụp ≥ 44 px, video không phát tiếng và phát nội tuyến (iOS).
    const vp = page.viewportSize()!
    const dbox = (await dialog(page).boundingBox())!
    expect(Math.round(dbox.width)).toBe(vp.width); expect(Math.round(dbox.height)).toBe(vp.height)
    const sbox = (await page.getByTestId('task-camera-shutter').boundingBox())!
    expect(sbox.width).toBeGreaterThanOrEqual(44); expect(sbox.height).toBeGreaterThanOrEqual(44)
    expect(await page.getByTestId('task-camera-video').evaluate((v: HTMLVideoElement) => [v.muted, v.playsInline, v.autoplay, v.videoWidth > 0]))
      .toEqual([true, true, true, true])

    await shoot(page)
    await closeCamera(page)
    await expect(page.getByTestId('live-photo-done')).toHaveCount(1)
    await expect(page.getByTestId('live-photo-meta')).toHaveText(/^\d{2}:\d{2}:\d{2} · ±20 m$/)
    await expect(page.getByTestId('live-photo-upload')).toHaveAttribute('data-busy', '0')
    await expect(page.getByTestId('live-photo-summary')).toHaveText('1/50 ảnh sẵn sàng nộp')
    await expect(page.getByTestId('live-photo-open')).toHaveText(/Chụp thêm ảnh/)

    // Dấu in lên ảnh: đúng ba dòng của work order r2.1 (bản xem trước và bản cuối giống nhau), không có dòng khoảng cách.
    const texts = await stampTexts(page)
    const joined = texts.join(' | ')
    expect(texts.filter((t) => /^\d{2}\/\d{2}\/\d{4} {2}\d{2}:\d{2}:\d{2} {2}\(GMT\+7\)$/.test(t)).length).toBeGreaterThanOrEqual(2)
    expect(texts.filter((t) => t === `Vị trí máy  ${coordText(HERE)}  ·  ±20 m`).length).toBeGreaterThanOrEqual(2)
    expect(joined).toContain('Task giao tại QAOS01 · Nhà thuốc QA Circa')
    expect(joined).not.toMatch(NO_DISTANCE)
    const times = texts.filter((t) => /\(GMT\+7\)$/.test(t))
    expect(new Set(times).size).toBe(1)                                   // bản cuối giữ ĐÚNG giờ chụp của bản xem trước

    const all = await calls(page)
    const reserve = all.filter((c) => c.op === 'reserve')
    expect(reserve).toHaveLength(1)
    expect(reserve[0].ageMs!).toBeGreaterThanOrEqual(0)
    expect(reserve[0].ageMs!).toBeLessThanOrEqual(30_000)
    const uploads = all.filter((c) => c.op === 'upload')
    expect(uploads.map((u) => [u.fileId, u.variant])).toEqual([[reserve[0].fileId, 'thumb'], [reserve[0].fileId, 'orig']])
    expect(uploads[1].bytes!).toBeGreaterThan(uploads[0].bytes!)
    expect(uploads[1].bytes!).toBeLessThanOrEqual(5 * 1024 * 1024)
    expect(all.filter((c) => c.op === 'complete').map((c) => c.fileId)).toEqual([reserve[0].fileId])
    expect(all.map((c) => c.op).indexOf('complete')).toBeGreaterThan(all.map((c) => c.op).lastIndexOf('upload'))

    await expect(page.getByTestId('task-submit')).toBeEnabled()
    await page.getByTestId('task-submit').click()
    const result = page.getByTestId('task-camera-fixture-result')
    await expect(result).toBeVisible()
    expect(await ops(page, 'submit')).toEqual([{ op: 'submit', count: 1, performedBy: null }])
    await expect(result).not.toContainText(NO_DISTANCE)

    // Ảnh đã tải: JPEG thật, cạnh dài ≤ 1.920, góc dưới là dải dấu nền tối.
    await result.getByRole('button').first().click()
    const row = page.getByTestId('live-photo-row')
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('Chụp trực tiếp')
    await expect(row).toContainText('Sai số vị trí ±20 m')
    await expect(row).toContainText(/Chụp \d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}:\d{2}\s+\(GMT\+7\)/)
    await expect(page.getByTestId('live-photo-note')).toContainText('không xác nhận người chụp có mặt tại đó')
    await row.getByRole('button', { name: 'Xem ảnh 1' }).click()
    await expect(page.getByTestId('live-photo-lightbox-meta')).toContainText('Chụp trực tiếp')
    const dl = page.getByTestId('live-photo-lightbox-meta').getByRole('link', { name: 'Tải ảnh' })
    expect(await dl.getAttribute('href')).toMatch(/[?&]dl=1$/)
    const full = page.getByTestId('live-photo-lightbox-meta').getByRole('link', { name: 'Mở cỡ đầy đủ' })
    expect(await full.evaluate((a: HTMLAnchorElement) => [a.target, a.rel, /dl=1/.test(a.href)])).toEqual(['_blank', 'noreferrer', false])
    const info = await page.locator('img[alt="anh-1.jpg"]').last().evaluate(async (img: HTMLImageElement) => {
      const buf = new Uint8Array(await (await fetch(img.src)).arrayBuffer())
      await img.decode()
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight
      const ctx = c.getContext('2d')!; ctx.drawImage(img, 0, 0)
      const px = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3))
      // Dải dấu: nền đen 66 % ⇒ mọi kênh ≤ ~0,34 × 255; có chữ trắng trong dải.
      const bandCorner = px(c.width - 3, c.height - 3)
      let white = 0
      const strip = ctx.getImageData(0, Math.floor(c.height * 0.8), c.width, Math.floor(c.height * 0.2)).data
      for (let i = 0; i < strip.length; i += 4) if (strip[i] > 215 && strip[i + 1] > 215 && strip[i + 2] > 215) white++
      return { magic: Array.from(buf.slice(0, 3)), w: c.width, h: c.height, bandCorner, white }
    })
    expect(info.magic).toEqual([0xff, 0xd8, 0xff])
    expect(Math.max(info.w, info.h)).toBeLessThanOrEqual(1920)
    expect(Math.max(...info.bandCorner)).toBeLessThanOrEqual(110)
    expect(info.white).toBeGreaterThan(200)
    expect(writes).toEqual([])
  })

  test('hai vị trí máy cách nhau hơn 1.000 km: cả hai ảnh được nhận như nhau, không cảnh báo; dấu ghi đúng vị trí của TỪNG ảnh', async ({ page }) => {
    const writes = trackWrites(page)
    await recordStampText(page)
    await open(page)
    await openCamera(page)
    await shoot(page)
    await relocate(page, ELSEWHERE)
    await expect(page.getByTestId('task-camera-location')).toContainText('Đã có vị trí')
    await expect(page.getByTestId('task-camera-location')).toContainText('±80 m')
    await expect(dialog(page)).not.toContainText(NO_DISTANCE)
    await shoot(page)
    await expect(dialog(page)).toContainText('+2 ảnh')
    await closeCamera(page)

    const done = page.getByTestId('live-photo-done')
    await expect(done).toHaveCount(2)
    await expect(page.getByTestId('live-photo-summary')).toHaveText('2/50 ảnh sẵn sàng nộp')
    await expect(page.getByTestId('live-photo-meta').nth(0)).toContainText('±20 m')
    await expect(page.getByTestId('live-photo-meta').nth(1)).toContainText('±80 m')
    await expect(page.getByTestId('live-photo-upload')).not.toContainText(NO_DISTANCE)
    expect(await done.locator('span, div, p').evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible' && !e.querySelector('img')).length)).toBe(0)
    // Mỗi ảnh một ID riêng, không lẫn thumb / gốc giữa các ảnh; dấu của mỗi ảnh mang toạ độ của chính nó.
    const all = await calls(page)
    const ids = all.filter((c) => c.op === 'reserve').map((c) => c.fileId)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(all.filter((c) => c.op === 'upload' && c.fileId === id).map((c) => c.variant)).toEqual(['thumb', 'orig'])
    const texts = await stampTexts(page)
    expect(texts).toContain(`Vị trí máy  ${coordText(HERE)}  ·  ±20 m`)
    expect(texts).toContain(`Vị trí máy  ${coordText(ELSEWHERE)}  ·  ±80 m`)
    expect(texts.join(' | ')).not.toMatch(NO_DISTANCE)

    await page.getByTestId('task-submit').click()
    const result = page.getByTestId('task-camera-fixture-result')
    await expect(result).toContainText('Ảnh (2)')
    await expect(result).not.toContainText(NO_DISTANCE)
    await result.getByRole('button').first().click()
    const rows = page.getByTestId('live-photo-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText('Sai số vị trí ±20 m')
    await expect(rows.nth(1)).toContainText('Sai số vị trí ±80 m')
    await expect(page.getByRole('dialog')).not.toContainText(NO_DISTANCE)
    await expect(page.getByText(/\(giờ máy chủ ghi\) · giờ chụp in trên từng ảnh/)).toBeVisible()
    for (let i = 1; i <= 2; i++) expect(await page.getByRole('link', { name: `Tải ảnh ${i}` }).getAttribute('href')).toMatch(/[?&]dl=1$/)
    expect(writes).toEqual([])
  })

  test('kết quả của task THƯỜNG: trường live do client gửi không được hiển thị thành thông tin chụp trực tiếp', async ({ page }) => {
    await open(page, '?result=standard')
    await openCamera(page)
    await shoot(page)
    await shoot(page)
    await closeCamera(page)
    await page.getByTestId('task-submit').click()
    const result = page.getByTestId('task-camera-fixture-result')
    await expect(result).toContainText('Ảnh (2)')
    await result.getByRole('button').first().click()
    await expect(page.getByRole('button', { name: 'anh-1.jpg' })).toBeVisible()
    await expect(page.getByTestId('live-photo-row')).toHaveCount(0)
    await expect(page.getByTestId('live-photo-note')).toHaveCount(0)
    await expect(page.getByText('Chụp trực tiếp', { exact: true })).toHaveCount(0)
    await expect(page.getByText('giờ máy chủ ghi')).toHaveCount(0)
  })

  test('"Chụp lại" bỏ ảnh vừa chụp: không ghi nhận gì ở server, không vào hàng đợi', async ({ page }) => {
    await open(page)
    await openCamera(page)
    await page.getByTestId('task-camera-shutter').click()
    await expect(page.getByTestId('task-camera-preview')).toBeVisible()
    await dialog(page).getByRole('button', { name: 'Chụp lại' }).click()
    await expect(page.getByTestId('task-camera-shutter')).toBeVisible()
    await expect(page.getByTestId('task-camera-preview')).toBeHidden()
    await closeCamera(page)
    await expect(page.getByTestId('live-photo-done')).toHaveCount(0)
    expect((await calls(page)).filter((c) => c.op !== 'clock')).toEqual([])
    await expect(page.getByTestId('task-submit')).toBeDisabled()
  })

  test('từ chối quyền vị trí ⇒ không chụp được, có hướng dẫn và nút lấy lại', async ({ page }) => {
    await page.addInitScript(() => {
      navigator.geolocation.getCurrentPosition = (_ok, err) => { setTimeout(() => err?.({ code: 1, message: 'denied', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError), 10) }
    })
    await open(page)
    await openCamera(page, 'unavailable')
    await expect(page.getByTestId('task-camera-location')).toContainText('Chưa lấy được vị trí')
    await expect(page.getByTestId('task-camera-location')).toContainText(/quyền|vị trí/i)
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
    await expect(page.getByTestId('task-camera-relocate')).toBeEnabled()
    await closeCamera(page)
    await expect(page.getByTestId('task-submit')).toBeDisabled()
    expect(await ops(page, 'reserve')).toEqual([])
  })

  test('thiết bị không báo sai số (accuracy 0) ⇒ mẫu không dùng được, không chụp được', async ({ page }) => {
    await fakeGeo(page, [0], 0)
    await open(page)
    await openCamera(page, 'unavailable')
    await expect(page.getByTestId('task-camera-location')).toContainText('Thiết bị không báo được sai số vị trí')
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
  })

  test('CAM-04 · callback trả mẫu vị trí đã 31 giây ⇒ loại ngay, không chụp được; lần hai gợi ý kiểm ngày giờ; mẫu mới thì chụp được', async ({ page }) => {
    await fakeGeo(page, [31_000, 31_000, 0])
    await open(page)
    await openCamera(page, 'unavailable')
    const loc = page.getByTestId('task-camera-location')
    await expect(loc).toContainText('Thiết bị trả về vị trí cũ (quá 30 giây)')
    await expect(loc).not.toContainText('ngày giờ tự động')
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
    await page.getByTestId('task-camera-relocate').click()
    await expect(loc).toContainText('kiểm tra máy đang đặt ngày giờ tự động')
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
    expect(await ops(page, 'reserve')).toEqual([])
    await page.getByTestId('task-camera-relocate').click()
    await expect(dialog(page)).toHaveAttribute('data-location-state', 'ok')
    await shoot(page)
    expect((await ops(page, 'reserve'))[0].ageMs!).toBeLessThanOrEqual(5_000)
  })

  test('CAM-04 · mẫu 29 giây lúc nhận: còn chụp được ngay, chờ thêm 2 giây thì hết hạn ⇒ khoá chụp và mời lấy lại vị trí', async ({ page }) => {
    // Lần đầu trả mẫu trễ 29 giây; các lần lấy lại sau đó hết giờ (để mẫu cũ không được thay bằng mẫu mới trong lúc chờ).
    await fakeGeo(page, [29_000, 'timeout'])
    await open(page)
    await openCamera(page)
    await expect(page.getByTestId('task-camera-shutter')).toBeEnabled()
    await expect(dialog(page)).toHaveAttribute('data-location-state', 'unavailable', { timeout: 6_000 })
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
    await expect(page.getByTestId('task-camera-location')).toContainText('Chưa lấy được vị trí')
    expect(await ops(page, 'reserve')).toEqual([])
  })

  test('CAM-04 · mẫu 25 giây lúc nhận, bấm chụp ngay ⇒ tuổi mẫu gửi lên máy chủ gồm cả độ trễ nhận (≥ 25 giây, ≤ 30 giây)', async ({ page }) => {
    await fakeGeo(page, [25_000, 'hang'])
    await open(page)
    await openCamera(page)
    await shoot(page)
    const r = (await ops(page, 'reserve'))[0]
    expect(r.ageMs!).toBeGreaterThanOrEqual(25_000)
    expect(r.ageMs!).toBeLessThanOrEqual(30_000)
  })

  test('CAM-04 · thời điểm của mẫu nằm ở tương lai so với đồng hồ máy ⇒ không đối chiếu được ⇒ không chụp được', async ({ page }) => {
    await fakeGeo(page, [-60_000])
    await open(page)
    await openCamera(page, 'unavailable')
    await expect(page.getByTestId('task-camera-location')).toContainText('Không đối chiếu được thời điểm lấy vị trí')
    await expect(page.getByTestId('task-camera-location')).toContainText('ngày giờ tự động')
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
  })

  test('CAM-04 · đồng hồ máy lệch 2 giờ so với máy chủ: vẫn chụp được; giờ chụp theo máy chủ, tuổi mẫu không bị ảnh hưởng', async ({ page }) => {
    await open(page, '?skew=7200000')
    await openCamera(page)
    const before = Date.now()
    await shoot(page)
    const r = (await ops(page, 'reserve'))[0]
    expect(r.capturedAtMs! - before).toBeGreaterThan(7_200_000 - 5_000)
    expect(r.capturedAtMs! - before).toBeLessThan(7_200_000 + 60_000)
    expect(r.ageMs!).toBeGreaterThanOrEqual(0)
    expect(r.ageMs!).toBeLessThanOrEqual(30_000)
    await open(page, '?skew=-7200000')
    await openCamera(page)
    await shoot(page)
    expect((await ops(page, 'reserve'))).toHaveLength(1)
  })

  test('từ chối quyền camera ⇒ báo lỗi dễ hiểu + "Thử lại", không chụp được', async ({ page }) => {
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'))
    })
    await open(page)
    await page.getByTestId('live-photo-open').click()
    await expect(dialog(page)).toHaveAttribute('data-camera-state', 'error', { timeout: 20_000 })
    await expect(dialog(page).getByRole('alert')).toContainText(/camera/i)
    await expect(dialog(page).getByRole('button', { name: 'Thử lại' })).toBeVisible()
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
    await closeCamera(page)
    await expect(page.getByTestId('task-submit')).toBeDisabled()
  })

  test('rời màn hình ⇒ tắt camera; quay lại ⇒ mở lại, đồng bộ giờ + lấy vị trí MỚI rồi mới chụp được', async ({ page }) => {
    await open(page)
    await openCamera(page)
    const setVisibility = (state: 'hidden' | 'visible') => page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
      document.dispatchEvent(new Event('visibilitychange'))
    }, state)
    await setVisibility('hidden')
    await expect(dialog(page)).toHaveAttribute('data-camera-state', 'paused')
    expect(await page.getByTestId('task-camera-video').evaluate((v: HTMLVideoElement) => {
      const s = v.srcObject as MediaStream | null
      return !s || s.getTracks().every((t) => t.readyState === 'ended')
    })).toBe(true)
    await expect(page.getByTestId('task-camera-shutter')).toBeDisabled()
    await page.context().setGeolocation(ELSEWHERE)
    await setVisibility('visible')
    await expect(dialog(page)).toHaveAttribute('data-camera-state', 'ready', { timeout: 20_000 })
    await expect(dialog(page)).toHaveAttribute('data-location-state', 'ok', { timeout: 20_000 })
    // Mẫu cũ (trước khi ra nền) đã bị bỏ: vị trí hiển thị là mẫu mới.
    await expect(page.getByTestId('task-camera-location')).toContainText(coordText(ELSEWHERE))
    expect((await ops(page, 'clock')).length).toBeGreaterThanOrEqual(2)
    await shoot(page)
  })

  test('đóng hộp chụp ⇒ camera tắt hẳn (không còn track sống)', async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __streams: MediaStream[] }
      w.__streams = []
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (c) => { const s = await orig(c); w.__streams.push(s); return s }
    })
    await open(page)
    await openCamera(page)
    await closeCamera(page)
    const live = await page.evaluate(() => (window as unknown as { __streams: MediaStream[] }).__streams.flatMap((s) => s.getTracks()).filter((t) => t.readyState === 'live').length)
    expect(live).toBe(0)
    expect(await page.evaluate(() => (window as unknown as { __streams: MediaStream[] }).__streams.length)).toBeGreaterThanOrEqual(1)
    // getUserMedia chỉ xin hình, không xin tiếng.
    expect(await page.evaluate(() => (window as unknown as { __streams: MediaStream[] }).__streams.every((s) => s.getAudioTracks().length === 0))).toBe(true)
  })

  test('upload lỗi ⇒ ảnh ở trạng thái lỗi, khoá nộp; "Thử lại" dùng lại đúng ID (không cấp chỗ lại, không đổi giờ chụp) rồi mới nộp được', async ({ page }) => {
    await open(page, '?failUploads=1')
    await openCamera(page)
    await shoot(page)
    await closeCamera(page)
    const slot = page.getByTestId('live-photo-slot')
    await expect(slot).toHaveAttribute('data-status', 'error')
    await expect(slot).toContainText('Mất kết nối khi tải ảnh')
    await expect(page.getByTestId('live-photo-upload')).toHaveAttribute('data-busy', '1')
    await expect(page.getByTestId('live-photo-summary')).toContainText('1 ảnh lỗi — thử lại hoặc xoá để nộp')
    await expect(page.getByTestId('task-submit')).toBeDisabled()
    await slot.getByRole('button', { name: 'Thử lại' }).click()
    await expect(page.getByTestId('live-photo-done')).toHaveCount(1)
    await expect(page.getByTestId('live-photo-slot')).toHaveCount(0)
    await expect(page.getByTestId('task-submit')).toBeEnabled()
    const all = await calls(page)
    const id = all.find((c) => c.op === 'reserve')!.fileId
    expect(all.filter((c) => c.op === 'reserve')).toHaveLength(1)
    expect(all.filter((c) => c.op === 'upload-fail' || c.op === 'upload' || c.op === 'complete').every((c) => c.fileId === id)).toBe(true)
    expect(all.filter((c) => c.op === 'complete')).toHaveLength(1)
  })

  test('đang tải ⇒ khoá nộp; huỷ ảnh đang tải và xoá ảnh đã xong đều báo server bỏ ảnh', async ({ page }) => {
    await open(page, '?delay=2500')
    await openCamera(page)
    await shoot(page)
    await closeCamera(page)
    const slot = page.getByTestId('live-photo-slot')
    await expect(slot).toHaveCount(1)
    await expect(page.getByTestId('live-photo-upload')).toHaveAttribute('data-busy', '1')
    await expect(page.getByTestId('task-submit')).toBeDisabled()
    await expect(page.getByTestId('live-photo-summary')).toContainText('1 đang tải lên')
    const first = (await ops(page, 'reserve'))[0].fileId
    await slot.getByRole('button', { name: 'Huỷ tải ảnh' }).click()
    await expect(page.getByTestId('live-photo-slot')).toHaveCount(0)
    await expect.poll(async () => (await ops(page, 'discard')).map((c) => c.fileId)).toEqual([first])
    // Ảnh đã huỷ không được "sống lại" khi upload trễ trả về.
    await page.waitForTimeout(3200)
    await expect(page.getByTestId('live-photo-done')).toHaveCount(0)
    expect((await ops(page, 'complete')).filter((c) => c.fileId === first)).toEqual([])

    await openCamera(page)
    await shoot(page)
    await closeCamera(page)
    await expect(page.getByTestId('live-photo-done')).toHaveCount(1, { timeout: 20_000 })
    const second = (await ops(page, 'reserve'))[1].fileId
    await page.getByTestId('live-photo-done').getByRole('button', { name: 'Xoá ảnh' }).click()
    await expect(page.getByTestId('live-photo-done')).toHaveCount(0)
    await expect.poll(async () => (await ops(page, 'discard')).map((c) => c.fileId)).toEqual([first, second])
    await expect(page.getByTestId('task-submit')).toBeDisabled()
  })

  test('server từ chối ghi nhận ⇒ ở lại màn xem lại, báo lỗi, không thêm ảnh', async ({ page }) => {
    await open(page, '?reserve=fail')
    await openCamera(page)
    await page.getByTestId('task-camera-shutter').click()
    await page.getByTestId('task-camera-use').click()
    await expect(dialog(page).getByRole('alert')).toContainText('Không ghi nhận được ảnh')
    await expect(page.getByTestId('task-camera-preview')).toBeVisible()
    await expect(dialog(page).getByRole('button', { name: 'Chụp lại' })).toBeEnabled()
    await dialog(page).getByRole('button', { name: 'Chụp lại' }).click()
    await closeCamera(page)
    await expect(page.getByTestId('live-photo-done')).toHaveCount(0)
    await expect(page.getByTestId('live-photo-slot')).toHaveCount(0)
    expect(await ops(page, 'upload')).toEqual([])
  })

  test('QLCH nộp thay: chưa chọn người thực hiện thì không nộp; chọn rồi thì ID người thực hiện đi kèm', async ({ page }) => {
    await open(page, '?role=manager')
    await expect(page.getByText('Nhân viên đã thực hiện ca này')).toBeVisible()
    await openCamera(page)
    await shoot(page)
    await closeCamera(page)
    await expect(page.getByTestId('live-photo-done')).toHaveCount(1)
    await page.getByTestId('task-submit').click()
    await expect(page.getByText('Vui lòng chọn nhân viên đã thực hiện ca này')).toBeVisible()
    expect(await ops(page, 'submit')).toEqual([])
    await page.getByRole('combobox').click()
    await page.getByRole('option', { name: 'QA Dược sĩ 02' }).click()
    await page.getByTestId('task-submit').click()
    await expect(page.getByTestId('task-camera-fixture-result')).toBeVisible()
    expect(await ops(page, 'submit')).toEqual([{ op: 'submit', count: 1, performedBy: '00000000-0000-4000-8000-00000000c012' }])
    await expect(page.getByTestId('task-camera-fixture-result')).toContainText('QA Dược sĩ 02')
  })

  test('màn hẹp: không cuộn ngang, nút trong hộp chụp ≥ 44 px, tên nhà thuốc dài không vỡ bố cục', async ({ page }) => {
    await open(page)
    await openCamera(page)
    const sizes = await dialog(page).locator('button').evaluateAll((els) => els.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] }))
    expect(sizes.length).toBeGreaterThanOrEqual(3)
    for (const [w, h] of sizes) { expect(w).toBeGreaterThanOrEqual(44); expect(h).toBeGreaterThanOrEqual(44) }
    const g = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }))
    expect(g.sw).toBeLessThanOrEqual(g.iw + 1)
    const reloc = (await page.getByTestId('task-camera-relocate').boundingBox())!
    expect(reloc.height).toBeLessThanOrEqual(60)
    expect(reloc.x + reloc.width).toBeLessThanOrEqual((await page.getByTestId('task-camera-shutter').boundingBox())!.x)
    await page.getByTestId('task-camera-shutter').click()
    await expect(page.getByTestId('task-camera-preview')).toBeVisible()
    const pv = (await page.getByTestId('task-camera-preview').boundingBox())!
    expect(pv.x).toBeGreaterThanOrEqual(-1); expect(pv.x + pv.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
  })
})

test.describe('task camera — cấu hình lịch @desktop', () => {
  const toggle = (page: Page) => page.getByTestId('schedule-photo-policy')
  const checkbox = (page: Page) => toggle(page).getByRole('checkbox', { name: /Yêu cầu chụp trực tiếp kèm thời gian và vị trí/ })

  test('chủ lịch bật / tắt: lưu qua action, ghi chú "Áp dụng từ lượt tạo task tiếp theo"; không nhắc toạ độ cửa hàng', async ({ page }) => {
    await open(page, '?view=schedule')
    await expect(toggle(page)).toHaveAttribute('data-policy', 'standard')
    await expect(toggle(page)).toContainText('Áp dụng từ lượt tạo task tiếp theo')
    await expect(toggle(page)).toContainText('tên nhà thuốc được giao')
    await expect(toggle(page)).not.toContainText(/khoảng cách|toạ độ mốc/)
    await expect(checkbox(page)).not.toBeChecked()
    await checkbox(page).check()
    await expect(toggle(page)).toHaveAttribute('data-policy', 'live_geo_v1')
    await expect(checkbox(page)).toBeChecked()
    await checkbox(page).uncheck()
    await expect(toggle(page)).toHaveAttribute('data-policy', 'standard')
    expect((await ops(page, 'schedule-policy')).map((c) => c.policy)).toEqual(['live_geo_v1', 'standard'])
  })

  test('server từ chối bật (mẫu của lịch không còn kết quả Ảnh) ⇒ nêu lý do, giữ cấu hình trước đó', async ({ page }) => {
    await open(page, '?view=schedule&reject=1')
    await checkbox(page).click()
    const err = page.getByTestId('schedule-photo-policy-error')
    await expect(err).toContainText('chỉ áp dụng cho lịch có kết quả Ảnh')
    await expect(err).not.toContainText(/toạ độ|mốc/)
    await expect(toggle(page)).toHaveAttribute('data-policy', 'standard')
    await expect(checkbox(page)).not.toBeChecked()
  })

  test('không phải chủ lịch ⇒ chỉ xem; cờ tắt ⇒ không bật mới được nhưng tắt được yêu cầu đang bật', async ({ page }) => {
    await open(page, '?view=schedule&readonly=1&policy=live_geo_v1')
    await expect(toggle(page)).toContainText('Đang bật')
    await expect(toggle(page).getByRole('checkbox')).toHaveCount(0)

    await open(page, '?view=schedule&flag=off')
    await expect(checkbox(page)).toBeDisabled()
    await expect(toggle(page)).toContainText('Chức năng chưa được mở trên hệ thống')

    await open(page, '?view=schedule&flag=off&policy=live_geo_v1')
    await expect(checkbox(page)).toBeChecked()
    await expect(checkbox(page)).toBeEnabled()
    await checkbox(page).uncheck()
    await expect(toggle(page)).toHaveAttribute('data-policy', 'standard')
    await expect(checkbox(page)).toBeDisabled()
  })
})

test.describe('task camera — form sửa task chụp trực tiếp @desktop', () => {
  test('task trực tiếp: ô cửa hàng và kết quả Ảnh bị khoá, có lời giải thích ngay cạnh; kết quả khác vẫn đổi được', async ({ page }) => {
    const writes = trackWrites(page)
    await open(page, '?view=edit')
    const storeNote = page.getByTestId('task-form-live-store-lock')
    await expect(storeNote).toContainText('không đổi được cửa hàng')
    await expect(storeNote).toContainText('tạo task mới')
    const storeTrigger = storeNote.locator('xpath=preceding-sibling::div[1]//button[@aria-haspopup="listbox"]')
    await expect(storeTrigger).toBeDisabled()
    await expect(storeTrigger).toContainText('Nhà thuốc QA Circa')
    const outNote = page.getByTestId('task-form-live-output-lock')
    await expect(outNote).toContainText('kết quả Ảnh là bắt buộc')
    const chips = outNote.locator('xpath=preceding-sibling::div[1]').getByRole('button')
    const image = chips.filter({ hasText: /Ảnh|Hình/ }).first()
    await expect(image).toBeDisabled()
    await expect(image).toHaveAttribute('aria-pressed', 'true')
    // Kết quả khác (không phải Ảnh) vẫn bật / tắt được.
    const other = chips.filter({ hasNotText: /Ảnh|Hình/ }).first()
    await expect(other).toBeEnabled()
    const was = await other.getAttribute('aria-pressed')
    await other.click()
    await expect(other).toHaveAttribute('aria-pressed', was === 'true' ? 'false' : 'true')
    expect(writes).toEqual([])
  })

  test('task thường (đối chứng): không khoá gì, không có lời giải thích', async ({ page }) => {
    await open(page, '?view=edit&policy=standard')
    await expect(page.getByTestId('task-form-live-store-lock')).toHaveCount(0)
    await expect(page.getByTestId('task-form-live-output-lock')).toHaveCount(0)
    const image = page.getByRole('button', { pressed: true }).filter({ hasText: /Ảnh|Hình/ }).first()
    await expect(image).toBeEnabled()
  })
})
