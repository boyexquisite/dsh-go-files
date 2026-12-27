// 工作区文件系统：只读浏览 + 上传落盘。全部路径都被限制在工作区根目录内，
// 通过 realpath 复核，挡住 ../ 和指向外面的符号链接。
//
// 这里不碰 dsh-go 桥接的任何东西，纯函数便于单测；index.js 负责把它接到面板上。
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { mediaKind } from './kinds.js'

/** 浏览和移动共用的单页条数上限。 */
export const LIST_LIMIT = 50
/** 预览最多这么多字符（codeBlock 上限 8000，留出 JSON 余量）。 */
export const PREVIEW_CHARS = 6000
/** 预览最多读这么多字节。 */
export const PREVIEW_BYTES = 64 * 1024
/** 超过这个大小连预览都不读，免得卡住引擎。 */
export const PREVIEW_SKIP_BYTES = 512 * 1024 * 1024
/** 单个上传文件的大小上限（字节）。可用环境变量 DSH_FILES_MAX_UPLOAD_MB 覆盖，或传 options.maxBytes。 */
export const MAX_UPLOAD_BYTES = (() => {
  const mb = Number(process.env.DSH_FILES_MAX_UPLOAD_MB)
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 8 * 1024 * 1024
})()
/** 上传落在工作区下的这个目录里，按日期分子目录（artifacts/ 下的归档区，不往工作区根目录丢东西）。 */
export const UPLOAD_DIR = 'artifacts/uploads'
/** 一次最多收这么多个文件（与 index.js 里 pickFile 的 maxFiles 对齐）。 */
export const MAX_UPLOAD_FILES = 4

/**
 * 工作区注册表（`$DSH_HOME/storages/workspace.json`）。
 * 面板每点一次都要问「这个对话属于哪个工作区」，但文件只有几 KB、走 page cache，
 * 就不做缓存了 —— 内核新建/删除/重排工作区之后立刻能读对，比省几微秒值钱。
 * 读不到（手机本机引擎第一次跑）返回 undefined。
 */
function readWorkspaceRegistry(home) {
  try {
    return JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** 注册表里排第一个的工作区（路径还在才算）。 */
function firstWorkspacePath(registry) {
  const ids = registry?.global?.workspaceIds
  const id = Array.isArray(ids) ? ids[0] : undefined
  const path = id === undefined ? undefined : registry?.tables?.workspaces?.[id]?.path
  return typeof path === 'string' && path !== '' && dirIdentity(path) ? path : undefined
}

/** 工作区根目录：环境变量 > DSH 工作区注册表里的第一个工作区 > 引擎 cwd。 */
export function workspaceRoot(env = process.env, homeDir = homedir()) {
  const explicit = env.DSH_WORKSPACE_ROOT
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const home = env.DSH_HOME || join(homeDir, '.dsh')
  const first = firstWorkspacePath(readWorkspaceRegistry(home))
  if (first !== undefined) return first
  return process.cwd()
}

/**
 * 某个对话该用哪个工作区。
 *
 * 2026-12-01：以前面板只认「注册表第一个工作区」，而内核新建工作区是 `[新id, ...旧id]`，
 * 所以伙伴小屋自动建的 DS Bot（`/root/.dsh/bot/workspace`，空的）抢在最前面，
 * 手机上一打开工作区页就是空目录，而且路径被锁在那个根里，「上一级」也出不去。
 *
 * 两条映射，先准后全：
 *   1) 注册表 `sessionIds` 里记着这个会话 —— 内核写的，权威，但只在特定时机落盘，
 *      新开的会话往往还没进去（本机 613 个会话目录，注册表里只有 146 个）；
 *   2) 会话存储目录 `$DSH_HOME/sessions/--<cwd 转义>--/<sessionId>` 存在 —— 只要这个会话
 *      在某个注册表工作区里跑过就成立，新会话照样命中。转义只做正向构造、不反解路径，
 *      因为 `-` 在目录名里和 `/` 分不开（`miao-workspace` 这种名字一反解就错）。
 *
 * 都命中不了（「全部功能」页签没有 sessionId、或会话属于注册表外的地方）就退回注册表
 * 第一个，再退回引擎 cwd —— 与 workspaceRoot() 一致。
 */
export function workspaceRootForSession(sessionId, env = process.env, homeDir = homedir(), options = {}) {
  const explicit = env.DSH_WORKSPACE_ROOT
  if (typeof explicit === 'string' && explicit !== '') return explicit
  // 只接受纯 id：桥接虽然挡了控制字符，但没挡 `/`，拼进 sessions 路径会跑出目录。
  if (typeof sessionId === 'string' && (sessionId === '.' || sessionId === '..' || /[/\\\0]/.test(sessionId))) {
    return options.rejectAmbiguous === true ? null : workspaceRoot(env, homeDir)
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    return workspaceRoot(env, homeDir)
  }
  const home = env.DSH_HOME || join(homeDir, '.dsh')
  const registry = readWorkspaceRegistry(home)
  const tables = registry?.tables?.workspaces
  const candidates = []
  const ids = sessionIdVariants(sessionId)
  let ownerMissing = false
  const registered = new Map()
  if (tables !== undefined && tables !== null && typeof tables === 'object') {
    for (const workspace of Object.values(tables)) {
      const path = workspace?.path
      const sessions = workspace?.sessionIds
      const owner = Array.isArray(sessions) && ids.some((id) => sessions.includes(id))
      if (typeof path !== 'string' || path === '' || !dirIdentity(path)) {
        if (owner) ownerMissing = true
        continue
      }
      if (owner) registered.set(rootOf(path), path)
      candidates.push(path)
    }
  }
  if (ownerMissing && options.rejectAmbiguous === true) return null
  if (registered.size === 1) return registered.values().next().value
  // 同一个注册会话有多个真实根时，只在这些根中消歧，不能用 JSON 顺序决定。
  const duplicates = registered.size > 1
  const bySessionsDir = workspaceOfSessionDir(home, sessionId, duplicates ? [...registered.values()] : candidates)
  if (duplicates) {
    const cwd = cachedSessionCwd(home, ids)
    const match = cwd && registered.get(rootOf(cwd))
    if (match && (typeof bySessionsDir !== 'string' || rootOf(match) === rootOf(bySessionsDir))) return match
    if (options.rejectAmbiguous === true && (cwd || typeof bySessionsDir !== 'string')) return null
  }
  if (bySessionsDir === null && options.rejectAmbiguous === true) return null
  if (typeof bySessionsDir === 'string') return bySessionsDir
  // 没有命中时沿用默认根，无需再读一次注册表。
  return firstWorkspacePath(registry) ?? process.cwd()
}

/**
 * `$DSH_HOME/sessions/` 下 cwd 目录名的转义：`/opt/a/b` → `--opt-a%2Db--`（可逆）。
 *
 * 2026-12-05 审计 P2-1：旧写法把 `/` 直接换成 `-`，编码**不可逆** —— `/w/a-b` 与
 * `/w/a/b` 都是 `--w-a-b--`，而一个名字只能指向一个目录，于是会话被认到另一棵树上，
 * 之后 listDir/moveFile/deleteFile 全在错误的根里生效（inode 校验只保证「这个错误根
 * 里的对象」）。现在段内 `-`→`%2D`、`%`→`%25`（先转 `%` 再转 `-`），分隔符不参与转义，
 * `decodeSessionsDirName` 能逐段解回原路径。
 */
export function sessionsDirName(path) {
  const body = String(path).replace(/[/\\]+$/, '').replace(/^[/\\]+/, '')
  const parts = body.split(/[/\\]+/).map((seg) => seg.replace(/%/g, '%25').replace(/-/g, '%2D'))
  return `--${parts.join('-')}--`
}

/** 旧（内核当前仍在写的）不可逆转义：`/`→`-`。只用来兼容历史目录，不再用于新路径。 */
function legacySessionsDirName(path) {
  return `--${String(path).replace(/[/\\]+$/, '').replace(/^[/\\]+/, '').replace(/[/\\]/g, '-')}--`
}

/** `sessionsDirName` 的逆运算；解不准（老格式里的裸 `%`）返回 undefined。 */
export function decodeSessionsDirName(name) {
  const text = String(name ?? '')
  if (!text.startsWith('--') || !text.endsWith('--') || text.length < 4) return undefined
  const body = text.slice(2, -2)
  if (body === '') return '/'
  const parts = []
  for (const seg of body.split('-')) {
    if (/%(?!(?:2D|25))/i.test(seg)) return undefined
    parts.push(seg.replace(/%(2D|25)/gi, (_m, hex) => (hex.toUpperCase() === '2D' ? '-' : '%')))
  }
  return `/${parts.join('/')}`
}

/**
 * 会话落在哪个候选工作区里：`sessions/<cwd 转义>/<sessionId>` 是否存在。
 * 直接 stat 两个候选 id，不 readdir —— 它那个目录下本机已有 600 多个会话目录。
 * 顺手兼容「带不带 `session-` 前缀」两种写法，App 万一只传 uuid 也能对上。
 */
/** 内核给自己写的会话投影缓存里的 cwd（`storages/session_projcache/sessions/<id>.json`）。
 * 只用来判「旧格式目录名撞名时这个会话到底属于哪棵树」，读不到就返回 undefined。 */
function cachedSessionCwd(home, ids) {
  for (const id of ids) {
    try {
      const cache = JSON.parse(readFileSync(
        join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), 'utf8'))
      const cwd = cache?.record?.identity?.cwd
      if (typeof cwd === 'string' && cwd !== '') return cwd
    } catch {
      // 没有这条缓存（新会话还没投影过）：试着用另一个 id 写法，最后交给调用方兜底
    }
  }
  return undefined
}

function sessionIdVariants(sessionId) {
  return sessionId.startsWith('session-')
    ? [sessionId, sessionId.slice('session-'.length)].filter((id) => id && id !== '.' && id !== '..')
    : [sessionId, `session-${sessionId}`]
}

function workspaceOfSessionDir(home, sessionId, candidates) {
  const ids = sessionIdVariants(sessionId)
  const hit = (dirName) => ids.some((id) => existsSync(join(home, 'sessions', dirName, id)))
  // 新格式自身可逆，但新格式的 /w/a/b 和旧格式的 /w/a-b 都是 --w-a-b--。
  // 必须一起收集两种格式的命中，不能先命中新格式就返回；同一真实目录只算一次。
  const hits = new Map()
  for (const path of candidates) {
    if (hit(sessionsDirName(path)) || hit(legacySessionsDirName(path))) {
      const real = rootOf(path)
      if (!hits.has(real)) hits.set(real, path)
    }
  }
  if (hits.size === 1) return hits.values().next().value
  if (hits.size > 1) {
    // 撞名时优先使用内核记录的 cwd；缺少有效映射要区分「没有命中」与「有歧义」。
    const cwd = cachedSessionCwd(home, ids)
    if (cwd !== undefined) {
      const matched = hits.get(rootOf(cwd))
      if (matched !== undefined) return matched
    }
    return null
  }
  return undefined
}

/**
 * 路径身份（dev:ino）。
 *
 * 2026-11-28 修复 P0-2：Node 没有 openat2(RESOLVE_BENEATH)，也没有 dirfd 相对的
 * unlinkat / renameat，所以「校验过的路径」和「真正操作的路径」之间必然有一小段窗口。
 * 这里能做实的两件事：
 *   1) 校验时记下父目录的 dev:ino，操作前再 realpath + stat 复核一次，对不上就拒绝；
 *   2) 末端一律用不跟随符号链接的调用（lstat / O_NOFOLLOW / unlink），
 *      末端被换成软链时只会失败，不会照着链接删到工作区外去。
 * 拿不准就 fail closed（返回 error:'changed'），不假装原子。残余窗口写在 README「已知限制」。
 */
// ino-ok: 只给「inode 一定还被别的名字引用」的对象用（目录身份、link 前后的源），那种情况下
// ino 不可能被复用；要判「删掉之后有没有被重建」的地方用 fileIdOf / dirIdOf。
const idOf = (st) => `${st.dev}:${st.ino}`

/**
 * 文件身份：dev:ino 之外再带上 ctime / birthtime / size。
 *
 * 2026-12-02 CI 复现（main 1ac4084 红）：ext4 上 unlink 之后立刻 create，内核会把刚
 * 释放的 inode 号重新分配给新文件。这时「同名新文件」的 dev:ino 与确认那一刻记下的
 * 一模一样，旧确认就照着它把新文件删了 —— 本地 /tmp 是 tmpfs（ino 递增、不复用）所以
 * 一直绿，CI 的 ext4 上必红。inode 号没有唯一性，能分辨「同一个 inode 重生了」的只有
 * 创建时间：新文件的 ctimeNs / birthtimeNs 必然不同于被删掉的那个。
 *
 * 只给文件用：目录的 ctime 会跟着子项增删变，拿它当身份会让「删空文件夹」自己被自己
 * 判成 changed（见上面 dirIdentity 的用法）。残余风险：ctime 只有秒级精度的文件系统上，
 * 同一秒内 unlink + create 且大小相同仍可能对得上，写进 README「已知限制」。
 */
// 调用方必须传 bigint stat（ctimeNs / birthtimeNs 只在 bigint 口径里有）。万一有人传了
// 普通 stat，这里退化成毫秒也不退化成「只比 ino」—— 那正是这次要修掉的 fail-open。
const fileIdOf = (st) =>
  `${st.dev}:${st.ino}:${st.ctimeNs ?? `${st.ctimeMs}ms`}:${st.birthtimeNs ?? `${st.birthtimeMs}ms`}:${st.size}`

/**
 * 目录身份：dev:ino + birthtimeNs。
 *
 * 和文件是同一类问题：`rmdir` + `mkdir` 同名目录，ext4 会把 inode 号原样还给新目录
 * （2026-12-02 实测 200/200 命中），只比 dev:ino 的旧确认会删掉一个用户刚建的新目录。
 * 但目录不能用 ctime：写/删里面的文件都会改父目录 ctime，那会把「删空文件夹」自己
 * 判成 changed（12-01 修过一次的假报）。birthtime 只在目录被创建时定下，`rename`、
 * `chmod`、子项增删都不动它 —— 实测同样 200 次重建，btime 一次都没重合。
 */
const dirIdOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`

/** 目录身份；不存在/不是目录返回 undefined。 */
export function dirIdentity(path) {
  try {
    const st = statSync(path, { bigint: true })
    return st.isDirectory() ? dirIdOf(st) : undefined
  } catch {
    return undefined
  }
}

/** 复核一个已校验过的目录：realpath 没变，而且还是同一个目录对象。 */
function dirStillSame(record) {
  if (record === undefined || record.id === undefined) return false
  try {
    return realpathSync(record.dir) === record.dir && dirIdentity(record.dir) === record.id
  } catch {
    return false
  }
}

/**
 * 祖先链安全检查（2026-11-28 第二轮复审：P0-2 收口）。
 *
 * 纯 JS 拿不到 openat2(RESOLVE_BENEATH)，所以「校验过的路径」和「真正操作的路径」
 * 之间永远有一条缝。这一轮把缝换成一条**可验证的规则**，而不是再赌概率：
 *
 * - 从工作区根到目标父目录，每一级都 lstat：任何一级是软链或不是目录 → 'changed'；
 * - 任何一级对 other 可写、且不是 sticky → 'unsafe-parent'，直接拒绝这次破坏性操作。
 *   威胁模型就是「同机别人能在校验后换掉祖先目录」：祖先只有属主可写时，别人既改不了
 *   目录项也换不掉它；sticky 目录（/tmp，1777）放行 —— 别人删不掉/改不了我们的项。
 *   应用私有目录（0700）和 /tmp 都不会误伤。
 */
const PERMISSIONLESS_FS = new Set([
  0x4d44, // MSDOS_SUPER_MAGIC（vfat / msdos，SD 卡最常见）
  0x2011bab0, // exFAT
  0x5346544e, // NTFS（内核驱动）
  0x65735546, // FUSE / fuseblk（exfat-fuse、ntfs-3g 这类）
  0xff534d42, // CIFS / SMB
  0x9660, // ISO9660
  0x15013346, // UDF
  0x01021997, // 9p
])

/**
 * 这个文件系统是否「没有 POSIX 权限语义」。
 * vfat / exFAT / NTFS / FUSE 这类挂载点会把**所有**目录报成 0777，用权限位判断的话
 * 整个工作区会变成只读（2026-11-28 第三轮 F1：SD 卡用户彻底用不了）。
 * 这里按 statfs 的 magic 认，认出来就放行——它们本来就是单用户、无权限位的存储。
 */
export function noPermissionFs(type) {
  return typeof type === 'number' && PERMISSIONLESS_FS.has(type)
}

/** 放行记录只打一次，别刷屏。 */
const openAncestorNotes = new Set()

function noteOpenAncestors(reason) {
  if (openAncestorNotes.has(reason)) return
  openAncestorNotes.add(reason)
  // 没有 logger 通道，用 console.info 留一条可查的记录（面板/引擎日志里能看到）。
  console.info(`[dsh-go-files] 放行对 other 可写的祖先目录（${reason}）：该存储不报权限语义，按权限位判断会让工作区整体只读。`)
}

/**
 * 对 other 可写的这一级要不要放行。
 * - 显式开关 DSH_FILES_ALLOW_OPEN_ANCESTORS=1：给 owner 自己的逃生口；
 * - 或这一级所在的文件系统没有权限语义（见 noPermissionFs）。
 * 其余情况一律不放行。options.fsType 只给测试/诊断用，覆盖 statfs 探测结果。
 */
function openAncestorsAllowed(path, options = {}) {
  if (process.env.DSH_FILES_ALLOW_OPEN_ANCESTORS === '1') {
    noteOpenAncestors('DSH_FILES_ALLOW_OPEN_ANCESTORS=1')
    return true
  }
  let type = typeof options.fsType === 'number' ? options.fsType : undefined
  if (type === undefined) {
    try {
      type = statfsSync(path).type
    } catch {
      return false
    }
  }
  if (!noPermissionFs(type)) return false
  noteOpenAncestors(`fs 0x${type.toString(16)}`)
  return true
}

/** 单独一级祖先的判定：'changed' / 'unsafe-parent' / undefined（放行）。 */
function ancestorProblem(path, options = {}) {
  let st
  try {
    st = lstatSync(path)
  } catch {
    return 'changed'
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'changed'
  // 2026-11-30 复审 P3：只查 other 可写（0o002）会放行「组可写的 0775 父目录」——
  // 同组其他人能换掉目录项，与 exec.js / README 的口径不一致。但一刀切成 0o022 又会
  // 把 umask 002 的工作区（组共享目录）整个判死，删除/移动/上传全灭。
  // 折中：组可写只在本进程不属于那个组时才算危险；other 可写永远危险。
  // sticky 目录（/tmp 1777）仍放行：已有条目只有属主/root 能改名或删除。
  const groups = (() => {
    const list = []
    try {
      if (typeof process.getgid === 'function') list.push(process.getgid())
    } catch { /* 平台不支持 */ }
    try {
      if (typeof process.getgroups === 'function') list.push(...process.getgroups())
    } catch { /* 同上 */ }
    return list
  })()
  const ownGroup = groups.length > 0 && groups.includes(st.gid)
  const othersCanWrite = (st.mode & 0o002) !== 0
  const otherGroupCanWrite = (st.mode & 0o020) !== 0 && !ownGroup
  const sticky = (st.mode & 0o1000) !== 0
  if (!othersCanWrite && !otherGroupCanWrite) return undefined
  if (sticky) return undefined
  return openAncestorsAllowed(path, options) ? undefined : 'unsafe-parent'
}

function unsafeChain(root, dir, options = {}) {
  const rel = relativeOf(root, dir)
  const chain = [root]
  if (rel !== '') {
    let current = root
    for (const part of rel.split('/')) {
      current = join(current, part)
      chain.push(current)
    }
  }
  for (const path of chain) {
    const problem = ancestorProblem(path, options)
    if (problem !== undefined) return problem
  }
  return undefined
}

/**
 * 末端身份：不跟随符号链接，只有普通文件才算。
 * 返回两套口径：
 *   - ino：dev:ino，跨 link / unlink 稳定（link 不改 inode 号，只改 ctime），移动流程用它；
 *   - file：fileIdOf，删除确认用它（见上面 fileIdOf 的注释：ino 会被复用）。
 * bigint 是为了拿到 ctimeNs / birthtimeNs。
 */
function leafIdentities(path) {
  try {
    const st = lstatSync(path, { bigint: true })
    return st.isFile() ? { ino: idOf(st), file: fileIdOf(st) } : undefined
  } catch {
    return undefined
  }
}
function leafIdentity(path) {
  return leafIdentities(path)?.ino // ino-ok: 给移动流程的 link 分支用（见 fileIdOf 那条 nlink 判据）
}
function leafFileIdentity(path) {
  return leafIdentities(path)?.file
}

/** 打开文件并用 fstat 取身份（O_NOFOLLOW：末端是链接直接失败）。口径同 leafIdentities。 */
function openIdentities(path) {
  let fd
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    const st = fstatSync(fd, { bigint: true })
    return st.isFile() ? { ino: idOf(st), file: fileIdOf(st) } : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* 忽略关闭失败 */
      }
    }
  }
}
function openIdentity(path) {
  return openIdentities(path)?.ino // ino-ok: 同上，只用于「源还在、inode 还被引用」的复核
}

/**
 * 改动类操作（删除 / 移动）只认工作区内的普通路径：
 * 父目录做 realpath，必须落在（同样 realpath 过的）工作区根内；末段由调用方用 lstat（不跟随）检查。
 * 返回父目录真实路径 + 末段名 + 父目录身份；工作区根本身不允许被改动。
 */
function mutatePath(root, rel, options = {}) {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0') || /^[/\\]/.test(rel)) return { error: 'denied' }
  const abs = resolve(root, rel)
  if (abs === root || !isInside(root, abs)) return { error: 'denied' }
  let parent
  try {
    parent = realpathSync(dirname(abs))
  } catch {
    return { error: 'denied' }
  }
  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch {
    return { error: 'denied' }
  }
  if (!isInside(realRoot, parent)) return { error: 'denied' }
  if (dirname(abs) !== parent) return { error: 'link' }
  const unsafe = unsafeChain(realRoot, parent, options)
  if (unsafe !== undefined) return { error: unsafe }
  const id = dirIdentity(parent)
  if (id === undefined) return { error: 'denied' }
  return { abs: join(parent, basename(abs)), dir: parent, id }
}

/** 移动目标目录：允许根目录（空串），必须是真实存在、位于工作区内的目录。 */
function targetDir(root, rel, options = {}) {
  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch {
    return { error: 'no-target' }
  }
  const abs = rel === '' ? realRoot : resolveInside(root, rel)
  if (abs === undefined || !isInside(realRoot, abs)) return { error: 'no-target' }
  if (abs !== resolve(root, rel)) return { error: 'link' }
  try {
    if (!statSync(abs).isDirectory()) return { error: 'no-target' }
  } catch {
    return { error: 'no-target' }
  }
  const unsafe = unsafeChain(realRoot, abs, options)
  if (unsafe !== undefined) return { error: unsafe }
  const id = dirIdentity(abs)
  return id === undefined ? { error: 'no-target' } : { dir: abs, id }
}

// 选择目标时就记录目录身份，根目录也参与。确认移入时重新取值并比较。
export function moveTargetIdentity(root, rel) {
  return targetDir(root, rel).id
}

/** 供删除确认绑定身份用：文件当前的 fileIdOf（dev:ino + ctime/birthtime/size，不跟随符号链接）。 */
export function fileIdentity(root, rel, options = {}) {
  const target = mutatePath(root, rel, options)
  return target.error !== undefined ? undefined : leafFileIdentity(target.abs)
}

/** 供空目录删除确认绑定身份用：目录当前的 dirIdOf（dev:ino + birthtime，不跟随符号链接）。 */
export function folderIdentity(root, rel, options = {}) {
  const target = mutatePath(root, rel, options)
  if (target.error !== undefined) return undefined
  try {
    const st = lstatSync(target.abs, { bigint: true })
    return st.isDirectory() && !st.isSymbolicLink() ? dirIdOf(st) : undefined
  } catch {
    return undefined
  }
}

/** 删除文件（不跟随符号链接，符号链接直接拒绝）。返回 { name } 或 { error }。 */
export function deleteFile(root, rel, options = {}) {
  const target = mutatePath(root, rel, options)
  if (target.error !== undefined) return { error: target.error }
  const id = leafFileIdentity(target.abs)
  if (id === undefined) {
    let st
    try {
      st = lstatSync(target.abs)
    } catch {
      return { error: 'missing' }
    }
    // 末端被换成链接/目录：不跟随、不删除，报明确原因。
    return { error: st.isSymbolicLink() ? 'link' : 'not-file' }
  }
  // 删除确认可以带上看那一刻的文件身份：同名新文件不会被旧确认删掉 —— 连 inode 被复用
  // （ext4 上 unlink 后立刻 create 会拿回同一个 ino 号）也挡得住，因为 ctime/birthtime 变了。
  if (typeof options.expect === 'string' && options.expect !== id) return { error: 'changed' }
  if (typeof options.afterCheck === 'function') options.afterCheck() // 测试屏障：竞态演练用
  if (!dirStillSame(target) || leafFileIdentity(target.abs) !== id) return { error: 'changed' }
  try {
    unlinkSync(target.abs)
    return { name: basename(target.abs) }
  } catch {
    return { error: 'denied' }
  }
}

/** 删除空文件夹；非空或根目录拒绝。返回 { name } 或 { error }。 */
export function deleteEmptyFolder(root, rel, options = {}) {
  const target = mutatePath(root, rel, options)
  if (target.error !== undefined) return { error: target.error }
  let st
  try {
    // bigint 口径：身份里要用 birthtimeNs。
    st = lstatSync(target.abs, { bigint: true })
  } catch {
    return { error: 'missing' }
  }
  if (st.isSymbolicLink()) return { error: 'link' }
  if (!st.isDirectory()) return { error: 'not-dir' }
  const id = dirIdOf(st)
  if (typeof options.expect === 'string' && options.expect !== id) return { error: 'changed' }
  if (typeof options.afterCheck === 'function') options.afterCheck() // 测试屏障：竞态演练用
  if (!dirStillSame(target)) return { error: 'changed' }
  try {
    // 复核还是刚才看过的那个目录（连 birthtime 一起比，ino 被复用也认得出），再确认它是空的，才删。
    if (dirIdOf(lstatSync(target.abs, { bigint: true })) !== id) return { error: 'changed' }
    if (readdirSync(target.abs).length > 0) return { error: 'not-empty' }
    rmdirSync(target.abs)
    return { name: basename(target.abs) }
  } catch {
    return { error: 'denied' }
  }
}

/**
 * 回滚目标：只有确认目标仍是我们刚 link 的那个 inode 才删，别误删别人换上去的文件。
 * 返回 'ok'（删掉了/本来就不是我们的，没留我们的孤儿）或 'failed'（删不动）。
 * 2026-11-28 第二轮复审 N3：以前回滚失败静默返回 source-changed，用户会在目标目录里
 * 发现一份自己没放过去的副本却不知道。现在失败要能区分出来。
 */
function rollbackDest(dest, id, fileId) {
  try {
    // link 分支只认 dev:ino：link 成功会改 inode 的 ctime，带 ctime 的文件身份在 link 之后
    // 必然对不上，那样回滚会被静默跳过（返回 kept），留下我们自己造的孤儿。
    // 复制分支（fileId 给了）反过来要用文件身份：那个目标是我们自己写出来的，没经过 link，
    // ctime 不会被谁改掉，而 ino 会被复用 —— 只认 ino 就可能删掉别人刚建的同名新文件。
    const same = fileId === undefined
      ? idOf(lstatSync(dest)) === id
      : fileIdOf(lstatSync(dest, { bigint: true })) === fileId
    if (same) {
      unlinkSync(dest)
      return 'ok'
    }
    // 目标已经不是我们的（被改名/被换掉）：不删，但也没有我们的孤儿留在这个名字上。
    return 'kept'
  } catch (e) {
    return e?.code === 'ENOENT' ? 'ok' : 'failed'
  }
}

/**
 * 把文件移动到工作区里的目标目录（同盘 link + unlink；不覆盖同名文件）。
 * 返回 { name, dir } 或 { error }。
 *
 * 2026-11-27 全检 P1：原来 spawnSync('python3', ...) 走 PATH 能被劫持，改成 Node 原生。
 * 2026-11-28 修复 P0-1：link / unlink 是两次独立调用，中间源路径可能被别的进程换成
 * 新文件；那时 unlink 删掉的就是别人的新数据。现在 link 之前先用 open+fstat 记下源
 * 的 dev:ino，删源之前再比对一次——对不上就不删，回滚目标（同样先比 inode 再删）并
 * 返回 error:'source-changed'。Node 的 fs.renameSync 没有 RENAME_NOREPLACE，
 * pure JS 里做不到单系统调用原子移动，所以这里守住的是「不丢数据」而不是「原子」。
 * 崩溃语义（已知取舍）：link 与 unlink 之间被杀会留下「源 + 目标」两份同样的文件，
 * 不会覆盖已有目标、也不会丢数据；目标已存在时重试会报 exists，需要人工删掉其中一份。
 */
export function moveFile(root, rel, targetRel, options = {}) {
  const src = mutatePath(root, rel, options)
  if (src.error !== undefined) return { error: src.error }
  const dir = targetDir(root, typeof targetRel === 'string' ? targetRel : '', options)
  if (dir.error !== undefined) return { error: dir.error }
  if (options.expectDir !== undefined && dir.id !== options.expectDir) return { error: 'changed' }
  let st
  try {
    st = lstatSync(src.abs)
  } catch {
    return { error: 'missing' }
  }
  if (st.isSymbolicLink()) return { error: 'link' }
  if (!st.isFile()) return { error: 'not-file' }
  if (src.dir === dir.dir) return { error: 'same-dir' }
  const dest = join(dir.dir, basename(src.abs))
  if (typeof options.afterResolve === 'function') options.afterResolve() // 测试屏障：目录被换走
  // lstat 与 link 之间源也可能被换掉：先打开拿 inode，link 之后再比一次。
  const srcIds = openIdentities(src.abs)
  if (srcIds === undefined) return { error: 'missing' }
  // ino-ok: link 分支的 src 在删源之前一直被源文件名引用，ino 不会被复用。
  const srcId = srcIds.ino
  // 面板传来的 fileId 是文件身份（含 ctime）；这一步在 link 之前，ctime 还没被 link 改掉。
  if (typeof options.expect === 'string' && options.expect !== srcIds.file) return { error: 'changed' }
  // 这里才是「link 会不会落到工作区外」的关键：源父目录和目标目录都得还是我们校验过的那个。
  if (!dirStillSame(src) || !dirStillSame(dir)) return { error: 'changed' }
  let destId = srcId
  let destFileId
  let copied = false
  let copiedSourceId
  try {
    const link = options.link ?? linkSync
    link(src.abs, dest)
    if (typeof options.afterLink === 'function') options.afterLink()
  } catch (e) {
    if (e?.code === 'EEXIST') return { error: 'exists' }
    if (e?.code === 'ENOENT') return { error: 'missing' }
    if (!LINK_UNSUPPORTED.has(e?.code)) return { error: 'unsupported' }
    // On filesystems without hard links, copy through the descriptors we own;
    // re-opening the destination pathname would not identify the file we created.
    let input, output, createdId
    try {
      if (!dirStillSame(src) || !dirStillSame(dir)) return { error: 'changed' }
      input = openSync(src.abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
      const before = fstatSync(input, { bigint: true })
      if (!before.isFile() || fileIdOf(before) !== srcIds.file) return { error: 'source-changed' }
      output = openSync(dest, 'wx', Number(before.mode) & 0o777)
      // 只在这里取 inode：写完之前 ctime 还会变，文件身份要等复制结束再取。
      createdId = destId = idOf(fstatSync(output))
      const chunk = Buffer.allocUnsafe(64 * 1024)
      let remaining = Number(before.size)
      while (remaining > 0) {
        const n = readSync(input, chunk, 0, Math.min(chunk.length, remaining), null)
        if (n === 0) throw new Error('Source ended during copy')
        for (let pos = 0; pos < n;) {
          const written = writeSync(output, chunk, pos, n - pos, null)
          if (written === 0) throw new Error('Copy made no progress')
          pos += written
        }
        remaining -= n
      }
      const after = fstatSync(input, { bigint: true })
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
        return { error: rollbackDest(dest, destId, destFileId) === 'failed' ? 'source-changed-orphan' : 'source-changed' }
      }
      // 复制分支的目标只是复制那一刻的快照：改 inode 身份做最终复核，才能发现
      // 复制结束后、unlink 前源文件被就地改写（inode 不变，内容已变）。
      copiedSourceId = fileIdOf(after)
      // 2026-12-02 复审 P2：文件 fsync 在 vfat/exFAT/部分 FUSE 上会 EINVAL/ENOTSUP，
      // 旧实现吞掉照常成功；重构后硬失败会把刚复制好的目标回滚成 unsupported。
      // 只有「这个 fs 不支持 fsync」类错误可忽略，EIO 等真错误仍然要回滚。
      try {
        fsyncSync(output)
      } catch (e) {
        if (!FSYNC_UNSUPPORTED.has(e?.code)) throw e
      }
      // 写完再取文件身份：内容写进去会改 mtime/ctime，早取的会立刻对不上。
      destFileId = fileIdOf(fstatSync(output, { bigint: true }))
      syncDir(dir.dir)
      copied = true
    } catch (err) {
      if (createdId !== undefined && rollbackDest(dest, createdId, destFileId) === 'failed') return { error: 'left-both' }
      return { error: err?.code === 'EEXIST' ? 'exists' : 'unsupported' }
    } finally {
      for (const fd of [output, input]) {
        if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
      }
    }
  }
  if (copied && typeof options.afterCopy === 'function') options.afterCopy() // 测试屏障：复制完成、删源前
  // Recheck both directory entries; separate Node fs calls do not make an atomic move.
  // link 分支源和目标同一 inode，只比 ino 即可；copy 分支目标只是快照，要比完整文件身份。
  const sourceSame = copied
    ? openIdentities(src.abs)?.file === copiedSourceId
    : openIdentity(src.abs) === srcId
  if (!dirStillSame(src) || !sourceSame) {
    return { error: rollbackDest(dest, destId, destFileId) === 'failed' ? 'source-changed-orphan' : 'source-changed' }
  }
  // 目标还是我们放过去的那个吗：link 分支比 inode，复制分支比文件身份（见 rollbackDest 注释）。
  const destSame = destFileId === undefined
    ? leafIdentity(dest) === destId
    : leafFileIdentity(dest) === destFileId
  if (!dirStillSame(dir) || !destSame) return { error: 'changed' }
  try {
    unlinkSync(src.abs)
  } catch {
    // 源没删掉 + 目标也没回滚掉 = 这份文件同时挂在两个名字上，必须让调用方知道。
    return { error: rollbackDest(dest, destId, destFileId) === 'failed' ? 'left-both' : 'unsupported' }
  }
  if (copied) syncDir(src.dir)
  return { name: basename(dest), dir: relativeOf(root, dir.dir) }
}

/**
 * 不可见字符（C0/C1、双向控制符、零宽字符、BOM）统一在这里删。
 *
 * 2026-12-01 复审 P3：原来 workspace.safeLabel 与 view.displaySafe 各写一份，字符集
 * 还不一样 —— safeLabel 漏了 C1（\u0080-\u009f：U+0085 是 NEL，能把原生列表行撑成
 * 两行）、\u2060-\u2065 和 BOM。并成一份，两处都调它。
 */
export function stripInvisible(raw) {
  // 2026-12-05 审计 P2-2：字符类里原来没有 U+2028/U+2029（行/段分隔符）——
  // 它们在原生文本渲染器里会断行，一个文件名就能在列表里伪造出第二行。
  // eslint-disable-next-line no-control-regex
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2069\ufeff]/g, '')
}

/** 原生列表里显示的短名字：去控制字符/换行，最多 80 字。 */
export function safeLabel(raw) {
  // 展示层把行/段分隔符换成空格（直接删掉会把前后两个词粘成一个）。
  const text = stripInvisible(String(raw ?? '').replace(/[\u2028\u2029]/g, ' ')).replace(/[\r\n\t]/g, ' ').trim()
  const chars = [...text]
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : text
}

/**
 * 工作区里不显示的内部目录。
 *
 * 2026-12-12 审计 P2-15：判据从「名字命中」收紧成「名字命中且不是普通文件」——
 * git worktree / 子模块里的 `.git` 是一个普通文本文件，用户在工作区里看不到它，
 * 删不掉也改不了，只能猜。真正的 `.git` 目录仍然隐藏。
 */
const SKIP = new Set(['.git'])
const isSkippedName = (name, isFile) => SKIP.has(name) && !isFile
/** 硬链接在这个文件系统上不可用（SD 卡 vfat/exFAT、部分 FUSE/SMB 挂载）。
 *  2026-11-30 复审 P2：以前一口咬定「不支持」就报错，而 PERMISSIONLESS_FS 恰恰是
 *  给 SD 卡放行的 —— 放行之后上传和移动整条死掉，用户只看到「上传失败」。 */
const LINK_UNSUPPORTED = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'])
// fsync 对普通文件也可能不被支持；这些错误等价于「跳过落盘屏障」，不是数据错误。
const FSYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EBADF'])

// 临时名仅在本进程确实持有上传描述符时隐藏。没有归属信息的旧文件一律保留并展示。
const activeUploads = new Set()
const UPLOAD_TEMP = /^\.dsh-go-files-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/
const hiddenEntry = (parent, entry) => isSkippedName(entry.name, entry.isFile()) ||
  (activeUploads.size > 0 && activeUploads.has(join(parent, entry.name)))

/** 解析工作区根目录，取真实路径（符号链接也展开）。 */
export function rootOf(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

// 2026-11-28 修复 P2-7：工作区显式配成 `/` 时 `root + sep` 变成 `//`，前缀判断会把
// 所有子路径判成越界（`resolveInside('/', 'tmp')` → undefined）。补分隔符前先看有没有。
const isInside = (root, path) => {
  if (path === root) return true
  const base = root.endsWith(sep) ? root : root + sep
  return path.startsWith(base)
}

/** 相对路径 -> 绝对路径；越界、指向外面、不存在都返回 undefined。 */
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || rel.includes('\0') || /^[/\\]/.test(rel)) return undefined
  const abs = resolve(root, rel || '.')
  if (!isInside(root, abs)) return undefined
  try {
    const real = realpathSync(abs)
    return isInside(root, real) ? real : undefined
  } catch {
    // A missing leaf can still have an existing ancestor symlink to outside.
    // Check the nearest resolvable ancestor before returning a missing path.
    let parent = dirname(abs)
    while (isInside(root, parent)) {
      try {
        return isInside(root, realpathSync(parent)) ? abs : undefined
      } catch {
        if (parent === root) break
        parent = dirname(parent)
      }
    }
    return undefined
  }
}

/** 绝对路径 -> 工作区内的相对路径（用 / 分隔，根目录是空串）。 */
export function relativeOf(root, abs) {
  if (abs === root) return ''
  const base = root.endsWith(sep) ? root : root + sep
  const rel = abs.startsWith(base) ? abs.slice(base.length) : abs
  return rel.split(sep).join('/')
}

/** 文件名排序：中文 + 数字感知（`f2` 排在 `f10` 前面）。Collator 建一次复用。 */
const NAME_COLLATOR = new Intl.Collator('zh-CN', { numeric: true })
export const compareNames = (a, b) => NAME_COLLATOR.compare(a, b)

/** 列的目录内容：{ entries, total, more, totalDir, totalFile } 或 { error }。 */
export function listDir(root, rel, options = {}) {
  const abs = resolveInside(root, rel)
  if (abs === undefined) return { error: 'denied' }
  let st
  try {
    st = statSync(abs)
  } catch {
    return { error: 'missing' }
  }
  if (!st.isDirectory()) return { error: 'not-directory' }

  let dirents
  try {
    // 2026-11-28 修复 P2-8：readdir 直接带类型，省掉每个条目的 lstat；stat 与
    // 子目录 readdir 只对真正要显示的前 LIST_LIMIT 项做。以前是大目录全量
    // lstat+stat、每个子目录再 readdir 一遍，同步阻塞引擎。
    dirents = readdirSync(abs, { withFileTypes: true })
  } catch {
    return { error: 'denied' }
  }

  const rows = []
  for (const entry of dirents) {
    const name = entry.name
    if (hiddenEntry(abs, entry)) continue
    const childAbs = join(abs, name)
    const link = entry.isSymbolicLink()
    let dir = entry.isDirectory()
    let usable = true
    if (link) {
      // 软链先过 realpath 边界，再 stat / 统计子项；否则只是列出工作区根目录，
      // 也会跟随指向外部的目录链接并泄露其中的条目数。
      usable = resolveInside(root, relativeOf(root, childAbs)) !== undefined
      if (usable) {
        try {
          dir = statSync(childAbs).isDirectory()
        } catch {
          dir = false
        }
      } else {
        dir = false
      }
    }
    if (options.directoriesOnly && (!dir || link)) continue
    rows.push({ name, childAbs, dir, link, usable })
  }

  rows.sort((a, b) => (a.dir === b.dir ? compareNames(a.name, b.name) : a.dir ? -1 : 1))

  const pages = Math.max(1, Math.ceil(rows.length / LIST_LIMIT))
  const page = Number.isSafeInteger(options.page) ? Math.max(0, Math.min(pages - 1, options.page)) : 0
  const start = page * LIST_LIMIT
  const entries = rows.slice(start, start + LIST_LIMIT).map((row) => {
    let size = 0
    let mtime = 0
    let count
    if (row.dir) {
      try {
        // 子目录计数与上面的可见口径保持同一套：隐藏的 .git 目录、上传半成品都不算。
        count = readdirSync(row.childAbs, { withFileTypes: true })
          .filter((item) => !hiddenEntry(row.childAbs, item)).length
      } catch {
        count = undefined
      }
    } else if (!row.link || row.usable) {
      try {
        const info = statSync(row.childAbs)
        size = info.size ?? 0
        mtime = info.mtimeMs ?? 0
      } catch {
        size = 0
      }
    }
    return {
      name: row.name,
      // 2026-11-27 全检 P2：显示名必须清洗——磁盘文件名可以带换行/控制字符，
      // 原样塞进原生列表会打乱整个面板布局。rel 仍是原名（操作用），title 用 label。
      label: safeLabel(row.name),
      // 操作路径要保留进入时的链接段，不能把只读入口悄悄换成目标原件。
      rel: relativeOf(root, resolve(root, rel, row.name)),
      dir: row.dir,
      link: row.link,
      size,
      mtime,
      count,
    }
  })

  return {
    entries,
    page, pages,
    emptyOnDisk: dirents.length === 0,
    total: rows.length,
    more: Math.max(0, rows.length - start - entries.length),
    totalDir: rows.reduce((n, row) => n + (row.dir ? 1 : 0), 0),
    totalFile: rows.reduce((n, row) => n + (row.dir ? 0 : 1), 0),
  }
}

// .ts 的常见传输流帧长为 188、192（前置 4 字节时间戳）或 204。
// 连续三帧都有同步字节并且含非文本字节才走视频。只读文件头，不把源码交给转码器。
export function fileKind(root, rel) {
  if (extname(rel).toLowerCase() !== '.ts') return mediaKind(rel)
  const abs = resolveInside(root, rel)
  if (!abs) return undefined
  let fd
  try {
    if (!lstatSync(abs).isFile()) return undefined
    fd = openSync(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return undefined
    const head = Buffer.alloc(3 * 204)
    const n = readSync(fd, head, 0, head.length, 0)
    if (!head.subarray(0, n).some((b) => b < 9 || b === 255)) return undefined
    for (const stride of [188, 192, 204]) {
      const offset = stride === 192 ? 4 : 0
      if (n > offset + 2 * stride && [0, 1, 2].every((i) => head[offset + i * stride] === 0x47)) {
        return mediaKind(rel, true)
      }
    }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
  }
  return undefined
}

export const readVersion = (path, st) => `${path}\0${fileIdOf(st)}:${st.mtimeNs}`

// 只读入口也需要绑定当前版本，允许预览工作区内部的链接，不授予写入能力。
export function readIdentity(root, rel) {
  const path = resolveInside(root, rel)
  if (path === undefined) return undefined
  try {
    const st = lstatSync(path, { bigint: true })
    return st.isFile() ? readVersion(path, st) : undefined
  } catch {
    return undefined
  }
}

/** 文件预览：{ text, bytes, truncated, language } 或 { error, bytes? }。 */
export function previewFile(root, rel, { maxChars = PREVIEW_CHARS, metadataOnly = false } = {}) {
  const abs = resolveInside(root, rel)
  if (abs === undefined) return { error: 'denied' }
  let st
  try {
    st = statSync(abs)
  } catch {
    return { error: 'missing' }
  }
  if (st.isDirectory()) return { error: 'directory' }
  // FIFO / 设备 / socket 打开或读取会卡死引擎：只预览普通文件。
  if (!st.isFile()) return { error: 'not-file' }
  const bytes = st.size
  const mtime = st.mtimeMs
  if (metadataOnly) return { bytes, mtime }
  if (bytes > PREVIEW_SKIP_BYTES) return { error: 'too-large', bytes, mtime }

  let fd
  try {
    // O_NONBLOCK：即使 stat 与 open 之间被换成 FIFO 也不会卡在 open；O_NOFOLLOW 挡住末端软链。
    // fstat 再确认一次类型与 inode 身份（2026-11-28 P0-2：末端被换掉就别读，报「变了」）。
    fd = openSync(abs, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW)
    const opened = fstatSync(fd)
    if (!opened.isFile()) return { error: 'not-file' }
    if (fileIdOf(opened) !== fileIdOf(st)) return { error: 'changed' }
    const want = Math.min(bytes, PREVIEW_BYTES)
    const buf = Buffer.alloc(want)
    let got = 0
    while (got < want) {
      const n = readSync(fd, buf, got, want - got, got)
      if (n <= 0) break
      got += n
    }
    if (got !== want || fileIdOf(fstatSync(fd)) !== fileIdOf(opened)) return { error: 'changed' }
    const data = buf.subarray(0, got)
    if (data.includes(0)) return { error: 'binary', bytes, mtime, language: languageOf(abs) }
    const decoded = data.toString('utf8')
    // 没有 NUL 的二进制（PDF、部分压缩包）靠替换字符/控制字符比例认出来。
    const bad = (decoded.match(/\uFFFD/g) ?? []).length
    const control = (decoded.match(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g) ?? []).length
    if (bad > Math.max(2, decoded.length * 0.02) || control > Math.max(2, decoded.length * 0.05)) {
      return { error: 'binary', bytes, mtime, language: languageOf(abs) }
    }
    const chars = [...decoded]
    const truncated = bytes > data.length || chars.length > maxChars
    return {
      text: chars.slice(0, maxChars).join(''),
      bytes,
      mtime,
      truncated,
      language: languageOf(abs),
    }
  } catch {
    return { error: 'denied' }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* 忽略关闭失败 */
      }
    }
  }
}

/** 本地日期目录名，例如 2026-11-20。 */
export function dateFolder(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

// 为后缀和同名序号预留空间。按码点切，按 UTF-8 字节数核对，避免截断多字节字符。
function uploadName(base, suffix = '') {
  let ext = extname(base)
  if (Buffer.byteLength(ext) > 64) ext = ''
  const stem = ext ? base.slice(0, -ext.length) : base
  const tail = suffix + ext
  const limit = 100 - [...tail].length
  let space = 255 - Buffer.byteLength(tail)
  let prefix = ''
  let count = 0
  for (const ch of stem) {
    space -= Buffer.byteLength(ch)
    if (space < 0 || ++count > limit) break
    prefix += ch
  }
  const result = prefix + tail
  return result && !/^\.+$/.test(result) ? result : 'file'
}

/** 手机提供显示名，不接受设备路径或不可见字符。 */
export function safeName(raw) {
  const base = String(raw ?? '').split(/[\\/]/).at(-1) ?? ''
  const name = uploadName(stripInvisible(base).trim())
  return UPLOAD_TEMP.test(name) ? '_' + name : name
}

/** 同名时能排到的最多序号；排满了返回 undefined，由调用方报「名字排不下」，绝不返回已有路径。 */
export const UNIQUE_LIMIT = 10_000

/**
 * 同名时加序号，绝不覆盖已有文件。
 * 找不到空名字（同名超过 UNIQUE_LIMIT 个）返回 undefined —— 以前到 1000 号就把一个已存在的
 * 路径交出去，靠调用方的 EEXIST 兜底；现在搜索范围更大，兜底语义不变。
 * limit 只给测试和诊断用。
 */
export function uniquePath(dir, name, limit = UNIQUE_LIMIT) {
  for (let i = 1; i <= limit; i += 1) {
    const candidate = join(dir, i === 1 ? name : uploadName(name, ' (' + i + ')'))
    try {
      // 包括断开的符号链接，避免每次重试都撞上同一个目录项。
      if (!lstatSync(candidate, { throwIfNoEntry: false })) return candidate
    } catch {
      return undefined
    }
  }
  return undefined
}

/** 目录 fsync：让刚发布的名字真正落盘。失败不阻止上传（数据本身已经 fsync 过）。 */
function syncDir(dir) {
  let fd
  try {
    fd = openSync(dir, fsConstants.O_RDONLY)
    fsyncSync(fd)
  } catch {
    /* 有些文件系统不支持目录 fsync，忽略 */
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* 忽略关闭失败 */
      }
    }
  }
}

/**
 * 上传落盘：先写同目录的随机临时名（wx + fsync），再用 link 做「不覆盖的原子发布」，
 * 最后删临时名。
 * 2026-11-28 修复 P1-1：以前直接 writeFileSync 到最终名，写一半（磁盘满/被杀/掉电）
 * 会留下名字正确、内容是半截的文件，重试还会另起一个名字。现在最终名只在内容完整
 * 并 fsync 过之后才出现；不支持硬链接时仍可能走独占复制，见下方分支。
 */
function publishFile(dir, name, data) {
  let fd, ownedId
  const temp = join(dir, `.dsh-go-files-${randomUUID()}.part`)
  try {
    // 发布和清理完成前保持描述符打开，避免文件被移走后 inode 已被新对象复用。
    fd = openSync(temp, 'wx')
    activeUploads.add(temp)
    ownedId = idOf(fstatSync(fd, { bigint: true }))
    writeFileSync(fd, data)
    fsyncSync(fd)
    if (leafIdentity(temp) !== ownedId) throw new Error('upload changed')
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const target = uniquePath(dir, name)
      // 同名排满了：不再尝试，交给调用方记为失败（不覆盖、不返回已有路径）。
      if (target === undefined) break
      try {
        linkSync(temp, target)
        syncDir(dir)
        return target
      } catch (e) {
        if (e && e.code === 'EEXIST') continue // 名字被别人抢先占了，换下一个序号
        if (e && LINK_UNSUPPORTED.has(e.code)) {
          // 不覆盖同名 + 内容完整；代价是目标名字先出现再写（掉电可能留半截），
          // 在没有硬链接的文件系统上这是能做到的最好结果。
          try {
            copyFileSync(temp, target, fsConstants.COPYFILE_EXCL)
            syncDir(dir)
            return target
          } catch (copyError) {
            if (copyError && copyError.code === 'EEXIST') continue
            throw copyError
          }
        }
        throw e
      }
    }
    throw new Error('name collision')
  } finally {
    try {
      if (ownedId && leafIdentity(temp) === ownedId) unlinkSync(temp)
    } catch {
      /* 已发布或尚未创建 */
    } finally {
      if (fd !== undefined) activeUploads.delete(temp)
      if (fd !== undefined) { try { closeSync(fd) } catch {} }
    }
  }
}

/**
 * 把选中的文件写进工作区 artifacts/uploads/<日期>/（目录不存在时连父目录一起建）。
 * readFn(handle) 由调用方提供（面板回调里是 ctx.dshGo.readPickedFile）。
 * 返回 { saved: [{ name, bytes }], failed: [{ name, reason? }], folder }。
 */
export function savePicked(files, readFn, options = {}) {
  const root = options.root
  const folder = options.folder ?? `${UPLOAD_DIR}/${dateFolder(options.now)}`
  const dir = join(root, folder)
  const picked = Array.isArray(files) ? files : []
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_UPLOAD_BYTES
  const maxFiles = Number.isFinite(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : MAX_UPLOAD_FILES
  // 2026-11-28 修复 P2-10：选择器的 maxFiles 只是软约束，桥接回调可能送来更多；
  // 个数和合计字节在这里自己也核一遍。合计按 README 的「一次 ≤ 16 MiB」= 单文件上限 × 2
  // （第二轮 N8c：以前是 × maxFiles = 32 MiB，与文档不符）。
  const maxTotal = maxBytes * 2
  const failAll = (code = 'mkdir') => ({ saved: [], failed: picked.map((file) => ({ name: safeName(file?.name) })), folder, error: code })
  // 建目录前后各验一次：目标目录（或已存在的祖先）的真实路径必须在工作区根内，挡住 uploads -> 外部 的符号链接；
  // 祖先链还要跑一遍 unsafeChain —— 祖先对 other 可写就意味着别人能换掉它（第二轮：P0-2 收口）。
  let realRoot, selectedDirectoryId
  try {
    realRoot = realpathSync(root)
    let probe = dir
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe)
    const probeReal = realpathSync(probe)
    if (!isInside(realRoot, probeReal) || probeReal !== resolve(probe)) return failAll()
    // 祖先里有普通文件挡路 → 就是「建不出目录」，跟权限无关，仍报 mkdir。
    let probeStat
    try {
      probeStat = statSync(probeReal)
    } catch {
      return failAll()
    }
    if (!probeStat.isDirectory()) return failAll()
    const unsafeProbe = unsafeChain(realRoot, probeReal, options)
    if (unsafeProbe !== undefined) return failAll(unsafeProbe)
    // 显式 0755：别让 umask=000 的机器上建出一个人人可写的上传目录。
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    const checkedDir = realpathSync(dir)
    if (!isInside(realRoot, checkedDir) || checkedDir !== resolve(dir)) return failAll()
    selectedDirectoryId = dirIdentity(checkedDir)
    if (selectedDirectoryId === undefined) return failAll()
    const unsafeDir = unsafeChain(realRoot, checkedDir, options)
    if (unsafeDir !== undefined) return failAll(unsafeDir)
  } catch {
    return failAll()
  }
  const saved = []
  const failed = []
  let total = 0
  for (const [index, file] of picked.entries()) {
    try {
      if (index >= maxFiles) throw new Error('limit')
      if (!file || typeof file.handle !== 'string') throw new Error('bad handle')
      // 2026-11-30 复审 P3：桥接 file-picker metadata 的字段是 `bytes`，
      // `Number(file.size)` 恒 NaN，声明 1GB 的文件也能先把内容读进内存。
      // 2026-12-12 审计 P2-16：拿不到可信大小就 fail closed —— 以前 NaN 直接跳过大小的判断，
      // 后面照样 readFn() 把整个文件读进内存，等于「没有上限」。宁可这个文件上传失败。
      const declared = file.bytes ?? file.size
      if (!Number.isSafeInteger(declared) || declared < 0) throw new Error('metadata')
      if (declared === 0) throw new Error('empty')
      if (declared > maxBytes || total + declared > maxTotal) throw new Error('limit')
      const data = readFn(file.handle)
      if (!Buffer.isBuffer(data) || data.length !== declared) throw new Error('metadata')
      // The picker callback can take time or change the directory; revalidate
      // after it returns and write via the resolved directory, not the old alias.
      const realDir = realpathSync(dir)
      if (!isInside(realRoot, realDir)) throw new Error('outside workspace')
      // 发布前最后一次：祖先链仍然只有属主可写，门牌号还是我们校验过的那个。
      const unsafe = unsafeChain(realRoot, realDir, options)
      if (unsafe !== undefined) throw new Error(unsafe)
      if (realDir !== resolve(dir) || dirIdentity(realDir) !== selectedDirectoryId) throw new Error('changed')
      const target = publishFile(realDir, safeName(file.name), data)
      saved.push({ name: basename(target), bytes: data.length })
      total += data.length
    } catch (error) {
      const reason = ['limit', 'empty', 'metadata', 'changed'].includes(error?.message) ? error.message : 'write'
      failed.push({ name: safeName(file?.name), reason })
    }
  }
  return { saved, failed, folder }
}

const LANG = new Map(Object.entries({
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json', md: 'markdown', markdown: 'markdown',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini',
  html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
  sql: 'sql', xml: 'xml', svg: 'xml', php: 'php', swift: 'swift', kt: 'kotlin',
  dockerfile: 'dockerfile', makefile: 'makefile', vue: 'vue', svelte: 'svelte',
  txt: 'text', log: 'text', csv: 'csv', diff: 'diff', patch: 'diff',
}))

/** 按扩展名猜代码块语言；猜不出就不写。 */
export function languageOf(path) {
  const ext = extname(path).slice(1).toLowerCase()
  return LANG.get(ext)
}

/** 图标：只从 App 的图标名里挑，猜不到用通用文件图标。 */
export function iconOf(name, kind = mediaKind(name)) {
  const ext = extname(name).slice(1).toLowerCase()
  // 2026-12-01 复审 P3：视频/图片表以前在这里抄了一份，和 media.js 的 IMAGE_EXT/
  // VIDEO_EXT 漂了（.m4v/.3gp 有视频预览却显示普通文件图标）。现在以 mediaKind 为准，
  // 只补 media 不认的 svg/bmp/ico。
  if (kind === 'video') return 'video-file'
  if (kind === 'image') return 'image'
  if (['svg', 'bmp', 'ico'].includes(ext)) return 'image'
  if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'h', 'cc', 'cpp', 'cs', 'rb', 'php', 'sh'].includes(ext)) return 'code'
  if (['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'xz', 'bz2'].includes(ext)) return 'zip'
  if (ext === 'pdf') return 'pdf'
  if (['md', 'markdown', 'txt', 'log'].includes(ext)) return 'document'
  if (['json', 'yml', 'yaml', 'toml', 'ini', 'conf', 'env'].includes(ext)) return 'settings'
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a'].includes(ext)) return 'audio'
  return 'file'
}

/** 人类可读的大小。 */
export function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/** 面板里显示的修改时间：MM-DD HH:mm。 */
export function shortTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
