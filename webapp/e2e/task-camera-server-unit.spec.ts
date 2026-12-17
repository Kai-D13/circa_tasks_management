import crypto from 'node:crypto'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { test, expect } from '@playwright/test'

// Ba module dưới đây mở đầu bằng `import 'server-only'` — gói này chỉ phân giải được trong bundle server của Next. Để CHẠY
// THẬT mã server trong runner (thay vì chỉ khoá nguồn), riêng file này trỏ 'server-only' về bản rỗng do chính Next phát hành,
// nạp module bằng require rồi trả hook về như cũ. Không đổi gì ở mã sản phẩm; chữ `import 'server-only'` vẫn được khoá bên dưới.
type ResolveFn = (this: unknown, request: string, ...rest: unknown[]) => string
const M = Module as unknown as { _resolveFilename: ResolveFn }
const origResolve = M._resolveFilename
const SERVER_ONLY_STUB = require.resolve('next/dist/compiled/server-only/empty')
M._resolveFilename = function (request, ...rest) { return request === 'server-only' ? SERVER_ONLY_STUB : origResolve.call(this, request, ...rest) }
/* eslint-disable @typescript-eslint/no-require-imports */
const {
  PRIVATE_BUCKET_MARKER, PrivateStorageConfigError, createPrivateUploadSession, deletePrivateObject, fetchPrivateObject,
  getPrivateObjectMeta, isPrivateStorageReady,
} = require('../lib/storage/gcsPrivate') as typeof import('../lib/storage/gcsPrivate')
const { LIVE_PHOTO_MAX_BYTES, LIVE_THUMB_MAX_BYTES, TASK_RESULT_PUBLIC_BASE, UUID_RE, livePhotoUrl, newLivePhotoKeys } =
  require('../lib/tasks/server/livePhoto') as typeof import('../lib/tasks/server/livePhoto')
const { shapeTaskRows } = require('../lib/export/taskRows') as typeof import('../lib/export/taskRows')
/* eslint-enable @typescript-eslint/no-require-imports */
M._resolveFilename = origResolve

// TASK-CAMERA-1 (phạm vi r2.1) — tầng SERVER không cần DB / kho thật: kho riêng tư (GCS giả bằng fetch thay thế, 0 request mạng),
// object key, link xuất Excel, và các khoá nguồn (source lock) cho những điều kiện bảo mật chỉ kiểm được bằng đọc mã.
// Đường thật qua DB có 134 + bucket riêng tư: CHƯA kiểm được trên máy Dev (xem báo cáo candidate).

const ROOT = path.resolve(__dirname, '..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | null }
const realFetch = globalThis.fetch
const ENV_KEYS = ['GCS_PRIVATE_BUCKET', 'GCS_BUCKET', 'GCS_SA_KEY', 'GCS_PUBLIC_BASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}
let seen: Seen[] = []
let respond: (req: Seen) => Response = () => new Response('unexpected', { status: 500 })

const SA_KEY = (() => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  return JSON.stringify({ client_email: 'qa-task-camera@example.invalid', project_id: 'qa', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) })
})()

test.describe('TASK-CAMERA-1 · server (kho riêng tư, key, export) @desktop', () => {
  test.describe.configure({ mode: 'serial' })

  test.beforeAll(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => { headers[k] = v })
      const req: Seen = { url, method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : null }
      if (url.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'tok-qa', expires_in: 3600 })
      seen.push(req)
      return respond(req)
    }) as typeof fetch
  })
  test.afterAll(() => {
    globalThis.fetch = realFetch
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
  })
  test.beforeEach(() => {
    seen = []
    respond = () => new Response('unexpected', { status: 500 })
    process.env.GCS_BUCKET = 'qa-public'
    process.env.GCS_PRIVATE_BUCKET = 'qa-private'
    process.env.GCS_SA_KEY = SA_KEY
  })

  test('thiếu / sai cấu hình ⇒ ném lỗi, KHÔNG rơi về bucket công khai và không gọi kho', async () => {
    delete process.env.GCS_PRIVATE_BUCKET
    expect(isPrivateStorageReady()).toBe(false)
    await expect(createPrivateUploadSession('task-photos/a/b/c_orig.jpg', 'image/jpeg', 'https://x.invalid', 10)).rejects.toBeInstanceOf(PrivateStorageConfigError)
    process.env.GCS_PRIVATE_BUCKET = '   '
    expect(isPrivateStorageReady()).toBe(false)
    // Trỏ nhầm về chính bucket công khai.
    process.env.GCS_PRIVATE_BUCKET = 'qa-public'
    expect(isPrivateStorageReady()).toBe(false)
    await expect(getPrivateObjectMeta('k')).rejects.toBeInstanceOf(PrivateStorageConfigError)
    await expect(fetchPrivateObject('k', '1')).rejects.toBeInstanceOf(PrivateStorageConfigError)
    process.env.GCS_PRIVATE_BUCKET = 'qa-private'
    process.env.GCS_SA_KEY = 'khong-phai-json'
    expect(isPrivateStorageReady()).toBe(false)
    await expect(createPrivateUploadSession('k', 'image/jpeg', 'https://x.invalid', 10)).rejects.toBeInstanceOf(PrivateStorageConfigError)
    expect(seen).toEqual([])
    process.env.GCS_SA_KEY = SA_KEY
    expect(isPrivateStorageReady()).toBe(true)
    expect(PRIVATE_BUCKET_MARKER).toBe('gcs-private')
  })

  test('phiên upload: bucket riêng tư, resumable, ifGenerationMatch=0 (không ghi đè), ràng MIME + cỡ, object no-store', async () => {
    respond = () => new Response(null, { status: 200, headers: { location: 'https://storage.googleapis.com/upload/session-qa' } })
    const key = 'task-photos/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/abcd_orig.jpg'
    const session = await createPrivateUploadSession(key, 'image/jpeg', 'https://duocsi.example.invalid', 123_456)
    expect(session).toBe('https://storage.googleapis.com/upload/session-qa')
    expect(seen).toHaveLength(1)
    const u = new URL(seen[0].url)
    expect(u.origin + u.pathname).toBe('https://storage.googleapis.com/upload/storage/v1/b/qa-private/o')
    expect(Object.fromEntries(u.searchParams)).toEqual({ uploadType: 'resumable', ifGenerationMatch: '0', name: key })
    expect(seen[0].method).toBe('POST')
    expect(seen[0].headers['x-upload-content-type']).toBe('image/jpeg')
    expect(seen[0].headers['x-upload-content-length']).toBe('123456')
    expect(seen[0].headers['origin']).toBe('https://duocsi.example.invalid')
    expect(seen[0].headers['authorization']).toBe('Bearer tok-qa')
    expect(JSON.parse(seen[0].body!)).toEqual({ cacheControl: 'private, no-store' })
    // Không có predefinedAcl / public nào trong yêu cầu.
    expect(seen[0].url + seen[0].body).not.toMatch(/predefinedAcl|publicRead|allUsers/i)

    await expect(createPrivateUploadSession(key, 'image/jpeg', 'https://x.invalid', 0)).rejects.toThrow('Cỡ tệp không hợp lệ')
    respond = () => new Response('denied', { status: 403 })
    await expect(createPrivateUploadSession(key, 'image/jpeg', 'https://x.invalid', 10)).rejects.toThrow(/403/)
    respond = () => new Response(null, { status: 200 })
    await expect(createPrivateUploadSession(key, 'image/jpeg', 'https://x.invalid', 10)).rejects.toThrow('Kho ảnh không trả về phiên tải')
  })

  test('metadata / đọc / xoá object: 404 ⇒ null, phiên bản phải là số, đọc đúng generation đã ghim, key được mã hoá', async () => {
    const key = 'task-photos/a b/../x_orig.jpg'
    respond = () => new Response(null, { status: 404 })
    expect(await getPrivateObjectMeta(key)).toBeNull()
    expect(seen[0].url).toBe(`https://storage.googleapis.com/storage/v1/b/qa-private/o/${encodeURIComponent(key)}?fields=size,contentType,generation`)
    expect(seen[0].url).not.toContain('/../')

    respond = () => Response.json({ size: '4321', contentType: 'image/jpeg', generation: '1765900000000000' })
    expect(await getPrivateObjectMeta(key)).toEqual({ size: 4321, contentType: 'image/jpeg', generation: '1765900000000000' })
    respond = () => Response.json({ size: '4321', contentType: 'image/jpeg', generation: '12&alt=media' })
    await expect(getPrivateObjectMeta(key)).rejects.toThrow('Thông tin ảnh không hợp lệ')
    respond = () => Response.json({ size: 'x', generation: '1' })
    await expect(getPrivateObjectMeta(key)).rejects.toThrow('Thông tin ảnh không hợp lệ')
    respond = () => new Response('err', { status: 500 })
    await expect(getPrivateObjectMeta(key)).rejects.toThrow(/500/)

    seen = []
    respond = () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 206 })
    const res = await fetchPrivateObject(key, '1765900000000000', 'bytes=0-2')
    expect(Array.from(new Uint8Array(await res!.arrayBuffer()))).toEqual([0xff, 0xd8, 0xff])
    expect(seen[0].url).toBe(`https://storage.googleapis.com/storage/v1/b/qa-private/o/${encodeURIComponent(key)}?alt=media&generation=1765900000000000`)
    expect(seen[0].headers['range']).toBe('bytes=0-2')
    respond = () => new Response(null, { status: 404 })
    expect(await fetchPrivateObject(key, '9')).toBeNull()
    respond = () => new Response(null, { status: 503 })
    await expect(fetchPrivateObject(key, '9')).rejects.toThrow(/503/)

    seen = []
    respond = () => new Response(null, { status: 204 })
    expect(await deletePrivateObject(key)).toBe(true)
    expect([seen[0].method, seen[0].url]).toEqual(['DELETE', `https://storage.googleapis.com/storage/v1/b/qa-private/o/${encodeURIComponent(key)}`])
    respond = () => new Response(null, { status: 404 })
    expect(await deletePrivateObject(key)).toBe(true)      // idempotent
    respond = () => new Response(null, { status: 403 })
    expect(await deletePrivateObject(key)).toBe(false)
  })

  test('object key do server sinh: đúng tiền tố task / file, tên ngẫu nhiên, không lặp; URL đọc đi qua route của app', () => {
    const task = '11111111-1111-4111-8111-111111111111', file = '22222222-2222-4222-8222-222222222222'
    const a = newLivePhotoKeys(task, file), b = newLivePhotoKeys(task, file)
    expect(a.path).toMatch(new RegExp(`^task-photos/${task}/${file}/[0-9a-f]{16}_orig\\.jpg$`))
    expect(a.thumbnailPath).toBe(a.path.replace('_orig.jpg', '_thumb.jpg'))
    expect(a.path).not.toBe(b.path)
    expect(livePhotoUrl(file)).toBe(`/api/tasks/photos/${file}`)
    expect(livePhotoUrl(file, 'thumb')).toBe(`/api/tasks/photos/${file}?v=thumb`)
    expect(UUID_RE.test(file)).toBe(true)
    expect(UUID_RE.test(`${file}/../x`)).toBe(false)
    expect([LIVE_PHOTO_MAX_BYTES, LIVE_THUMB_MAX_BYTES]).toEqual([5 * 1024 * 1024, 512 * 1024])
  })

  test('gốc tham chiếu file / video của kết quả khớp ĐÚNG hằng trong nhánh live của rpc_submit_task_result (mig 134)', () => {
    expect(TASK_RESULT_PUBLIC_BASE).toBe('https://storage.googleapis.com/duocsi-circa-vn')
    const sql = fs.readFileSync(path.join(ROOT, '..', 'supabase', 'migrations', '134_task_live_photo.sql'), 'utf8')
    expect(sql).toContain(`'${TASK_RESULT_PUBLIC_BASE}/tasks/'`)
  })

  test('export Excel: ảnh riêng tư chỉ ra link cần đăng nhập và chỉ khi đã thuộc một kết quả; không bao giờ ra URL kho', () => {
    process.env.GCS_PUBLIC_BASE_URL = 'https://storage.example.invalid/qa-public'
    const priv = (id: string, result_id: string | null, deleted_at: string | null = null) =>
      ({ id, bucket: 'gcs-private', path: `task-photos/t/${id}/r_orig.jpg`, deleted_at, result_id })
    const rows = shapeTaskRows([{
      title: 'T', status: 'done', priority: 'normal', category: 'other', deadline: null, created_at: null, completed_at: null,
      task_uploaded_files: [
        priv('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'r1'),
        priv('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null),          // chưa nộp ⇒ không xuất
        priv('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'r1', '2026-12-16T00:00:00Z'),   // đã xoá ⇒ không xuất
        { id: 'd', bucket: 'gcs', path: 'tasks/t/image/x.jpg', deleted_at: null, result_id: 'r1' },
      ],
    }])
    const links = String(rows[0]['Link ảnh/file']).split('\n')
    expect(links).toHaveLength(2)
    expect(links[0]).toMatch(/^https:\/\/[^/]+\/api\/tasks\/photos\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa$/)
    expect(links[1]).toBe('https://storage.example.invalid/qa-public/tasks/t/image/x.jpg')
    expect(links.join('\n')).not.toMatch(/task-photos|qa-private|bbbbbbbb|cccccccc/)
  })

  test('export Excel (CAM-02): phiên người xuất không đọc được dòng ảnh đã nộp ⇒ link ảnh trực tiếp lấy từ KẾT QUẢ, vẫn là link có kiểm quyền', () => {
    process.env.GCS_PUBLIC_BASE_URL = 'https://storage.example.invalid/qa-public'
    const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const live = { policy: 'live_geo_v1', ruleVersion: 'live_geo_v1.r2', capturedAt: '2026-12-16T01:42:15Z', accuracyM: 24 }
    const img = (fileId: unknown, l: unknown = live) => ({ fileId, url: 'https://evil.example.invalid/x.jpg', thumbnailUrl: '/api/tasks/photos/x?v=thumb', name: 'anh-1.jpg', live: l })
    const base = { title: 'T', status: 'done', priority: 'normal', category: 'other', deadline: null, created_at: null, completed_at: null }
    const rows = shapeTaskRows([
      // Sau 134: embed task_uploaded_files không trả dòng ảnh trực tiếp đã nộp (policy RESTRICTIVE) — chỉ còn kết quả.
      { ...base, task_uploaded_files: [{ id: 'd', bucket: 'gcs', path: 'tasks/t/file/1765848135000_0a1b2c3d_bc.pdf', deleted_at: null, result_id: 'r1' }],
        task_results: [{ output_data: { text: 'ok', image: [img(A), img(B.toUpperCase()), img(A)] } }] },
      // Task thường: image là mảng URL chuỗi; phần tử không mang nhãn live / fileId lạ ⇒ không sinh link app.
      { ...base, task_uploaded_files: [], task_results: [{ output_data: { image: ['https://storage.example.invalid/qa-public/tasks/t/image/x.jpg', img(A, null), img('../../etc'), img(A, { policy: 'standard' }), null, 7] } }] },
      // Chưa có 134 / chưa nộp: không có kết quả, embed trả null hoặc object đơn.
      { ...base, task_uploaded_files: null, task_results: null },
      { ...base, task_uploaded_files: [], task_results: { output_data: { image: [img(B)] } } },
    ])
    const l0 = String(rows[0]['Link ảnh/file']).split('\n')
    expect(l0).toHaveLength(3)                                              // 1 tệp thường + 2 ảnh (ảnh trùng chỉ một dòng)
    expect(l0[0]).toBe('https://storage.example.invalid/qa-public/tasks/t/file/1765848135000_0a1b2c3d_bc.pdf')
    expect(l0[1]).toMatch(new RegExp(`^https://[^/]+/api/tasks/photos/${A}$`))
    expect(l0[2]).toMatch(new RegExp(`^https://[^/]+/api/tasks/photos/${B}$`))
    expect(rows[1]['Link ảnh/file']).toBe('')
    expect(rows[2]['Link ảnh/file']).toBe('')
    expect(String(rows[3]['Link ảnh/file'])).toMatch(new RegExp(`/api/tasks/photos/${B}$`))
    expect(rows.map((r) => r['Link ảnh/file']).join('\n')).not.toMatch(/evil|task-photos|thumb|etc/)
    // Cả hai đường export dùng CHUNG select + hàm dựng dòng; select đọc kết quả bằng FK tường minh, bằng phiên người xuất.
    const sel = read('lib/export/taskRows.ts')
    expect(sel).toContain('task_results!task_results_task_id_fkey(output_data)')
    for (const f of ['app/api/export/tasks/route.ts', 'app/api/export/tasks/selected/route.ts']) {
      const src = read(f)
      expect(src, f).toContain('TASK_EXPORT_SELECT')
      expect(src, f).toContain('shapeTaskRows(')
      expect(src, f).not.toMatch(/supabaseAdmin/)
    }
  })
})

test.describe('TASK-CAMERA-1 · khoá nguồn (điều kiện bảo mật trong mã) @desktop', () => {
  test('các module server của ảnh trực tiếp vẫn là server-only', () => {
    for (const f of ['lib/storage/gcsPrivate.ts', 'lib/tasks/server/livePhoto.ts', 'lib/export/taskRows.ts']) expect(read(f), f).toMatch(/^import 'server-only'/)
  })

  test('route đọc ảnh: 401 khi chưa đăng nhập, kiểm quyền TRƯỚC khi trả 304 / nội dung, 404 đồng nhất, no-store', () => {
    const s = read('app/api/tasks/photos/[id]/route.ts')
    const iAuth = s.indexOf('auth.getUser()'), iResult = s.indexOf("from('task_results')"), i304 = s.indexOf('status: 304'), iFetch = s.indexOf('fetchPrivateObject(key, generation)')
    expect(iAuth).toBeGreaterThan(0)
    expect(iResult).toBeGreaterThan(iAuth)
    expect(i304).toBeGreaterThan(iResult)
    expect(iFetch).toBeGreaterThan(i304)
    expect(s).toContain("'Cache-Control': 'private, no-store'")
    // Mọi giá trị Cache-Control trong route đều là private, no-store.
    const cc = s.match(/'Cache-Control': '[^']*'/g) ?? []
    expect(cc.length).toBeGreaterThanOrEqual(3)
    expect(new Set(cc)).toEqual(new Set(["'Cache-Control': 'private, no-store'"]))
    expect(s).toContain("'X-Content-Type-Options': 'nosniff'")
    expect(s).toContain("'Content-Type': 'image/jpeg'")
    // Quyền đọc kết quả lấy bằng phiên NGƯỜI DÙNG (RLS), không phải service role.
    expect(s).toMatch(/await supabase\s*\.from\('task_results'\)|supabase\.from\('task_results'\)/)
    expect(s).not.toMatch(/supabaseAdmin\s*\.from\('task_results'\)/)
    // Không lộ key / bucket / URL kho trong response.
    expect(s).not.toMatch(/storage\.googleapis\.com|GCS_PRIVATE_BUCKET|signed/i)
  })

  test('server action ảnh: luôn lấy người dùng từ phiên, không nhận user / key từ client, không log toạ độ, không đối chiếu nhà thuốc', () => {
    const s = read('app/actions/taskPhotos.ts')
    expect(s.startsWith("'use server'")).toBe(true)
    expect((s.match(/p_user_id:\s+user\.id/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(s).not.toMatch(/p_user_id:\s+input\./)
    expect(s).not.toMatch(/input\.(status|distanceM|path|key|bucket|anchor|radius)/)
    for (const line of s.split('\n').filter((l) => /console\.(log|error|warn|info)/.test(l))) {
      expect(line, line).not.toMatch(/latitude|longitude|input\b|sessionUrl|\.path|details/)
    }
    expect(s).not.toMatch(/console\.log/)
    // Mẫu vị trí của MÁY được kiểm bằng cùng hàm với client (miền giá trị, sai số, tuổi ≤ 30 giây lúc chụp); toạ độ KHÔNG gửi xuống DB.
    expect(s).toContain('const problem = sampleProblem({')
    expect(s).toContain('ageMs: input.capturedAtMs - input.locationAtMs')
    expect(s).toContain("supabase.from('tasks').select('*')")
    const rpc = s.slice(s.indexOf("supabaseAdmin.rpc('rpc_task_photo_reserve'"), s.indexOf("console.error('[task-photo reserve]'"))
    expect((rpc.match(/p_[a-z_]+:/g) ?? []).sort()).toEqual(
      ['p_accuracy_m:', 'p_captured_at:', 'p_file_id:', 'p_location_at:', 'p_path:', 'p_rule_version:', 'p_task_id:', 'p_thumbnail_path:', 'p_user_id:'])
    expect(rpc).not.toMatch(/latitude|longitude/)
    // Cửa hàng chỉ đọc mã + tên (dòng cuối của dấu) — không đọc toạ độ.
    expect(s).toContain("supabase.from('stores').select('code, name')")
  })

  test('không còn đối chiếu nhà thuốc ở BẤT KỲ đâu trong mã ứng dụng (mốc, bán kính, khoảng cách, nhãn gần / xa)', () => {
    const banned = /photo_anchor|photo_radius|location_status|locationStatus|distance_m\b|distanceM|radiusM|haversine|classifyLocation|storesMissingAnchor|MISSING_ANCHOR|NO_ANCHOR|LOCATION_STATUS|locationNeedsReview|reviewSummary|Gần nhà thuốc|Xa nhà thuốc|Cách nhà thuốc|toạ độ mốc/
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) { if (e.name !== 'node_modules' && !e.name.startsWith('.')) walk(rel) } else if (/\.(ts|tsx)$/.test(e.name)) {
          read(rel).split('\n').forEach((line, i) => { if (banned.test(line)) hits.push(`${rel}:${i + 1}`) })
        }
      }
    }
    for (const d of ['app', 'components', 'lib']) walk(d)
    expect(hits).toEqual([])
    // Không truy vấn nào đọc toạ độ cửa hàng.
    const env = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')
    expect(env).not.toMatch(/toạ độ mốc|bán kính 200/)
    expect(read('lib/tasks/photoPolicy.ts')).not.toMatch(/from\('stores'\)|anchor/i)
  })

  test('CAM-01 · tạo lịch: tạo TẠM DỪNG rồi bật + kích hoạt trong một RPC của service role; hỏng ⇒ gỡ toàn bộ, không còn lịch thường chạy thay', () => {
    const s = read('app/actions/tasks.ts')
    const fn = s.slice(s.indexOf('export async function createTaskSchedule('), s.indexOf('export async function setSchedulePhotoPolicy('))
    const iFlag = fn.indexOf('if (!isTasksLivePhotoEnabled())'), iStore = fn.indexOf('if (!isPrivateStorageReady())'), iTpl = fn.indexOf(".from('task_templates')")
    expect(iFlag).toBeGreaterThan(0)
    expect(iStore).toBeGreaterThan(iFlag)
    expect(iTpl).toBeGreaterThan(iStore)                                  // kiểm cờ + kho TRƯỚC khi tạo bất cứ thứ gì
    expect(fn).toContain('...(wantLivePhoto ? { is_active: false } : {}),')
    const rpc = fn.slice(fn.indexOf("supabaseAdmin.rpc('rpc_set_schedule_photo_policy'"))
    expect(rpc.slice(0, 260)).toMatch(/p_actor: user\.id, p_actor_is_super: isSuperAdminEmail\(user\.email\), p_schedule_id: schedule\.id,\s+p_policy: 'live_geo_v1', p_activate: true/)
    expect(fn.indexOf(".from('task_schedule_stores').insert(")).toBeLessThan(fn.indexOf("supabaseAdmin.rpc('rpc_set_schedule_photo_policy'"))
    const failBranch = rpc.slice(rpc.indexOf('if (polError || !pol?.success) {'), rpc.indexOf('// 5. Audit log'))
    expect(failBranch).toContain("await supabase.from('task_templates').delete().eq('id', template.id)")
    expect(failBranch).toContain("await supabaseAdmin.from('task_templates').delete().eq('id', template.id)")
    expect(failBranch).toContain('lịch chưa được tạo')
    // Không còn đường gọi RPC bằng phiên người dùng (RPC chỉ cấp cho service_role).
    expect(s).not.toMatch(/supabase\.rpc\('rpc_set_schedule_photo_policy'/)
  })

  test('CAM-01 · bật / tắt trên lịch: phiên + cờ + kho kiểm ở app, người gọi lấy từ phiên; tắt được khi cờ tắt', () => {
    const s = read('app/actions/tasks.ts')
    const fn = s.slice(s.indexOf('export async function setSchedulePhotoPolicy('), s.indexOf('export async function pauseSchedule('))
    expect(fn.indexOf('auth.getUser()')).toBeLessThan(fn.indexOf('supabaseAdmin.rpc('))
    expect(fn).toContain("if (!user) return { error: 'Not authenticated' }")
    const gate = fn.slice(fn.indexOf("if (policy === 'live_geo_v1') {"), fn.indexOf('const { data, error } = await supabaseAdmin.rpc('))
    expect(gate).toContain('isTasksLivePhotoEnabled()')
    expect(gate).toContain('isPrivateStorageReady()')
    expect(fn).toContain('p_actor: user.id, p_actor_is_super: isSuperAdminEmail(user.email), p_schedule_id: scheduleId, p_policy: policy, p_activate: false')
    expect(fn).not.toMatch(/p_actor:\s*(scheduleId|policy|input)/)
  })

  test('CAM-05 · nộp: task trực tiếp kiểm đủ + đúng đầu ra TRƯỚC khi gọi RPC; sửa task trực tiếp giữ cửa hàng + Ảnh', () => {
    const s = read('app/actions/tasks.ts')
    const sub = s.slice(s.indexOf('export async function submitTask('), s.indexOf("supabase.rpc('rpc_submit_task_result'"))
    expect(sub).toContain('liveOutputProblem(requiredOutputs, outputData, taskId, TASK_RESULT_PUBLIC_BASE)')
    expect(sub).toContain("isLivePhotoPolicy((task as { photo_policy?: string | null }).photo_policy)")
    const upd = s.slice(s.indexOf('export async function updateTask('), s.indexOf('export async function updateTaskStatus('))
    expect(upd).toContain('store_id:         storeIdForWrite,')
    expect(upd).toContain('required_outputs: outputsForWrite,')
    expect(upd).toMatch(/const storeIdForWrite = liveTask\s+\? \(\(existingTask as \{ store_id\?: string \| null \} \| null\)\?\.store_id \?\? null\)/)
    expect(upd).toContain("? [...requiredOutputsRaw, 'image']")
  })

  test('CAM-03 · hạn nháp theo expires_at của DB ở MỌI đường: mở phiên upload, xác nhận, xem ảnh nháp', () => {
    const up = read('app/actions/uploads.ts')
    const live = up.slice(up.indexOf('async function createLivePhotoUploadUrl'))
    expect(live).toContain('expires_at')
    expect(live.indexOf("Date.parse(String(row.expires_at)) > Date.now()")).toBeLessThan(live.indexOf('createPrivateUploadSession('))
    const act = read('app/actions/taskPhotos.ts')
    const done = act.slice(act.indexOf('export async function completeTaskPhoto('))
    expect(done.indexOf("'EXPIRED')")).toBeGreaterThan(0)
    expect(done.indexOf("'EXPIRED')")).toBeLessThan(done.indexOf('getPrivateObjectMeta(row.path)'))
    const route = read('app/api/tasks/photos/[id]/route.ts')
    expect(route).toContain("} else if (row.uploaded_by !== user.id || row.linked_at || !(Date.parse(String(row.expires_at)) > Date.now())) {")
  })

  test('createUploadUrl: task ảnh trực tiếp không nhận ảnh có sẵn ở ô nào; đường riêng tư không trả key và không có fallback công khai', () => {
    const s = read('app/actions/uploads.ts')
    expect(s).toContain("if (isLivePhotoPolicy(task.photo_policy) && (outputType === 'image' || ct.startsWith('image/')))")
    const live = s.slice(s.indexOf('async function createLivePhotoUploadUrl'))
    expect(live).toContain('row.uploaded_by !== user.id')
    expect(live).toContain("key: ''")
    expect(live).not.toMatch(/publicUrlFor|GCS_PUBLIC_BASE_URL|createResumableSession\(/)
    const c = read('lib/storage/uploadClient.ts')
    expect(c).toMatch(/task_live_photo/)
  })

  test('cron sinh task: chép cột ảnh vào CẢ BA nhánh tạo task; lượt chạy lại luôn đọc giá trị đã ghim; lỗi cấu hình dừng TRƯỚC khi tạo lượt chạy', () => {
    const s = read('app/api/cron/generate-recurring-tasks/route.ts')
    expect((s.match(/\.\.\.livePhotoColumns,/g) ?? []).length).toBe(3)
    expect(s).toContain("const livePhotoColumns = photoPin.policy === 'live_geo_v1' ? { photo_policy: 'live_geo_v1' } : {}")
    expect(s).toContain('resolveRunPhotoPin({')
    const pin = s.slice(s.indexOf('let pinned:'), s.indexOf('const photoPin: PhotoPin'))
    expect(pin).toContain('if (existingRun) {')
    expect(pin).not.toMatch(/if \(livePhotoEnabled\) \{\s*if \(existingRun\)/)
    expect(pin).toContain("!livePhotoEnabled && pinError?.code === '42703'")
    const cfg = s.slice(s.indexOf("if (photoPin.policy === 'config_error') {"), s.indexOf('// Create the run record, or reuse'))
    expect(cfg.length).toBeGreaterThan(200)
    expect(cfg).toContain("status: 'failed', error_message: photoPin.message")
    expect(cfg).not.toMatch(/from\('tasks'\)|next_run_at/)
    expect(cfg.trimEnd().endsWith('continue\n    }')).toBe(true)
    expect(s).not.toMatch(/latitude|longitude|photo_radius|photo_anchor/)
    expect(s).toContain("photo_policy_downgraded: schedulePhotoPolicy.get(sched.id) === 'live_geo_v1' && photoPin.policy !== 'live_geo_v1'")
  })

  test('cron dọn: chỉ xoá key trong vùng task-photos/, ghi lượt quét cuối TRƯỚC khi đánh dấu deleted_at, rút hàng đợi hai lượt', () => {
    const s = read('app/api/cron/cleanup-uploads/route.ts')
    // Mọi lệnh xoá object riêng tư đi qua một hàm có chặn vùng key (hàng đợi do DB ghi, nhưng cron không tin mù).
    expect(s.match(/deletePrivateObject\(/g)).toHaveLength(1)
    const guard = s.slice(s.indexOf('async function deletePrivateKeys'), s.indexOf('async function drainPurgeQueue'))
    expect(guard).toContain("!k.startsWith(PRIVATE_KEY_PREFIX) || k.includes('..')")
    expect(guard.indexOf('return false')).toBeLessThan(guard.indexOf('deletePrivateObject('))
    expect(s).toContain("const PRIVATE_KEY_PREFIX = 'task-photos/'")
    // Ảnh chưa nộp đã dọn: hàng đợi (lượt quét cuối sau khi phiên upload nối tiếp hết hạn) được ghi trước, hỏng thì KHÔNG đánh dấu.
    const live = s.slice(s.indexOf('async function cleanupLivePhotos'), s.indexOf('// GET /api/cron/cleanup-uploads'))
    const iQueue = live.indexOf(".from('task_photo_purge_queue').insert(")
    const iMark = live.indexOf('.update({ deleted_at:')
    expect(iQueue).toBeGreaterThan(0)
    expect(iMark).toBeGreaterThan(iQueue)
    expect(live.slice(iQueue, iMark)).toContain("skipped: 'queue_error'")
    expect(live).toContain('final: true')
    expect(live).toContain(".is('linked_at', null)")
    // Hàng đợi: lượt đầu xoá rồi dời hạn (final), lượt cuối xoá rồi mới bỏ dòng; DB chưa có bảng ⇒ bỏ qua êm.
    const drain = s.slice(s.indexOf('async function drainPurgeQueue'), s.indexOf('async function cleanupLivePhotos'))
    expect(drain).toContain(".lte('not_before', new Date().toISOString())")
    expect(drain).toContain('(r.final ? finals : firsts).push(r.id)')
    expect(drain).toContain(".delete().in('id', finals)")
    expect(drain).toContain('.update({ final: true, not_before:')
    expect(drain).toContain("if (error.code === 'PGRST205' || error.code === '42P01') return { purged: 0, failed: 0, skipped: 'no_table', errors: [] }")
    // Audit r2 §4.1: lỗi DB / kho được báo rõ — phản hồi ok:false + HTTP 500, không chỉ ok:true. "Chưa có migration" không phải lỗi.
    expect(live).toContain("if (error.code === 'PGRST202') return { deleted: 0, failed: 0, skipped: 'no_rpc', errors: [] }")
    for (const code of ['claim_rpc_failed', 'private_storage_not_configured', 'storage_delete_failed:', 'purge_queue_insert_failed', 'mark_deleted_failed']) expect(live, code).toContain(code)
    for (const code of ['purge_queue_query_failed', 'purge_queue_delete_failed', 'purge_queue_reschedule_failed', 'storage_delete_failed:']) expect(drain, code).toContain(code)
    expect((s.match(/\{ status: allOk \? 200 : 500 \}/g) ?? []).length).toBe(1)
    expect(s).toContain('errors.push(...liveErrors)')
    expect(s).not.toMatch(/NextResponse\.json\(\{ ok: true/)
    // Hạn nháp do DB quyết định (expires_at) — cron không truyền số giờ.
    expect(live).toContain('p_grace_minutes: LIVE_GRACE_MINUTES, p_limit: LIVE_BATCH,')
    expect(s).not.toMatch(/p_expire_hours|LIVE_EXPIRE_HOURS/)
    expect(s).toMatch(/const LIVE_RESWEEP_DAYS = 8\b/)
    // Không ghi object key vào log.
    for (const line of s.split('\n').filter((l) => l.includes('console.error'))) expect(line).not.toMatch(/\bpath\b|\bkeys?\b|\bk\b/)
  })

  test('xác nhận ảnh hỏng: chỉ xoá object sau khi RPC xác nhận đã bỏ được dòng', () => {
    const s = read('app/actions/taskPhotos.ts')
    const bad = s.slice(s.indexOf('if (bad) {'), s.indexOf("'BAD_OBJECT')"))
    expect(bad).toContain("if (!dropErr && (dropped as RpcJson)?.success) {")
    expect(bad.indexOf('rpc_task_photo_discard')).toBeLessThan(bad.indexOf('deletePrivateObject('))
  })
})
