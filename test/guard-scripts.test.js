// 体检脚本自身的回归（2026-12-12 审计）：
//
// pretest 里这两道门以前会「静默变绿」，等于没有门：
//   · refcheck：tsc 非零退出但输出没有 `文件(行,列):` 前缀（TS5058 配置路径写错、
//     TS18003 include 匹配不到文件、配置 JSON 坏了、tsc 崩了）→ 解析出 0 条 → 打印
//     「OK（无新增）」退出 0；
//   · check-ino：lib/ bin/ 都不在、或里面只剩 .mjs/.ts → 循环一次都不跑 → problems 恒 0
//     → 打印「OK」退出 0。
//
// 这里在临时目录里复制这两个脚本、造出上面几种情形，钉住「该红必须红、该绿仍然绿」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const tscEntry = join(repo, 'node_modules', 'typescript', 'bin', 'tsc')
const SKIP = existsSync(tscEntry) ? false : '没有 node_modules/typescript（先 npm install）'

/** 临时仓库骨架：scripts/ 两个脚本 + node_modules/.bin/tsc 转发到真 tsc。 */
function fixture(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  for (const name of ['refcheck.mjs', 'check-ino.mjs']) {
    copyFileSync(join(repo, 'scripts', name), join(dir, 'scripts', name))
  }
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  const wrapper = join(dir, 'node_modules', '.bin', 'tsc')
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(tscEntry)} "$@"\n`)
  chmodSync(wrapper, 0o755)
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, body)
  }
  return dir
}

function run(dir, script, args = [], env = process.env) {
  try {
    const out = execFileSync(process.execPath, [join(dir, 'scripts', script), ...args], {
      cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, out }
  } catch (err) {
    return { status: err.status, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
  }
}

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    allowJs: true, checkJs: true, noEmit: true, skipLibCheck: true,
    target: 'es2022', lib: ['es2022'], module: 'nodenext', moduleResolution: 'nodenext', types: [],
  },
  include: ['lib/**/*.js'],
}, null, 2)

test('refcheck fails when tsc exits non-zero with no parseable diagnostic', { skip: SKIP }, () => {
  // ① 配置文件根本不在（tsc: error TS5058）—— 旧实现会打印「OK（无新增）」退出 0
  const missing = fixture({ 'lib/ok.js': 'export const a = 1\n' })
  const r1 = run(missing, 'refcheck.mjs')
  try {
    assert.notEqual(r1.status, 0, `expected FAIL, got ${r1.status}: ${r1.out}`)
    assert.match(r1.out, /退出码/)
    assert.match(r1.out, /TS5058/)
    assert.doesNotMatch(r1.out, /OK（无新增）/)
  } finally {
    rmSync(missing, { recursive: true, force: true })
  }

  // ② 配置在，但 include 一个文件都匹配不到（tsc: error TS18003）
  const empty = fixture({ 'tsconfig.check.json': TSCONFIG })
  const r2 = run(empty, 'refcheck.mjs')
  try {
    assert.notEqual(r2.status, 0, `expected FAIL, got ${r2.status}: ${r2.out}`)
    assert.match(r2.out, /TS18003/)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test('refcheck still reports real diagnostics the normal way', { skip: SKIP }, () => {
  const bad = fixture({
    'tsconfig.check.json': TSCONFIG,
    'lib/bad.js': 'export const a = notDefinedAnywhere()\n',
  })
  try {
    const result = run(bad, 'refcheck.mjs', [], { ...process.env, FORCE_COLOR: '1' })
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /新增 1 条/)
    assert.match(result.out, /TS2304/)
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})

test('check-ino fails when it scanned no files at all', () => {
  // lib/ 里只有 .mjs：旧实现扫 0 个文件，打印「OK」退出 0（一道永远绿的门）
  const none = fixture({ 'lib/only.mjs': 'export const a = 1\n' })
  const r1 = run(none, 'check-ino.mjs')
  try {
    assert.notEqual(r1.status, 0, `expected FAIL, got ${r1.status}: ${r1.out}`)
    assert.match(r1.out, /没有扫到/)
  } finally {
    rmSync(none, { recursive: true, force: true })
  }

  // 连 lib/ 和 bin/ 都没有：同样不许报 OK
  const empty = fixture({})
  const r2 = run(empty, 'check-ino.mjs')
  try {
    assert.notEqual(r2.status, 0, `expected FAIL, got ${r2.status}: ${r2.out}`)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test('check-ino keeps its verdict on real files', () => {
  const good = fixture({ 'lib/ok.js': 'const st = statSync(p)\nconst same = st.dev === a.dev && st.ino === a.ino && st.birthtimeNs === a.birthtimeNs\n' })
  try {
    const result = run(good, 'check-ino.mjs')
    assert.equal(result.status, 0, result.out)
    assert.match(result.out, /扫了 1 个文件/)
  } finally {
    rmSync(good, { recursive: true, force: true })
  }

  const bad = fixture({ 'lib/bad.js': 'const same = st.ino === other.ino\n' })
  try {
    const result = run(bad, 'check-ino.mjs')
    assert.equal(result.status, 1, result.out)
    assert.match(result.out, /裸 inode/)
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})
