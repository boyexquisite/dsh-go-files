import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { sessionsDirName, workspaceRootForSession } from '../lib/workspace.js'

// The current encoding escapes '-' and '%' even in the parent. A private
// TMPDIR such as /tmp/job-123 would prevent the intended legacy collision.
function fixture(base = tmpdir()) {
  const parent = realpathSync(base)
  const root = mkdtempSync(join(/[-%]/.test(parent) ? realpathSync('/tmp') : parent, 'filesaudit'))
  try {
    return populate(root)
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

function populate(root) {
  const home = join(root, 'home')
  const dash = join(root, 'w', 'a-b')
  const nested = join(root, 'w', 'a', 'b')
  const other = join(root, 'other')
  const id = 'session-case'
  for (const dir of [dash, nested, other]) mkdirSync(dir, { recursive: true })
  const legacy = `--${dash.replace(/^[/\\]+/, '').replace(/[/\\]+/g, '-')}--`
  assert.equal(sessionsDirName(nested), legacy, 'the fixture must exercise a cross-format collision')
  mkdirSync(join(home, 'sessions', legacy, id), { recursive: true })
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  const registry = {
    global: { workspaceIds: ['other', 'dash', 'nested'] },
    tables: { workspaces: { other: { path: other, sessionIds: [] }, dash: { path: dash, sessionIds: [] }, nested: { path: nested, sessionIds: [] } } },
  }
  const registryPath = join(home, 'storages', 'workspace.json')
  const cache = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
  const writeRegistry = () => writeFileSync(registryPath, JSON.stringify(registry))
  const setCwd = (cwd) => writeFileSync(cache, JSON.stringify({ version: 7, record: { identity: { cwd } } }))
  writeRegistry()
  return { root, home, dash, nested, other, id, registry, cache, writeRegistry, setCwd }
}

function uploadId(node) {
  if (!node || typeof node !== 'object') return undefined
  if (node.label === '上传文件' && typeof node.action === 'string') return node.action
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) { const id = uploadId(child); if (id) return id }
    } else {
      const id = uploadId(value)
      if (id) return id
    }
  }
}

function confirmId(node) {
  if (!node || typeof node !== 'object') return undefined
  if (node.type === 'confirm') return node.id
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) {
        const id = confirmId(child)
        if (id) return id
      }
    } else {
      const id = confirmId(value)
      if (id) return id
    }
  }
}

function withHome(home, fn) {
  const oldHome = process.env.DSH_HOME
  const oldRoot = process.env.DSH_WORKSPACE_ROOT
  process.env.DSH_HOME = home
  delete process.env.DSH_WORKSPACE_ROOT
  try { return fn() } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldRoot === undefined) delete process.env.DSH_WORKSPACE_ROOT
    else process.env.DSH_WORKSPACE_ROOT = oldRoot
  }
}

function makePanel() {
  let panel
  apply({ inject: (_deps, fn) => fn({ dshGo: { panel: (_id, value) => { panel = value }, readPickedFile: () => Buffer.from('uploaded') } }) })
  return panel
}

test('an escaped temporary parent still produces a cross-format collision', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'job-100%'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const f = fixture(parent)
  t.after(() => rmSync(f.root, { recursive: true, force: true }))
  assert.equal(workspaceRootForSession(f.id, { DSH_HOME: f.home }, f.home, { rejectAmbiguous: true }), null)
})

test('new and legacy directory hits are compared before choosing a workspace', () => {
  const f = fixture()
  try {
    const env = { DSH_HOME: f.home }
    f.setCwd(f.dash)
    assert.equal(workspaceRootForSession(f.id, env, f.home), f.dash)
    f.setCwd(f.nested)
    assert.equal(workspaceRootForSession(f.id, env, f.home), f.nested)
    unlinkSync(f.cache)
    assert.equal(workspaceRootForSession(f.id, env, f.home, { rejectAmbiguous: true }), null)
    // The existing three-argument API keeps its documented default-root fallback.
    assert.equal(workspaceRootForSession(f.id, env, f.home), f.other)
    f.registry.tables.workspaces.dash.sessionIds.push(f.id)
    f.writeRegistry()
    assert.equal(workspaceRootForSession(f.id, env, f.home, { rejectAmbiguous: true }), f.dash)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('ambiguous session shows a warning and blocks old confirmations and file actions', () => {
  const f = fixture()
  try {
    withHome(f.home, () => {
      writeFileSync(join(f.dash, 'only-dash.txt'), 'first')
      writeFileSync(join(f.nested, 'only-nested.txt'), 'second')
      f.setCwd(f.dash)
      const panel = makePanel()
      const scope = { sessionId: f.id }
      panel.actions.open(scope, { value: { path: 'only-dash.txt' } })
      const oldConfirmation = confirmId(panel.view(scope, { locale: 'zh-CN' }))
      assert.ok(oldConfirmation)
      unlinkSync(f.cache)
      const result = panel.actions[oldConfirmation](scope, { value: { confirmed: true } })
      assert.match(result.toast, /工作区不明确/)
      assert.ok(existsSync(join(f.dash, 'only-dash.txt')))
      assert.ok(existsSync(join(f.nested, 'only-nested.txt')))
      const view = JSON.stringify(panel.view(scope, { locale: 'zh-CN' }))
      assert.match(view, /工作区不明确/)
      assert.ok(!view.includes('only-dash.txt') && !view.includes('only-nested.txt'))
      assert.match(panel.actions.open(scope, { value: { path: 'only-nested.txt' } }).toast, /工作区不明确/)
      assert.match(panel.actions.receive(scope, { value: { status: 'selected', files: [] } }).toast, /工作区不明确/)
      assert.ok(!existsSync(join(f.other, 'artifacts')))
    })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('a move action is blocked if its workspace becomes ambiguous', () => {
  const f = fixture()
  try {
    withHome(f.home, () => {
      writeFileSync(join(f.dash, 'move.txt'), 'keep')
      mkdirSync(join(f.dash, 'target'))
      f.setCwd(f.dash)
      const panel = makePanel()
      const scope = { sessionId: f.id }
      panel.actions.open(scope, { value: { path: 'move.txt' } })
      panel.actions.move(scope, {})
      panel.actions.enterMove(scope, { value: { path: 'target' } })
      panel.view(scope, { locale: 'zh-CN' })
      const action = Object.keys(panel.actions).find((id) => /^m[0-9a-f]{32}$/.test(id))
      assert.ok(action)
      unlinkSync(f.cache)
      assert.match(panel.actions[action](scope, {}).toast, /工作区不明确/)
      assert.ok(existsSync(join(f.dash, 'move.txt')))
      assert.ok(!existsSync(join(f.dash, 'target', 'move.txt')))
    })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('a changed root clears the old browsing state before a static action', () => {
  const f = fixture()
  try {
    withHome(f.home, () => {
      writeFileSync(join(f.dash, 'same.txt'), 'first')
      writeFileSync(join(f.nested, 'same.txt'), 'different workspace')
      f.setCwd(f.dash)
      const panel = makePanel()
      const scope = { sessionId: f.id }
      panel.actions.open(scope, { value: { path: 'same.txt' } })
      f.setCwd(f.nested)
      const result = panel.actions.copyText(scope, {})
      assert.match(result.toast, /工作区已改变/)
      assert.equal(result.copy, undefined)
      const fresh = JSON.stringify(panel.view(scope, { locale: 'zh-CN' }))
      assert.ok(!fresh.includes('different workspace'), 'the old preview must not open in the new root')
    })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('a file picker in a stable dynamic workspace saves to the right root', () => {
  const f = fixture()
  try {
    withHome(f.home, () => {
      f.setCwd(f.dash)
      const panel = makePanel()
      const scope = { sessionId: f.id }
      const event = { value: { status: 'selected', files: [{ handle: 'h', name: 'x.txt', bytes: 8 }] } }
      assert.match(panel.actions.receive(scope, event).toast, /重新选择/)
      const button = uploadId(panel.view(scope, { locale: 'zh-CN', features: ['files'] }))
      const picker = panel.actions[button](scope, {})
      assert.equal(picker.type, 'pickFile')
      assert.match(panel.actions[picker.action](scope, event).toast, /已上传 1 个/)
      const uploads = join(f.dash, 'artifacts', 'uploads')
      const folders = readdirSync(uploads)
      assert.equal(folders.length, 1)
      assert.equal(readFileSync(join(uploads, folders[0], 'x.txt'), 'utf8'), 'uploaded')
      assert.ok(!existsSync(join(f.nested, 'artifacts')))
    })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('a file picker returning after a root change cannot save into the new root', () => {
  const f = fixture()
  try {
    withHome(f.home, () => {
      f.setCwd(f.dash)
      const panel = makePanel()
      const scope = { sessionId: f.id }
      const oldButton = uploadId(panel.view(scope, { locale: 'zh-CN', features: ['files'] }))
      const oldPicker = panel.actions[oldButton](scope, {})
      assert.equal(oldPicker.type, 'pickFile')
      f.setCwd(f.nested)
      const newButton = uploadId(panel.view(scope, { locale: 'zh-CN', features: ['files'] }))
      const newPicker = panel.actions[newButton](scope, {})
      assert.notEqual(newPicker.action, oldPicker.action)
      const event = { value: { status: 'selected', files: [{ handle: 'h', name: 'x.txt', bytes: 8 }] } }
      assert.match(panel.actions[oldPicker.action](scope, event).toast, /工作区已改变/)
      assert.match(panel.actions[oldPicker.action](scope, event).toast, /工作区已改变/)
      assert.ok(!existsSync(join(f.dash, 'artifacts')) && !existsSync(join(f.nested, 'artifacts')))
      assert.match(panel.actions[newPicker.action](scope, event).toast, /已上传 1 个/)
      assert.ok(existsSync(join(f.nested, 'artifacts', 'uploads')))
      assert.ok(!existsSync(join(f.dash, 'artifacts')))
    })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('a confirmation is bound to its workspace even for hard-linked files', () => {
  const f = fixture()
  try {
    withHome(f.home, () => {
      const first = join(f.dash, 'same.txt')
      const second = join(f.nested, 'same.txt')
      writeFileSync(first, 'same inode')
      linkSync(first, second)
      f.setCwd(f.dash)
      const panel = makePanel()
      const scope = { sessionId: f.id }
      panel.actions.open(scope, { value: { path: 'same.txt' } })
      const oldConfirmation = confirmId(panel.view(scope, { locale: 'zh-CN' }))
      assert.ok(oldConfirmation)
      f.setCwd(f.nested)
      const result = panel.actions[oldConfirmation](scope, { value: { confirmed: true } })
      assert.match(result.toast, /工作区已改变/)
      assert.ok(existsSync(first) && existsSync(second))
    })
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})
