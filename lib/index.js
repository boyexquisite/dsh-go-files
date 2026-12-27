// dsh-go-files：dsh-go 手机里的「工作区」原生面板。
//
// 侧栏「插件」页签（以及聊天页插件弹层、全部功能）里一页工作区：
// 逛目录、看文本预览、把手机里的文件传进工作区 artifacts/uploads/<日期>/。
// 所有文件操作都跑在主机引擎里，路径被限制在工作区根目录内。
import { readFileSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cacheDirOf, mediaAvailable, prepareImageGallery, prepareVideo } from './media.js'
import { canUseV2, cleanCopy, displayName, isZh, panelView, textPreview } from './view.js'
import {
  deleteEmptyFolder as deleteFolderAt,
  deleteFile as deleteFileAt,
  dirIdentity,
  fileIdentity,
  fileKind,
  folderIdentity,
  moveFile as moveFileAt,
  moveTargetIdentity,
  readIdentity,
  relativeOf,
  resolveInside,
  rootOf,
  savePicked,
  workspaceRootForSession,
} from './workspace.js'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export const name = PKG.name

/** 预览缓存放在插件自己的 assets/preview/ 下，App 才能用 asset: 引用。 */
const DEFAULT_CACHE = cacheDirOf(fileURLToPath(new URL('..', import.meta.url)))

const toast = (event, zh, en) => ({ toast: displayName(isZh(event?.locale) ? zh : en, 40) })

/** 删除 / 移动失败的提示。 */
const failToast = (event, code) => {
  const zh = isZh(event?.locale)
  // 每条文案只有一句话，直接存字符串（以前每条包一层单元素数组再取 `[0]`）。
  const messages = {
    denied: zh ? '没有权限' : 'Not allowed',
    missing: zh ? '文件已经不见了' : 'It is gone',
    link: zh ? '符号链接不动' : 'Symlinks are left alone',
    'not-file': zh ? '不是文件' : 'Not a file',
    'not-dir': zh ? '不是文件夹' : 'Not a folder',
    'not-empty': zh ? '文件夹里还有东西' : 'Folder is not empty',
    'no-target': zh ? '目标目录不见了' : 'Target folder is gone',
    'same-dir': zh ? '已经在这个目录里' : 'Already in this folder',
    exists: zh ? '目标里已有同名文件' : 'A file with that name exists',
    unsupported: zh ? '无法安全移动，未使用覆盖模式' : 'Safe move unavailable',
    // 2026-11-28 修复 P0-1 / P1-2：校验之后磁盘变了（源被替换、目录被换走），一律拒绝并让人重来。
    changed: zh ? '文件已经变了，请刷新后再试' : 'File changed. Refresh and try again.',
    'source-changed': zh ? '源文件已经被改动，没有删除它' : 'Source changed. Original kept.',
    // 第二轮：目标目录里可能多出一份副本，必须让用户知道（回滚失败 vs 回滚成功可区分）。
    'source-changed-orphan': zh ? '源文件被改动，目标目录还留有副本，请核对' : 'Source changed. Check the extra copy.',
    'left-both': zh ? '移动没完成，源和目标都还在，请核对' : 'Move incomplete. Check both copies.',
    'unsafe-parent': zh ? '上级目录别的用户也能写，不敢动它' : 'Others can write to a parent folder.',
  }
  return { toast: messages[code] ?? (zh ? '操作失败' : 'Failed') }
}

const parentOf = (dir) => {
  if (dir === '') return ''
  const parent = dirname(dir)
  return parent === '.' || parent === '/' ? '' : parent
}

export function apply(ctx, options = {}) {
  // 根目录按「这个对话属于哪个工作区」定：options.root 配死了就听配置；
  // 否则查 DSH 注册表里 sessionIds 命中这个对话的那条，查不到才退回注册表第一个。
  // （以前是模块加载时取 workspaceIds[0]，DS Bot 那种空工作区排前面时面板就指错地方。）
  const fixedRoot = options.root ? rootOf(options.root) : undefined
  const rootFor = (scope) => {
    if (fixedRoot !== undefined) return fixedRoot
    const root = workspaceRootForSession(scope?.sessionId, undefined, undefined, { rejectAmbiguous: true })
    return root === null ? undefined : rootOf(root)
  }
  const unknownRoot = (event) => toast(event, '会话所属工作区不明确，请先确认工作区', 'Ambiguous workspace. Verify it first.')
  const changedRoot = (event) => ({ ...toast(event, '工作区已改变，请重新打开', 'Workspace changed. Reopen the panel.'), refresh: true })
  const cache = options.cacheDir ? options.cacheDir : DEFAULT_CACHE

  ctx.inject(['dshGo'], (ctx) => {
    const states = new Map()
    const MAX_STATES = 200
    const MAX_ACTIONS = 1000
    const dynamic = new Set()
    const keyOf = (scope) => (typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null)
    const stateOf = (scope, root, rootId = dirIdentity(root)) => {
      const key = keyOf(scope)
      let state = states.get(key)
      if (!state || state.workspaceRoot !== root || state.rootId !== rootId) {
        state = {
          workspaceRoot: root, rootId, session: Symbol(), epoch: Symbol(), handlers: new Map(),
          dir: '', page: 0, file: null,
        }
      }
      states.delete(key)
      if (states.size >= MAX_STATES) states.delete(states.keys().next().value)
      states.set(key, state)
      return state
    }

    // 换页、刷新和重新打开同名文件都会使旧按钮失效。即使状态被淘汰重建也不会复用同一代。
    function navigate(state, update) {
      Object.assign(state, {
        epoch: Symbol(), handlers: new Map(), refs: undefined, uploadFailures: undefined,
        retry: false,
      }, update)
      return { refresh: true }
    }
    // 只保留当前祖先链上各层的页码。移动和浏览独立，目录缩小时由 listDir 夹到有效页。
    function pathPages(pages, from, to, page) {
      const trail = new Map(pages)
      if (from !== to) trail.set(from, page)
      const selected = from === to ? page : trail.get(to) ?? 0
      for (const dir of trail.keys()) {
        if (!to || (dir !== '' && !to.startsWith(dir + '/'))) trail.delete(dir)
      }
      return { trail, selected }
    }
    function browse(state, root, dir, page) {
      const { trail, selected } = pathPages(state.trail, state.dir, dir, state.page)
      return navigate(state, {
        dir, trail, page: page ?? selected, file: null, fileId: undefined, version: undefined, media: undefined,
        mode: undefined, moveDir: undefined, moveId: undefined, thumbs: undefined,
        dirId: dir === '' ? undefined : folderIdentity(root, dir),
      })
    }
    const changed = (event) => ({ ...failToast(event, 'changed'), refresh: true })
    const stale = (event) => ({ ...toast(event, '位置已改变，请重新选择', 'Location changed. Choose again.'), refresh: true })
    const pathOf = (state, event) => typeof event?.value?.path === 'string'
      ? event.value.path : state.refs?.get(event?.value?.ref)
    const throughLink = (root, rel) => {
      const abs = resolveInside(root, rel)
      return abs !== undefined && abs !== resolve(root, rel)
    }
    const fileChanged = (state, root) => state.version !== readIdentity(root, state.file)

    function loadMedia(root, rel, retry = false) {
      const kind = fileKind(root, rel)
      try {
        if (kind === 'image') {
          const { opened, items } = prepareImageGallery(root, rel, cache, { budgetMs: 1200, retry })
          return { ...opened, gallery: items }
        }
        if (kind === 'video') return prepareVideo(root, rel, cache, { budgetMs: 2300, retry })
      } catch {
        return { error: 'convert-failed' }
      }
      return undefined
    }

    function openFile(state, root, rel, refresh = false) {
      const dir = state.dir // 返回操作保留点击前的目录和页码
      const version = readIdentity(root, rel)
      const reuse = refresh && state.file === rel && version && version === state.version &&
        state.media?.kind === 'video' && mediaAvailable(root, cache, state.media)
      const fileId = fileIdentity(root, rel)
      const media = reuse ? state.media : loadMedia(root, rel, refresh)
      return navigate(state, {
        file: rel, dir, fileId, version, media, mode: undefined, moveDir: undefined, moveId: undefined,
        dirId: dir === '' ? undefined : folderIdentity(root, dir),
        thumbs: undefined,
      })
    }

    function show(state, event, root) {
      const path = pathOf(state, event)
      if (path === undefined) return stale(event)
      const abs = resolveInside(root, path)
      if (abs === undefined) return toast(event, '这个位置不在工作区里', 'That path is outside the workspace')
      // 保留点进来的名称和所有链接段。真实路径只用于工作区边界与文件类型检查。
      const rel = relativeOf(root, resolve(root, path))
      let directory
      try { directory = statSync(abs).isDirectory() } catch {
        return toast(event, '打不开这个位置', 'Cannot open that path')
      }
      return directory ? browse(state, root, rel) : openFile(state, root, rel)
    }

    function selectTarget(state, event, root, path) {
      if (typeof path !== 'string' || !state.file || !state.fileId) return stale(event)
      if (fileChanged(state, root) || fileIdentity(root, state.file) !== state.fileId) return changed(event)
      const moveId = moveTargetIdentity(root, path)
      if (moveId === undefined) return failToast(event, 'no-target')
      const moveDir = relativeOf(root, resolve(root, path))
      const next = state.mode === 'move'
        ? pathPages(state.moveTrail, state.moveDir, moveDir, state.movePage)
        : { selected: 0, trail: new Map() }
      return navigate(state, { mode: 'move', moveDir, moveId, movePage: next.selected, moveTrail: next.trail })
    }

    function confirmMove(state, event, root) {
      if (state.mode !== 'move' || !state.fileId || !state.moveId) return stale(event)
      if (moveTargetIdentity(root, state.moveDir) !== state.moveId) {
        return { ...toast(event, '目标目录已改变，请重新选择', 'Folder changed. Choose again.'), refresh: true }
      }
      const result = moveFileAt(root, state.file, state.moveDir, { expect: state.fileId, expectDir: state.moveId })
      if (result.error) return { ...failToast(event, result.error), refresh: true }
      const zh = isZh(event?.locale)
      const where = result.dir === '' ? (zh ? '工作区根目录' : 'the workspace root')
        : displayName(result.dir.split('/').slice(-2).join('/'), 30)
      return { toast: zh ? `已移动到 ${where}` : `Moved to ${where}`, ...browse(state, root, result.dir, state.movePage) }
    }

    function confirmDelete(state, event, root) {
      if (state.mode === 'move') return stale(event)
      if (state.file) {
        if (!state.fileId || fileChanged(state, root)) return changed(event)
        const result = deleteFileAt(root, state.file, { expect: state.fileId })
        if (result.error) return { ...failToast(event, result.error), refresh: true }
        const name = displayName(state.file.split('/').at(-1), 20)
        return { ...toast(event, `已删除 ${name}`, `Deleted ${name}`), ...browse(state, root, state.dir, state.page) }
      }
      if (!state.dirId || !state.dir) return stale(event)
      const result = deleteFolderAt(root, state.dir, { expect: state.dirId })
      if (result.error) return { ...failToast(event, result.error), refresh: true }
      return { ...toast(event, '已删除空文件夹', 'Empty folder deleted'), ...browse(state, root, parentOf(state.dir)) }
    }

    function receive(state, event, root, verified = false, current = true) {
      const value = event?.value ?? {}
      if (value.status !== 'selected') {
        return value.status === 'cancelled'
          ? toast(event, '已取消上传', 'Upload cancelled')
          : toast(event, '选择文件失败', 'File selection failed')
      }
      if (!verified && fixedRoot === undefined) {
        return toast(event, '请重新选择要上传的文件', 'Choose the files again before uploading')
      }
      let result
      try {
        result = savePicked(value.files, (handle) => ctx.dshGo.readPickedFile(handle), { root, maxFiles: 4 })
      } catch {
        return toast(event, '上传失败，保存不了文件', 'Could not save the upload')
      }
      if (result.error === 'unsafe-parent') {
        return toast(event, '上传失败，上级目录允许其他用户写入', 'Others can write to a parent folder.')
      }
      if (result.error) return toast(event, '上传失败，写不进工作区', 'Cannot write to the workspace')
      const { saved, failed, folder } = result
      // 用户在系统选择器打开期间可能已经开始移动另一个文件。此时只反馈结果，保留新页面。
      if (current && saved.length > 0) browse(state, root, folder, 0)
      if (current) state.uploadFailures = failed.slice(0, 4)
      const zh = isZh(event?.locale)
      let text
      if (saved.length === 0) {
        const empty = failed.length > 0 && failed.every((item) => item.reason === 'empty')
        text = empty ? (zh ? '上传失败，不能上传空文件' : 'Cannot upload empty files')
          : (zh ? '上传失败，没有文件保存下来' : 'Upload failed. No files saved.')
      } else if (failed.length > 0) {
        text = zh ? `上传 ${saved.length} 个，${failed.length} 个失败` : `${saved.length} uploaded, ${failed.length} failed`
      } else {
        const where = folder.split('/').slice(-2).join('/')
        text = zh ? `已上传 ${saved.length} 个到 ${where}` : `${saved.length} uploaded to ${where}`
      }
      return { toast: text, refresh: true }
    }

    function flip(state, step) {
      const field = state.mode === 'move' ? 'movePage' : 'page'
      return navigate(state, { [field]: Math.max(0, (state[field] ?? 0) + step), thumbs: undefined })
    }

    const actions = {
      enter: show, open: show,
      up(state, event, root) {
        if (!state.dir) return toast(event, '已经在工作区根目录', 'Already at the workspace root')
        return browse(state, root, parentOf(state.dir))
      },
      root: (state, _event, root) => browse(state, root, '', 0),
      back: (state, _event, root) => browse(state, root, state.dir, state.page),
      prevPage: (state) => flip(state, -1),
      nextPage: (state) => flip(state, 1),
      refresh(state, _event, root) {
        if (state.file) return openFile(state, root, state.file, true)
        const result = browse(state, root, state.dir, state.page)
        state.retry = true
        return result
      },
      copyPath(state, event, root) {
        const path = state.file ?? state.dir
        if (!path) return toast(event, '根目录没有路径可复制', 'The root has no path to copy')
        if (state.file && fileChanged(state, root)) return changed(event)
        if (cleanCopy(path) !== path) return toast(event, '路径含无法复制的字符', 'Path contains unsupported characters')
        return { copy: path, ...toast(event, '已复制路径', 'Path copied') }
      },
      copyText(state, event, root, v2 = state.copyV2) {
        if (!state.file) return toast(event, '先打开一个文件', 'Open a file first')
        if (!state.version || fileChanged(state, root)) return changed(event)
        const info = textPreview(root, state.file, v2)
        if (fileChanged(state, root)) return changed(event)
        if (!info.copy || state.media) return toast(event, '没有可复制的文字', 'No text to copy')
        const message = info.excerpt ? toast(event, '已复制预览', 'Preview copied') : toast(event, '已复制内容', 'Text copied')
        return { copy: info.copy, ...message }
      },
      move(state, event, root) {
        if (!state.file) return toast(event, '先打开一个文件', 'Open a file first')
        if (!state.fileId) return failToast(event, throughLink(root, state.file) ? 'link' : 'denied')
        return selectTarget(state, event, root, '')
      },
      enterMove(state, event, root) {
        if (state.mode !== 'move') return stale(event)
        return selectTarget(state, event, root, pathOf(state, event))
      },
      upMove(state, event, root) {
        if (state.mode !== 'move') return stale(event)
        return selectTarget(state, event, root, parentOf(state.moveDir))
      },
      cancelMove: (state) => navigate(state, { mode: undefined, moveDir: undefined, moveId: undefined }),
      upload: (_state, event) => ({ ...toast(event, '请刷新后重新上传', 'Refresh before uploading'), refresh: true }),
      receive: (state, event, root) => receive(state, event, root),
    }

    // 静态兼容入口和实际页面上的按钮都只解析一次根目录，禁止跨工作区使用旧状态。
    function guarded(action) {
      return (scope, event) => {
        const key = keyOf(scope)
        const root = rootFor(scope)
        const previous = states.get(key)
        const rootId = root === undefined ? undefined : dirIdentity(root)
        if (root === undefined || (previous && (previous.workspaceRoot !== root || previous.rootId !== rootId))) {
          states.delete(key)
          return root === undefined ? unknownRoot(event) : changedRoot(event)
        }
        return action(stateOf(scope, root, rootId), event, root)
      }
    }
    function forget(id) {
      dynamic.delete(id)
      delete panel.actions[id]
    }
    // 回调总数有界，相同页面重复渲染复用 ID。删除与移动确认为一次性操作。
    function bind(state, key, slot, prefix, action, late = false) {
      let id = state.handlers.get(slot)
      if (id && dynamic.delete(id)) {
        dynamic.add(id)
        return id
      }
      const { workspaceRoot, session, epoch } = state
      id = prefix + randomBytes(16).toString('hex')
      state.handlers.set(slot, id)
      const checked = guarded((current, event, root) => {
        if (root !== workspaceRoot) return changedRoot(event)
        if (session !== current.session || (!late && current.epoch !== epoch)) return stale(event)
        return action(current, event, root, current.epoch === epoch)
      })
      panel.actions[id] = (scope, event) => {
        if (keyOf(scope) !== key || !dynamic.has(id)) return toast(event, '操作已失效', 'Action expired')
        if (prefix === 'd' && event?.value?.confirmed !== true) return toast(event, '已取消', 'Cancelled')
        if (prefix === 'd' || prefix === 'm') forget(id)
        return checked(scope, event)
      }
      if (dynamic.size >= MAX_ACTIONS) forget(dynamic.values().next().value)
      dynamic.add(id)
      return id
    }

    // 只给实际展示的按钮分配处理器。把复制、导航和选择目标也绑定到这次打开的页面。
    function bindView(view, state, key, v2) {
      for (const node of view.children) {
        // 折叠区里的按钮与外层共用页面身份，不能退回未绑定的静态动作名。
        if (Array.isArray(node.children)) bindView(node, state, key, v2)
        if (node.type !== 'actions' && node.type !== 'list' && node.type !== 'gallery') continue
        for (const item of node.items) {
          const button = typeof item.action === 'string'
          const name = button ? item.action : item.action?.id
          if (!Object.hasOwn(actions, name)) continue
          const copy = name === 'copyText'
          const run = copy ? (s, event, root) => actions.copyText(s, event, root, v2) : actions[name]
          const id = bind(state, key, copy ? `copy-${v2}` : name, 'a', run)
          if (button) item.action = id
          else item.action.id = id
        }
      }
    }

    const panel = {
      actions: Object.fromEntries(Object.entries(actions).map(([name, action]) => [name, guarded(action)])),
      view(scope, caps) {
        const root = rootFor(scope)
        const key = keyOf(scope)
        if (root === undefined) {
          states.delete(key)
          return {
            type: 'stack', title: isZh(caps?.locale) ? '工作区' : 'Workspace',
            children: [{ type: 'callout', tone: 'warn', text: unknownRoot(caps).toast }],
          }
        }
        const state = stateOf(scope, root)
        const moving = state.mode === 'move'
        const snapshot = {
          ...state, page: moving ? state.movePage : state.page,
          deleteFileAction: null, deleteDirAction: null, moveHereAction: null,
          readOnly: throughLink(root, state.file ?? state.dir),
          fileChanged: !!state.file && fileChanged(state, root),
          dirChanged: !!state.dirId && state.dirId !== folderIdentity(root, state.dir),
        }
        if (moving) {
          snapshot.targetChanged = !state.moveId || state.moveId !== moveTargetIdentity(root, state.moveDir)
          if (state.fileId && !snapshot.targetChanged && !snapshot.fileChanged) {
            snapshot.moveHereAction = bind(state, key, 'moveHere', 'm', confirmMove)
          }
        } else if (state.file) {
          if (state.media && !state.media.error && !snapshot.fileChanged && !mediaAvailable(root, cache, state.media)) {
            state.media = snapshot.media = loadMedia(root, state.file, true)
          }
          snapshot.canMove = !!state.fileId && !snapshot.fileChanged && !snapshot.readOnly
          if (snapshot.canMove) snapshot.deleteFileAction = bind(state, key, 'deleteFile', 'd', confirmDelete)
        } else {
          if (state.dirId && !snapshot.dirChanged && !snapshot.readOnly) {
            snapshot.deleteDirAction = bind(state, key, 'deleteDir', 'd', confirmDelete)
          }
          // 桥接在按钮执行之前快照选择回调，两个处理器都必须在 view 阶段注册。
          if (state.rootId && Array.isArray(caps?.features) && caps.features.includes('files')) {
            const receiveId = bind(state, key, 'receive', 'r',
              (s, e, r, current) => receive(s, e, r, true, current), true)
            snapshot.uploadAction = bind(state, key, `upload-${receiveId}`, 'u',
              () => ({ type: 'pickFile', action: receiveId, maxFiles: 4 }))
          }
        }
        const view = panelView(snapshot, root, caps, cache)
        state.copyV2 = canUseV2(caps)
        state.refs = snapshot.refs
        state.thumbs = snapshot.thumbs
        state.retry = false
        if (moving) state.movePage = snapshot.page
        else state.page = snapshot.page
        bindView(view, state, key, state.copyV2)
        return view
      },
    }
    ctx.dshGo.panel('files', panel)
  })
}
