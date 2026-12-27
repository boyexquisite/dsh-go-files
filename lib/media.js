// 图片 / 视频预览：把工作区里的媒体转成 App 能画的资源。
//
// App 的视图只能引用清单 assets 目录里的图片（asset:preview/xxx.jpg，单文件 ≤1 MiB），
// 所以这里按需把原图复制/压缩进 assets/preview/ 缓存，再交给视图。
// 视频 App 原生不能播放：抽 1 张封面 + 截一段无声小动图（gif）当预览。
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants as fsConstants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { resolveInside, compareNames, fileKind, readIdentity, readVersion } from './workspace.js'
import { resolveExecutable } from './exec.js'

/** App 的 asset 路由上限。 */
export const MAX_ASSET_BYTES = 1024 * 1024
/** App 看图页单边 / 总像素的软上限。
 *  2026-11-28 第二轮 A2：原来 MAX_SIDE=4096 与 MAX_PIXELS=4M 自相矛盾（4096² 是 16.7M），
 *  兜底 box 4096² 转出来的图会被自己的总像素检查删掉。现在只留一个真上限：
 *  单边 4096，总像素就取 4096²，两者不可能再打架。 */
export const MAX_SIDE = 4096
export const MAX_PIXELS = MAX_SIDE * MAX_SIDE
/** 缓存数量上限和自生成起的有效期，生成预览时顺带清理。 */
export const CACHE_KEEP = 64
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 外部命令一次最多等这么久，别拖垮面板（视图/回调 3 秒上限）。 */
const RUN_TIMEOUT_MS = 2500
/** 交给解码器的硬上限：超过这个像素数直接拒绝，不进 ffmpeg（解压炸弹）。
 *  2026-11-30 复审 P2：MAX_SIDE/MAX_PIXELS 只约束**输出**，解码仍是原生尺寸——
 *  66 字节的 PNG 声明 60000×60000 就能让 ffmpeg 申请约 14GB（RGBA 60000²）。
 *  64M 像素（约 256MB RGBA）足够放下任何真实相机照片，又不至于把机器拖死。 */
export const MAX_DECODE_PIXELS = 64 * 1024 * 1024
/** ffmpeg 自己的分配上限，兜住「连尺寸都没解析出来」的兜底路径。
 *  768MiB：64M 像素的 RGBA 帧本身就是 256MB，再加解码缓冲，256MiB 会误杀。 */
const FFMPEG_MAX_ALLOC = String(768 * 1024 * 1024)

// 扩展名表在 kinds.js（workspace.js 也要用，放这里会形成循环依赖）。这里本地引入再转出，
// 老 import 路径（media.js 的 IMAGE_EXT/VIDEO_EXT/mediaKind）继续可用。
import { mediaKind } from './kinds.js'
export { IMAGE_EXT, VIDEO_EXT, mediaKind } from './kinds.js'

const extOf = (path) => extname(path).slice(1).toLowerCase()

// 2026-11-27 全检 P1：原来直接 execFileSync('ffmpeg') 走 PATH，和 python3 同一个洞。
// 默认用 resolveExecutable 只认绝对路径、属主可信、非组/他用户可写的可执行文件；
// FFMPEG_PATH/FFPROBE_PATH 是人工显式配置：要求绝对路径 + 普通文件，拒绝相对路径劫持，
// 但不再检查祖先目录（/tmp 下的测试包装脚本也要能用）。
function resolveOverride(value) {
  const text = String(value ?? '').trim()
  if (!isAbsolute(text)) return undefined
  try {
    return statSync(text).isFile() ? text : undefined
  } catch {
    return undefined
  }
}
const ffmpegBin = () => resolveOverride(process.env.FFMPEG_PATH) ?? resolveExecutable('ffmpeg')
const ffprobeBin = () => resolveOverride(process.env.FFPROBE_PATH) ?? resolveExecutable('ffprobe')

function run(bin, args, timeoutMs = RUN_TIMEOUT_MS) {
  if (!bin) return undefined
  // 2026-11-28 修复 P1-4：预算要传到子进程本身。只在外层循环检查 deadline 时，
  // 一次转换就能吃掉 2.5 秒，串几次就超过面板 3 秒窗口。
  // 2026-12-01 复审 P1：预算用完（<=0）必须立刻放弃。以前 <=0 会退回满额 2.5 秒，
  // 方向正好相反 —— prepareVideo 实测能连着跑 7.5 秒，把整个引擎事件循环卡住。
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) return undefined
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(RUN_TIMEOUT_MS, timeoutMs) : RUN_TIMEOUT_MS
  try {
    return execFileSync(bin, args, {
      timeout,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1024 * 1024,
    })
  } catch {
    return undefined
  }
}

/** 宽高、时长（秒）。取不到就返回 undefined。
 *  2026-11-30 复审 P2：以前不收时间预算，每次 probe 稳吃满 2.5s（实测 budgetMs=300
 *  时整个 prepareImage 仍跑 2507ms）；面板回调只有 3s，probe+转码几次就 504。 */
export function probe(path, timeoutMs = RUN_TIMEOUT_MS) {
  const out = run(ffprobeBin(), [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,duration:format=duration',
    '-of', 'json',
    path,
  ], timeoutMs)
  if (out === undefined) return undefined
  try {
    const parsed = JSON.parse(String(out))
    const stream = parsed.streams?.[0] ?? {}
    const duration = Number(stream.duration ?? parsed.format?.duration)
    const width = Number(stream.width)
    const height = Number(stream.height)
    return {
      width: Number.isFinite(width) && width > 0 ? width : 0,
      height: Number.isFinite(height) && height > 0 ? height : 0,
      duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    }
  } catch {
    return undefined
  }
}

/** WebP 尺寸：RIFF 容器里按 chunk 类型取（VP8 有损 / VP8L 无损 / VP8X 扩展）。
 *  chunk 数据从偏移 20 开始；读不到返回 undefined。 */
function webpDims(buf, n) {
  if (n < 30) return undefined
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return undefined
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    // 1 字节 flags + 3 字节保留，然后各 3 字节（LE，存的是 宽-1 / 高-1）
    return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8L') {
    // 0x2f 签名，之后 14 位宽 + 14 位高（各减 1）
    if (buf[20] !== 0x2f) return undefined
    const bits = buf.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') {
    // 3 字节帧标签 + 起始码 9d 01 2a，然后 14 位宽、14 位高
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return undefined
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
  }
  return undefined
}

/** 不启动 ffprobe，从文件头读 PNG/GIF/JPEG/WebP 尺寸；读不到返回 undefined。
 *  ffprobe 对超大 PNG（边长 > 16383）会返回 0×0，不能把 0 当合规尺寸。
 *  2026-11-28 修复 P1-3：补 WebP 解析——以前 5000×4000 的 WebP 读不到尺寸，
 *  被「未知尺寸也直接复制」放过去，整张超限图扔给 App 解码。 */
export function imageHeaderDims(path, expected) {
  let fd
  try {
    // 2026-12-18 审计 P3-4：与 previewFile 同口径——不跟随末端软链、FIFO 不阻塞；
    // 打开后 fstat 确认还是普通文件，并且是被 stat 过的同一个 inode。
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW)
    const opened = fstatSync(fd, { bigint: typeof expected?.size === 'bigint' })
    if (!opened.isFile()) return undefined
    if (expected && (opened.dev !== expected.dev || opened.ino !== expected.ino || ('ctimeNs' in opened ? opened.ctimeNs : opened.ctimeMs) !== (expected.ctimeNs ?? expected.ctimeMs) || opened.size !== expected.size)) return undefined
    const buf = Buffer.alloc(65536)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n < 10) return undefined
    // PNG: 89 50 4E 47 ... IHDR width/height big-endian
    if (n >= 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    // GIF: GIF87a/89a, width/height little-endian
    if (buf.toString('ascii', 0, 3) === 'GIF') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    // WebP: RIFF....WEBP 之后按 chunk 类型取
    const webp = webpDims(buf, n)
    if (webp !== undefined) return webp
    // JPEG: 遍历 SOF0/1/2... 段
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2
      while (i + 9 < n) {
        if (buf[i] !== 0xff) { i += 1; continue }
        const m = buf[i + 1]
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue }
        const len = buf.readUInt16BE(i + 2)
        if (len < 2) return undefined
        if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
        }
        i += 2 + len
      }
    }
    return undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { } }
  }
}

/** 尺寸是否在 App 的软上限内。 */
export const dimsOkay = (info) => info !== undefined && info.width > 0 && info.height > 0 &&
  info.width <= MAX_SIDE && info.height <= MAX_SIDE && info.width * info.height <= MAX_PIXELS

/** 偶数（向下取，至少 2）：ffmpeg 编码偶数字段要求。 */
const evenDown = (n) => {
  const value = Math.floor(n / 2) * 2
  return value < 2 ? 2 : value
}

/**
 * 等比缩进 box 的 ffmpeg 滤镜：宽、高、总像素三条都守住。
 * 2026-11-28 修复 P1-3：以前只按宽度驱动 `scale=W:-2`，2×10000 的极窄图宽度被
 * 抬到最小 2，高度照样 10000 —— 等于没缩。现在宽高各自夹到 box 内（box 由原图
 * 阔比算出，正常图等价于等比缩放），crop 把可能的奇数边裁掉 1 像素。
 */
export function fitFilter(box) {
  const width = Math.max(2, Math.round(box.width))
  const height = Math.max(2, Math.round(box.height))
  const crop = 'crop=trunc(iw/2)*2:trunc(ih/2)*2'
  if (Math.min(width, height) >= 4) {
    // 正常比例：等比适配进 box，别逐轴夹取（5000×500 会被压成 8.19:1 的扁图）。
    return `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease:flags=lanczos,${crop}`
  }
  // 极端比例（2×10000 这类）：等比适配会算出 0 宽，退回逐轴夹取 —— 两边都由同一个
  // 原图比例算出来，这时也不会变形。
  return `scale=w='min(iw,${width})':h='min(ih,${height})':flags=lanczos,${crop}`
}

/** 转换失败的负缓存：同一源文件版本失败过就不再反复起子进程。 */
const FAILED_MAX = 256
const FAILED_TTL_MS = 10 * 60 * 1000
const CACHEABLE_FAILURES = new Set(['convert-failed', 'too-many-pixels'])
const failed = new Map() // key -> { code, at }

function cachedFailure(key) {
  const hit = failed.get(key)
  if (hit === undefined) return undefined
  if (Date.now() - hit.at > FAILED_TTL_MS) {
    failed.delete(key)
    return undefined
  }
  return hit.code
}

function rememberFailure(key, code) {
  if (failed.size >= FAILED_MAX) failed.delete(failed.keys().next().value)
  failed.set(key, { code, at: Date.now() })
}

/** 负缓存条数（测试/诊断用）。 */
export function mediaFailureCacheSize() {
  return failed.size
}

/** 在单边 ≤ MAX_SIDE、总像素 ≤ MAX_PIXELS 里等比缩，宽高取偶数（ffmpeg 编码要求）。 */
export function fitBox(width, height) {
  if (!(width > 0) || !(height > 0)) return undefined
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)))
  let out = { width: evenDown(width * scale), height: evenDown(height * scale) }
  // 取偶数后偶尔会多出一两个像素，压回来。
  while (out.width * out.height > MAX_PIXELS) {
    out = { width: evenDown(out.width * 0.99), height: evenDown(out.height * 0.99) }
  }
  return out
}

/** 缓存目录：默认插件自己的 assets/preview。 */
export function cacheDirOf(pluginDir) {
  return join(pluginDir, 'assets', 'preview')
}

// 正负缓存统一按真实工作区、文件版本和输出规格分区。改变配方时提升 v2。
function sourceOf(root, rel, kind) {
  const file = resolveInside(root, rel)
  if (file === undefined) return { error: 'denied' }
  try {
    const stat = lstatSync(file, { bigint: true })
    if (!stat.isFile()) return { error: 'denied' }
    const version = readVersion(file, stat)
    const hash = createHash('sha256')
      .update(`v2\0${kind}\0${MAX_ASSET_BYTES}\0${MAX_SIDE}\0${root}\0${version}`)
      .digest('hex').slice(0, 32)
    return { file, stat, version, hash, size: Number(stat.size) }
  } catch {
    return { error: 'missing' }
  }
}

// 缓存目录固定是清单 assets 目录下的 preview/，asset: 路径就按这个相对路径写。
const assetUrl = (file) => `asset:preview/${basename(file)}`

/** 缓存只接受普通文件，绝不把符号链接交给 asset 路由。 */
function fileOkay(path, maxBytes = Infinity, expectedBytes = undefined) {
  try {
    const st = lstatSync(path)
    return st.isFile() && st.size > 0 && st.size <= maxBytes &&
      (expectedBytes === undefined || st.size === expectedBytes) && Date.now() - st.mtimeMs <= CACHE_TTL_MS
  } catch {
    return false
  }
}

/**
 * 预览/转换前复核：路径上还是刚才 statSync 看到的那个 inode。
 * 2026-11-28 修复 P0-2（缩小窗口）：校验和读取之间源文件可能被换成指向工作区外的链接，
 * 那时 ffmpeg / copyFile 会照着链接把外面的内容搬进预览缓存。对不上就不读，报 'changed'。
 * 残余窗口（最后一次 lstat 到真正 open）写在 README「已知限制」。
 */
function sameFileAs(path, stat) {
  try {
    const now = lstatSync(path, { bigint: true })
    return now.isFile() && readVersion(path, now) === readVersion(path, stat)
  } catch {
    return false
  }
}

function assetOkay(cacheDir, asset, expectedBytes = undefined) {
  return typeof asset === 'string' && asset === assetUrl(asset) &&
    fileOkay(join(cacheDir, basename(asset)), MAX_ASSET_BYTES, expectedBytes)
}

/** 状态里保存的是资源引用。再次返回前核对缓存、源文件和当前图集条目。 */
export function mediaAvailable(root, cacheDir, media) {
  if (!media || media.error) return false
  try { assertCacheDir(cacheDir) } catch { return false }
  if (media.kind === 'video') return assetOkay(cacheDir, media.poster) && (!media.gif || assetOkay(cacheDir, media.gif))
  return assetOkay(cacheDir, media.asset, media.directBytes) && (media.gallery ?? []).every((item) =>
    assetOkay(cacheDir, item.asset, item.directBytes) && item.version === readIdentity(root, item.rel))
}

/** 缓存目录必须是真目录：lstat 有意不跟随，preview 被换成符号链接时拒绝写入。 */
function assertCacheDir(cacheDir) {
  if (!lstatSync(cacheDir).isDirectory()) throw new Error('invalid cache directory')
}

function ensureCacheDir(cacheDir) {
  mkdirSync(cacheDir, { recursive: true })
  assertCacheDir(cacheDir)
}

/**
 * 同一缓存文件可能被两个引擎进程同时生成。先写唯一临时文件再 rename，
 * App 永远看不到半张图，两个转换进程也不会往同一个输出描述符里交叉写。
 */
function produceAtomically(target, produce, maxBytes = Infinity, expectedBytes = undefined) {
  try {
    const existing = lstatSync(target, { throwIfNoEntry: false })
    // 包括悬空软链在内的异常目录项都不替换。过期的常规文件等新图写完整再原子替换。
    if (existing && !existing.isFile()) return false
    if (existing && fileOkay(target, maxBytes, expectedBytes)) return true
  } catch {
    return false
  }
  const ext = extname(target)
  const temp = join(dirname(target), `.${basename(target, ext)}.${process.pid}.${randomUUID()}${ext}`)
  try {
    if (produce(temp) === undefined || !fileOkay(temp, maxBytes, expectedBytes)) return false
    renameSync(temp, target)
    return fileOkay(target, maxBytes, expectedBytes)
  } catch {
    return false
  } finally {
    try {
      unlinkSync(temp)
    } catch {
      /* 已 rename 或尚未创建 */
    }
  }
}

// 新旧版本的预览文件名与原子写入暂存名。自定义 cacheDir 中的其他文件不占配额，也不能删。
const CACHE_NAME = /^(?:[a-f0-9]{24}|[a-f0-9]{32})(?:-poster|-loop|-scaled)?\.(?:png|jpg|webp|gif)$/
const CACHE_TEMP = /^\.(?:[a-f0-9]{24}|[a-f0-9]{32})(?:-poster|-loop|-scaled)?\.\d+\.[a-f0-9-]{36}\.(?:png|jpg|webp|gif)$/

/** 在缓存目录中清理过期和超量的预览，保留本次返回的全部资源。 */
export function pruneCache(cacheDir, now = Date.now(), keep = []) {
  const protectedNames = new Set(keep.filter(Boolean).map((path) => basename(path)))
  let names
  try {
    assertCacheDir(cacheDir)
    names = readdirSync(cacheDir)
  } catch {
    return
  }
  const rows = []
  for (const name of names) {
    if (protectedNames.has(name) || (!CACHE_NAME.test(name) && !CACHE_TEMP.test(name))) continue
    const path = join(cacheDir, name)
    let st
    try {
      st = lstatSync(path)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    // 进行中的临时文件不占配额；崩溃留下的隐藏临时文件过期后仍可清。
    if (name.startsWith('.') && now - st.mtimeMs <= CACHE_TTL_MS) continue
    if (now - st.mtimeMs > CACHE_TTL_MS) {
      try {
        unlinkSync(path)
      } catch {
        /* 忽略 */
      }
      continue
    }
    rows.push({ path, mtime: st.mtimeMs })
  }
  const quota = Math.max(0, CACHE_KEEP - protectedNames.size)
  if (rows.length <= quota) return
  rows.sort((a, b) => a.mtime - b.mtime)
  for (const row of rows.slice(0, rows.length - quota)) {
    try {
      unlinkSync(row.path)
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 图片预览：能直接放就复制，太大就压一版 jpg。
 * 返回 { kind:'image', asset, aspect, width, height, bytes } 或 { error }。
 */
export function prepareImage(root, rel, cacheDir, options = {}) {
  // 2026-12-01 复审 P1：一次调用到底能花多少时间由这里定死，之后每次子进程都用
  // 「剩余时间」，不再每次都拿同一个满额。面板窗口 3 秒，交互路径给 1.2 秒。
  const budget = Number.isFinite(options.budgetMs) ? options.budgetMs
    : Number.isFinite(options.timeoutMs) ? options.timeoutMs : RUN_TIMEOUT_MS
  const deadline = Date.now() + Math.max(0, budget)
  const left = () => Math.max(0, deadline - Date.now())
  const source = sourceOf(root, rel, 'image')
  if (source.error) return { error: source.error }
  const { file, stat, hash: key, version, size } = source
  if (options.retry) failed.delete(key)
  const cached = cachedFailure(key)
  if (cached !== undefined) return { error: cached }
  // 只记「这个文件确实转不了」；超时、缺工具这类随预算/主机变化的失败不记账。
  const fail = (code) => {
    if (CACHEABLE_FAILURES.has(code) && left() > 0) rememberFailure(key, code)
    return { error: code }
  }
  // 常见图片直接读头，再为未识别的格式调用 ffprobe。缓存命中也不用启动进程。
  let info = imageHeaderDims(file, stat)
  if ((!info?.width || !info?.height) && !options.skipProbe && sameFileAs(file, stat)) {
    info = probe(file, left()) ?? info
  }
  // 尺寸已知且超过解码硬上限：连 ffmpeg 都不进。这不只是「转不下」——解码这张图
  // 本身就要按原生像素申请内存（解压炸弹），必须在这里 fail closed。
  if (info && info.width > 0 && info.height > 0 && info.width * info.height > MAX_DECODE_PIXELS) {
    return fail('too-many-pixels')
  }
  // 主机有没有 ffmpeg（能不能转码）。options.canConvert 只给测试用，覆盖探测结果。
  const fitsAsset = size <= MAX_ASSET_BYTES
  const fitsDirectly = fitsAsset && dimsOkay(info)
  const canConvert = !fitsDirectly && (options.canConvert ?? (ffmpegBin() !== undefined))
  const fit = info && info.width > 0 && info.height > 0 ? fitBox(info.width, info.height) : undefined
  const sourceExt = extOf(rel)
  // cacheReady：批量入口已经建过目录，这里只跳过 mkdir，仍然复核「是真目录、不是链接」。
  try {
    if (options.cacheReady === true) assertCacheDir(cacheDir)
    else ensureCacheDir(cacheDir)
  } catch {
    return { error: 'cache' }
  }

  // 尺寸合规、字节也合规的小图直接复制，不动像素。
  // 2026-11-28 修复 P1-3：尺寸未知不再直接复制——未知可能是没解析到的格式（以前 WebP
  // 就是这样整张 5000×4000 原样扔给 App 解码），宁可转一版有界尺寸的图。
  // 第二轮 A1：但「主机根本没有转码工具」时不能把预览变成全灭 —— 退回原样复制并标注。
  const canCopy = fitsDirectly || (fitsAsset && !canConvert && !(info?.width && info?.height))
  if (canCopy) {
    const target = join(cacheDir, `${key}.${sourceExt === 'jpeg' ? 'jpg' : sourceExt}`)
    if (!sameFileAs(file, stat)) return { error: 'changed' }
    if (!produceAtomically(target, (temp) => {
      copyFileSync(file, temp)
      return true
    }, MAX_ASSET_BYTES, size)) return { error: 'denied' }
    if (!sameFileAs(file, stat)) return { error: 'changed' }
    if (options.prune !== false) pruneCache(cacheDir, Date.now(), [target])
    return imageResult(target, info ?? { width: 0, height: 0 }, size, version, size)
  }
  if (!canConvert) {
    // 装不下 1 MiB 又没工具转码：如实报「缺工具」，别谎报文件坏了。
    return { error: 'no-tools' }
  }

  // 太大 / 尺寸超限：逐级压到能放进 1 MiB。
  // 无工具时原样复制的 JPEG 不能冒充后来由转码器生成的 JPEG。
  const target = join(cacheDir, `${key}-scaled.jpg`)
  if (!fileOkay(target, MAX_ASSET_BYTES)) {
    // 先按合规 box 压；万一还是超过 1 MiB 就把 box 逐级减半，最后退到 640×640。
    // 尺寸未知时用 2048² 兜底（≤ MAX_PIXELS，也不会因为顶满单边把比例弄坏）。
    const box = fit ?? { width: 2048, height: 2048 }
    const boxes = [
      box,
      { width: evenDown(box.width / 2), height: evenDown(box.height / 2) },
      { width: evenDown(box.width / 4), height: evenDown(box.height / 4) },
      { width: 640, height: 640 },
    ].filter((item, index, all) => all.findIndex((other) => other.width === item.width && other.height === item.height) === index)
    let made = false
    for (const boxTarget of boxes) {
      if (!sameFileAs(file, stat)) return { error: 'changed' }
      made = produceAtomically(target, (temp) =>
        run(ffmpegBin(), ['-y', '-v', 'error', '-max_alloc', FFMPEG_MAX_ALLOC,
          '-i', file, '-frames:v', '1', '-vf', fitFilter(boxTarget), '-q:v', '4', temp],
          left()), MAX_ASSET_BYTES)
      if (made) break
    }
    if (!made) return fail('convert-failed')
  }
  if (!sameFileAs(file, stat)) return { error: 'changed' }
  const dims = imageHeaderDims(target) ?? probe(target, left()) ?? { width: 0, height: 0 }
  // 输出也核一次尺寸：滤镜没生效/参数写错时宁可不出图，也不把超限图交给 App。
  if (dims.width > 0 && dims.height > 0 && !dimsOkay(dims)) {
    try {
      unlinkSync(target)
    } catch {
      /* 删不掉就算了，下次重建 */
    }
    return fail('convert-failed')
  }
  if (options.prune !== false) pruneCache(cacheDir, Date.now(), [target])
  return imageResult(target, dims, size, version)
}

function imageResult(target, dims, originalBytes, version, directBytes = undefined) {
  const known = dims.width > 0 && dims.height > 0
  return {
    kind: 'image',
    asset: assetUrl(target),
    width: known ? dims.width : 0,
    height: known ? dims.height : 0,
    aspect: known ? dims.width / dims.height : undefined,
    bytes: originalBytes, version, directBytes,
    // 仅在原图和探测工具均未提供可用尺寸时标注。
    dimsUnknown: !known,
  }
}

/**
 * 视频预览：封面（jpg）+ 前几秒的无声小动图（gif，≤1 MiB）；
 * 动图压不进 1 MiB 就只留封面。
 * 返回 { kind:'video', poster, gif?, width, height, duration, aspect, bytes } 或 { error }。
 */
export function prepareVideo(root, rel, cacheDir, options = {}) {
  const budget = Number.isFinite(options.budgetMs) ? options.budgetMs
    : Number.isFinite(options.timeoutMs) ? options.timeoutMs : RUN_TIMEOUT_MS
  const deadline = Date.now() + Math.max(0, budget)
  const left = () => Math.max(0, deadline - Date.now())
  const source = sourceOf(root, rel, 'video')
  if (source.error) return { error: source.error }
  const { file, stat, hash: key, version, size } = source
  if (options.retry) failed.delete(key)
  const cached = cachedFailure(key)
  if (cached !== undefined) return { error: cached }
  const fail = (code) => {
    if (CACHEABLE_FAILURES.has(code) && left() > 0) rememberFailure(key, code)
    return { error: code }
  }
  // 视频预览必须转码；主机没 ffmpeg 时如实说「缺工具」，别报成文件损坏。
  if (ffmpegBin() === undefined) return { error: 'no-tools' }
  // 2026-11-30 复审 P2：probe 以前不吃预算，refresh 给 800ms 时整段仍可能跑 4.1s。
  if (!sameFileAs(file, stat)) return { error: 'changed' }
  const info = probe(file, left()) ?? { width: 0, height: 0, duration: 0 }
  try {
    ensureCacheDir(cacheDir)
  } catch {
    return { error: 'cache' }
  }
  const hash = key

  const poster = join(cacheDir, `${hash}-poster.jpg`)
  if (!fileOkay(poster, MAX_ASSET_BYTES)) {
    if (!sameFileAs(file, stat)) return { error: 'changed' }
    // 2026-11-28 修复 P2-4：以前不管多短都 seek 到至少 0.5 秒，0.2 秒的视频抽不出封面。
    // 现在 seek 限在片长内；仍抽不到就退回第一帧（不加 -ss）。
    const at = info.duration > 0 ? Math.min(Math.max(info.duration / 3, 0), Math.max(0, info.duration - 0.1)) : 0
    const box = (info.width > 0 && info.height > 0 ? fitBox(info.width, info.height) : undefined) ?? { width: 1280, height: 720 }
    const posterOf = (seek) => produceAtomically(poster, (temp) => run(ffmpegBin(), [
      '-y', '-v', 'error', '-max_alloc', FFMPEG_MAX_ALLOC,
      ...(seek > 0 ? ['-ss', seek.toFixed(3)] : []),
      '-i', file, '-frames:v', '1', '-vf', fitFilter(box), '-q:v', '4', temp,
    ], left()), MAX_ASSET_BYTES)
    if (!(posterOf(at) || posterOf(0))) return fail('convert-failed')
  }

  // 高分辨率视频解码慢，只给封面（动图可能拖过 3 秒的调用窗口）。
  const huge = info.width * info.height > 1920 * 1080
  let gif
  const gifPath = join(cacheDir, `${hash}-loop.gif`)
  if (!huge) {
    if (fileOkay(gifPath, MAX_ASSET_BYTES)) {
      gif = gifPath
    } else {
      if (!sameFileAs(file, stat)) return { error: 'changed' }
      const start = Math.min(info.duration / 6, 2)
      const made = produceAtomically(gifPath, (temp) => run(ffmpegBin(), ['-y', '-v', 'error', '-max_alloc', FFMPEG_MAX_ALLOC,
        '-ss', String(start), '-t', '2', '-i', file,
        '-vf', 'fps=5,scale=320:-2:flags=lanczos', '-loop', '0', temp], left()), MAX_ASSET_BYTES)
      if (made) gif = gifPath
    }
  }

  if (!sameFileAs(file, stat)) return { error: 'changed' }
  pruneCache(cacheDir, Date.now(), [poster, gif])
  const posterDims = imageHeaderDims(poster) ?? probe(poster, left()) ?? { width: 0, height: 0 }
  return {
    kind: 'video',
    poster: assetUrl(poster),
    gif: gif ? assetUrl(gif) : undefined,
    width: info.width || posterDims.width,
    height: info.height || posterDims.height,
    duration: info.duration,
    aspect: posterDims.width > 0 && posterDims.height > 0 ? posterDims.width / posterDims.height : undefined,
    bytes: size, version,
  }
}

/**
 * 目录里的图片缩略图：给列表页用。图片多的目录有时间预算，到点就停。
 * 返回 [{ asset, name }]。
 */
export function prepareFolderThumbs(root, rel, cacheDir, options = {}) {
  const limit = Math.min(options.limit ?? 24, CACHE_KEEP)
  const deadline = Date.now() + (options.budgetMs ?? 900)
  // 2026-11-28 修复 P1-4：预算要按「剩余时间」传给每次转换，不能只在图片之间看一眼。
  const remaining = () => deadline - Date.now()
  let entries = options.entries
  if (entries === undefined) {
    const abs = resolveInside(root, rel)
    if (abs === undefined) return []
    try {
      entries = readdirSync(abs, { withFileTypes: true })
        .filter((entry) => entry.isFile() && mediaKind(entry.name) === 'image')
        .sort((a, b) => compareNames(a.name, b.name))
        .map(({ name }) => ({ name, rel: rel === '' ? name : `${rel}/${name}` }))
    } catch {
      return []
    }
  }
  const previous = new Map((options.previous ?? []).map((item) => [item.rel, item]))
  const items = []
  let cacheReady = false
  for (const entry of entries) {
    if (items.length >= limit || remaining() <= 0) break
    if (entry.dir || entry.link || mediaKind(entry.name) !== 'image') continue
    if (!cacheReady) {
      try { ensureCacheDir(cacheDir) } catch { return [] }
      cacheReady = true
    }
    const old = previous.get(entry.rel)
    if (old?.version && old.version === readIdentity(root, entry.rel) && assetOkay(cacheDir, old.asset, old.directBytes)) {
      items.push(old)
      continue
    }
    if (remaining() < 200) continue
    const result = prepareImage(root, entry.rel, cacheDir, {
      skipProbe: true, timeoutMs: remaining(), cacheReady: true, prune: false, retry: options.retry,
    })
    if (!result.error) items.push({ asset: result.asset, name: entry.name, rel: entry.rel, version: result.version, directBytes: result.directBytes })
  }
  if (items.length > 0) pruneCache(cacheDir, Date.now(), items.map((item) => item.asset))
  return items
}

/**
 * 图片预览 + 同目录图片图集：打开的那张排第一，最多 limit 张，
 * 超过时间预算就停手（面板调用只有 3 秒窗口）。
 * 返回 { opened, items: [{ asset, name, aspect }] }。
 */
export function prepareImageGallery(root, rel, cacheDir, options = {}) {
  const limit = Math.min(options.limit ?? 9, CACHE_KEEP)
  const deadline = Date.now() + (options.budgetMs ?? 1200)
  const remaining = () => deadline - Date.now()
  const opened = prepareImage(root, rel, cacheDir, { timeoutMs: remaining(), prune: false, retry: options.retry })
  if (opened.error) return { opened, items: [] }
  const items = [{ asset: opened.asset, name: basename(rel), aspect: opened.aspect, rel, version: opened.version, directBytes: opened.directBytes }]
  const folder = dirname(rel) === '.' ? '' : dirname(rel)
  // 从用户进入的目录取兄弟图，文件链接的目标可能在另一个目录里。
  const abs = resolveInside(root, folder)
  let names = []
  if (abs !== undefined && items.length < limit && remaining() >= 200) {
    try { names = readdirSync(abs).filter((name) => mediaKind(name) === 'image') } catch {}
  }
  for (const name of names.sort(compareNames)) {
    if (items.length >= limit || remaining() < 200) break
    if (name === basename(rel)) continue
    const childRel = folder === '' ? name : `${folder}/${name}`
    const result = prepareImage(root, childRel, cacheDir, { timeoutMs: remaining(), cacheReady: true, prune: false })
    if (result.error) continue
    items.push({ asset: result.asset, name, aspect: result.aspect, rel: childRel, version: result.version, directBytes: result.directBytes })
  }
  pruneCache(cacheDir, Date.now(), items.map((item) => item.asset))
  return { opened, items }
}

/** 图片 / 视频统一入口：不是媒体就返回 undefined。 */
export function prepareMedia(root, rel, cacheDir, options = {}) {
  const kind = fileKind(root, rel)
  if (kind === undefined) return undefined
  return kind === 'image' ? prepareImage(root, rel, cacheDir, options) : prepareVideo(root, rel, cacheDir, options)
}

/** 视频时长：1:23 / 1:02:03。 */
export function formatDuration(seconds) {
  if (!(seconds > 0)) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}
