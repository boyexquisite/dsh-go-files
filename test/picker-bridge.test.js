import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from '../lib/index.js'

const bridge = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-go/plugins/dsh-go-bridge/lib/native/file-picker-runtime.js')

function uploadAction (node) {
  if (!node || typeof node !== 'object') return undefined
  if (node.label === '上传文件' && typeof node.action === 'string') return node.action
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) { const id = uploadAction(item); if (id) return id }
    } else {
      const id = uploadAction(value)
      if (id) return id
    }
  }
}

test('real bridge snapshots the picker callback before the tap and can deliver a file', { skip: !existsSync(bridge) }, async () => {
  const { FilePickerRuntime } = await import(pathToFileURL(bridge).href)
  const root = mkdtempSync(join(tmpdir(), 'files-bridge-'))
  let runtime
  try {
    let panel
    const pkg = 'dsh-go-files'
    const rec = { pkg, uid: 'plugin-uid', stamp: 'plugin-stamp', parsed: { capabilities: ['files'], items: { panels: [{ id: 'files' }] } } }
    let registration
    const core = {
      onChanged: () => () => {}, plugin: () => rec, stateOf: () => 'ok',
      registration: (_pkg, kind, id) => kind === 'panels' && id === 'files' ? registration : undefined,
      admitInvoke: () => () => {}, limits: { handlerTimeoutMs: 3000 },
      success () {}, violation (_pkg, code, message) { throw new Error(`${code}: ${message}`) }, patchFeed () {},
    }
    let response
    runtime = new FilePickerRuntime(core, {
      fail (status, code, message) { throw Object.assign(new Error(message), { status, code }) },
      sendJson (_res, status, body) { response = { status, body } }, readJsonBody () {},
    })
    apply({ inject: (_deps, fn) => fn({ dshGo: { panel: (_id, def) => { panel = def }, readPickedFile: (handle) => core.pickedFileRead(pkg, handle) } }) }, { root })
    registration = { token: 'panel-token', def: panel }
    const scope = { sessionId: 'bridge-session' }
    const action = uploadAction(panel.view(scope, { locale: 'zh-CN', features: ['files'] }))
    assert.equal(typeof action, 'string')
    const invocation = runtime.captureInvocation(rec, { kind: 'panels', registration, panel: registration })
    const effect = panel.actions[action](scope, { locale: 'zh-CN' })
    const conn = { helloed: true, ws: { closed: false }, features: ['files'] }
    const issues = []
    const effects = runtime.bind([effect], rec, conn, { scope }, 'zh-CN', { id: 'files', surface: 'panel' }, issues, invocation)
    assert.deepEqual(issues, [])
    assert.equal(effects.length, 1)
    const request = runtime.requests.get(effects[0].request)
    const buffer = Buffer.from('bridge payload')
    request.files.push({ handle: 'picked-handle', name: 'bridge.txt', bytes: buffer.length, mediaType: 'text/plain', buffer })
    request.bytes = buffer.length
    runtime.cacheBytes += buffer.length
    await runtime.complete({}, request, 'selected')
    assert.equal(response.status, 200)
    assert.ok(response.body.effects.some((item) => item.type === 'toast' && item.text.includes('已上传 1 个')))
    const uploads = join(root, 'artifacts', 'uploads')
    const folders = readdirSync(uploads)
    assert.equal(folders.length, 1)
    assert.equal(readFileSync(join(uploads, folders[0], 'bridge.txt'), 'utf8'), 'bridge payload')
  } finally {
    runtime?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
