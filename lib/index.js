// dsh-go-files：dsh-go 手机里的「工作区」原生面板。
//
// 侧栏「插件」页签（以及聊天页插件弹层、全部功能）里一页工作区：
// 逛目录、看文本预览、把手机里的文件传进工作区 artifacts/uploads/<日期>/。
// 所有文件操作都跑在主机引擎里，路径被限制在工作区根目录内。
import { readFileSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cacheDirOf, mediaKind, prepareImageGallery, prepareMedia } from './media.js'
import { displayName, isZh, panelView } from './view.js'
import {
  deleteEmptyFolder as deleteFolderAt,
  deleteFile as deleteFileAt,
  fileIdentity,
  folderIdentity,
  moveFile as moveFileAt,
  previewFile,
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

const toast = (event, zh, en) => ({ toast: isZh(event?.locale) ? zh : en })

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
    changed: zh ? '文件已经变了，请刷新后再试' : 'The file changed; refresh and try again',
    'source-changed': zh ? '源文件已经被改动，没有删除它' : 'The source changed; it was not deleted',
    // 第二轮：目标目录里可能多出一份副本，必须让用户知道（回滚失败 vs 回滚成功可区分）。
    'source-changed-orphan': zh ? '源文件被改动；目标目录里多了一份副本，请手动确认' : 'The source changed and a copy was left in the target; check it manually',
    'left-both': zh ? '移动没完成：源和目标都还在，请手动确认' : 'Move incomplete: both copies exist; check them manually',
    'unsafe-parent': zh ? '上级目录别的用户也能写，不敢动它' : 'An ancestor folder is writable by others',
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
  const unknownRoot = (event) => toast(event, '会话所属工作区不明确，请先确认工作区', 'Workspace for this session is ambiguous; verify it first')
  const changedRoot = (event) => ({ ...toast(event, '工作区已改变，请重新打开', 'Workspace changed; open it again'), refresh: true })
  const cache = options.cacheDir ? options.cacheDir : DEFAULT_CACHE

  ctx.inject(['dshGo'], (ctx) => {
    /** 每个对话（以及「全部功能」）各记一份浏览位置：{ dir, file }。 */
    const states = new Map()
    const MAX_STATES = 200
    const keyOf = (scope) => (typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : 'default')
    const stateOf = (scope) => {
      const key = keyOf(scope)
      let state = states.get(key)
      if (state === undefined) {
        // epoch：视图代次（每次导航 +1）。fileId：打开文件那一刻的文件身份
        // （dev:ino + ctime/birthtime/size —— 只比 ino 挡不住 ext4 上被复用的 inode 号）。
        // 2026-11-28 修复 P1-2：删除确认绑定这两样，路径字符串相同也不算同一个对象。
        state = { dir: '', file: null, media: undefined, mode: undefined, moveDir: '', thumbs: undefined, epoch: 0, fileId: undefined }
        if (states.size >= MAX_STATES) {
          const oldest = states.keys().next().value
          if (oldest !== undefined) states.delete(oldest)
        }
        states.set(key, state)
      } else {
        states.delete(key)
        states.set(key, state)
      }
      return state
    }
    const guardRoot = (action) => (scope, event) => {
      const root = rootFor(scope)
      if (root === undefined) return unknownRoot(event)
      const state = stateOf(scope)
      if (state.workspaceRoot !== undefined && state.workspaceRoot !== root) {
        states.delete(keyOf(scope))
        return changedRoot(event)
      }
      state.workspaceRoot = root
      return action(scope, event, root)
    }

    /**
     * 目录身份：跟着 state.dir 一起更新。
     * 2026-11-28 第三轮 F2：以前只有「进入目录」时取一次，返回上一级 / 移动完成 / 上传落盘 /
     * 刷新之后还是旧目录的 inode —— 删空目录会被自己的 identity 检查假报「文件已经变了」，
     * 而且刷新也救不回来（刷新当时只重取 fileId）。
     *
     * 根由调用方传进来：每个调用点手上都已经有（以前自己再调 rootFor，一次点按白读两遍注册表）。
     */
    const dirIdOf = (root, dir) => (dir === '' ? undefined : folderIdentity(root, dir))

    /** 点目录 / 点文件都走这里：是目录就进，是文件就预览。 */
    const show = (scope, event, root) => {
      const path = typeof event?.value?.path === 'string' ? event.value.path : undefined
      if (path === undefined) return toast(event, '没有拿到路径', 'No path received')
      const abs = resolveInside(root, path)
      if (abs === undefined) return toast(event, '这个位置不在工作区里', 'That path is outside the workspace')
      let kind
      try {
        kind = statSync(abs).isDirectory() ? 'dir' : 'file'
      } catch {
        return toast(event, '打不开这个位置', 'Cannot open that path')
      }
      const rel = relativeOf(root, abs)
      const state = stateOf(scope)
      state.mode = undefined
      state.epoch += 1
      state.thumbs = undefined
      if (kind === 'dir') {
        state.dir = rel
        state.file = null
        state.media = undefined
        state.fileId = undefined
        state.dirId = dirIdOf(root, rel)
      } else {
        state.file = rel
        state.fileId = fileIdentity(root, rel)
        // 图片 / 视频：先转成 App 能引用的资源（复制或压缩进 assets/preview）。
        // 名字避开外层那个 kind（'dir' | 'file'），别遮蔽。
        const mediaType = mediaKind(rel)
        state.mediaStamp = undefined
        try {
          if (mediaType === undefined) state.media = undefined
          else if (mediaType === 'image') {
            const { opened, items } = prepareImageGallery(root, rel, cache)
            state.media = { ...opened, gallery: items }
          } else state.media = prepareMedia(root, rel, cache)
          // 2026-12-01 复审 P3：以前这里不记 stamp，refresh 第一次必然判 changed
          // 又整段重算一遍（视频就是 probe + 封面 + gif 三个子进程）。
          state.mediaStamp = mediaStampOf(root, rel)
        } catch {
          state.media = { error: 'convert-failed' }
        }
      }
      return { refresh: true }
    }

    /** 路径的末两级（toast 里放得下，也不丢上下文）。 */
    const tailOf = (value, max) => displayName(String(value).split('/').slice(-2).join('/'), max)

    /** stat 指纹：内容/mtime/inode 任一变了才算需要重算媒体。 */
    const mediaStampOf = (root, rel) => {
      const abs = resolveInside(root, rel)
      if (abs === undefined) return undefined
      try {
        const st = statSync(abs)
        // ino-ok: 这是缩略图缓存键，只影响「要不要重算」，最坏显示旧图，不动文件。
        return `${st.size}:${Math.round(st.mtimeMs)}:${st.ino}`
      } catch {
        return undefined
      }
    }

    const deleteConfirmed = (kind, scope, event, expectId, expectedRoot) => {
      const root = rootFor(scope)
      if (root === undefined) return unknownRoot(event)
      if (root !== expectedRoot) return toast(event, '工作区已改变，请重新确认', 'Workspace changed; confirm again')
      if (event?.value?.confirmed !== true) return toast(event, '已取消', 'Cancelled')
      const state = stateOf(scope)
      if (kind === 'deleteFile') {
        const name = state.file.split('/').at(-1) ?? ''
        // expect：确认那一刻的文件身份。同名同路径的新文件不会被旧确认删掉 —— 换了 inode
        // 挡得住，inode 号被内核复用也挡得住（ctime/birthtime/size 跟着变）。
        const result = deleteFileAt(root, state.file, { expect: expectId })
        // 2026-12-01 复审 P2：失败时不刷新，屏幕上还是那个 confirm，而它的 id 已经被
        // 摘掉了 —— 再点就是 no-handler。与 moveConfirmed 保持一致，回一次新视图。
        if (result.error) return { ...failToast(event, result.error), refresh: true }
        state.file = null
        state.fileId = undefined
        state.media = undefined
        state.thumbs = undefined
        // 2026-12-01 复审：文件没了却停在 move 模式，视图会画出一个点不动的按钮。
        state.mode = undefined
        const zh = isZh(event?.locale)
        return { toast: zh ? `已删除 ${displayName(name, 20)}` : `Deleted ${displayName(name, 20)}`, refresh: true }
      }
      const parent = parentOf(state.dir)
      // 空目录也要绑身份：同名新目录不能被旧确认删掉（第二轮 N5）。身份是 dev:ino + birthtime，
      // 所以 rmdir + mkdir 拿回同一个 ino 号时也认得出来（2026-12-02）。
      const result = deleteFolderAt(root, state.dir, { expect: expectId })
      if (result.error) return { ...failToast(event, result.error), refresh: true }
      state.dir = parent
      state.file = null
      state.media = undefined
      state.thumbs = undefined
      // 2026-12-01 复审 P2：以前只改了 dir，dirId 还留着刚删掉那个子目录的 inode，
      // 于是父目录的「删除空文件夹」每次点都报「文件已经变了」。
      state.dirId = dirIdOf(root, parent)
      state.fileId = undefined
      state.mode = undefined
      const zh = isZh(event?.locale)
      return { toast: zh ? '已删除空文件夹' : 'Empty folder deleted', refresh: true }
    }
    const moveConfirmed = (scope, event, expectId, expectedRoot) => {
      const root = rootFor(scope)
      if (root === undefined) return unknownRoot(event)
      if (root !== expectedRoot) return toast(event, '工作区已改变，请重新选择', 'Workspace changed; choose again')
      const state = stateOf(scope)
      const result = moveFileAt(root, state.file, state.moveDir ?? '', { expect: expectId })
      if (result.error) return { ...failToast(event, result.error), refresh: true }
      state.mode = undefined
      state.dir = result.dir
      state.dirId = dirIdOf(root, result.dir)
      state.file = null
      state.fileId = undefined
      state.media = undefined
      state.thumbs = undefined
      const zh = isZh(event?.locale)
      // 2026-12-01 复审 P3：toast 上限 40 字，长路径会被桥接截成半截（".../quarte"）。
      // 只留末两级 + 固定上限，宁可少显示，也别给一串断头路径。
      const where = result.dir === '' ? (zh ? '工作区根目录' : 'the workspace root') : tailOf(result.dir, 30)
      return { toast: zh ? `已移动到 ${where}` : `Moved to ${where}`, refresh: true }
    }
    const confirmationActions = []
    const panel = {
      view(scope, caps) {
        const root = rootFor(scope)
        if (root === undefined) {
          // 丢掉旧浏览位置，工作区重新确定后从根目录开始，旧确认也不能沿用。
          states.delete(keyOf(scope))
          const zh = isZh(caps?.locale)
          return {
            type: 'stack',
            title: zh ? '工作区' : 'Workspace',
            children: [{ type: 'callout', tone: 'warn', text: zh ? '会话所属工作区不明确，请先确认工作区' : 'Workspace for this session is ambiguous; verify it first' }],
          }
        }
        let state = stateOf(scope)
        if (state.workspaceRoot !== undefined && state.workspaceRoot !== root) {
          states.delete(keyOf(scope))
          state = stateOf(scope)
        }
        state.workspaceRoot = root
        const snapshot = { ...state }
        const kind = typeof state.file === 'string' ? 'deleteFile' : state.dir !== '' ? 'deleteDir' : undefined
        // 2026-11-28 第二轮 N6：打开时没拿到 inode（非常规文件 / 父目录不可解析）就不生成
        // 删除确认 —— 否则确认会退化成「只绑路径」，方向是 fail-open。
        // 2026-11-30 复审 P2：口径统一成「取不到 inode 就不生成确认」。原来只对
        // deleteFile 生效，deleteDir 分支恒真、dirId 从没参与判定 —— 确认退化成
        // 「只绑路径」，方向是 fail-open（换掉同名目录也能删）。
        const confirmable = kind === 'deleteFile'
          ? typeof state.fileId === 'string'
          : typeof state.dirId === 'string'
        // 明确标记「不可确认」：视图据此不渲染按钮（undefined 会被当成独立调用而兜底）。
        if (kind) snapshot[`${kind}Action`] = null
        if (kind && confirmable && state.mode !== 'move') {
          const path = kind === 'deleteFile' ? state.file : state.dir
          const key = keyOf(scope)
          const id = `d${randomBytes(16).toString('hex')}`
          // 2026-11-28 修复 P1-2：确认绑定「视图代次 + 文件 inode」。
          // 只比路径挡不住「返回后原路径又出现一个同名文件」——路径一样，对象不是同一个。
          const epoch = state.epoch ?? 0
          const fileId = kind === 'deleteFile' ? state.fileId : state.dirId
          snapshot[`${kind}Action`] = id
          panel.actions[id] = (requestScope, event) => {
            if (keyOf(requestScope) !== key) return toast(event, '确认已失效', 'Confirmation expired')
            if (event?.value?.confirmed !== true) return toast(event, '已取消', 'Cancelled')
            delete panel.actions[id]
            const i = confirmationActions.indexOf(id)
            if (i !== -1) confirmationActions.splice(i, 1)
            const current = stateOf(requestScope)
            if ((kind === 'deleteFile' ? current.file : current.dir) !== path ||
                (kind === 'deleteDir' && current.file !== null) || current.mode === 'move' ||
                (current.epoch ?? 0) !== epoch) {
              return toast(event, '位置已改变，请重新确认', 'Location changed; confirm again')
            }
            return deleteConfirmed(kind, requestScope, event, fileId, root)
          }
          confirmationActions.push(id)
          if (confirmationActions.length > 1000) delete panel.actions[confirmationActions.shift()]
        }
        snapshot.moveHereAction = null
        if (state.mode === 'move' && typeof state.file === 'string' && typeof state.fileId === 'string') {
          const fileId = state.fileId
          const path = state.file
          const dir = state.moveDir
          const key = keyOf(scope)
          const id = `m${randomBytes(16).toString('hex')}`
          const epoch = state.epoch ?? 0
          snapshot.moveHereAction = id
          panel.actions[id] = (requestScope, event) => {
            if (keyOf(requestScope) !== key) return toast(event, '操作已失效', 'Action expired')
            delete panel.actions[id]
            const i = confirmationActions.indexOf(id)
            if (i !== -1) confirmationActions.splice(i, 1)
            const current = stateOf(requestScope)
            if (current.mode !== 'move' || current.file !== path || current.moveDir !== dir ||
                (current.epoch ?? 0) !== epoch) {
              return toast(event, '位置已改变，请重新选择', 'Location changed; choose again')
            }
            return moveConfirmed(requestScope, event, fileId, root)
          }
          confirmationActions.push(id)
          if (confirmationActions.length > 1000) delete panel.actions[confirmationActions.shift()]
        }
        // The bridge snapshots all picker callbacks *before* the button handler
        // runs, so both the button and its callback must exist by view time.
        // Each pair binds one session and workspace, even if several pickers
        // from different views are in flight concurrently.
        if (!state.file && state.mode !== 'move' && Array.isArray(caps?.features) && caps.features.includes('files')) {
          const key = keyOf(scope)
          const openId = `u${randomBytes(16).toString('hex')}`
          const receiveId = `r${randomBytes(16).toString('hex')}`
          const bound = (action) => guardRoot((requestScope, event, requestRoot) => {
            if (keyOf(requestScope) !== key) return toast(event, '选择已失效', 'Selection expired')
            if (requestRoot !== root) return changedRoot(event)
            return action(requestScope, event, requestRoot)
          })
          panel.actions[receiveId] = bound((requestScope, event, requestRoot) => receiveAction(requestScope, event, requestRoot, true))
          panel.actions[openId] = bound(() => ({ type: 'pickFile', action: receiveId, maxFiles: 4 }))
          snapshot.uploadAction = openId
          confirmationActions.push(openId, receiveId)
          while (confirmationActions.length > 1000) delete panel.actions[confirmationActions.shift()]
        }
        const view = panelView(snapshot, root, caps, cache)
        // 2026-11-28 修复 P1-4：缩略图是 panelView 写进传进去那个对象的。以前传的是快照，
        // 算好的缩略图直接丢掉，每次取视图都重新转一遍。现在写回真实状态。
        state.thumbs = snapshot.thumbs
        return view
      },
      actions: {
        enter: show,
        open: show,

        up(scope, event, root) {
          const state = stateOf(scope)
          if (state.dir === '') return toast(event, '已经在工作区根目录', 'Already at the workspace root')
          state.epoch += 1
          state.dir = parentOf(state.dir)
          state.dirId = dirIdOf(root, state.dir)
          state.file = null
          state.fileId = undefined
          state.media = undefined
          state.thumbs = undefined
          return { refresh: true }
        },

        root(scope) {
          const state = stateOf(scope)
          state.epoch += 1
          state.dir = ''
          state.file = null
          state.fileId = undefined
          state.dirId = undefined
          state.media = undefined
          state.thumbs = undefined
          return { refresh: true }
        },

        back(scope) {
          const state = stateOf(scope)
          // 返回 = 离开这个文件：代次 +1，让旧删除确认作废（P1-2）。
          state.epoch += 1
          state.file = null
          state.fileId = undefined
          state.media = undefined
          return { refresh: true }
        },

        refresh(scope, _event, root) {
          // 目录内容可能变了，缩略图缓存作废；文件和目录身份都重取（可能已经被替换）。
          // 根由外层的 guardRoot 校验过（工作区变了会在那里就 refresh 回来），不用再查一遍。
          const state = stateOf(scope)
          state.epoch += 1
          state.thumbs = undefined
          state.fileId = typeof state.file === 'string' ? fileIdentity(root, state.file) : undefined
          state.dirId = dirIdOf(root, typeof state.dir === 'string' ? state.dir : '')
          // 2026-11-30 复审 P2：只重取 inode 不重算媒体 —— 外部改过/删掉文件后，
          // refresh 仍然把旧缓存图挂出来（删掉的文件还能看图，且没有任何提示）。
          // 这里按 open 的同一口径重算一次：预览缓存的 key 带 stat，内容变了就是新图。
          if (typeof state.file === 'string') {
            const rel = state.file
            // 2026-11-30 复审 P2：重算媒体要走子进程（视频 = probe + 封面 + gif，
            // 最坏 3×2.5s），远超宿主 ~3s 的回调窗口。先比 stat：没变就复用旧结果，
            // 变了才重算，并给一个 800ms 的预算让 probe/ffmpeg 早点放弃。
            let changed = state.media === undefined
            const stamp = mediaStampOf(root, rel)
            if (stamp === undefined) {
              changed = true
              state.mediaStamp = undefined
            } else {
              changed = changed || state.mediaStamp !== stamp
              state.mediaStamp = stamp
            }
            if (changed) {
              const mediaType = mediaKind(rel)
              try {
                if (mediaType === 'image') {
                  const { opened, items } = prepareImageGallery(root, rel, cache, { budgetMs: 800, timeoutMs: 800 })
                  state.media = { ...opened, gallery: items }
                } else if (mediaType === 'video') {
                  state.media = prepareMedia(root, rel, cache, { timeoutMs: 800 })
                } else {
                  state.media = undefined
                }
              } catch {
                state.media = { error: 'convert-failed' }
              }
            }
          }
          return { refresh: true }
        },

        copyPath(scope, event) {
          const state = stateOf(scope)
          const path = state.file ?? state.dir
          if (path === '') return toast(event, '根目录没有路径可复制', 'The root has no path to copy')
          return { copy: path, toast: isZh(event?.locale) ? '已复制路径' : 'Path copied' }
        },

        copyText(scope, event) {
          const state = stateOf(scope)
          if (state.file === null) return toast(event, '先打开一个文件', 'Open a file first')
          const info = previewFile(rootFor(scope), state.file)
          if (info.text === undefined) return toast(event, '这个文件复制不了', 'This file cannot be copied')
          return { copy: info.text, toast: isZh(event?.locale) ? '已复制内容' : 'Text copied' }
        },

        /** 进入「移动到…」选目录模式。 */
        move(scope, event) {
          const state = stateOf(scope)
          if (typeof state.file !== 'string') return toast(event, '先打开一个文件', 'Open a file first')
          state.epoch += 1
          state.mode = 'move'
          // 从工作区根目录开始选，方便跨目录移动。
          state.moveDir = ''
          return { refresh: true }
        },

        enterMove(scope, event) {
          const path = typeof event?.value?.path === 'string' ? event.value.path : undefined
          if (path === undefined) return toast(event, '没有拿到路径', 'No path received')
          if (resolveInside(rootFor(scope), path) === undefined) return toast(event, '这个位置不在工作区里', 'That path is outside the workspace')
          const state = stateOf(scope)
          state.epoch += 1
          state.moveDir = path
          return { refresh: true }
        },

        upMove(scope) {
          const state = stateOf(scope)
          state.epoch += 1
          state.moveDir = parentOf(state.moveDir)
          return { refresh: true }
        },

        cancelMove(scope) {
          const state = stateOf(scope)
          state.epoch += 1
          state.mode = undefined
          return { refresh: true }
        },

        // An old static upload button has no root-bound callback in its view.
        // Refresh it rather than guessing which workspace should receive files.
        upload(_scope, event) {
          return { ...toast(event, '请刷新后重新上传', 'Refresh before uploading'), refresh: true }
        },

        receive(scope, event, root, verified = false) {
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
            return toast(event, '上传失败：保存不了文件', 'Upload failed: cannot save the file')
          }
          if (result.error === 'mkdir') {
            return toast(event, '上传失败：写不进工作区', 'Upload failed: cannot write to the workspace')
          }
          if (result.error === 'unsafe-parent') {
            return toast(event, '上传失败：上级目录别的用户也能写，不敢落盘', 'Upload failed: an ancestor folder is writable by others')
          }
          const { saved, failed, folder } = result
          const state = stateOf(scope)
          if (saved.length > 0) {
            state.epoch += 1
            state.dir = folder
            state.dirId = dirIdOf(root, folder)
            state.file = null
            state.fileId = undefined
            state.media = undefined
            state.thumbs = undefined
          }
          if (saved.length === 0) return toast(event, '上传失败，没有文件保存下来', 'Upload failed; nothing was saved')
          const zh = isZh(event?.locale)
          const text = failed.length > 0
            ? (zh ? `上传 ${saved.length} 个，${failed.length} 个失败` : `${saved.length} uploaded, ${failed.length} failed`)
            : folder === ''
              ? (zh ? `已上传 ${saved.length} 个文件` : `${saved.length} uploaded`)
              : (zh ? `已上传 ${saved.length} 个到 ${folder.split('/').slice(-2).join('/')}` : `${saved.length} uploaded to ${folder.split('/').slice(-2).join('/')}`)
          return { toast: text, refresh: true }
        },
      },
    }
    // Keep the original receiver for the per-picker callback; ordinary static
    // actions still enter through guardRoot and cannot claim a verified picker.
    const receiveAction = panel.actions.receive
    // 即使客户端重放旧 action，也先重新确认会话的工作区，而不是使用默认根。
    for (const [id, action] of Object.entries(panel.actions)) panel.actions[id] = guardRoot(action)
    ctx.dshGo.panel('files', panel)
  })
}
