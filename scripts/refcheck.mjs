#!/usr/bin/env node
// 引用体检：用 tsc --checkJs 抓「调用了不存在的符号 / 读了不存在的属性」，
// 跟基线比只报新增，避免存量噪音淹没真问题。
//
//   node scripts/refcheck.mjs            比对基线，有新增就退出码 1
//   node scripts/refcheck.mjs --update   重写基线（确认当前错误都可接受后）
//   node scripts/refcheck.mjs --list     列出当前全部错误
//
// 基线只记「文件 + 错误码 + 消息」，不含行列号：改代码导致行号漂移不会误报。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const baselinePath = path.join(root, '.tscheck-baseline.json')
const tscBin = path.join(root, 'node_modules', '.bin', 'tsc')

const mode = process.argv.includes('--update') ? 'update'
  : process.argv.includes('--list') ? 'list' : 'diff'

if (!fs.existsSync(tscBin)) {
  console.error('找不到 node_modules/.bin/tsc —— 先跑 npm install')
  process.exit(2)
}

let raw = ''
let status = 0
try {
  // 固定机器可读输出。部分终端和 CI 即使 stdout 是管道也会启用彩色诊断。
  raw = execFileSync(tscBin, ['-p', 'tsconfig.check.json', '--pretty', 'false'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
} catch (err) {
  raw = `${err.stdout || ''}${err.stderr || ''}`
  status = typeof err.status === 'number' ? err.status : -1
}

/**
 * 「tsc 非零退出，却一条诊断都解析不出来」不是「零错误」，是工具本身没跑起来。
 *
 * 2026-12-12 审计：以前只看解析结果，`found` 空就等于「没新增」，于是这些情况全都
 * 静默变绿 —— tsconfig 路径写错（TS5058）、配置里 include 匹配不到任何文件（TS18003）、
 * 配置 JSON 坏了、tsc 崩了。它们的共同点是：tsc 以非零码退出，但输出是
 * `error TS5058: …` 这种没有 `文件(行,列):` 前缀的形式，正则会漏掉。
 * 现在的判据是：进程非零退出 + 零诊断 → 直接 FAIL，并把原始输出贴出来。
 */
const diagnostics = [...raw.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+): /gm)].length
if (status !== 0 && diagnostics === 0) {
  const tail = raw.trim().split('\n').slice(-12).join('\n')
  console.error(`tsc 以退出码 ${status} 结束，但没有一条可解析的诊断 —— 这不是「零错误」：`)
  console.error(tail === '' ? '(tsc 没有任何输出)' : tail)
  console.error('\nFAIL（检查器本身没跑起来，先修 tsconfig / node_modules）')
  process.exit(1)
}

const LINE = /^(.+?)\((\d+),(\d+)\): (error) (TS\d+): (.+)$/
const found = new Map() // key -> { file, code, msg, at: [...] }
for (const line of raw.split('\n')) {
  const m = line.match(LINE)
  if (!m) continue
  const [, file, row, col, , code, msg] = m
  const key = `${file} | ${code} | ${msg}`
  if (!found.has(key)) found.set(key, { file, code, msg, at: [] })
  found.get(key).at.push(`${row}:${col}`)
}

const keys = [...found.keys()].sort()

if (mode === 'list') {
  for (const k of keys) console.log(`  ${k}  @${found.get(k).at.join(',')}`)
  console.log(`\n共 ${keys.length} 条`)
  process.exit(0)
}

if (mode === 'update') {
  fs.writeFileSync(baselinePath, `${JSON.stringify({ generated: new Date().toISOString(), errors: keys }, null, 2)}\n`)
  console.log(`基线已写入 ${path.relative(process.cwd(), baselinePath) || baselinePath}：${keys.length} 条`)
  process.exit(0)
}

const baseline = fs.existsSync(baselinePath)
  ? new Set(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).errors || [])
  : new Set()

const keySet = new Set(keys)
const added = keys.filter(k => !baseline.has(k))
const gone = [...baseline].filter(k => !keySet.has(k))

console.log(`基线 ${baseline.size} 条，本次 ${keys.length} 条`)

if (added.length) {
  console.log(`\n新增 ${added.length} 条 —— 这几处要么是真错，要么改漏了引用：`)
  for (const k of added) console.log(`  + ${k}\n    @${found.get(k).at.join(',')}`)
}
if (gone.length) {
  console.log(`\n消失 ${gone.length} 条（改好了，或结构变了；确认后可 --update 收基线）：`)
  for (const k of gone.slice(0, 8)) console.log(`  - ${k}`)
  if (gone.length > 8) console.log(`  … 共 ${gone.length} 条`)
}

if (added.length) {
  console.log('\nFAIL')
  process.exit(1)
}
console.log('\nOK（无新增）')
