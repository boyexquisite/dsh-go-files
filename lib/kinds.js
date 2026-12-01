// 媒体类型判定（按扩展名）：单独一个小模块，避免 workspace.js 与 media.js 互相 import
// 形成循环依赖（2026-12-01 复审：iconOf 要用 mediaKind，而 media.js 已经从 workspace.js
// 拿 resolveInside）。
export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
export const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', '3gp', 'ts', 'flv'])

/** 'image' | 'video' | undefined（按扩展名，不看文件内容）。 */
export function mediaKind (name) {
  const ext = String(name ?? '').split('.').at(-1)?.toLowerCase() ?? ''
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  return undefined
}
