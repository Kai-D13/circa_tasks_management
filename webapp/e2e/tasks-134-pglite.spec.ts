import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test, expect } from '@playwright/test'

// TASK-CAMERA-1 (Q-242, phạm vi r2.1) — chạy QA migration 134 trên PGlite (scripts/qa-tasks-134.mjs) trong full suite:
// preflight / chạy lại / CRLF, trigger khoá sửa trực tiếp qua REST (task, lịch, mẫu, dòng ảnh), bật / tắt + kích hoạt lịch chỉ qua
// RPC của service role (CAM-01), cấp chỗ / xác nhận / bỏ ảnh + hạn nháp (CAM-03), nộp nhánh live_geo_v1 (CAM-02 quyền theo cửa
// hàng, CAM-05 đủ đầu ra, làm lại, QLCH nộp thay, cha / con), quyền đọc metadata trực tiếp (CAM-02), dọn ảnh, ma trận ACL,
// rollback. Không có cột / logic toạ độ nhà thuốc. Không DB thật. Tranh chấp hai phiên: scripts/qa-tasks-134-pg15.mjs (chạy tay).
// Cần `npm i --no-save @electric-sql/pglite@0.2.17`; thiếu ⇒ script thoát 2 ⇒ FAIL rõ.

test('TASK-CAMERA-1 · migration 134 — QA PGlite (trigger / RPC / ACL / rollback) @desktop', () => {
  test.setTimeout(300_000)
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'scripts', 'qa-tasks-134.mjs')], { encoding: 'utf8', timeout: 290_000 })
  const out = `${r.stdout}\n${r.stderr}`
  expect(out, out.slice(-2000)).toMatch(/ĐẠT: \d+ đạt · 0 lỗi/)
  expect(r.status).toBe(0)
})
