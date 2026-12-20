import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dateFolder,
  deleteEmptyFolder,
  deleteFile,
  humanSize,
  iconOf,
  languageOf,
  listDir,
  previewFile,
  relativeOf,
  resolveInside,
  rootOf,
  safeName,
  savePicked,
  shortTime,
  uniquePath,
  UPLOAD_DIR,
  moveFile,
  workspaceRoot,
  workspaceRootForSession,
} from '../lib/workspace.js'

function tempRoot() {
  return rootOf(mkdtempSync(join(tmpdir(), 'dsh-ws-')))
}

test('resolveInside stays inside the workspace', () => {
  const root = tempRoot()
  try {
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'x.txt'), 'hi')
    assert.equal(resolveInside(root, 'a/b/x.txt'), join(root, 'a/b/x.txt'))
    assert.equal(resolveInside(root, ''), root)
    assert.equal(resolveInside(root, '..'), undefined)
    assert.equal(resolveInside(root, '../etc/passwd'), undefined)
    assert.equal(resolveInside(root, '/etc/passwd'), undefined)
    assert.equal(resolveInside(root, 'a/missing.txt'), join(root, 'a/missing.txt'))
    assert.equal(resolveInside(root, 'a\0b'), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveInside refuses a symlink that leads outside', () => {
  const root = tempRoot()
  const outside = tempRoot()
  try {
    writeFileSync(join(outside, 'secret.txt'), 'nope')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'))
    assert.equal(resolveInside(root, 'link.txt'), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('listDir never follows an outside directory symlink for child counts', () => {
  const root = tempRoot()
  const outside = tempRoot()
  try {
    writeFileSync(join(outside, 'one.txt'), '1')
    writeFileSync(join(outside, 'two.txt'), '2')
    symlinkSync(outside, join(root, 'escape'))
    const listing = listDir(root, '')
    const entry = listing.entries.find((item) => item.name === 'escape')
    assert.equal(entry.link, true)
    assert.equal(entry.dir, false)
    assert.equal(entry.count, undefined)
    assert.equal(listing.totalDir, 0)
    assert.equal(resolveInside(root, 'escape'), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('listDir sorts folders first, counts, and hides .git', () => {
  const root = tempRoot()
  try {
    mkdirSync(join(root, '.git', 'objects'), { recursive: true })
    mkdirSync(join(root, 'zeta'), { recursive: true })
    mkdirSync(join(root, 'Alpha'), { recursive: true })
    writeFileSync(join(root, 'b.txt'), 'bbb')
    writeFileSync(join(root, 'a.txt'), 'a')
    const listing = listDir(root, '')
    assert.equal(listing.error, undefined)
    assert.deepEqual(listing.entries.map((e) => e.name), ['Alpha', 'zeta', 'a.txt', 'b.txt'])
    assert.equal(listing.total, 4)
    assert.equal(listing.totalDir, 2)
    assert.equal(listing.totalFile, 2)
    assert.equal(listing.entries[0].count, 0)
    assert.equal(listing.entries[2].size, 1)
    assert.equal(listing.entries[2].rel, 'a.txt')
    assert.equal(listing.more, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listDir caps at LIST_LIMIT and reports the rest', () => {
  const root = tempRoot()
  try {
    for (let i = 0; i < 55; i += 1) writeFileSync(join(root, `f${String(i).padStart(2, '0')}.txt`), 'x')
    const listing = listDir(root, '')
    assert.equal(listing.total, 55)
    assert.equal(listing.entries.length, 50)
    assert.equal(listing.more, 5)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listDir reports missing and non-directory paths', () => {
  const root = tempRoot()
  try {
    writeFileSync(join(root, 'file.txt'), 'x')
    assert.equal(listDir(root, 'file.txt').error, 'not-directory')
    assert.equal(listDir(root, 'nope').error, 'missing')
    assert.equal(listDir(root, '../x').error, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('previewFile reads text, flags binaries and truncates long files', () => {
  const root = tempRoot()
  try {
    writeFileSync(join(root, 'a.md'), '# hello\nworld')
    const text = previewFile(root, 'a.md')
    assert.equal(text.text, '# hello\nworld')
    assert.equal(text.language, 'markdown')
    assert.equal(text.truncated, false)
    assert.ok(text.mtime > 0)

    writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
    assert.equal(previewFile(root, 'bin.dat').error, 'binary')

    // 没有 NUL 的二进制（很像 PDF / 压缩包）也该认出来
    writeFileSync(join(root, 'odd.bin'), Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f]))
    assert.equal(previewFile(root, 'odd.bin').error, 'binary')

    writeFileSync(join(root, 'long.txt'), 'x'.repeat(8000))
    const long = previewFile(root, 'long.txt')
    assert.equal(long.text.length, 6000)
    assert.equal(long.truncated, true)

    assert.equal(previewFile(root, 'missing.txt').error, 'missing')
    assert.equal(previewFile(root, '').error, 'directory')
    assert.equal(previewFile(root, '../x').error, 'denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('safeName strips paths and control characters', () => {
  assert.equal(safeName('photo.jpg'), 'photo.jpg')
  assert.equal(safeName('/sdcard/DCIM/photo.jpg'), 'photo.jpg')
  assert.equal(safeName('..\\..\\etc\\passwd'), 'passwd')
  assert.equal(safeName('  spaced.txt  '), 'spaced.txt')
  assert.equal(safeName('..'), 'file')
  assert.equal(safeName(''), 'file')
  assert.equal(safeName('a\u0000b.txt'), 'ab.txt')
  assert.equal(safeName('x'.repeat(300)).length, 100)
})

test('uniquePath never overwrites', () => {
  const root = tempRoot()
  try {
    writeFileSync(join(root, 'a.txt'), '1')
    const second = uniquePath(root, 'a.txt')
    assert.equal(second, join(root, 'a (2).txt'))
    writeFileSync(second, '2')
    assert.equal(uniquePath(root, 'a.txt'), join(root, 'a (3).txt'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('savePicked writes into artifacts/uploads/<date>/ and reports results', () => {
  const root = tempRoot()
  try {
    const files = [
      { handle: 'h1', name: '/sdcard/a.txt', bytes: 3 },
      { handle: 'h2', name: 'a.txt', bytes: 3 },
      { handle: 'h3', name: 'bad.txt', bytes: 3 },   // 2026-12-12 P2-16：没有 bytes 的文件现在直接 fail closed
    ]
    const data = { h1: Buffer.from('one'), h2: Buffer.from('two') }
    const result = savePicked(files, (handle) => {
      if (!data[handle]) throw new Error('gone')
      return data[handle]
    }, { root, now: new Date(2026, 10, 20, 12) })
    assert.equal(result.folder, `${UPLOAD_DIR}/2026-11-20`)
    assert.deepEqual(result.saved.map((f) => f.name), ['a.txt', 'a (2).txt'])
    assert.deepEqual(result.failed.map((f) => f.name), ['bad.txt'])
    assert.equal(listDir(root, result.folder).entries.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('savePicked refuses empty and non-buffer reads', () => {
  const root = tempRoot()
  try {
    const result = savePicked([{ handle: 'h', name: 'x', bytes: 0 }], () => Buffer.alloc(0), { root })
    assert.equal(result.saved.length, 0)
    assert.equal(result.failed.length, 1)
    const bad = savePicked([{ handle: 'h', name: 'x', bytes: 1 }], () => 'string', { root })
    assert.equal(bad.saved.length, 0)
    // P2-16：桥接没给大小 → 不做无界读，直接算失败
    const noSize = savePicked([{ handle: 'h', name: 'x' }], () => Buffer.from('xx'), { root })
    assert.equal(noSize.saved.length, 0)
    assert.equal(noSize.failed.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('helpers format sizes, dates and languages', () => {
  assert.equal(dateFolder(new Date(2026, 0, 2)), '2026-01-02')
  assert.equal(humanSize(0), '0 B')
  assert.equal(humanSize(1536), '1.5 KB')
  assert.equal(humanSize(2 * 1024 * 1024), '2.0 MB')
  assert.equal(languageOf('a.js'), 'javascript')
  assert.equal(languageOf('a.unknown'), undefined)
  assert.equal(iconOf('a.png'), 'image')
  assert.equal(iconOf('a.zip'), 'zip')
  assert.equal(iconOf('a.unknown'), 'file')
  assert.match(shortTime(new Date(2026, 10, 20, 9, 5).getTime()), /^11-20 09:05$/)
  assert.equal(shortTime(0), '')
})

test('relativeOf maps absolute paths back to workspace relatives', () => {
  const root = '/work'
  assert.equal(relativeOf(root, '/work'), '')
  assert.equal(relativeOf(root, '/work/a/b.txt'), 'a/b.txt')
})

test('workspaceRoot prefers env, then the DSH workspace registry', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
  try {
    mkdirSync(join(home, 'storages'), { recursive: true })
    const workspace = join(home, 'work')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: workspace } } },
    }))
    const env = { DSH_HOME: home }
    assert.equal(workspaceRoot(env, '/nowhere'), workspace)
    assert.equal(workspaceRoot({ ...env, DSH_WORKSPACE_ROOT: '/explicit' }, '/nowhere'), '/explicit')
    assert.equal(workspaceRoot({ DSH_HOME: join(home, 'missing') }, '/nowhere'), process.cwd())
    // 注册表里的目录不在了，也退回 cwd
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      global: { workspaceIds: ['w2'] },
      tables: { workspaces: { w2: { path: '/definitely/not/here' } } },
    }))
    assert.equal(workspaceRoot(env, '/nowhere'), process.cwd())
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('workspaceRootForSession follows the conversation, not the first workspace', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
  try {
    mkdirSync(join(home, 'storages'), { recursive: true })
    const bot = join(home, 'bot-ws')
    const real = join(home, 'real-ws')
    mkdirSync(bot, { recursive: true })
    mkdirSync(real, { recursive: true })
    // 内核新建工作区是 [新id, ...旧id]：DS Bot 这种空工作区排第一、真实工作区排第二
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      global: { workspaceIds: ['bot', 'real'] },
      tables: {
        workspaces: {
          bot: { path: bot, sessionIds: ['s-bot'] },
          real: { path: real, sessionIds: ['s-1', 's-2'] },
        },
      },
    }))
    const env = { DSH_HOME: home }
    // 这个对话属于 real → 用 real，而不是排第一的空 bot 工作区
    assert.equal(workspaceRootForSession('s-2', env, '/nowhere'), real)
    assert.equal(workspaceRootForSession('s-bot', env, '/nowhere'), bot)
    // 注册表 sessionIds 只是旧快照：新会话只在会话存储目录里
    const escaped = `--${real.replace(/^[/\\]+/, '').replace(/[/\\]/g, '-')}--`
    mkdirSync(join(home, 'sessions', escaped, 'session-new-1'), { recursive: true })
    assert.equal(workspaceRootForSession('session-new-1', env, '/nowhere'), real)
    // App 万一只传 uuid（不带 session- 前缀）也能对上
    assert.equal(workspaceRootForSession('new-1', env, '/nowhere'), real)
    // 会话目录还没建 → 不算命中
    assert.equal(workspaceRootForSession('99999999-uuid-only', env, '/nowhere'), bot)
    mkdirSync(join(home, 'sessions', escaped, 'session-99999999-uuid-only'))
    assert.equal(workspaceRootForSession('session-99999999-uuid-only', env, '/nowhere'), real)
    assert.equal(workspaceRootForSession('99999999-uuid-only', env, '/nowhere'), real)
    // 带路径分隔符的会话 id 不许拼进 sessions 路径
    assert.equal(workspaceRootForSession('../../etc', env, '/nowhere'), bot)
    assert.equal(workspaceRootForSession('session-real-1/../../x', env, '/nowhere'), bot)
    // 没有 sessionId（「全部功能」页签）→ 退回注册表第一个
    assert.equal(workspaceRootForSession(undefined, env, '/nowhere'), bot)
    assert.equal(workspaceRootForSession('', env, '/nowhere'), bot)
    // 会话不属于任何工作区 → 退回第一个
    assert.equal(workspaceRootForSession('s-unknown', env, '/nowhere'), bot)
    // 环境变量优先
    assert.equal(workspaceRootForSession('s-2', { ...env, DSH_WORKSPACE_ROOT: '/explicit' }, '/nowhere'), '/explicit')
    // 命中的工作区目录没了 → 退回第一个
    rmSync(real, { recursive: true, force: true })
    assert.equal(workspaceRootForSession('s-2', env, '/nowhere'), bot)
    // 注册表被删 → 引擎 cwd
    assert.equal(workspaceRootForSession('s-2', { DSH_HOME: join(home, 'missing') }, '/nowhere'), process.cwd())
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('savePicked reports a folder it cannot create', () => {
  const root = tempRoot()
  try {
    // artifacts 是个普通文件 → 默认落点 artifacts/uploads/<date>/ 建不出来，整批失败不抛异常
    const blocker = join(root, 'artifacts')
    writeFileSync(blocker, 'not a dir')
    const result = savePicked([{ handle: 'h', name: 'a.txt', bytes: 1 }], () => Buffer.from('x'), { root, now: new Date(2026, 10, 20, 12) })
    assert.equal(result.error, 'mkdir')
    assert.equal(result.saved.length, 0)
    assert.equal(result.failed.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deleteFile removes a file but refuses folders, links and escapes', () => {
  const root = tempRoot()
  const outside = tempRoot()
  try {
    writeFileSync(join(root, 'a.txt'), 'x')
    mkdirSync(join(root, 'dir'))
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'))
    assert.equal(deleteFile(root, 'a.txt').name, 'a.txt')
    assert.ok(!existsSync(join(root, 'a.txt')))
    assert.equal(deleteFile(root, 'dir').error, 'not-file')
    assert.equal(deleteFile(root, 'link.txt').error, 'link')
    assert.equal(deleteFile(root, '../etc').error, 'denied')
    assert.equal(deleteFile(root, '').error, 'denied')
    assert.equal(deleteFile(root, 'nope').error, 'missing')
    assert.ok(existsSync(join(outside, 'secret.txt')))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('deleteEmptyFolder only deletes empty folders', () => {
  const root = tempRoot()
  try {
    mkdirSync(join(root, 'empty'))
    mkdirSync(join(root, 'full'))
    writeFileSync(join(root, 'full', 'x.txt'), 'x')
    assert.equal(deleteEmptyFolder(root, 'empty').name, 'empty')
    assert.equal(deleteEmptyFolder(root, 'full').error, 'not-empty')
    assert.equal(deleteEmptyFolder(root, '').error, 'denied')
    assert.equal(deleteEmptyFolder(root, 'empty').error, 'missing')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('moveFile renames inside the workspace and never overwrites', () => {
  const root = tempRoot()
  try {
    mkdirSync(join(root, 'a'))
    mkdirSync(join(root, 'b'))
    writeFileSync(join(root, 'a', 'x.txt'), 'hello')
    const moved = moveFile(root, 'a/x.txt', 'b')
    assert.deepEqual(moved, { name: 'x.txt', dir: 'b' })
    writeFileSync(join(root, 'a', 'x.txt'), 'again')
    assert.equal(moveFile(root, 'a/x.txt', 'b').error, 'exists')
    assert.equal(moveFile(root, 'b/x.txt', 'b').error, 'same-dir')
    assert.equal(moveFile(root, 'a/x.txt', 'nope').error, 'no-target')
    assert.equal(moveFile(root, '../x', 'b').error, 'denied')
    assert.equal(moveFile(root, 'a/x.txt', '../out').error, 'no-target')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('move checks the selected identity and copies regular files across volumes', (t) => {
  const root = tempRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'docs'))
  const input = join(root, 'draft.txt')
  const text = 'work in progress\n'.repeat(5000)
  writeFileSync(input, text)
  const link = () => { throw Object.assign(new Error('separate volumes'), { code: 'EXDEV' }) }
  assert.equal(moveFile(root, 'draft.txt', 'docs', { expect: 'expired selection', link }).error, 'changed')
  assert.equal(readFileSync(input, 'utf8'), text)
  assert.deepEqual(moveFile(root, 'draft.txt', 'docs', { link }), { name: 'draft.txt', dir: 'docs' })
  assert.equal(existsSync(input), false)
  assert.equal(readFileSync(join(root, 'docs/draft.txt'), 'utf8'), text)
  writeFileSync(input, 'new draft')
  assert.equal(moveFile(root, 'draft.txt', 'docs', { link }).error, 'exists')
  assert.equal(readFileSync(input, 'utf8'), 'new draft')
  assert.equal(readFileSync(join(root, 'docs/draft.txt'), 'utf8'), text)
})

test('move copy branch keeps the source when it is modified after copying and before unlink', (t) => {
  const root = tempRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'docs'))
  const input = join(root, 'draft.txt')
  const dest = join(root, 'docs', 'draft.txt')
  writeFileSync(input, 'copied version')
  const link = () => { throw Object.assign(new Error('separate volumes'), { code: 'EXDEV' }) }
  const result = moveFile(root, 'draft.txt', 'docs', {
    link,
    afterCopy: () => appendFileSync(input, '\nlate edit'),
  })
  assert.equal(result.error, 'source-changed')
  assert.equal(readFileSync(input, 'utf8'), 'copied version\nlate edit', '源文件的新内容要保留')
  assert.equal(existsSync(dest), false, '复制出的旧快照要回滚')
})

test('move copy branch does not delete a concurrently modified destination when source unlink fails', async (t) => {
  const root = tempRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'docs'))
  const input = join(root, 'draft.txt')
  const dest = join(root, 'docs', 'draft.txt')
  writeFileSync(input, 'copied version')
  const realUnlink = fs.unlinkSync
  fs.unlinkSync = (path) => {
    if (path === input) {
      appendFileSync(dest, '\nlate dest edit')
      throw Object.assign(new Error('source is busy'), { code: 'EBUSY' })
    }
    return realUnlink(path)
  }
  syncBuiltinESMExports()
  try {
    const { moveFile: moveWithPatchedUnlink } = await import('../lib/workspace.js?rollback-test=1')
    const link = () => { throw Object.assign(new Error('separate volumes'), { code: 'EXDEV' }) }
    const result = moveWithPatchedUnlink(root, 'draft.txt', 'docs', { link })
    assert.equal(result.error, 'unsupported')
    assert.equal(readFileSync(input, 'utf8'), 'copied version', '源文件仍在')
    assert.equal(readFileSync(dest, 'utf8'), 'copied version\nlate dest edit',
      '目标被并发改写后，失败回滚不能按旧 inode 删掉新内容')
  } finally {
    fs.unlinkSync = realUnlink
    syncBuiltinESMExports()
  }
})

test('deleteFile / deleteEmptyFolder / moveFile refuse a symlinked parent that leads outside', () => {
  const root = tempRoot()
  const outside = tempRoot()
  try {
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    mkdirSync(join(outside, 'emptyd'))
    mkdirSync(join(root, 'ok'))
    symlinkSync(outside, join(root, 'escape'))
    assert.equal(deleteFile(root, 'escape/secret.txt').error, 'denied')
    assert.equal(deleteEmptyFolder(root, 'escape/emptyd').error, 'denied')
    assert.equal(moveFile(root, 'escape/secret.txt', 'ok').error, 'denied')
    assert.ok(existsSync(join(outside, 'secret.txt')))
    assert.ok(existsSync(join(outside, 'emptyd')))
    // 目标目录是指向外面的符号链接也拒绝
    writeFileSync(join(root, 'ok', 'f.txt'), 'x')
    assert.equal(moveFile(root, 'ok/f.txt', 'escape').error, 'no-target')
    assert.ok(!existsSync(join(outside, 'f.txt')))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('previewFile refuses a FIFO instead of hanging', () => {
  const root = tempRoot()
  try {
    execFileSync('mkfifo', [join(root, 'pipe')])
    assert.equal(previewFile(root, 'pipe').error, 'not-file')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('savePicked creates artifacts/uploads on demand and still refuses a symlinked artifacts', () => {
  const root = tempRoot()
  const other = tempRoot()
  const outside = tempRoot()
  try {
    const result = savePicked([{ handle: 'h', name: 'a.txt', bytes: 1 }], () => Buffer.from('x'),
      { root, now: new Date(2026, 10, 20, 12) })
    assert.equal(result.error, undefined)
    assert.deepEqual(result.folder, `${UPLOAD_DIR}/2026-11-20`)
    assert.deepEqual(result.saved, [{ name: 'a.txt', bytes: 1 }])
    assert.ok(existsSync(join(root, 'artifacts', 'uploads', '2026-11-20', 'a.txt')))

    // 多一级目录不等于放宽校验：artifacts 换成指向工作区外的符号链接，默认落点整批拒绝
    symlinkSync(outside, join(other, 'artifacts'))
    const escaped = savePicked([{ handle: 'h', name: 'a.txt', bytes: 1 }], () => Buffer.from('x'),
      { root: other, now: new Date(2026, 10, 20, 12) })
    assert.equal(escaped.error, 'mkdir')
    assert.equal(escaped.saved.length, 0)
    assert.ok(!existsSync(join(outside, 'uploads')))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('savePicked enforces a per-file size cap and stays inside the workspace', () => {
  const root = tempRoot()
  const outside = tempRoot()
  try {
    const big = Buffer.alloc(11, 1)
    const result = savePicked(
      [{ handle: 'a', name: 'big.bin', bytes: 11 }, { handle: 'b', name: 'ok.bin', bytes: 5 },
        { handle: 'c', name: 'declared.bin', size: 999 }],
      (h) => (h === 'b' ? Buffer.alloc(5, 1) : big),
      { root, maxBytes: 10 },
    )
    assert.deepEqual(result.saved.map((f) => f.name), ['ok.bin'])
    assert.deepEqual(result.failed.map((f) => f.name), ['big.bin', 'declared.bin'])

    // linked 是指向工作区外的符号链接：整批拒绝，外部目录不被写入
    symlinkSync(outside, join(root, 'linked'))
    const escaped = savePicked([{ handle: 'a', name: 'x.txt', bytes: 1 }], () => Buffer.from('x'), { root, folder: 'linked/day' })
    assert.equal(escaped.error, 'mkdir')
    assert.equal(escaped.saved.length, 0)
    assert.ok(!existsSync(join(outside, 'day')))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
