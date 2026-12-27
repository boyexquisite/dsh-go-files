// 运行和常规 CI 一致的 npm test（包括 pretest），额外要求有工具包、桥接和媒体工具，整套零跳过。
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const npm = process.env.npm_execpath
if (!npm) throw new Error('Run npm run test:integration')
const result = spawnSync(process.execPath, [npm, 'test'], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, FORCE_COLOR: '0', npm_config_ignore_scripts: 'false' },
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
if (result.status !== 0) process.exit(result.status ?? 1)

const summary = result.stdout
// Node 22 默认 TAP，24 / 26 默认 spec。读不到汇总也算失败。
if (!/^(?:#|ℹ)\s+tests [1-9]\d*\s*$/m.test(summary) || !/^(?:#|ℹ)\s+skipped 0\s*$/m.test(summary) ||
    !/^(?:#|ℹ)\s+todo 0\s*$/m.test(summary) || !summary.includes('inode 身份体检：OK')) {
  console.error('Integration suite incomplete. Check the DSH plugin kit, bridge, ffmpeg and ffprobe.')
  process.exitCode = 1
}
