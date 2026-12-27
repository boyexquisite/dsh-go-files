// 从插件实际交付的视图取动作，覆盖折叠头、菜单、文件行与二次确认。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { button, buttons, confirm, fixture, FULL, items, MODERN, nodes, PNG } from './panel-fixture.js'

const entries = (page) => items(page, 'list').filter((it) => it.action?.args)
const visible = (page) => page.children.filter((node) => node.type !== 'collapsible')
const controls = (page) => buttons({ children: visible(page) }).map((it) => it.label)
const fold = (page, label) => {
  const node = page.children.find((n) => n.type === 'collapsible' && n.label === label)
  assert.ok(node, label)
  assert.equal(node.expanded, false)
  return node
}

test('compact home prioritizes folders, files and photos and folds secondary controls', (t) => {
  const { put, view, tap } = fixture(t, { caps: FULL })
  put('项目/计划.md')
  put('分镜草稿.txt')
  for (const name of ['山岚', '海岸', '晚霞']) put(name + '.png', PNG)
  const home = view()
  assert.deepEqual(controls(home), [])
  assert.equal(button(home, '上一级'), undefined)
  assert.deepEqual(entries(home).map((it) => it.title), ['项目', '分镜草稿'])
  assert.equal(entries(home)[0].trailing, '1')
  assert.equal(nodes(home, 'gallery')[0].columns, 3)
  assert.ok(home.children.findIndex((n) => n.type === 'list') < home.children.findIndex((n) => n.type === 'gallery'))
  const tools = fold(home, '上传与刷新')
  assert.deepEqual(buttons(tools).map((it) => it.label), ['上传文件', '刷新'])
  assert.equal(tap(button(tools, '上传文件')).type, 'pickFile')
  tap(entries(home)[0].action)
  assert.deepEqual(controls(view()), ['上一级'])
})

test('a row named like a menu command stays independent of the command', (t) => {
  const { put, view, tap, row, click } = fixture(t, { caps: FULL })
  put('刷新', 'text')
  put('上传文件/复制内容', 'nested')
  const file = entries(view()).find((it) => it.title === '刷新')
  assert.notEqual(file.action.id, button(view(), '刷新').id)
  tap(file.action)
  assert.equal(click('复制内容').copy, 'text')
  click('返回')
  row('上传文件')
  row('复制内容')
  assert.equal(click('复制内容').copy, 'nested')
})

test('a compact preview starts with the complete name, metadata and preview, then one action row', (t) => {
  const { put, open, view, tap, click } = fixture(t, { caps: FULL })
  const name = '测量记录'.repeat(17) + '终稿.txt'
  const source = put(name, 'abc')
  open(name)
  const page = view()
  const [title, summary, code] = visible(page)
  assert.equal(title.text, name)
  assert.equal(title.style.maxLines, undefined)
  assert.match(summary.text, /^3 B.+\d{4}-\d\d-\d\d \d\d:\d\d$/)
  assert.equal(code.type, 'codeBlock')
  assert.deepEqual(controls(page), ['返回', '刷新'])
  assert.equal(nodes({ children: visible(page) }, 'actions').length, 1)
  const menu = fold(page, '文件操作')
  const warning = fold(menu, '删除文件')
  assert.ok(warning.children[0].text.includes(name))
  assert.equal(confirm({ children: visible(menu) }), undefined)
  assert.equal(click('复制路径').copy, name)
  tap(confirm(warning), { confirmed: false })
  assert.ok(existsSync(source))
})

test('previously opened copy, delete, up and upload controls cannot act on a new page', (t) => {
  const { put, view, open, row, tap, click } = fixture(t, { caps: FULL })
  const src = put('A/one.txt', 'one')
  const next = put('two.txt', 'two')
  row('A')
  const upload = button(view(), '上传文件')
  const up = button(view(), '上一级')
  row('one.txt')
  const file = view()
  const copy = button(file, '复制内容')
  const move = button(file, '移动到…')
  assert.match(copy.id, /^a[0-9a-f]{32}$/)
  open('two.txt')
  for (const ref of [upload, up, copy, move, confirm(file)]) {
    const effect = tap(ref, { confirmed: true })
    assert.match(effect.toast, /改变|失效/)
    assert.equal(effect.copy, undefined)
    assert.notEqual(effect.type, 'pickFile')
  }
  assert.equal(click('复制内容').copy, 'two')
  assert.ok(existsSync(src) && existsSync(next))
})

test('moving keeps navigation available without showing an invalid destination action', (t) => {
  const { root, put, mkdir, view, click, open, row } = fixture(t, { caps: FULL })
  const source = put('one.txt')
  const target = mkdir('work/out')
  open('one.txt')
  click('移动到…')
  assert.equal(button(view(), '上一级'), undefined)
  row('out')
  assert.ok(button(view(), '移动到这里'))
  renameSync(target, join(root, 'old'))
  mkdir('work/out')
  const stale = view()
  assert.equal(button(stale, '移动到这里'), undefined)
  assert.ok(button(stale, '上一级') && button(stale, '取消'))
  assert.ok(existsSync(source))
})

test('an empty folder separates navigation and deletion, read-only paths cannot delete', (t) => {
  const { mkdir, root, view, click, row, tap } = fixture(t, { caps: FULL })
  const dir = mkdir('work/empty')
  symlinkSync('empty', join(root, 'alias'))
  row('alias')
  assert.equal(confirm(view()), undefined)
  click('上一级')
  row('empty')
  const page = view()
  assert.equal(confirm({ children: visible(page) }), undefined)
  const purge = fold(page, '删除空文件夹')
  tap(confirm(purge), { confirmed: false })
  assert.ok(existsSync(dir))
  tap(confirm(purge), { confirmed: true })
  assert.ok(!existsSync(dir))
})

test('file names that resemble Markdown remain literal in headings and confirmations', (t) => {
  const { put, view, open } = fixture(t, { caps: FULL })
  const name = '[草稿](相册) **说明** `A`.md'
  put(name)
  open(name)
  const page = view()
  for (const node of [page.children[0], fold(fold(page, '文件操作'), '删除文件').children[0]]) {
    assert.ok(node.text.includes(name))
    assert.equal(node.spans.map((s) => s.text).join(''), node.text)
  }
})

test('matching prefix and suffix do not hide the distinguishing part of file or folder names', (t) => {
  const { put, view, tap, click } = fixture(t, { caps: FULL })
  const start = '春季工作室采风'.repeat(4)
  const end = '海岸线'.repeat(4)
  const paths = [start + 'A' + end, start + 'B' + end]
  for (const path of paths) {
    put(path + '/entry')
    put(path + '.txt', path)
  }
  for (const icon of ['folder', 'document']) {
    const rows = entries(view()).filter((r) => icon === 'folder' ? r.icon === icon : r.icon !== 'folder')
    assert.equal(rows.length, 2)
    assert.notEqual(rows[0].title, rows[1].title)
    assert.match(rows[0].title, /A/)
    assert.match(rows[1].title, /B/)
  }
  for (const name of paths) {
    const ref = entries(view()).find((r) => r.icon !== 'folder' && r.title.includes(name.includes('A') ? 'A' : 'B'))
    tap(ref.action)
    assert.equal(click('复制内容').copy, name)
    click('返回')
  }
})


test('long photo captions expand to two columns and retain the distinguishing characters', (t) => {
  const { put, view, tap, click } = fixture(t, { caps: FULL })
  const paths = ['A', 'B', 'C'].map((id) => '海边记录_第一期_' + id + '_最终保留原图.png')
  for (const path of paths) put(path, PNG)
  const gallery = nodes(view(), 'gallery')[0]
  assert.equal(gallery.columns, 2)
  assert.equal(new Set(gallery.items.map((it) => it.caption)).size, 3)
  for (const id of ['A', 'B', 'C']) {
    const it = items(view(), 'gallery').find((tile) => tile.caption.includes(id))
    tap(it.action)
    assert.equal(click('复制路径').copy, paths.find((name) => name.includes(id)))
    click('返回')
  }
})

test('sanitized names and combining characters have distinct nonempty rows that open the original files', (t) => {
  const { put, view, tap, click } = fixture(t, { caps: FULL })
  const paths = ['  ', '一\u202e二.txt', '一二.txt', ' \u200b ', 'e\u0301'.repeat(18) + '.csv', '👩🏻‍💻'.repeat(4) + '.txt']
  paths.forEach((path, i) => put(path, 'source-' + i))
  const keys = entries(view()).map((it) => [it.title, it.subtitle].join('|'))
  assert.equal(new Set(keys).size, paths.length)
  const opened = new Set()
  for (let i = 0; i < paths.length; i++) {
    const item = entries(view())[i]
    assert.ok(item.title.trim())
    assert.doesNotMatch(item.title + (item.subtitle ?? ''), /[\u200b\u202e]|(?:^|…)\u0301/u)
    tap(item.action)
    opened.add(click('复制内容').copy)
    click('返回')
  }
  assert.deepEqual(opened, new Set(paths.map((_, i) => 'source-' + i)))
})

test('compact mode with a changed source never offers stale file operations', (t) => {
  const { put, open, view, click } = fixture(t, { caps: FULL })
  const path = put('a.txt', 'a')
  open('a.txt')
  const first = view()
  assert.ok(button(first, '复制路径'))
  writeFileSync(path, 'changed')
  const stale = view()
  assert.equal(nodes(stale, 'collapsible').length, 0)
  assert.deepEqual(controls(stale), ['返回', '刷新'])
  assert.equal(confirm(stale), undefined)
  click('刷新')
  assert.equal(click('复制内容').copy, readFileSync(path, 'utf8'))
})

test('older clients keep core operations without fold-only nodes or large button groups', (t) => {
  const { put, view, open } = fixture(t)
  put('a.txt', 'text')
  open('a.txt')
  for (const caps of [MODERN, {}, { ...MODERN, locale: 'en-US' }, { locale: 'en-US' }]) {
    const page = view(caps)
    assert.equal(nodes(page, 'collapsible').length, 0)
    assert.equal(nodes(page, 'row').length, 0)
    assert.ok(nodes(page, 'actions').every((n) => n.items.length <= 2))
    assert.equal(buttons(page).length, 5)
    assert.ok(confirm(page))
    if (!caps.components) assert.ok(buttons(page).every((it) => !it.icon))
  }
})

test('a full mixed page keeps all fifty independent paths in budget on deep navigation', (t) => {
  const { put, open, view } = fixture(t, { caps: FULL })
  const dir = Array.from({ length: 13 }, () => '长目录'.repeat(24)).join('/')
  for (let i = 0; i < 50; i++) {
    const image = i < 24
    put(dir + '/固定前缀_' + String(i).padStart(2, '0') + '_春'.repeat(47) + (image ? '.png' : '.txt'), image ? PNG : 'x')
  }
  open(dir)
  const page = view()
  const rows = entries(page)
  const photos = items(page, 'gallery')
  assert.equal(photos.length, 24)
  assert.equal(rows.length, 26)
  assert.equal(new Set(rows.map((it) => it.title + it.subtitle)).size, rows.length)
  assert.equal(new Set(photos.map((it) => it.caption)).size, photos.length)
  assert.equal(new Set([...rows, ...photos].map((it) => it.action.args.ref)).size, 50)
  assert.ok(button(page, '上一级'))
})

test('legacy clients keep Markdown-like names literal even past a single value limit', (t) => {
  const { put, open, view, click } = fixture(t, { caps: {} })
  const stem = '[draft](backup)-' + 'a'.repeat(183)
  const name = stem + '🌿' + '.md'
  put('**目录**/' + name, 'ready')
  open('**目录**')
  assert.deepEqual(view().children[0].items, [['文件夹', '**目录**']])
  open('**目录**/' + name)
  const file = view()
  const rows = file.children[0].items
  assert.equal(rows.length, 2)
  assert.ok(rows.every(([key, value]) => key === '文件' && value.length <= 200 && value.isWellFormed()))
  assert.equal(rows.map(([, value]) => value).join(''), name)
  assert.equal(click('复制路径').copy, '**目录**/' + name)
  click('移动到…')
  assert.equal(view().children[1].items.map(([, value]) => value).join(''), name)
})
