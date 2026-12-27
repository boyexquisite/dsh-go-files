import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, symlinkSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { CACHE_KEEP, prepareImage, prepareImageGallery } from '../lib/media.js'
import { fileView } from '../lib/view.js'
import { fixture, items, MODERN, PNG } from './panel-fixture.js'

function pixel(rgb) {
  function chunk(name, data) {
    const body = Buffer.concat([Buffer.from(name), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1)
  header.writeUInt32BE(1, 4)
  header.set([8, 2], 8)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, ...rgb]))), chunk('IEND', Buffer.alloc(0)),
  ])
}

test('shared cache distinguishes roots and same-size edits with a restored mtime', (t) => {
  const { root, cache, mkdir, put } = fixture(t)
  const other = mkdir('other')
  const red = pixel([255, 0, 0])
  const blue = pixel([0, 0, 255])
  assert.equal(red.length, blue.length)
  const a = put('cover.png', red)
  const b = join(other, 'cover.png')
  writeFileSync(b, blue)
  for (const path of [a, b]) utimesSync(path, 1700000000, 1700000000)
  const render = (dir) => join(cache, basename(prepareImage(dir, 'cover.png', cache).asset))
  const original = render(root)
  const next = render(other)
  assert.notEqual(original, next)
  assert.deepEqual(readFileSync(original), red)
  assert.deepEqual(readFileSync(next), blue)
  writeFileSync(a, blue)
  utimesSync(a, 1700000000, 1700000000)
  assert.deepEqual(readFileSync(render(root)), blue)
})

test('expired and evicted images are rebuilt immediately, including gallery siblings and renamed thumbnails', (t) => {
  const { root, cache, put, view, click, open } = fixture(t)
  const a = put('a.png', PNG)
  put('b.png', PNG)
  const images = () => items(view(), 'gallery')
  const path = (i = 0) => join(cache, basename(images()[i].src))
  const first = path()
  utimesSync(first, 1000, 1000)
  assert.ok(existsSync(path()))
  writeFileSync(first, PNG.subarray(0, 16))
  assert.deepEqual(readFileSync(path()), PNG, 'truncated copy must be rebuilt')
  renameSync(a, join(root, 'new.png'))
  assert.deepEqual(images().map(({ caption }) => caption), ['b.png', 'new.png'])
  open('b.png')
  rmSync(path())
  assert.deepEqual(readFileSync(path()), PNG)
  rmSync(path(1))
  click('刷新')
  assert.ok(existsSync(path(1)))
  rmSync(join(root, 'new.png'))
  assert.equal(images().length, 1)
})

test('cache trimming retains every image referenced by the current gallery', (t) => {
  const { root, cache, put } = fixture(t)
  for (let i = 0; i < 9; i += 1) put(`${i}.png`, PNG)
  const render = () => prepareImageGallery(root, '0.png', cache).items
  const first = render()
  assert.equal(first.length, 9)
  const past = Date.now() / 1000 - 7200
  for (const item of first) utimesSync(join(cache, basename(item.asset)), past, past)
  for (let i = 0; i < CACHE_KEEP; i += 1) writeFileSync(join(cache, String(i).padStart(32, '0') + '.png'), PNG)
  const batch = render()
  assert.equal(batch.length, 9)
  assert.equal(readdirSync(cache).length, CACHE_KEEP)
  for (const item of batch) assert.deepEqual(readFileSync(join(cache, basename(item.asset))), PNG)
})

test('a nine-picture gallery can use image headers without launching external tools', (t) => {
  const { root, cache, put, temp } = fixture(t)
  const wrapper = join(temp, 'counter')
  const log = join(temp, 'calls')
  writeFileSync(wrapper, `#!/bin/sh\nprintf 'called\\n' >> ${JSON.stringify(log)}\nexit 1\n`)
  chmodSync(wrapper, 0o755)
  for (const key of ['FFPROBE_PATH', 'FFMPEG_PATH']) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
    process.env[key] = wrapper
  }
  for (let i = 0; i < 9; i += 1) put(`${i}.png`, PNG)
  for (let j = 0; j < 2; j += 1) assert.equal(prepareImageGallery(root, '0.png', cache).items.length, 9)
  assert.ok(!existsSync(log))
})

test('a video without a GIF promises a cover only, including on gallery-capable clients', (t) => {
  const { root, put } = fixture(t)
  put('clip.mp4')
  const media = { kind: 'video', poster: 'asset:preview/poster.jpg' }
  for (const caps of [MODERN, {}]) {
    const view = fileView({ file: 'clip.mp4', media }, root, caps)
    assert.match(JSON.stringify(view), /只显示封面/)
    assert.doesNotMatch(JSON.stringify(view), /无声小动图/)
  }
})

test('custom caches leave unrelated files intact even if older than the preview TTL', (t) => {
  const { root, cache, put } = fixture(t)
  const other = join(cache, 'unrelated.jpg')
  writeFileSync(other, 'ordinary file')
  utimesSync(other, 1000, 1000)
  put('p.png', PNG)
  assert.ok(prepareImage(root, 'p.png', cache).asset)
  assert.equal(readFileSync(other, 'utf8'), 'ordinary file')
})

test('an unverified original JPEG is never reused as a successful transcode', (t) => {
  const { root, cache, put } = fixture(t)
  put('malformed.jpg', 'not a valid image')
  const fallback = prepareImage(root, 'malformed.jpg', cache, { canConvert: false })
  assert.ok(fallback.dimsUnknown)
  const rechecked = prepareImage(root, 'malformed.jpg', cache, { canConvert: true, retry: true })
  assert.equal(rechecked.error, 'convert-failed')
})

test('rebuilding a cached picture leaves a dangling cache link untouched', (t) => {
  const { root, cache, put } = fixture(t)
  put('a.png', PNG)
  const path = join(cache, basename(prepareImage(root, 'a.png', cache).asset))
  rmSync(path)
  symlinkSync('missing', path)
  assert.equal(prepareImage(root, 'a.png', cache).error, 'denied')
  assert.ok(lstatSync(path).isSymbolicLink())
})
