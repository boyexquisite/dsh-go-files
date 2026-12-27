// 媒体类型判定（按扩展名）：单独一个小模块，避免 workspace.js 与 media.js 互相 import
// 形成循环依赖（2026-12-01 复审：iconOf 要用 mediaKind，而 media.js 已经从 workspace.js
// 拿 resolveInside）。
export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
export const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', '3gp', 'ts', 'flv'])

/**
 * 文件名里的扩展名：最后一个路径段里、最后一个点之后的部分。
 * 没有点就没有扩展名（`png`、`.png` 都不算 —— 旧实现会把它们当成 png 文件）。
 */
function extensionOf (name) {
  const text = String(name ?? '')
  const base = text.slice(Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

/** .ts 同时用于 TypeScript 和 MPEG-TS，只有读到传输流同步字节才按视频处理。 */
export function mediaKind (name, transportStream = false) {
  const ext = extensionOf(name)
  if (ext === '') return undefined
  if (IMAGE_EXT.has(ext)) return 'image'
  if (ext === 'ts' && !transportStream) return undefined
  if (VIDEO_EXT.has(ext)) return 'video'
  return undefined
}
