// 2026-12-05 审计 P2-1 / P2-2 回归。
//
// P2-1：`sessions/` 目录名把 `/` 直接换成 `-`，编码不可逆 —— `/w/a-b` 与 `/w/a/b`
//       都是 `--w-a-b--`，会话被认到另一棵树，之后浏览器/移动/删除全在错误的根里生效。
// P2-2：文件名里的 U+2028/U+2029（行/段分隔符）原样进原生列表标题，能伪造第二行。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeSessionsDirName,
  listDir,
  safeLabel,
  sessionsDirName,
  stripInvisible,
  workspaceRoot,
  workspaceRootForSession,
} from '../lib/workspace.js'
import { displayName } from '../lib/view.js'

const tempDir = (prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  test.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------- P2-1：目录名转义 ----------------

test('sessions 目录名：`-` 与 `/` 不再撞名，而且能逐段解回去', () => {
  const dash = '/w/a-b'
  const nested = '/w/a/b'
  assert.notEqual(sessionsDirName(dash), sessionsDirName(nested))
  assert.equal(decodeSessionsDirName(sessionsDirName(dash)), dash)
  assert.equal(decodeSessionsDirName(sessionsDirName(nested)), nested)
  assert.equal(decodeSessionsDirName('----'), '/')
})

test('sessions 目录名：百分号/中文/空格/点都能原样往返', () => {
  for (const path of [
    '/opt/miao/dev/workspace',
    '/w/100%/x',
    '/w/中文-目录/%2D',
    '/w/a_b.c d-x',
    '/a--b',
  ]) {
    assert.equal(decodeSessionsDirName(sessionsDirName(path)), path, path)
  }
  // 解不准的形态（老格式里的裸 %）要明确返回 undefined，不许瞎猜
  assert.equal(decodeSessionsDirName('--w-100%-x--'), undefined)
})

test('会话按可逆转义目录解析到自己的工作区', () => {
  const home = tempDir('dsh-home-')
  const parent = tempDir('dsh-ws-')
  const dash = join(parent, 'a-b')
  const nested = join(parent, 'a', 'b')
  mkdirSync(dash, { recursive: true })
  mkdirSync(nested, { recursive: true })
  const sessionId = 'sess-1'
  mkdirSync(join(home, 'sessions', sessionsDirName(nested), sessionId), { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['dash', 'nested'] },
    tables: { workspaces: { dash: { path: dash, sessionIds: [] }, nested: { path: nested, sessionIds: [] } } },
  }))
  assert.equal(workspaceRootForSession(sessionId, { DSH_HOME: home }, home), nested)
})

test('旧格式撞名：用内核记的会话 cwd 认到正确的那棵树', () => {
  const home = tempDir('dsh-home-')
  const parent = tempDir('dsh-ws-')
  const dash = join(parent, 'a-b')
  const nested = join(parent, 'a', 'b')
  for (const p of [dash, nested]) mkdirSync(p, { recursive: true })
  const sessionId = 'sess-1'
  const legacy = `--${parent.replace(/^\//, '').replace(/\//g, '-')}-a-b--`
  mkdirSync(join(home, 'sessions', legacy, sessionId), { recursive: true })
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  writeFileSync(join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`),
    JSON.stringify({ version: 7, record: { identity: { cwd: nested } } }))
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['dash', 'nested'] },
    tables: { workspaces: { dash: { path: dash, sessionIds: [] }, nested: { path: nested, sessionIds: [] } } },
  }))
  assert.equal(workspaceRootForSession(sessionId, { DSH_HOME: home }, home), nested)
})

test('旧格式撞名又没缓存时不乱认：宁可退回工作区根，也不指错树', () => {
  const home = tempDir('dsh-home-')
  const parent = tempDir('dsh-ws-')
  const other = join(parent, 'z-other')
  const dash = join(parent, 'a-b')
  const nested = join(parent, 'a', 'b')
  for (const p of [other, dash, nested]) mkdirSync(p, { recursive: true })
  const sessionId = 'sess-1'
  // 审计 r8 的复现：只给 nested 建会话目录，名字是旧格式（`/`→`-`），与 dash 撞名
  const legacy = `--${parent.replace(/^\//, '').replace(/\//g, '-')}-a-b--`
  mkdirSync(join(home, 'sessions', legacy, sessionId), { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['other', 'dash', 'nested'] },
    tables: {
      workspaces: {
        other: { path: other, sessionIds: [] },
        dash: { path: dash, sessionIds: [] },
        nested: { path: nested, sessionIds: [] },
      },
    },
  }))
  const got = workspaceRootForSession(sessionId, { DSH_HOME: home }, home)
  assert.notEqual(got, dash, '旧代码会按注册表顺序认领 dash（错树）')
  assert.notEqual(got, nested, '没法验证的会话不该声称属于 nested')
  assert.equal(got, workspaceRoot({ DSH_HOME: home }, home), '应退回默认工作区根')
})

test('旧格式不撞名时仍然能认出来（历史会话不能全丢）', () => {
  const home = tempDir('dsh-home-')
  const parent = tempDir('dsh-ws-')
  const only = join(parent, 'x-y')
  mkdirSync(only, { recursive: true })
  const sessionId = 'sess-2'
  const legacy = `--${only.replace(/^\//, '').replace(/\//g, '-')}--`
  mkdirSync(join(home, 'sessions', legacy, sessionId), { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['only'] },
    tables: { workspaces: { only: { path: only, sessionIds: [] } } },
  }))
  assert.equal(workspaceRootForSession(sessionId, { DSH_HOME: home }, home), only)
})

// ---------------- P2-2：U+2028 / U+2029 ----------------

test('displayName / safeLabel / stripInvisible 都不留行分隔符', () => {
  const name = 'ok\u2028伪造的第二行.txt'
  for (const out of [displayName(name), safeLabel(name), stripInvisible(name)]) {
    assert.ok(!out.includes('\u2028'), JSON.stringify(out))
    assert.ok(!out.includes('\u2029'), JSON.stringify(out))
  }
  assert.equal(safeLabel(name), 'ok 伪造的第二行.txt')
  assert.equal(displayName('a\u2029b'), 'a b')
})

test('listDir 的 label 不带 U+2028/U+2029（真文件名）', () => {
  const root = tempDir('dsh-ws-')
  writeFileSync(join(root, 'ok\u2028伪造的第二行.txt'), 'x')
  writeFileSync(join(root, 'seg\u2029two.txt'), 'x')
  const listing = listDir(root, '')
  assert.ok(Array.isArray(listing.entries) && listing.entries.length === 2, JSON.stringify(listing))
  for (const entry of listing.entries) {
    assert.ok(!entry.label.includes('\u2028'), JSON.stringify(entry.label))
    assert.ok(!entry.label.includes('\u2029'), JSON.stringify(entry.label))
    // 原名（操作用的 rel）必须保持原样，否则就动不了这个文件
    assert.ok(entry.rel.includes('\u2028') || entry.rel.includes('\u2029'), entry.rel)
  }
})

// ---------------- 2026-12-12 审计 P2-15 / P2-16 ----------------

test('P2-15：无论新旧临时名，归属不明都不隐藏、不清理', () => {
  const root = tempDir('dsh-ws-')
  writeFileSync(join(root, '.dsh-go-files-0f8fad5b-d9cb-469f-a165-70867728950e.part'), 'temp')
  writeFileSync(join(root, '.upload-0f8fad5b-d9cb-469f-a165-70867728950e.part'), 'half')
  // 用户自己的文件：前缀像，但不是半成品形态 —— 必须能在列表里看到
  writeFileSync(join(root, '.upload-notes.md'), 'mine')
  writeFileSync(join(root, '.upload-x.part'), 'also mine')
  const names = listDir(root, '').entries.map((e) => e.name)
  assert.deepEqual(names.sort(), ['.dsh-go-files-0f8fad5b-d9cb-469f-a165-70867728950e.part', '.upload-0f8fad5b-d9cb-469f-a165-70867728950e.part', '.upload-notes.md', '.upload-x.part'])
})

test('P2-15：`.git` 目录照样隐藏，`.git` 普通文件（worktree）要列出来', () => {
  const root = tempDir('dsh-ws-')
  mkdirSync(join(root, '.git', 'objects'), { recursive: true })
  writeFileSync(join(root, '.gitdir-ref'), 'x')
  const withDir = listDir(root, '')
  assert.deepEqual(withDir.entries.map((e) => e.name), ['.gitdir-ref'])

  // 换成 git worktree 的那种 `.git` 文件
  const sub = join(root, 'sub-dir')
  mkdirSync(sub)
  writeFileSync(join(sub, '.git'), 'gitdir: /elsewhere/.git/worktrees/sub\n')
  const listing = listDir(root, 'sub-dir')
  assert.deepEqual(listing.entries.map((e) => e.name), ['.git'])
  assert.equal(listing.entries[0].dir, false)
  assert.equal(listing.total, 1)
})
