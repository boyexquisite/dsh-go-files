// 所有缩写只用于显示，点击仍由 view.js 根据实际路径生成动作。
import { humanSize, stripInvisible } from './workspace.js'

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

// 原生列表的两行和图库说明各限一行，协议不提供实际屏宽或字号。
// 按半个全角字估算，给大写字母和宽字母多留空间，字素簇不拆开。
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const partsOf = (s) => Array.from(graphemes.segment(s), ({ segment }) => segment)

function cells(c) {
  if (/^[ .ilI',:;!|]$/.test(c)) return 0.6
  if (/^[ftrj()-]$/.test(c)) return 0.85
  if (/^[a-z0-9_]$/.test(c) && c !== 'm' && c !== 'w') return 1.15
  if (/^[A-Z]$/.test(c) && c !== 'M' && c !== 'W') return 1.5
  return 2
}

export const widthOf = (text) => partsOf(text).reduce((sum, part) => sum + cells(part), 0)

function take(parts, budget, fromEnd = false) {
  let text = ''
  for (const part of fromEnd ? parts.slice().reverse() : parts) {
    budget -= cells(part)
    if (budget < 0) break
    text = fromEnd ? part + text : text + part
  }
  return text
}

// 同页首尾相同的名称优先展示中间的差异。清理后仍相同才用页内序号。
function distinguish(rows, names, field, limit) {
  const keyOf = (row, label = row[field]) => label + '\0' + (row.subtitle ?? '')
  const groups = new Map()
  rows.forEach((row, index) => {
    const key = keyOf(row)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(index)
  })
  const used = new Set(groups.keys())
  for (const group of groups.values()) {
    if (group.length === 1) continue
    const parts = group.map((i) => partsOf(names[i]))
    let pos = 0
    while (parts[0][pos] && parts.every((name) => name[pos] === parts[0][pos])) pos++
    for (const [j, i] of group.entries()) {
      const head = take(parts[j].slice(0, pos), 2)
      const middle = take(parts[j].slice(pos), limit - 2 - widthOf(head)).trim()
      let label = head + '…' + middle
      if (!middle || used.has(keyOf(rows[i], label))) {
        let n = i + 1
        do { label = '#' + n++ } while (used.has(keyOf(rows[i], label)))
      }
      used.add(keyOf(rows[i], label))
      rows[i][field] = label
    }
  }
  return rows
}

function listLabel(title, entry, zh) {
  const length = widthOf(title)
  const size = humanSize(entry.size).replace('.0 ', ' ')
  const count = entry.count
  if (length <= 10.4) {
    if (!entry.dir) return { title, subtitle: size }
    if (count === undefined) return { title }
    if (length + String(count).length <= 9 && count < 1000) return { title, trailing: String(count) }
    return { title, subtitle: zh ? `${count} 项` : `${count} items` }
  }
  const dot = title.lastIndexOf('.')
  const ext = title.slice(dot)
  if (!entry.dir && dot > 0 && /^\.[a-z0-9]{1,6}$/i.test(ext) && widthOf(title.slice(0, dot)) <= 10.4) {
    const detail = ext + '  ' + size.replace(' ', '')
    return { title: title.slice(0, dot).trim(), subtitle: widthOf(detail) <= 12 ? detail : ext }
  }
  const parts = partsOf(title)
  const start = take(parts, 8)
  const rest = title.slice(start.length).trim()
  if (widthOf(rest) <= 11.5) return { title: start.trim(), subtitle: rest }
  return { title: start.trim() + '…', subtitle: '…' + take(parts, 9.5, true).trim() }
}

const namesOf = (entries) => entries.map(({ name }) => displayName(name, 255).trim())

export function listLabels(entries, zh) {
  const names = namesOf(entries)
  const rows = names.map((name, i) => listLabel(name, entries[i], zh))
  return distinguish(rows, names, 'title', 10)
}

export function photoLabels(thumbs) {
  const names = namesOf(thumbs)
  const stems = names.map((name) => name.replace(/\.(?:png|jpe?g|webp|gif)$/i, '').trim() || name)
  const columns = thumbs.length >= 3 && stems.every((stem) => widthOf(stem) <= 5) ? 3 : 2
  const limit = columns === 3 ? 5 : 8.9
  const rows = names.map((name, i) => {
    const text = thumbs.length < 3 && widthOf(name) <= limit ? name : stems[i]
    if (widthOf(text) <= limit) return { caption: text }
    const parts = partsOf(text)
    return { caption: take(parts, 2) + '…' + take(parts, limit - 4, true) }
  })
  return { columns, labels: distinguish(rows, names, 'caption', limit) }
}
