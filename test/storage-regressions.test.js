import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fixture } from './panel-fixture.js'
import {
  fileIdentity, listDir, moveFile, moveTargetIdentity, savePicked, workspaceRootForSession,
} from '../lib/workspace.js'

test('old temporary-looking uploads are visible and opening folders never deletes unrelated files', (t) => {
  const { put, root } = fixture(t)
  const name = '.upload-0f8fad5b-d9cb-469f-a165-70867728950e.part'
  const { folder, saved, failed } = savePicked([{ name, handle: 'x', bytes: 2 }], () => Buffer.from('ok'), { root })
  assert.equal(failed.length, 0)
  assert.equal(saved[0].name, name)
  const data = join(root, folder, name)
  const other = put('unrelated/.upload-' + 'a'.repeat(36) + '.part')
  for (const file of [data, other]) utimesSync(file, 1000000, 1000000)
  listDir(root, 'unrelated')
  assert.equal(listDir(root, folder).entries[0].name, name)
  assert.equal(readFileSync(other, 'utf8'), 'hello')
  assert.equal(readFileSync(data, 'utf8'), 'ok')
})

test('UTF-8 uploads preserve extensions and collision suffixes within byte and character limits', (t) => {
  const { root } = fixture(t)
  const names = ['界'.repeat(84) + '.jpg', '文'.repeat(83) + '.pdf', '文'.repeat(83) + '.pdf', 'a'.repeat(100) + '.png']
  const { saved, failed, folder } = savePicked(names.map((name) => ({ name, handle: 'h', bytes: 5 })),
    () => Buffer.from('hello'), { root })
  assert.deepEqual(failed, [])
  assert.equal(saved.length, 4)
  assert.equal(new Set(saved.map(({ name }) => name)).size, 4)
  for (const [index, { name }] of saved.entries()) {
    assert.ok(Buffer.byteLength(name) <= 255 && [...name].length <= 100)
    assert.ok(name.endsWith(names[index].slice(-4)))
    assert.equal(readFileSync(join(root, folder, name), 'utf8'), 'hello')
  }
  assert.ok(saved[2].name.endsWith(' (2).pdf'))
  assert.equal(readdirSync(join(root, folder)).length, 4)
})

test('an upload collision with a dangling link picks the next free name without overwriting', (t) => {
  const { root, mkdir } = fixture(t)
  const dir = mkdir('work/out')
  symlinkSync('missing', join(dir, 'a.txt'))
  const result = savePicked([{ name: 'a.txt', handle: 'h', bytes: 2 }], () => Buffer.from('ok'), { root, folder: 'out' })
  assert.equal(result.saved[0].name, 'a (2).txt')
  assert.ok(!existsSync(join(dir, 'missing')))
})

test('a picker read cannot redirect a pending upload to a newly created same-name folder', (t) => {
  const { root, mkdir } = fixture(t)
  const dir = mkdir('work/out')
  const result = savePicked([{ name: 'a.txt', handle: 'h', bytes: 2 }], () => {
    renameSync(dir, join(root, 'prior'))
    mkdirSync(dir)
    return Buffer.from('ok')
  }, { root, folder: 'out' })
  assert.equal(result.failed[0].reason, 'changed')
  assert.deepEqual(readdirSync(dir), [])
})

test('an EXDEV fallback must not copy an edit made after the selection and before opening the source', (t) => {
  const { root, put, mkdir } = fixture(t)
  const file = put('draft.txt', 'old')
  const to = mkdir('work/to')
  const result = moveFile(root, 'draft.txt', 'to', {
    expect: fileIdentity(root, 'draft.txt'), expectDir: moveTargetIdentity(root, 'to'),
    link() {
      appendFileSync(file, ' plus edits')
      throw Object.assign(new Error('test volume boundary'), { code: 'EXDEV' })
    },
  })
  assert.equal(result.error, 'source-changed')
  assert.equal(readFileSync(file, 'utf8'), 'old plus edits')
  assert.deepEqual(readdirSync(to), [])
})

test('a selected workspace root has a target identity and a replaced folder cannot receive a file', (t) => {
  const { root, mkdir, put } = fixture(t)
  put('src/note.txt')
  assert.equal(typeof moveTargetIdentity(root, ''), 'string')
  const dir = mkdir('work/to')
  const expectDir = moveTargetIdentity(root, 'to')
  renameSync(dir, join(root, 'old'))
  mkdirSync(dir)
  assert.equal(moveFile(root, 'src/note.txt', 'to', { expectDir }).error, 'changed')
  assert.ok(existsSync(join(root, 'src/note.txt')))
  assert.deepEqual(readdirSync(dir), [])
})

test('multiple registry owners require corroboration, and aliases of one real root do not conflict', (t) => {
  const { mkdir, temp } = fixture(t)
  const home = mkdir('dsh')
  const a = mkdir('a')
  const b = mkdir('b')
  const alias = join(temp, 'alias')
  symlinkSync(a, alias)
  const registry = join(mkdir('dsh/storages'), 'workspace.json')
  const set = (paths) => {
    const workspaces = paths.map((path) => ({ path, sessionIds: ['s'] }))
    writeFileSync(registry, JSON.stringify({ global: { workspaceIds: [0, 1] }, tables: { workspaces } }))
  }
  const resolve = () => workspaceRootForSession('s', { DSH_HOME: home }, home, { rejectAmbiguous: true })
  set([a, b])
  assert.equal(resolve(), null)
  set([b, a])
  assert.equal(resolve(), null)
  set([alias, a])
  assert.equal(resolve(), a)
  set([b, a])
  writeFileSync(join(mkdir('dsh/storages/session_projcache/sessions'), 's.json'), JSON.stringify({ record: { identity: { cwd: a } } }))
  assert.equal(resolve(), a)
})

test('a pending picker cannot upload into a same-path replacement workspace', (t) => {
  const { temp, root, click, tap } = fixture(t)
  const picker = click('上传文件')
  renameSync(root, join(temp, 'previous'))
  mkdirSync(root)
  const effect = tap(picker.action, { status: 'selected', files: [{ handle: 'x', name: 'transfer.jpg', bytes: 5 }] })
  assert.match(effect.toast, /工作区已改变/)
  assert.deepEqual(readdirSync(root), [])
})

test('a missing registered owner or invalid session name cannot silently use a different root', (t) => {
  const { temp, mkdir, root } = fixture(t)
  const home = mkdir('dsh')
  const workspaces = {
    other: { path: root },
    lost: { path: join(temp, 'absent'), sessionIds: ['session-gone'] },
  }
  writeFileSync(join(mkdir('dsh/storages'), 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['other', 'lost'] }, tables: { workspaces },
  }))
  const find = (id) => workspaceRootForSession(id, { DSH_HOME: home }, home, { rejectAmbiguous: true })
  for (const id of ['session-gone', 'gone', '..', '../invalid']) assert.equal(find(id), null)
  assert.equal(find(undefined), root)
  assert.equal(find('new'), root)
})
