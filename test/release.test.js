import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { releaseNotes } from '../scripts/release-notes.mjs'

const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')

test('release notes accept heading whitespace and CRLF, and stop before another release', () => {
  const text = '# Changes\r\n\r\n  ## 1.2.3  \r\n\r\n- new\r\n### Subheading\r\n- details\r\n  ## 1.2.2\r\n- old'
  assert.equal(releaseNotes(text, '1.2.3'), '- new\n### Subheading\n- details')
  assert.throws(() => releaseNotes('## 1.2.3\n \n ## 1.2.2\nold', '1.2.3'), /empty/)
  assert.throws(() => releaseNotes(text, '1.2.30'), /has no/)
})

test('release metadata agrees, publication installs the checker, and both preflights share one parser', () => {
  const pkg = JSON.parse(read('package.json'))
  const entry = JSON.parse(read('docs/market-entry.json'))
  assert.equal(entry.name, pkg.name)
  assert.equal(entry.version, pkg.version)
  const workflow = read('.github/workflows/publish.yml')
  assert.match(workflow, /npm install --include=dev[\s\S]+npm test[\s\S]+npm publish --access/)
  assert.match(workflow, /node scripts\/release-notes\.mjs/)
  assert.match(read('scripts/release.mjs'), /import .* from '\.\/release-notes\.mjs'/)
})
