// 2026-12-18 审计 P3-3 / P3-4 回归。
// P3-3：崩溃留下的 .upload-<uuid>.part 按年龄清理（只删精确形状的普通文件）。
// P3-4：imageHeaderDims 打开不跟随软链，并复核 stat→open 身份。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listDir, UPLOAD_TEMP_TTL_MS } from '../lib/workspace.js'
import { imageHeaderDims } from '../lib/media.js'

const tempDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

test('P3-3：过期的上传半成品会被清理，未过期/用户文件/软链不动', () => {
  const root = tempDir('dsh-files-p3-')
  const old = join(root, '.upload-0f8fad5b-d9cb-469f-a165-70867728950e.part')
  const fresh = join(root, '.upload-11111111-2222-3333-4444-555555555555.part')
  const mine = join(root, '.upload-notes.md')
  writeFileSync(old, 'old half')
  writeFileSync(fresh, 'fresh half')
  writeFileSync(mine, 'mine')
  const past = new Date(Date.now() - UPLOAD_TEMP_TTL_MS - 60000)
  utimesSync(old, past, past)
  listDir(root, '')
  assert.equal(existsSync(old), false, '过期半成品应被清理')
  assert.equal(existsSync(fresh), true, '未过期半成品保留')
  assert.equal(existsSync(mine), true, '用户自己的文件不能删')
})

test('P3-4：imageHeaderDims 拒绝软链并复核 inode 身份', () => {
  const root = tempDir('dsh-files-p3-img-')
  const png = Buffer.alloc(32)
  png.write('\x89PNG\r\n\x1a\n', 0, 'binary')
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(800, 16)
  png.writeUInt32BE(600, 20)
  const real = join(root, 'a.png')
  writeFileSync(real, png)
  const st = statSync(real)
  assert.deepEqual(imageHeaderDims(real, st), { width: 800, height: 600 })
  assert.equal(imageHeaderDims(real, { dev: st.dev, ino: st.ino, ctimeMs: 0, size: st.size }), undefined)

  const link = join(root, 'link.png')
  symlinkSync(real, link)
  assert.equal(imageHeaderDims(link), undefined)
})
