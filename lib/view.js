// 面板视图：一棵给 App 画的 JSON 组件树。浏览 = 目录列表，预览 = 文件内容。
// v2 组件只在 App 协商过（caps.components 里有）时用，老 App 退回 v1 基础组件。
import { createHash } from 'node:crypto'
import { formatDuration, prepareFolderThumbs } from './media.js'
import { PREVIEW_CHARS, fileKind, humanSize, iconOf, listDir, previewFile, shortTime, stripInvisible } from './workspace.js'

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

const titleText = (text, v2) => (v2 ? { text, style: { size: 'title', weight: 'bold' } } : { text })

const mutedText = (text, v2) => (v2 ? { text, tone: 'muted', style: { size: 'caption' } } : { text, tone: 'muted' })

const rootNode = (v2, children, title) => (v2
  ? { v: 2, type: 'stack', children, ...(title ? { title } : {}) }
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

function pagination(children, listing, zh, v2) {
  if (listing.pages <= 1) return
  const { page, pages } = listing
  const label = zh ? `第 ${page + 1} / ${pages} 页` : `Page ${page + 1} of ${pages}`
  children.push({ type: 'text', ...mutedText(label, v2) })
  const items = []
  if (page > 0) items.push(action(zh ? '上一页' : 'Previous', 'prevPage'))
  if (page + 1 < pages) items.push(action(zh ? '下一页' : 'Next', 'nextPage'))
  children.push({ type: 'actions', items })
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
    children.push({ type: 'actions', items: [action(zh ? '回到工作区根目录' : 'Back to workspace root', 'root', v2 ? {} : { style: 'primary' })] })
    return rootNode(v2, children, zh ? '工作区' : 'Workspace')
  }

  const pathLabel = dir === '' ? '/' : dir
  children.push({ type: 'row', children: [ { type: 'text', ...titleText(displayName(pathLabel, 60), v2) } ] })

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
  const summary = listing.emptyOnDisk
    ? (zh ? '这个文件夹是空的' : 'This folder is empty')
    : listing.total === 0
      ? (zh ? '没有可见项' : 'No visible entries')
      : (zh
        ? `${listing.totalDir} 个文件夹 · ${listing.totalFile} 个文件`
        : `${listing.totalDir} folders · ${listing.totalFile} files`)
  children.push({ type: 'text', ...mutedText(summary, v2) })
  if (dir === '') children.push({ type: 'text', ...mutedText(displayName(root, 240), v2) })

  if (listing.total === 0 && !listing.emptyOnDisk) {
    children.push({ type: 'callout', text: zh ? '只有隐藏项，文件夹并非空目录。' : 'Only hidden entries are present.', tone: 'info' })
  } else if (listing.emptyOnDisk) {
    children.push(v2
      ? { type: 'emptyState', title: zh ? '空文件夹' : 'Empty folder', icon: 'folder', message: zh ? '上传一个文件，或者去别的目录看看' : 'Upload a file or browse another folder' }
      : { type: 'text', text: zh ? '（空文件夹）' : '(empty folder)', tone: 'muted' })
    // 2026-11-30 复审 P3：index.js 用 null 明确标记「这个目标不可确认」（取不到 inode），
    // 此时别再渲染按钮 —— 以前兜底出 'deleteDir' 会画出一个点了没反应的确认。
    // undefined（没经过 index.js 的独立调用/单测）仍走默认 id。
    const dirAction = state.deleteDirAction === null ? undefined
      : (typeof state.deleteDirAction === 'string' && state.deleteDirAction !== '' ? state.deleteDirAction : 'deleteDir')
    if (dir !== '' && !state.readOnly && !state.dirChanged && dirAction !== undefined) {
      children.push({ type: 'confirm', id: dirAction, confirmLabel: zh ? '删除空文件夹' : 'Delete folder', cancelLabel: zh ? '取消' : 'Cancel' })
    }
  } else {
    // 图片在这一级直接出缩略图（App 的列表行只认图标，放不了自定义缩略图）。
    const thumbs = v2 && hasComponent(caps, 'gallery') && typeof cacheDir === 'string'
      ? thumbsOf(state, root, cacheDir, listing.entries)
      : []
    const thumbNames = new Set(thumbs.map((thumb) => thumb.name))
    const rest = listing.entries.filter((entry) => !(entry.dir === false && thumbNames.has(entry.name)))
    if (thumbs.length > 0) {
      children.push({ type: 'text', ...mutedText(zh ? `图片 · ${thumbs.length} 张` : `${thumbs.length} photos`, v2) })
      // 两列卡片：缩略图 + 文件名，点任意一张进 App 看图页。
      children.push({
        type: 'gallery',
        columns: 2,
        aspect: 1,
        items: thumbs.map((thumb) => {
          return {
            src: thumb.asset,
            alt: displayName(thumb.name, 40),
            caption: displayName(thumb.name, 40),
            action: entryAction(state, root, 'open', thumb.rel),
          }
        }),
      })
      children.push({ type: 'text', ...mutedText(zh ? '点卡片进详情，再点图片可全屏缩放、保存。' : 'Tap a card for details, then tap the picture to zoom or save.', v2) })
    }
    if (rest.length > 0) children.push({
      type: 'list',
      items: rest.map((entry) => {
        return {
          // 2026-12-01 复审 P2：标题/alt 以前带完整文件名，50 项长名字的目录能把视图
          // 顶过宿主的 32 KiB → 整屏 500，连「上一级」都拿不到。
          title: displayName(entry.name, 60),
          subtitle: entry.dir
            ? (entry.count !== undefined
              ? (zh ? `${entry.count} 项` : `${entry.count} items`)
              : (zh ? '文件夹' : 'folder'))
            : [humanSize(entry.size), shortTime(entry.mtime)].filter(Boolean).join(' · '),
          icon: entry.link ? 'link' : entry.dir ? 'folder' : iconOf(entry.name, fileKind(root, entry.rel)),
          action: entryAction(state, root, entry.dir ? 'enter' : 'open', entry.rel),
        }
      }),
    })
  }
  pagination(children, listing, zh, v2)

  if (!hasFiles(caps)) {
    children.push({ type: 'callout', text: zh
      ? '这个 App 版本不支持从手机选文件；升级 App 后这里会出现上传按钮。'
      : 'This app version cannot pick phone files; the upload button appears after an app update.', tone: 'warn' })
  }

  const primary = v2 ? {} : { style: 'primary' }
  const buttons = [
    action(zh ? '上一级' : 'Up', 'up', { style: 'plain' }),
    action(zh ? '刷新' : 'Refresh', 'refresh', { style: 'plain', icon: 'refresh' }),
  ]
  if (hasFiles(caps)) buttons.push(action(zh ? '上传文件' : 'Upload', state.uploadAction || 'upload', { icon: 'downloads', ...primary }))
  children.push({ type: 'actions', items: buttons })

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

/**
 * 展示用文本：去掉 C0/C1 控制字符、双向控制符和零宽字符。
 * 2026-11-28 修复 P2-2：目录标题、文件标题、移动目标、成功提示以前直接用原始路径，
 * 换行会打乱面板布局，U+202E 之类还能把显示顺序伪装成别的文件名。操作参数仍用原名。
 */
// 2026-12-05 审计 P2-2：行/段分隔符在展示层换成空格（stripInvisible 之后不会再留分隔符，
// 但直接删会把「ok」「伪造的第二行」粘成一个词，所以先进来换空格）。
const displaySafe = (raw) => stripInvisible(String(raw ?? '').replace(/[\u2028\u2029]/g, ' '))

/** 长文件名中间截断，别让标题铺满屏。 */
export function displayName(name, max = 44) {
  const label = displaySafe(name)
  const chars = [...(label.trim() ? label : '…')]
  if (chars.length <= max) return chars.join('')
  const head = Math.ceil((max - 1) * 0.6)
  const tail = max - 1 - head
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`
}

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
  if (media.gif) items.push({ src: media.gif, alt: `${displayName(name, 32)} preview`, caption: zh ? '无声动图' : 'Silent clip' })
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

  children.push({
    type: 'row',
    children: [{
      type: 'text',
      text: displayName(name),
      ...(v2 ? { style: { size: 'body', weight: 'semibold', maxLines: 2 } } : {}),
    }],
  })
  const folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  if (folder !== '') children.push({ type: 'text', ...mutedText(displayName(folder, 60), v2) })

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

  const items = [[zh ? '大小' : 'Size', humanSize(info.bytes ?? media?.bytes ?? 0)]]
  if (info.mtime) items.push([zh ? '修改' : 'Modified', shortTime(info.mtime)])
  if (media?.duration > 0) items.push([zh ? '时长' : 'Length', formatDuration(media.duration)])
  if (media?.width > 0 && media?.height > 0) items.push([zh ? '分辨率' : 'Resolution', `${media.width}×${media.height}`])
  children.push({ type: 'keyValue', items })

  const buttons = [
    action(zh ? '返回' : 'Back', 'back', v2 ? {} : { style: 'primary' }),
  ]
  if (!state.readOnly && !state.fileChanged && state.canMove !== false) {
    buttons.push(action(zh ? '移动到…' : 'Move to…', 'move', { style: 'plain', icon: 'folder-open' }))
  }
  if (!state.fileChanged && cleanCopy(rel) === rel) {
    buttons.push(action(zh ? '复制路径' : 'Copy path', 'copyPath', { style: 'plain', icon: 'copy' }))
  }
  if (!state.fileChanged && !media && !info.error && info.copy) {
    const label = info.excerpt ? (zh ? '复制预览' : 'Copy preview') : (zh ? '复制内容' : 'Copy text')
    buttons.push(action(label, 'copyText', { style: 'plain', icon: 'copy' }))
  }
  children.push({ type: 'actions', items: buttons })
  children.push({ type: 'actions', items: [action(zh ? '刷新' : 'Refresh', 'refresh', { icon: 'refresh' })] })
  // 同上：null = index.js 明确说了不可确认；undefined = 独立调用，用默认 id。
  const fileAction = state.deleteFileAction === null ? undefined
    : (typeof state.deleteFileAction === 'string' && state.deleteFileAction !== '' ? state.deleteFileAction : 'deleteFile')
  if (!state.readOnly && !state.fileChanged && fileAction !== undefined) {
    children.push({ type: 'confirm', id: fileAction, confirmLabel: zh ? '删除' : 'Delete', cancelLabel: zh ? '取消' : 'Cancel' })
  }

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

  children.push({ type: 'row', children: [ { type: 'text', ...titleText(zh ? '移动到…' : 'Move to…', v2) } ] })
  children.push({ type: 'text', ...mutedText(zh ? `文件：${displayName(name, 36)}` : `File: ${displayName(name, 36)}`, v2) })
  const where = dir === '' ? (zh ? '工作区根目录' : 'workspace root') : dir
  children.push({ type: 'text', ...mutedText(zh ? `目标：${displayName(where, 60)}` : `Target: ${displayName(where, 60)}`, v2) })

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
      children.push({
        type: 'list',
        items: dirs.map((entry) => ({
          title: displayName(entry.name, 60),
          subtitle: entry.count !== undefined ? (zh ? `${entry.count} 项` : `${entry.count} items`) : undefined,
          icon: 'folder',
          action: entryAction(state, root, 'enterMove', entry.rel),
        })),
      })
      pagination(children, listing, zh, v2)
    }
  }
  // 上一级 / 取消放在出错分支外面：目标目录没了也要能退出去，不能把用户困在移动模式。
  const items = []
  // 2026-12-01 复审 P3：null = index.js 明确说「这一屏不可确认」（file 已被清掉、只是
  // mode 还停在 move）；以前照样渲染 moveHere，点了是 no-handler —— 用户看到「没反应」。
  // 删除确认那条路径早就用 null 语义修过，移动这边补齐。
  const moveId = state.moveHereAction === null || typeof state.file !== 'string'
    ? undefined
    : (typeof state.moveHereAction === 'string' && state.moveHereAction !== '' ? state.moveHereAction : 'moveHere')
  if (!listing.error && !state.targetChanged && !state.fileChanged && moveId !== undefined) items.push(action(zh ? '移动到这里' : 'Move here', moveId, v2 ? {} : { style: 'primary' }))
  items.push(action(zh ? '上一级' : 'Up', 'upMove', { style: 'plain' }))
  items.push(action(zh ? '取消' : 'Cancel', 'cancelMove', { style: 'plain' }))
  children.push({ type: 'actions', items })
  return fitBudget(rootNode(v2, children, zh ? '移动到…' : 'Move to…'))
}
