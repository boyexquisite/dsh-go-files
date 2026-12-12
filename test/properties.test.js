// 属性回归 + 反例回归（2026-12-12 全量审计）。
//
// 这里放两类用例：
//   1) 属性：随机的、生成出来的输入也必须守住的不变量（转义可逆、显示文本没有隐形字符、
//      缩放结果永远在预算内、任何相对路径都出不了工作区）；
//   2) 反例：审计里实测过的破口（名字就是一个扩展名的文件骗出 4 次 ffmpeg、深目录长名字
//      的视图 80 KiB 顶爆宿主的 32 KiB 面板上限、批量预览每张图都扫一次缓存目录）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CACHE_KEEP,
  MAX_PIXELS,
  MAX_SIDE,
  fitBox,
  mediaFailureCacheSize,
  mediaKind,
  prepareFolderThumbs,
  prepareImage,
} from '../lib/media.js'
import {
  decodeSessionsDirName,
  resolveInside,
  rootOf,
  safeLabel,
  safeName,
  sessionsDirName,
  stripInvisible,
  uniquePath,
} from '../lib/workspace.js'
import { ARGS_BYTES, PANEL_BYTES, browseView, displayName, moveView, panelView } from '../lib/view.js'

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const V2 = {
  protocol: 1,
  app: '99.0.0',
  locale: 'zh-CN',
  components: ['stack', 'row', 'text', 'list', 'actions', 'keyValue', 'callout', 'codeBlock', 'emptyState', 'gallery'],
  features: ['files'],
}
/** 宿主硬上限（schema budgets.panel.maxBytes），常数以 lib/view.js 为准。 */
const PANEL_LIMIT = PANEL_BYTES

const tmp = (prefix) => rootOf(mkdtempSync(join(tmpdir(), prefix)))
const bytes = (node) => Buffer.byteLength(JSON.stringify(node))

/** 可复现的伪随机（线性同余），测试失败时给同一个序列。 */
function rng (seed) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}
const pick = (next, alphabet) => alphabet[Math.floor(next() * alphabet.length)]

// ── mediaKind：扩展名判定 ──────────────────────────────────────────────────────

test('mediaKind only trusts a real extension, never the bare name', () => {
  assert.equal(mediaKind('a.png'), 'image')
  assert.equal(mediaKind('a.JPG'), 'image')
  assert.equal(mediaKind('clip.MOV'), 'video')
  assert.equal(mediaKind('dir/sub/a.png'), 'image')
  assert.equal(mediaKind('a.png.txt'), undefined)
  assert.equal(mediaKind('a.tiny.png'), 'image')
  // 没有点就没有扩展名：名字本身就是扩展名的文件不是媒体（旧实现会返回 'image'）
  for (const name of ['png', 'jpg', 'gif', 'mp4', 'jpeg', 'webp']) {
    assert.equal(mediaKind(name), undefined, name)
  }
  // 点文件（.png）也没有扩展名，与 path.extname 口径一致
  assert.equal(mediaKind('.png'), undefined)
  assert.equal(mediaKind(''), undefined)
  assert.equal(mediaKind(undefined), undefined)
})

test('mediaKind property: dotless names are never media', () => {
  const next = rng(20261212)
  const alphabet = 'abcdefghijklmnopqrstuvwxyzPNGJPGMP4-_.\\/'
  for (let i = 0; i < 300; i += 1) {
    const base = []
    for (let k = 0; k < 1 + Math.floor(next() * 10); k += 1) {
      const char = pick(next, alphabet)
      if (char === '.') continue // 这条属性只覆盖「没有点」的名字
      base.push(char)
    }
    const name = base.join('')
    assert.equal(mediaKind(name), undefined, JSON.stringify(name))
  }
})

// ── 会话目录名：可逆 + 单射 ────────────────────────────────────────────────────

test('sessions dir names round-trip and never collide (property)', () => {
  const next = rng(77)
  const alphabet = ['a', 'z', 'A', '9', '-', '%', '中', '文', ' ', '_', '.']
  const seen = new Map()
  const paths = new Set()
  for (let i = 0; i < 400; i += 1) {
    const depth = 1 + Math.floor(next() * 4)
    const parts = []
    for (let d = 0; d < depth; d += 1) {
      let segment = ''
      for (let k = 0; k < 1 + Math.floor(next() * 6); k += 1) segment += pick(next, alphabet)
      // 段内不能出现分隔符，不然本来就不是一个合法路径
      parts.push(segment.replace(/\//g, '_'))
    }
    const path = `/${parts.join('/')}`
    if (paths.has(path)) continue
    paths.add(path)
    const name = sessionsDirName(path)
    assert.equal(decodeSessionsDirName(name), path, `${path} -> ${name}`)
    assert.equal(seen.has(name), false, `${name} collides: ${seen.get(name)} vs ${path}`)
    seen.set(name, path)
  }
  assert.ok(paths.size > 300)
})

// ── 显示文本：没有隐形字符、长度守住 ──────────────────────────────────────────

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2069\ufeff]/

test('displayName / safeLabel never emit invisible characters (property)', () => {
  const next = rng(4242)
  const alphabet = ['a', 'Z', '中', '\n', '\r', '\t', '\u0000', '\u0007', '\u0085', '\u009b', '\u2028', '\u2029',
    '\u202e', '\u200b', '\u2060', '\ufeff', '…', '.', '/', ' ']
  for (let i = 0; i < 400; i += 1) {
    let raw = ''
    for (let k = 0; k < Math.floor(next() * 120); k += 1) raw += pick(next, alphabet)
    const shown = displayName(raw, 60)
    assert.equal(INVISIBLE.test(shown), false, JSON.stringify(shown))
    assert.ok([...shown].length <= 60, `${[...shown].length} > 60: ${JSON.stringify(shown)}`)
    const label = safeLabel(raw)
    assert.equal(INVISIBLE.test(label), false, JSON.stringify(label))
    assert.ok([...label].length <= 80, `${[...label].length} > 80`)
    // stripInvisible 是两处共用的底层，输出里也不许留
    assert.equal(INVISIBLE.test(stripInvisible(raw)), false)
  }
})

test('safeName never yields a path or a C0 control character (property)', () => {
  const next = rng(99)
  const alphabet = ['a', '/', '\\', '.', '..', '\u0000', '\n', '中', ' ', '\u202e']
  for (let i = 0; i < 300; i += 1) {
    let raw = ''
    for (let k = 0; k < Math.floor(next() * 40); k += 1) raw += pick(next, alphabet)
    const name = safeName(raw)
    assert.ok(name.length > 0)
    assert.equal(/[/\\]/.test(name), false, JSON.stringify(name))
    // safeName 只清 C0（双向控制符会留在磁盘名字里，是有意的：那是真文件名的一部分，
    // 由展示层 safeLabel 去掉），所以这里只钉「不许有路径分隔符和 C0」。
    assert.equal(/[\u0000-\u001f\u007f]/.test(name), false, JSON.stringify(name))
    assert.ok([...name].length <= 100)
    assert.notEqual(name, '.')
    assert.notEqual(name, '..')
    // 同名的展示形式必须干净（两道防线各管一段）
    assert.equal(INVISIBLE.test(safeLabel(name)), false, JSON.stringify(name))
  }
})

// ── 缩放预算 ─────────────────────────────────────────────────────────────────

test('fitBox stays inside the app budget (property)', () => {
  const next = rng(1969)
  const samples = [[1, 1], [1, 100000], [100000, 1], [MAX_SIDE, MAX_SIDE], [8192, 4096]]
  for (let i = 0; i < 300; i += 1) {
    samples.push([1 + Math.floor(next() * 20000), 1 + Math.floor(next() * 20000)])
  }
  for (const [width, height] of samples) {
    const box = fitBox(width, height)
    assert.ok(box !== undefined, `${width}x${height}`)
    assert.equal(box.width % 2, 0, `${width}x${height} -> odd width`)
    assert.equal(box.height % 2, 0, `${width}x${height} -> odd height`)
    assert.ok(box.width >= 2 && box.height >= 2, `${width}x${height} -> ${box.width}x${box.height}`)
    assert.ok(box.width <= MAX_SIDE && box.height <= MAX_SIDE, `${width}x${height} -> ${box.width}x${box.height}`)
    assert.ok(box.width * box.height <= MAX_PIXELS, `${width}x${height} -> ${box.width}x${box.height}`)
  }
  assert.equal(fitBox(0, 10), undefined)
  assert.equal(fitBox(-5, 10), undefined)
})

// ── 路径边界 ─────────────────────────────────────────────────────────────────

test('resolveInside never returns a path outside the workspace (property)', () => {
  const root = tmp('prop-inside-')
  try {
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'x.txt'), 'x')
    const next = rng(31337)
    const pieces = ['a', 'b', 'x.txt', '..', '.', '', 'a/b', '/etc', '\\server', 'a\0b', 'missing', '吓']
    for (let i = 0; i < 300; i += 1) {
      const parts = []
      for (let k = 0; k < 1 + Math.floor(next() * 5); k += 1) parts.push(pick(next, pieces))
      const rel = parts.join('/')
      const abs = resolveInside(root, rel)
      if (abs === undefined) continue
      assert.ok(abs === root || abs.startsWith(root + '/'), `${JSON.stringify(rel)} -> ${abs}`)
      assert.equal(abs.includes('\0'), false)
    }
    assert.equal(resolveInside(root, '/etc/passwd'), undefined)
    assert.equal(resolveInside(root, 'a/../../etc'), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 反例 1：名字本身就是扩展名的文件 ─────────────────────────────────────────

test('a file whose whole name is an extension never starts ffmpeg', () => {
  const root = tmp('prop-ffmpeg-')
  const cache = join(tmp('prop-ffmpeg-cache-'), 'preview')
  const tools = tmp('prop-ffmpeg-tools-')
  const log = join(tools, 'calls.log')
  const saved = process.env.FFMPEG_PATH
  try {
    const wrapper = join(tools, 'ffmpeg')
    writeFileSync(wrapper, `#!/bin/sh\nprintf 'called\\n' >> ${JSON.stringify(log)}\nexit 1\n`)
    chmodSync(wrapper, 0o755)
    process.env.FFMPEG_PATH = wrapper
    writeFileSync(join(root, 'png'), 'not an image at all')
    writeFileSync(join(root, '.png'), 'dotfile, no extension')
    // 旧实现把这两个都当图片：每张每次取视图要跑 4 次 ffmpeg（逐级压低再失败），
    // 而且失败结果不缓存，刷新就再来一遍（实测一次取视图约 200ms）。
    assert.deepEqual(prepareFolderThumbs(root, '', cache), [])
    assert.equal(existsSync(log), false, 'no ffmpeg call may happen for a dotless name')
  } finally {
    if (saved === undefined) delete process.env.FFMPEG_PATH
    else process.env.FFMPEG_PATH = saved
    rmSync(root, { recursive: true, force: true })
    rmSync(join(cache, '..'), { recursive: true, force: true })
    rmSync(tools, { recursive: true, force: true })
  }
})

// ── 遗留项：同名排号与转换失败负缓存 ─────────────────────────────────────────

test('uniquePath keeps looking past the old 1000 cap and never returns a taken name', () => {
  const root = tmp('prop-unique-')
  try {
    writeFileSync(join(root, 'a.txt'), 'x')
    for (let i = 2; i <= 1000; i += 1) writeFileSync(join(root, `a (${i}).txt`), 'x')
    const next = uniquePath(root, 'a.txt')
    assert.equal(next, join(root, 'a (1001).txt'))
    assert.equal(existsSync(next), false)
    // limit 只给测试/诊断：排满了要明确返回 undefined，不能交出一个已存在的路径
    assert.equal(uniquePath(root, 'a.txt', 3), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a conversion failure is cached until the file changes', () => {
  const root = tmp('prop-negcache-')
  const cache = join(tmp('prop-negcache-cache-'), 'preview')
  const tools = tmp('prop-negcache-tools-')
  const log = join(tools, 'calls.log')
  const saved = process.env.FFMPEG_PATH
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0)
  try {
    const wrapper = join(tools, 'ffmpeg')
    writeFileSync(wrapper, `#!/bin/sh\nprintf 'x\\n' >> ${JSON.stringify(log)}\nexit 1\n`)
    chmodSync(wrapper, 0o755)
    process.env.FFMPEG_PATH = wrapper
    const file = join(root, 'foo.png')
    writeFileSync(file, 'actually text')
    assert.deepEqual(prepareFolderThumbs(root, '', cache), [])
    const afterFirst = calls()
    assert.ok(afterFirst > 0, 'first attempt must try the converter')
    assert.equal(mediaFailureCacheSize() > 0, true)
    // 同一份文件：不再起子进程
    assert.deepEqual(prepareFolderThumbs(root, '', cache), [])
    assert.equal(calls(), afterFirst, 'a cached failure must not spawn again')
    // 内容变了（size + mtime）：负缓存失效，重试
    writeFileSync(file, 'actually text, longer')
    assert.deepEqual(prepareFolderThumbs(root, '', cache), [])
    assert.ok(calls() > afterFirst, 'a changed file must be retried')
    // 成功转换的文件不进负缓存（这里换一张真图，缓存条数不应因它增加）
    const before = mediaFailureCacheSize()
    writeFileSync(join(root, 'real.png'), Buffer.from(PNG_1PX, 'base64'))
    assert.equal(prepareImage(root, 'real.png', cache, { skipProbe: true }).error, undefined)
    assert.equal(mediaFailureCacheSize(), before)
  } finally {
    if (saved === undefined) delete process.env.FFMPEG_PATH
    else process.env.FFMPEG_PATH = saved
    rmSync(root, { recursive: true, force: true })
    rmSync(join(cache, '..'), { recursive: true, force: true })
    rmSync(tools, { recursive: true, force: true })
  }
})

// ── 反例 2：面板体积预算（32 KiB 上限、args 1 KiB 上限） ─────────────────────

const texts = (view) => (view.children || []).filter((child) => child.type === 'text').map((child) => String(child.text ?? ''))
const listOf = (view) => (view.children || []).find((child) => child.type === 'list')
const hasActions = (view) => (view.children || []).some((child) => child.type === 'actions')
const argsOk = (view) => (listOf(view)?.items ?? []).every((item) => item.action === undefined ||
  Buffer.byteLength(JSON.stringify(item.action.args ?? {})) <= ARGS_BYTES)

/** 50 个 240 字节的中文目录名：旧实现在这里 29398 B（上限的 90%），属于「原来放得下」。 */
function manyLongNames() {
  const root = tmp('prop-budget-names-')
  const segment = '目录'.repeat(40)
  for (let i = 0; i < 50; i += 1) mkdirSync(join(root, `${segment}${i}`))
  return root
}

test('a listing that fits the 32 KiB budget keeps every entry', () => {
  const root = manyLongNames()
  try {
    const move = moveView({ mode: 'move', file: 'x.txt', moveDir: '' }, root, V2)
    assert.equal(listOf(move).items.length, 50, 'nothing may be dropped while the view fits')
    assert.ok(bytes(move) <= PANEL_LIMIT, `move view ${bytes(move)} bytes`)
    assert.equal(texts(move).some((text) => text.includes('面板体积上限')), false)
    assert.ok(hasActions(move))

    const browse = browseView({ dir: '' }, root, V2, join(root, '.c'))
    assert.equal(listOf(browse).items.length, 50)
    assert.ok(bytes(browse) <= PANEL_LIMIT, `browse view ${bytes(browse)} bytes`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an over-budget view compresses before dropping, and says what it hid', () => {
  const root = tmp('prop-budget-compress-')
  try {
    // 约 1 KiB 的相对路径（args 仍然合法）+ 24 张图 + 26 个长标题文件：压缩标题后能放下。
    const deep = Array.from({ length: 4 }, () => '目录'.repeat(40)).join('/')
    mkdirSync(join(root, deep), { recursive: true })
    for (let i = 0; i < 24; i += 1) writeFileSync(join(root, deep, `图${String(i).padStart(2, '0')}.png`), Buffer.from(PNG_1PX, 'base64'))
    for (let i = 0; i < 26; i += 1) writeFileSync(join(root, deep, `${'标题'.repeat(20)}${i}.txt`), 'x')
    const cache = join(root, '.c')
    const view = browseView({ dir: deep }, root, V2, cache)
    assert.ok(bytes(view) <= PANEL_LIMIT, `view ${bytes(view)} bytes`)
    assert.equal(listOf(view).items.length, 26, 'compression must not drop entries')
    const gallery = view.children.find((child) => child.type === 'gallery')
    assert.ok(gallery, 'pictures stay visible; only their per-file action goes away')
    assert.equal(gallery.items.length, 24)
    assert.equal(gallery.items.every((item) => item.action === undefined), true)
    assert.equal(texts(view).some((text) => text.includes('面板体积上限')), false)
    assert.ok(argsOk(view))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a view that cannot fit even after compressing drops entries and says how many', () => {
  const root = tmp('prop-budget-drop-')
  try {
    // 每条相对路径约 970 B（仍在 args 的 1 KiB 内），50 条一起 ≈ 50 KiB：只能丢，
    // 但必须写明丢了多少。
    const deep = Array.from({ length: 4 }, () => '目录'.repeat(40)).join('/')
    mkdirSync(join(root, deep), { recursive: true })
    for (let i = 0; i < 50; i += 1) writeFileSync(join(root, deep, `文件${i}.txt`), 'x')
    const view = panelView({ dir: deep }, root, V2, join(root, '.c'))
    assert.ok(bytes(view) <= PANEL_LIMIT, `view ${bytes(view)} bytes`)
    const items = listOf(view)?.items ?? []
    assert.ok(items.length > 0 && items.length < 50, `kept ${items.length}`)
    const note = texts(view).find((text) => /还有 \d+ 项没有显示（面板体积上限）/.test(text))
    assert.ok(note, `drop note missing: ${JSON.stringify(texts(view))}`)
    const shown = Number(note.match(/还有 (\d+) 项/)[1])
    assert.equal(items.length + shown, 50, 'every dropped entry has to be accounted for')
    assert.ok(hasActions(view), 'the way out must survive')
    assert.ok(argsOk(view))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('paths longer than the 1 KiB action limit stay listed but are not tappable', () => {
  const root = tmp('prop-budget-args-')
  try {
    // 5 × 240 B 的目录 ≈ 1.2 KiB：超过 action.args 的 1 KiB，但没超过 32 KiB 视图上限。
    const deep = Array.from({ length: 5 }, () => '目录'.repeat(40)).join('/')
    mkdirSync(join(root, deep), { recursive: true })
    for (let i = 0; i < 3; i += 1) mkdirSync(join(root, deep, `子目录${i}`))
    for (let i = 0; i < 2; i += 1) writeFileSync(join(root, deep, `f${i}.txt`), 'x')

    const browse = browseView({ dir: deep }, root, V2, join(root, '.c'))
    assert.equal(listOf(browse).items.length, 5, 'long paths must still be listed')
    assert.equal(listOf(browse).items.every((item) => item.action === undefined), true)
    assert.ok(texts(browse).some((text) => text.includes('超过 1 KiB')))
    assert.ok(hasActions(browse), 'up / refresh must survive')

    const move = moveView({ mode: 'move', file: 'x.txt', moveDir: deep }, root, V2)
    const rows = listOf(move).items.filter((item) => item.icon === 'folder')
    assert.equal(rows.length, 3)
    assert.equal(rows.every((item) => item.action === undefined), true)
    assert.ok(texts(move).some((text) => text.includes('超过 1 KiB')))
    assert.ok(hasActions(move), 'move here / up / cancel must survive')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 降级后的视图还得是 App 能画的（用官方工具包的解析器复核；工具包不在本机就跳过）。
const HOME = process.env.HOME ?? ''
const KITS = [
  process.env.DSH_PLUGIN_KIT,
  join(process.env.DSH_HOME ?? (HOME === '' ? '' : join(HOME, '.dsh')), 'skills', 'dsh-go-plugin', 'kit'),
  '/root/.dsh/skills/dsh-go-plugin/kit',
].filter((kit) => typeof kit === 'string' && kit !== '')
let checkView
for (const dir of KITS) {
  if (!existsSync(join(dir, 'lib', 'view-check.js'))) continue
  try {
    checkView = (await import(pathToFileURL(join(dir, 'lib', 'view-check.js')).href)).checkView
    break
  } catch {
    /* 试下一个 */
  }
}
const SKIP_KIT = checkView === undefined ? 'dsh-go-plugin 工具包不在本机' : false

test('compressed and truncated views still parse as panels', { skip: SKIP_KIT }, () => {
  const root = tmp('prop-parse-')
  try {
    const deep = Array.from({ length: 5 }, () => '目录'.repeat(40)).join('/') // > 1 KiB 的相对路径
    mkdirSync(join(root, deep), { recursive: true })
    for (let i = 0; i < 3; i += 1) mkdirSync(join(root, deep, `子目录${i}`))
    for (let i = 0; i < 2; i += 1) writeFileSync(join(root, deep, `f${i}.txt`), 'x')
    const cases = [
      browseView({ dir: deep }, root, V2, join(root, '.c')),
      moveView({ mode: 'move', file: 'x.txt', moveDir: deep }, root, V2),
    ]
    for (const view of cases) {
      const result = checkView(view, { budget: 'panel', lang: 'zh' })
      const problems = (result.issues ?? []).filter((issue) => issue.kind !== 'note')
      assert.equal(result.fatal, false, JSON.stringify(problems))
      assert.equal(result.ok, true, JSON.stringify(problems))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a normal listing is not trimmed by the budget guard', () => {
  const root = tmp('prop-budget-ok-')
  try {
    for (let i = 0; i < 8; i += 1) writeFileSync(join(root, `f${i}.txt`), 'x')
    const view = browseView({ dir: '' }, root, V2, join(root, '.c'))
    const list = listOf(view)
    assert.equal(list.items.length, 8)
    assert.ok(view.children.some((child) => child.type === 'text'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 反例 3：批量预览的裁剪 ───────────────────────────────────────────────────

test('prepareImage can defer pruning, and a thumbnail batch prunes once at the end', () => {
  const root = tmp('prop-prune-')
  const cache = join(tmp('prop-prune-cache-'), 'preview')
  try {
    mkdirSync(cache, { recursive: true })
    for (let i = 0; i < CACHE_KEEP + 5; i += 1) writeFileSync(join(cache, `old${i}.jpg`), 'x')
    writeFileSync(join(root, 'p.png'), Buffer.from(PNG_1PX, 'base64'))
    // 单张图明确要求「先别裁」：新图照常写进缓存，但超额的旧图没人清（批量入口靠这个
    // 把整目录扫描推迟到批次末尾）
    const one = prepareImage(root, 'p.png', cache, { skipProbe: true, cacheReady: true, prune: false })
    assert.equal(one.error, undefined)
    assert.ok(readdirSync(cache).length > CACHE_KEEP, 'deferred prune must not shrink the cache')
    // 批量入口：整批结束裁一次，恢复到上限内
    const items = prepareFolderThumbs(root, '', cache, { limit: 24, budgetMs: 5000 })
    assert.equal(items.length, 1)
    assert.ok(readdirSync(cache).length <= CACHE_KEEP, `cache ${readdirSync(cache).length}`)
    // 默认（单张调用）仍然当场裁
    for (let i = 0; i < CACHE_KEEP + 5; i += 1) writeFileSync(join(cache, `again${i}.jpg`), 'x')
    assert.equal(prepareImage(root, 'p.png', cache, { skipProbe: true }).error, undefined)
    assert.ok(readdirSync(cache).length <= CACHE_KEEP, 'single call still prunes')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(join(cache, '..'), { recursive: true, force: true })
  }
})

test('cacheReady only skips mkdir, never the cache directory check', () => {
  const root = tmp('prop-cache-ready-')
  const cache = join(tmp('prop-cache-ready-cache-'), 'preview')
  const outside = tmp('prop-cache-ready-outside-')
  try {
    writeFileSync(join(root, 'p.png'), Buffer.from(PNG_1PX, 'base64'))
    // 目录不在：不悄悄重建，报 'cache'（不抛）
    const missing = prepareImage(root, 'p.png', cache, { skipProbe: true, cacheReady: true })
    assert.equal(missing.error, 'cache')
    assert.equal(existsSync(cache), false)
    // 默认路径会自己建
    assert.equal(prepareImage(root, 'p.png', cache, { skipProbe: true }).error, undefined)
    assert.ok(existsSync(cache))
    // 缓存目录被换成指向外面的符号链接：即便 cacheReady，也要拒绝，绝不往链接后面写
    rmSync(cache, { recursive: true, force: true })
    symlinkSync(outside, cache)
    const escaped = prepareImage(root, 'p.png', cache, { skipProbe: true, cacheReady: true })
    assert.equal(escaped.error, 'cache')
    assert.deepEqual(readdirSync(outside), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(join(cache, '..'), { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
