// 本地预检与标签工作流共用一份解析。仅提取目标二级标题下的非空正文。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function releaseNotes(text, version) {
  const lines = text.split(/\r?\n/)
  const heading = `## ${version}`
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start === -1) throw new Error(`CHANGELOG.md has no "${heading}" section`)
  const body = []
  for (const line of lines.slice(start + 1)) {
    if (/^##(?:\s|$)/.test(line.trimStart())) break
    body.push(line)
  }
  const notes = body.join('\n').trim()
  if (!notes) throw new Error(`CHANGELOG.md section "${heading}" is empty`)
  return notes
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    const pkg = JSON.parse(read('package.json'))
    const entry = JSON.parse(read('docs/market-entry.json'))
    if (entry.name !== pkg.name || entry.version !== pkg.version) throw new Error('Market entry does not match package.json')
    console.log(releaseNotes(read('CHANGELOG.md'), pkg.version))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
