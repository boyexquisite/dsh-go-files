// 只依赖公开仓库即可运行的面板夹具。通过实际渲染出的按钮 ID 和参数模拟点按。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply } from '../lib/index.js'
import { rootOf } from '../lib/workspace.js'
import { ARGS_BYTES, PANEL_BYTES } from '../lib/view.js'

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
export const MODERN = { locale: 'zh-CN', features: ['files'], components: ['emptyState', 'codeBlock', 'gallery'] }
export const FULL = { ...MODERN, components: [...MODERN.components, 'stack', 'row', 'list', 'collapsible'] }

export function nodes(page, type) {
  const children = (page.children ?? []).flatMap((node) => nodes(node, type))
  return page.type === type ? [page, ...children] : children
}

export const items = (page, type) => nodes(page, type).flatMap((node) => node.items ?? [node])
// 工具菜单也使用原生列表，只有文件和目录的行才传路径或引用。
export const buttons = (page) => [
  ...items(page, 'actions'),
  ...items(page, 'list').filter((row) => row.action && !row.action.args).map(({ title, action }) => ({ label: title, action })),
]
export const button = (page, label) => buttons(page).find((item) => item.label === label)?.action
export const confirm = (page) => items(page, 'confirm')[0]?.id

export function fixture(t, { caps = MODERN, scope = { sessionId: 'test' }, setup, read } = {}) {
  const temp = rootOf(mkdtempSync(join(tmpdir(), 'workspace-panel-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const mkdir = (path) => {
    const dir = join(temp, path)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const root = mkdir('work')
  const cache = mkdir('cache')
  const put = (rel, data = 'hello') => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    return path
  }
  if (setup) setup({ root, mkdir })
  let panel
  const dshGo = {
    panel(id, def) { assert.equal(id, 'files'); panel = def },
    readPickedFile: read ?? (() => Buffer.from('hello')),
  }
  apply({ inject: (_, fn) => fn({ dshGo }) }, { root: setup ? undefined : root, cacheDir: cache })

  function view(profile = caps, who = scope) {
    const page = panel.view(who, profile)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PANEL_BYTES)
    for (const item of [...items(page, 'list'), ...items(page, 'gallery'), ...buttons(page)]) {
      if (!item.action) continue
      const id = item.action.id ?? item.action
      assert.equal(typeof panel.actions[id], 'function', id)
      assert.ok(Buffer.byteLength(JSON.stringify(item.action.args ?? {})) <= ARGS_BYTES)
    }
    return page
  }
  function tap(ref, value, who = scope) {
    assert.ok(ref, 'missing control')
    const id = ref.id ?? ref
    assert.equal(typeof panel.actions[id], 'function', id)
    const effect = panel.actions[id](who, { action: id, locale: caps.locale, value: value ?? ref.args })
    if (effect?.toast) assert.ok([...effect.toast].length <= 40, effect.toast)
    return effect
  }
  const click = (label) => tap(button(view(), label))
  const row = (title) => {
    const rows = items(view(), 'list').filter((item) => item.action?.args)
    const match = rows.find((item) => item.title === title) ?? rows.find((item) =>
      item.subtitle && item.title + item.subtitle.split('  ')[0] === title)
    return tap(match?.action)
  }
  const open = (path) => tap('open', { path })
  return { temp, mkdir, root, cache, put, panel, scope, view, tap, click, row, open }
}
