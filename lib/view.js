// 面板视图：一棵给 App 画的 JSON 组件树。浏览 = 目录列表，预览 = 文件内容。
// v2 组件只在 App 协商过（caps.components 里有）时用，老 App 退回 v1 基础组件。
import { createHash } from 'node:crypto'
import { displayName, listLabels, photoLabels, widthOf } from './labels.js'
import { formatDuration, prepareFolderThumbs } from './media.js'
import { PREVIEW_CHARS, fileKind, humanSize, iconOf, listDir, previewFile, shortTime, stripInvisible } from './workspace.js'

export { displayName }

/**
 * 这个 locale 是不是中文（默认中文，只有 `en*` 才算英文）。
 *
 * 2026-12-12 审计：这条判定原来在 index.js（`isZh`）和 view.js（`zhOf`）各写一份，
 * 两处对「什么算英文」的判断会各自漂。现在只留这一份，index.js 从这里 import。
 */
export const isZh = (locale) => !/^en/i.test(String(locale ?? ''))

const zhOf = (caps) => isZh(caps?.locale)

const hasComponent = (caps, name) => Array.isArray(caps?.components) && caps.components.includes(name)

export const canUseV2 = (caps) => hasComponent(caps, 'emptyState') && hasComponent(caps, 'codeBlock')

const hasFiles = (caps) => Array.isArray(caps?.features) && caps.features.includes('files')

const titleText = (text, v2) => (v2 ? { text, style: { size: 'subtitle', weight: 'semibold' } } : { text })

const mutedText = (text, v2) => (v2 ? { text, tone: 'muted', style: { size: 'caption' } } : { text, tone: 'muted' })

const rootNode = (v2, children, title) => (v2
  ? { v: 2, type: 'stack', accent: 'app', style: { gap: 'S' }, children, ...(title ? { title } : {}) }
  : { type: 'stack', children, ...(title ? { title } : {}) })

// 只复用这一页仍存在、源文件没变、缓存也没过期的缩略图。
function thumbsOf(state, root, cacheDir, entries) {
  const dir = state.dir ?? ''
  const previous = state.thumbs?.dir === dir ? state.thumbs.items : []
  const items = prepareFolderThumbs(root, dir, cacheDir, {
    entries, previous, retry: state.retry, limit: 24, budgetMs: 900,
  })
  state.thumbs = { dir, items }
  return items
}

/** 面板入口：移动选目录 > 文件预览 > 目录浏览。 */
export function panelView(state, root, caps, cacheDir) {
  if (state?.mode === 'move') return moveView(state, root, caps)
  return state?.file ? fileView(state, root, caps) : browseView(state ?? {}, root, caps, cacheDir)
}

function action(label, id, extra = {}) {
  return { label, action: id, ...extra }
}

/** 面板体积上限（schema `budgets.panel.maxBytes`）。 */
export const PANEL_BYTES = 32 * 1024
/** 单次动作参数上限（schema `$defs/action`：args 解析后 ≤ 1 KiB）。 */
export const ARGS_BYTES = 1024

// 长路径不重复放进 JSON。引用按真实根和完整路径区分，仅在当前页里的映射上解读。
// 不用行号作引用，目录插入一项后旧按钮也不会打开相邻的另一个文件。
function entryAction(state, root, id, path) {
  const bytes = Buffer.byteLength(JSON.stringify({ path }))
  if (bytes <= 112 && stripInvisible(path) === path) return { id, args: { path } }
  const ref = createHash('sha256').update(`${root}\0${path}`).digest('hex').slice(0, 32)
  state.refs.set(ref, path)
  return { id, args: { ref } }
}

// App 的 actions 超过两个就整组竖排。用短组保留原生窄屏折行和触控高度。
function actionRows(items, v2) {
  const rows = []
  // 旧版的固定高度按钮只显示一行，双列只放短标签，不给图标留空。
  const short = (it) => /^[\x20-\x7e]{1,5}$/.test(it.label) || it.label.length <= 2
  for (let i = 0; i < items.length;) {
    const pair = items[i + 1] && (v2 || (short(items[i]) && short(items[i + 1])))
    const group = items.slice(i, i + (pair ? 2 : 1))
    rows.push({ type: 'actions', items: v2 ? group : group.map(({ icon, ...item }) => item) })
    i += group.length
  }
  return rows
}

const canFold = (caps) => canUseV2(caps) && hasComponent(caps, 'collapsible')
const fold = (label, children) => ({ type: 'collapsible', label, expanded: false, children })

// 原生 text 会识别行内 Markdown。v2 的 spans 和旧版的键值字段均按原文显示。
// 旧版每个值最多 200 个 UTF-16 码元，只在完整字符之间换行。
const inlineMarkup = /\*\*.+?\*\*|`[^`\n]+`|\[[^\]\n]*\]\([^)\n]*\)/

function literal(text, v2, key = '', format = {}) {
  const node = { type: 'text', text, ...format }
  if (!inlineMarkup.test(text)) return node
  if (v2) return { ...node, spans: [{ text }] }
  if (!key) return node
  const items = []
  let value = ''
  for (const char of text) {
    if (value.length + char.length > 200) {
      items.push([key, value])
      value = ''
    }
    value += char
  }
  items.push([key, value])
  return { type: 'keyValue', items }
}

const caption = (text, v2, key = '') => literal(text, v2, key, mutedText(text, v2))

function namedCaption(label, value, zh, v2) {
  if (!v2 && inlineMarkup.test(value)) return literal(value, false, label)
  return caption(`${label}${zh ? '：' : ': '}${value}`, v2)
}

const pair = (left, right) => ({ type: 'row', style: { align: 'center', gap: 'S' }, children: [left, right] })

// 折叠区内再画一排大描边按钮会挤占文件区。用原生菜单行保留真实点按动作。
function toolMenu(tools, caps) {
  if (!canFold(caps) || !hasComponent(caps, 'list')) return actionRows(tools, canUseV2(caps))
  return tools.length ? [{
    type: 'list',
    // 菜单行不折行，英文在小屏大字号下需要整行宽度。
    items: tools.map(({ label, icon, action: id }) => ({ title: label, ...(zhOf(caps) ? { icon } : {}), action: { id } })),
  }] : []
}

// 特别长的路径给最后一段保留足够空间。路径定位和复制始终用原文。
function location(path, v2, zh) {
  return caption(displayName(path, 720), v2, zh ? '位置' : 'Location')
}

function deletion(id, name, folder, zh, caps) {
  const label = folder ? (zh ? '删除空文件夹' : 'Delete folder') : (zh ? '删除文件' : 'Delete file')
  const confirm = { type: 'confirm', id, confirmLabel: zh ? '删除' : 'Delete', cancelLabel: zh ? '取消' : 'Keep' }
  if (!canFold(caps)) return confirm
  return fold(label, [
    literal(zh ? `确定删除「${displayName(name, 255)}」？` : `Delete “${displayName(name, 255)}”?`, true),
    confirm,
  ])
}

function pagination(children, listing, zh, v2) {
  if (listing.pages <= 1) return
  const { page, pages } = listing
  const label = zh ? `第 ${page + 1} / ${pages} 页` : `Page ${page + 1} of ${pages}`
  children.push({ type: 'text', ...mutedText(label, v2) })
  const items = []
  if (page > 0) items.push(action(zh ? '上一页' : 'Previous', 'prevPage'))
  if (page + 1 < pages) items.push(action(zh ? '下一页' : 'Next', 'nextPage'))
  children.push(...actionRows(items, v2))
}

function readOnlyMessage(zh) {
  return { type: 'callout', tone: 'info', text: zh ? '通过符号链接打开，只读。' : 'Opened through a symbolic link. Read only.' }
}

export function browseView(state, root, caps, cacheDir) {
  const zh = zhOf(caps)
  const v2 = canUseV2(caps)
  const dir = typeof state?.dir === 'string' ? state.dir : ''
  const listing = listDir(root, dir, { page: state.page })
  state.page = listing.page ?? 0
  state.refs = new Map()
  const children = []

  if (listing.error) {
    const message = listing.error === 'missing'
      ? (zh ? '这个目录已经不在了' : 'This folder is gone')
      : listing.error === 'not-directory'
        ? (zh ? '这里已经不是文件夹了' : 'This is no longer a folder')
        : (zh ? '没有权限打开这个目录' : 'Cannot open this folder')
    children.push({ type: 'callout', text: message, tone: 'bad' })
    children.push(...actionRows([action(zh ? '回到根目录' : 'Root folder', 'root')], v2))
    return rootNode(v2, children, zh ? '工作区' : 'Workspace')
  }

  const compact = canFold(caps)
  const path = dir || root
  const name = path.split('/').at(-1) || '/'
  const label = displayName(name, compact ? 34 : 255)
  const title = literal(label, v2, zh ? '文件夹' : 'Folder', titleText(label, v2))
  const counts = []
  if (listing.totalDir) counts.push(zh ? `${listing.totalDir} 个文件夹` : `${listing.totalDir} folder${listing.totalDir === 1 ? '' : 's'}`)
  if (listing.totalFile) counts.push(zh ? `${listing.totalFile} 个文件` : `${listing.totalFile} file${listing.totalFile === 1 ? '' : 's'}`)
  const summary = counts.length ? caption(counts.join('  ·  '), v2) : undefined
  const header = summary ? [title, summary] : [title]
  const up = action(zh ? '上一级' : 'Up', 'up', { style: 'plain' })
  // 宽度不够时 App 自动把 row 排成单列。长目录名独占标题行。
  if (compact && hasComponent(caps, 'row') && widthOf(label) <= 12) {
    if (dir) {
      const heading = { type: 'stack', style: { gap: 'S' }, children: header }
      children.push(pair(heading, actionRows([up], v2)[0]))
    } else if (summary) {
      children.push(pair(title, summary))
    } else children.push(title)
  } else {
    children.push(...header)
    if (compact && dir) children.push(...actionRows([up], v2))
  }

  if (state.readOnly) children.push(readOnlyMessage(zh))
  if (state.uploadFailures?.length) {
    const reasons = zh
      ? { empty: '空文件', limit: '超过上传限制', metadata: '大小信息不一致', changed: '目录已变更', write: '写入失败' }
      : { empty: 'empty file', limit: 'upload limit', metadata: 'size mismatch', changed: 'folder changed', write: 'write failed' }
    const failures = state.uploadFailures.map(({ name, reason }) => `${displayName(name, 36)} · ${reasons[reason] ?? reasons.write}`)
    children.push({ type: 'callout', text: failures.join('\n'), tone: 'warn' })
  }
  if (state.dirChanged) children.push({ type: 'callout', tone: 'warn', text: zh
    ? '文件夹已改变，请先刷新。' : 'Folder changed. Refresh to continue.' })
  const upload = hasFiles(caps)
  const tools = [action(zh ? '刷新' : 'Refresh', 'refresh', { icon: 'refresh' })]
  if (upload) {
    const pick = action(zh ? '上传文件' : 'Upload', state.uploadAction || 'upload', { icon: 'add' })
    if (compact) tools.unshift(pick)
    else tools.push(pick)
  }
  const showPath = dir === '' || path.includes('/') || (compact && (!upload || label !== displayName(name, 255)))
  if (compact) {
    const menu = [...(showPath ? [location(path, v2, zh)] : []), ...toolMenu(tools, caps)]
    children.push(fold(upload ? (zh ? '上传与刷新' : 'Upload and refresh') : (zh ? '位置与刷新' : 'Location and refresh'), menu))
  } else {
    if (showPath) children.push(location(path, v2, zh))
    children.push(...actionRows(dir ? [up, ...tools] : tools, v2))
  }

  if (listing.total === 0 && !listing.emptyOnDisk) {
    children.push({ type: 'callout', text: zh ? '没有可见项，文件夹内有隐藏项。' : 'Only hidden entries are present.', tone: 'info' })
  } else if (listing.emptyOnDisk) {
    children.push(v2
      ? { type: 'emptyState', title: zh ? '空文件夹' : 'Empty folder', icon: 'folder' }
      : { type: 'text', text: zh ? '（空文件夹）' : '(empty folder)', tone: 'muted' })
    // 2026-11-30 复审 P3：index.js 用 null 明确标记「这个目标不可确认」（取不到 inode），
    // 此时别再渲染按钮 —— 以前兜底出 'deleteDir' 会画出一个点了没反应的确认。
    // undefined（没经过 index.js 的独立调用/单测）仍走默认 id。
    const dirAction = state.deleteDirAction === null ? undefined
      : (typeof state.deleteDirAction === 'string' && state.deleteDirAction !== '' ? state.deleteDirAction : 'deleteDir')
    if (dir !== '' && !state.readOnly && !state.dirChanged && dirAction !== undefined) {
      children.push(deletion(dirAction, name, true, zh, caps))
    }
  } else {
    // 图片在这一级直接出缩略图（App 的列表行只认图标，放不了自定义缩略图）。
    const thumbs = v2 && hasComponent(caps, 'gallery') && typeof cacheDir === 'string'
      ? thumbsOf(state, root, cacheDir, listing.entries)
      : []
    const thumbNames = new Set(thumbs.map((thumb) => thumb.name))
    const rest = listing.entries.filter((entry) => !(entry.dir === false && thumbNames.has(entry.name)))
    if (rest.length > 0) {
      const labels = listLabels(rest, zh)
      children.push({
        type: 'list',
        items: rest.map((entry, i) => ({
          ...labels[i],
          ...(entry.dir && !entry.link ? { tone: 'info' } : {}),
          icon: entry.link ? 'link' : entry.dir ? 'folder' : iconOf(entry.name, fileKind(root, entry.rel)),
          action: entryAction(state, root, entry.dir ? 'enter' : 'open', entry.rel),
        })),
      })
    }
    if (thumbs.length > 0) {
      children.push(caption(zh ? `${thumbs.length} 张图片  ·  点图预览`
        : `${thumbs.length} photo${thumbs.length === 1 ? '' : 's'}  ·  Tap to preview`, v2))
      const { columns, labels } = photoLabels(thumbs)
      children.push({
        type: 'gallery', columns, aspect: 1.25,
        items: thumbs.map((thumb, i) => ({
          src: thumb.asset,
          alt: displayName(thumb.name, 40),
          ...labels[i],
          action: entryAction(state, root, 'open', thumb.rel),
        })),
      })
    }
  }
  pagination(children, listing, zh, v2)

  if (!hasFiles(caps)) {
    children.push({ type: 'callout', text: zh
      ? '此版本不支持上传，请升级 App。'
      : 'Update the app to upload files.', tone: 'warn' })
  }

  return fitBudget(rootNode(v2, children, zh ? '工作区' : 'Workspace'))
}

// 即使长文件名需要再压缩，也保留条目、路径引用和所有操作。
function fitBudget(view) {
  if (Buffer.byteLength(JSON.stringify(view)) <= PANEL_BYTES) return view
  for (const child of view.children) {
    if (child.type === 'gallery') {
      for (const item of child.items) item.alt = item.caption = displayName(item.caption, 18)
    } else if (child.type === 'list') {
      for (const item of child.items) {
        item.title = displayName(item.title, 28)
        delete item.subtitle
      }
    }
  }
  return view
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

/** 图片 / 视频预览块：图走 App 看图页（点开全屏），视频给封面 + 无声动图。 */
function mediaChildren(media, name, zh, caps) {
  const out = []
  if (media.error) {
    const message = media.error === 'denied' || media.error === 'missing'
      ? (zh ? '读不到这个文件。' : 'Cannot read this file.')
      : media.error === 'no-tools'
        ? (zh ? '主机没装 ffmpeg / ffprobe，这个文件转不成预览（原文件没事）。' : 'This host has no ffmpeg/ffprobe, so this file cannot be previewed.')
        : media.error === 'too-many-pixels'
          ? (zh ? '图片像素太多（超过 6400 万），解码会撑爆内存，先缩小再看。' : 'This image has too many pixels to decode safely; downscale it first.')
          : (zh ? '这个文件转不成预览（文件损坏或预览缓存放不下）。' : 'This file could not be turned into a preview.')
    out.push({ type: 'callout', text: message, tone: 'bad' })
    return out
  }
  if (media.dimsUnknown) {
    out.push({ type: 'text', ...mutedText(zh ? '按原图显示，未能核实尺寸。' : 'Original shown. Size could not be verified.', canUseV2(caps)) })
  }
  const v2 = canUseV2(caps)
  const gallery = v2 && hasComponent(caps, 'gallery')
  if (media.kind === 'image') {
    if (gallery) {
      // 同目录的图拼成图集：点任意一张进 App 看图页，左右滑、双指缩放、保存。
      const items = Array.isArray(media.gallery) && media.gallery.length > 0
        ? media.gallery
        : [{ asset: media.asset, name, aspect: media.aspect }]
      out.push({
        type: 'gallery',
        columns: items.length >= 3 ? 3 : 2,
        aspect: clamp(media.aspect ?? 1, 0.5, 2),
        items: items.map((item) => ({ src: item.asset, alt: displayName(item.name, 40) })),
      })
      out.push({ type: 'text', ...mutedText(zh
        ? '点图全屏看，可双指缩放、保存；同目录的图能左右滑。'
        : 'Tap a picture for full screen, pinch to zoom, save. Swipe through the folder.', v2) })
    } else {
      out.push({ type: 'image', src: media.asset, aspect: clamp(media.aspect ?? 1, 0.25, 4) })
    }
    return out
  }
  const items = []
  if (media.gif) items.push({ src: media.gif, alt: `${displayName(name, 32)} preview`, caption: zh ? '无声动图' : 'GIF' })
  items.push({ src: media.poster, alt: displayName(name, 40), caption: zh ? '封面' : 'Cover' })
  if (gallery) {
    out.push({ type: 'gallery', columns: 2, aspect: clamp(media.aspect ?? 1.6, 0.5, 2), items })
  } else {
    out.push({ type: 'image', src: media.poster, aspect: clamp(media.aspect ?? 1.6, 0.25, 4) })
  }
  out.push({ type: 'callout', tone: 'info', text: gallery && media.gif
    ? (zh ? 'App 原生面板不能播放视频，这里给封面和一段无声小动图；原片还在工作区里。'
      : 'The native panel cannot play video; shown is a cover and a short silent clip. The original stays in the workspace.')
    : (zh ? 'App 原生面板不能播放视频，这里只显示封面；原片还在工作区里。'
      : 'The native panel cannot play video; only a cover is shown. The original stays in the workspace.') })
  return out
}

// 桥接按码点计剪贴板上限，文本组件按 UTF-16 码元计。按完整字符截取，避免拆开代理对。
const COPY_CHARS = 8000
export const cleanCopy = (s) => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
export function textPreview(root, rel, v2, metadataOnly = false) {
  const result = previewFile(root, rel, { maxChars: COPY_CHARS, metadataOnly })
  if (result.text === undefined) return { ...result, shown: 0, copy: undefined, excerpt: false }
  const content = cleanCopy(result.text)
  const maxUnits = v2 ? 8000 : 2000
  let text = ''
  let shown = 0
  for (const c of content) {
    if (shown === PREVIEW_CHARS || text.length + c.length > maxUnits) break
    text += c
    shown += 1
  }
  return {
    ...result, text, shown, truncated: result.truncated || text.length < content.length,
    copy: result.truncated ? text : content, excerpt: result.truncated,
  }
}

export function fileView(state, root, caps) {
  const zh = zhOf(caps)
  const v2 = canUseV2(caps)
  const rel = typeof state?.file === 'string' ? state.file : ''
  const name = rel.split('/').at(-1) ?? rel
  const media = state?.media
  const info = textPreview(root, rel, v2, !!media || !!state.fileChanged)
  const children = []

  const compact = canFold(caps)
  const nameLabel = displayName(name, 255)
  children.push(literal(nameLabel, v2, zh ? '文件' : 'File', v2 ? { style: { size: 'body', weight: 'semibold' } } : {}))
  const folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  const items = [[zh ? '大小' : 'Size', humanSize(info.bytes ?? media?.bytes ?? 0)]]
  const modified = shortTime(info.mtime)
  if (modified) items.push([zh ? '修改' : 'Modified', `${new Date(info.mtime).getFullYear()}-${modified}`])
  if (media?.duration > 0) items.push([zh ? '时长' : 'Length', formatDuration(media.duration)])
  if (media?.width > 0 && media?.height > 0) items.push([zh ? '分辨率' : 'Resolution', `${media.width}×${media.height}`])
  if (compact) children.push(caption(items.map(([, value]) => value).join('  ·  '), v2))
  else if (folder) children.push(location(folder, v2, zh))

  if (state.readOnly) children.push(readOnlyMessage(zh))
  if (state.fileChanged) {
    children.push({ type: 'callout', tone: 'warn', text: zh
      ? '文件已变更或不再可用，刷新后再操作。' : 'File changed or is unavailable. Refresh to continue.' })
  } else if (media) {
    children.push(...mediaChildren(media, name, zh, caps))
  } else if (info.error) {
    const message = info.error === 'binary'
      ? (zh ? '二进制文件，不能预览。' : 'Binary file; no preview.')
      : info.error === 'too-large'
        ? (zh ? '文件太大，不预览了。' : 'File is too large to preview.')
        : info.error === 'directory'
          ? (zh ? '这是个文件夹。' : 'That is a folder.')
          : (zh ? '读不到这个文件。' : 'Cannot read this file.')
    children.push({ type: 'callout', text: message, tone: info.error === 'binary' || info.error === 'too-large' ? 'warn' : 'bad' })
  } else {
    if (!info.text) {
      children.push({ type: 'text', ...mutedText(zh ? '没有可复制的文字' : 'No text to copy', v2) })
    } else if (v2) {
      children.push({ type: 'codeBlock', code: info.text, ...(info.language ? { language: info.language } : {}) })
    } else {
      children.push({ type: 'text', text: info.text })
    }
    if (info.truncated) {
      children.push({ type: 'text', ...mutedText(zh ? `只显示前 ${info.shown} 个字符` : `Showing the first ${info.shown} characters`, v2) })
    }
  }

  if (!compact) children.push({ type: 'keyValue', items })

  const back = action(zh ? '返回' : 'Back', 'back')
  const refresh = action(zh ? '刷新' : 'Refresh', 'refresh', { icon: 'refresh' })
  const tools = []
  if (!state.fileChanged && cleanCopy(rel) === rel) {
    tools.push(action(zh ? '复制路径' : 'Copy path', 'copyPath', { icon: 'link' }))
  }
  if (!state.fileChanged && !media && !info.error && info.copy) {
    const label = info.excerpt ? (zh ? '复制预览' : compact ? 'Copy part' : 'Copy preview') : (zh ? '复制内容' : 'Copy text')
    tools.push(action(label, 'copyText', { icon: 'copy' }))
  }
  if (!state.readOnly && !state.fileChanged && state.canMove !== false) {
    tools.push(action(zh ? '移动到…' : 'Move to…', 'move', { icon: 'folder-open' }))
  }
  const secondary = [...(compact && folder ? [location(folder, v2, zh)] : []), ...toolMenu(tools, caps)]
  const fileAction = state.deleteFileAction === null ? undefined
    : (typeof state.deleteFileAction === 'string' && state.deleteFileAction !== '' ? state.deleteFileAction : 'deleteFile')
  if (!state.readOnly && !state.fileChanged && fileAction !== undefined) {
    secondary.push(deletion(fileAction, name, false, zh, caps))
  }
  children.push(...actionRows([back, refresh], v2))
  if (compact && secondary.length) children.push(fold(zh ? '文件操作' : 'File actions', secondary))
  else children.push(...secondary)

  return rootNode(v2, children, displayName(name, 40))
}

/** 移动目标选择：只列文件夹，点进去选，再按「移动到这里」。 */
export function moveView(state, root, caps) {
  const zh = zhOf(caps)
  const v2 = canUseV2(caps)
  const dir = typeof state?.moveDir === 'string' ? state.moveDir : ''
  const name = typeof state?.file === 'string' ? state.file.split('/').at(-1) ?? '' : ''
  const listing = listDir(root, dir, { page: state.page, directoriesOnly: true })
  state.page = listing.page ?? 0
  state.refs = new Map()
  const children = []

  children.push({ type: 'text', ...titleText(zh ? '选择目标文件夹' : 'Choose a folder', v2) })
  children.push(namedCaption(zh ? '文件' : 'File', displayName(name, 255), zh, v2))
  const where = dir === '' ? (zh ? '工作区根目录' : 'workspace root') : dir
  const target = namedCaption(zh ? '目标' : 'Target', displayName(where, 720), zh, v2)
  const up = action(zh ? '上一级' : 'Up', 'upMove')
  const paired = dir && canFold(caps) && hasComponent(caps, 'row') && widthOf(dir) <= 14
  children.push(paired ? pair(target, actionRows([up], v2)[0]) : target)

  // 目标失效时仍然可以返回或取消。根目录没有上级。
  const items = []
  const moveId = state.moveHereAction === null || typeof state.file !== 'string'
    ? undefined
    : (typeof state.moveHereAction === 'string' && state.moveHereAction !== '' ? state.moveHereAction : 'moveHere')
  if (!listing.error && !state.targetChanged && !state.fileChanged && moveId !== undefined) {
    items.push(action(zh ? '移动到这里' : 'Move here', moveId))
  }
  items.push(action(zh ? '取消' : 'Cancel', 'cancelMove'))
  if (dir && !paired) items.push(up)
  children.push(...actionRows(items, v2))

  if (listing.error || state.targetChanged || state.fileChanged) {
    const text = state.fileChanged
      ? (zh ? '源文件已变更，取消后请重新打开。' : 'The source changed. Cancel and reopen it.')
      : (zh ? '目标目录已变更或不可用，请重新选择。' : 'Target changed or unavailable. Choose again.')
    children.push({ type: 'callout', text, tone: 'bad' })
  } else {
    const dirs = listing.entries
    if (dirs.length === 0) {
      children.push({ type: 'callout', text: zh ? '这里没有可选的子文件夹。' : 'No subfolders to choose from.', tone: 'info' })
    } else {
      const labels = listLabels(dirs, zh)
      children.push({
        type: 'list',
        items: dirs.map((entry, i) => ({
          ...labels[i],
          icon: 'folder',
          tone: 'info',
          action: entryAction(state, root, 'enterMove', entry.rel),
        })),
      })
      pagination(children, listing, zh, v2)
    }
  }
  return fitBudget(rootNode(v2, children, zh ? '移动到…' : 'Move to…'))
}
