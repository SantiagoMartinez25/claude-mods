// Unit tests of the download helper, with an injected fetch and no network.
// Run: node --test plugins/jira/test/download-attachments-test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  MAX_BYTES,
  contentUrl,
  detectType,
  fetchImage,
  fileName,
  isInside,
  prepareFolder,
  readCapped,
  run,
  sanitizeStem,
  validApi,
  writeNew,
} from '../scripts/download-attachments.mjs'

const SITE = 'https://acme.atlassian.net'
const GW = 'https://api.atlassian.com/ex/jira/0b1c2d3e-0000-4000-8000-000000000000'
const AUTH = 'Basic ZmFrZTpmYWtl'

// Synthetic images: only their signatures and a few bytes.
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
const text = s => new TextEncoder().encode(s)
const join = (...parts) => Uint8Array.from(parts.flatMap(p => [...p]))
const GIF = join(text('GIF89a'), [1, 0])
const WEBP = join(text('RIFF'), [0, 0, 0, 0], text('WEBPVP8 '))
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
const PDF = new TextEncoder().encode('%PDF-1.7\n')
const ZIP = Uint8Array.from([0x50, 0x4b, 0x03, 0x04])

function body(bytes, chunk = 4) {
  let at = 0
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close()
      c.enqueue(bytes.slice(at, at + chunk))
      at += chunk
    },
  })
}

function reply(status, bytes = new Uint8Array(), headers = {}) {
  return { status, headers: new Headers(headers), body: body(bytes) }
}

function fakeFetch(map) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    const id = /\/attachment\/content\/(\d+)\?redirect=false$/.exec(url)?.[1]
    const r = map[id]
    if (r instanceof Error) throw r
    return r ?? reply(404)
  }
  return { fetch, calls }
}

function tempWork() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-helper-')))
  const dir = path.join(root, 'fuentes')
  fs.mkdirSync(dir)
  return { root, dir, done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('only the site and the gateway are valid API bases', () => {
  assert.equal(validApi(SITE), true)
  assert.equal(validApi(GW), true)
  for (const bad of [
    'http://acme.atlassian.net',
    'https://acme.atlassian.net/',
    'https://acme.atlassian.net.evil.example',
    'https://evil.example/acme.atlassian.net',
    'https://user@acme.atlassian.net',
    'https://acme.atlassian.net:8443',
    'https://api.atlassian.com/ex/jira/x/../../other',
    'https://api.media.atlassian.com',
    'https://api.atlassian.com/ex/confluence/abc',
    '',
    undefined,
  ])
    assert.equal(validApi(bad), false, String(bad))
  assert.equal(contentUrl(SITE, '10234'), `${SITE}/rest/api/3/attachment/content/10234?redirect=false`)
  assert.throws(() => contentUrl(SITE, '1/../2'), { code: 'BAD_ID' })
  assert.throws(() => contentUrl('https://evil.example', '1'), { code: 'BAD_HOST' })
})

test('types are told by their first bytes alone', () => {
  assert.deepEqual(detectType(PNG), { mime: 'image/png', ext: 'png' })
  assert.deepEqual(detectType(JPEG), { mime: 'image/jpeg', ext: 'jpg' })
  assert.deepEqual(detectType(GIF), { mime: 'image/gif', ext: 'gif' })
  assert.deepEqual(detectType(WEBP), { mime: 'image/webp', ext: 'webp' })
  for (const bad of [SVG, PDF, ZIP, new Uint8Array(), Uint8Array.from([0x4d, 0x5a, 0x90, 0])]) assert.equal(detectType(bad), null)
})

test('file names keep only safe characters and the id first', () => {
  assert.equal(sanitizeStem('image-20260921-141918.png'), 'image-20260921-141918')
  assert.equal(sanitizeStem('Captura de pantalla (2).PNG'), 'Captura-de-pantalla-2')
  assert.equal(sanitizeStem('..\\..\\CLAUDE.md'), 'CLAUDE')
  assert.equal(sanitizeStem('ñandú.jpg'), 'nandu')
  assert.equal(sanitizeStem('???.png'), 'imagen')
  assert.equal(sanitizeStem(''), 'imagen')
  assert.equal(sanitizeStem('a'.repeat(200)).length, 60)
  assert.equal(fileName('100', 'shot.svg', 'png'), '100-shot.png')
  assert.throws(() => fileName('x', 'a', 'png'), { code: 'BAD_ID' })
})

test('containment is strict and case-aware for the platform', () => {
  const base = path.resolve('/work/fuentes')
  assert.equal(isInside(base, path.join(base, 'PROJ-7')), true)
  assert.equal(isInside(base, base), false)
  assert.equal(isInside(base, path.resolve('/work/fuentes-other')), false)
  assert.equal(isInside(base, path.resolve('/work')), false)
})

test('the stream cap fails past the limit whatever Content-Length says', async () => {
  assert.equal((await readCapped(body(PNG), PNG.length)).length, PNG.length)
  await assert.rejects(readCapped(body(PNG), PNG.length - 1), { code: 'TOO_LARGE' })
  const { fetch } = fakeFetch({ 1: reply(200, PNG, { 'content-length': '3' }) })
  await assert.rejects(fetchImage({ fetch, api: SITE, auth: AUTH, id: '1', maxBytes: 8 }), { code: 'TOO_LARGE' })
  const big = fakeFetch({ 2: reply(200, PNG, { 'content-length': String(MAX_BYTES + 1) }) })
  await assert.rejects(fetchImage({ fetch: big.fetch, api: SITE, auth: AUTH, id: '2', maxBytes: MAX_BYTES }), { code: 'TOO_LARGE' })
})

test('one GET, no redirects, a timeout, and codes instead of messages', async () => {
  const { fetch, calls } = fakeFetch({
    1: reply(200, PNG),
    2: reply(303),
    3: reply(403),
    4: Object.assign(new TypeError('fetch failed https://acme.atlassian.net/x'), { cause: new Error('unexpected redirect') }),
    5: new TypeError('fetch failed'),
    6: reply(200, SVG),
  })
  const got = await fetchImage({ fetch, api: GW, auth: AUTH, id: '1', maxBytes: 100 })
  assert.equal(got.type.mime, 'image/png')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'error')
  assert.ok(calls[0].init.signal instanceof AbortSignal)
  assert.equal(calls[0].init.headers.Authorization, AUTH)
  const code = async id => fetchImage({ fetch, api: GW, auth: AUTH, id, maxBytes: 100 }).then(() => 'ok', e => e.code)
  assert.equal(await code('2'), 'REDIRECT_REFUSED')
  assert.equal(await code('3'), 'HTTP_403')
  assert.equal(await code('4'), 'REDIRECT_REFUSED')
  assert.equal(await code('5'), 'NETWORK_ERROR')
  assert.equal(await code('6'), 'NOT_AN_IMAGE')
})

test('the issue subfolder is made once, inside the checked folder, and never through a link', () => {
  const w = tempWork()
  try {
    const sub = prepareFolder(w.root, w.dir, 'PROJ-7')
    assert.equal(path.basename(sub), 'PROJ-7')
    assert.equal(prepareFolder(w.root, w.dir, 'PROJ-7'), sub) // exists: reused
    assert.throws(() => prepareFolder(w.root, w.dir, '..'), { code: 'BAD_FOLDER' })
    assert.throws(() => prepareFolder(w.root, w.dir, 'proj-7/x'), { code: 'BAD_FOLDER' })
    assert.throws(() => prepareFolder(w.root, path.join(w.root, 'missing'), 'PROJ-7'))
    // A folder outside the working directory.
    const other = tempWork()
    try {
      assert.throws(() => prepareFolder(w.root, other.dir, 'PROJ-7'), { code: 'UNSAFE_FOLDER' })
    } finally {
      other.done()
    }
    // A link where the issue subfolder goes (a junction on Windows needs no rights).
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-out-'))
    let linked = false
    try {
      fs.symlinkSync(outside, path.join(w.dir, 'PROJ-8'), 'junction')
      linked = true
    } catch {
      // links not allowed on this machine: nothing to test
    }
    if (linked) assert.throws(() => prepareFolder(w.root, w.dir, 'PROJ-8'), { code: 'UNSAFE_FOLDER' })
    fs.rmSync(outside, { recursive: true, force: true })
  } finally {
    w.done()
  }
})

test('an existing file is never replaced', () => {
  const w = tempWork()
  try {
    const target = writeNew(w.dir, '1-a.png', PNG)
    assert.deepEqual([...fs.readFileSync(target)], [...PNG])
    assert.throws(() => writeNew(w.dir, '1-a.png', JPEG), { code: 'FILE_EXISTS' })
    assert.deepEqual([...fs.readFileSync(target)], [...PNG])
    assert.throws(() => writeNew(w.dir, '../x.png', PNG), { code: 'BAD_NAME' })
  } finally {
    w.done()
  }
})

test('run writes valid images with the detected extension and reports the rest by code', async () => {
  const w = tempWork()
  try {
    const { fetch, calls } = fakeFetch({ 1: reply(200, PNG), 2: reply(200, JPEG), 3: reply(200, SVG), 4: reply(200, PDF), 5: reply(401) })
    const out = await run(
      {
        api: SITE,
        auth: AUTH,
        root: w.root,
        dir: w.dir,
        sub: 'PROJ-7',
        items: [
          { id: '1', name: 'shot.png' },
          { id: '2', name: 'foto.png' }, // a JPEG named .png: written as .jpg
          { id: '3', name: 'logo.png' },
          { id: '4', name: 'doc.png' },
          { id: '5', name: 'x.png' },
          { id: '6/../7', name: 'y.png' },
        ],
      },
      { fetch },
    )
    assert.equal(out.ok, true)
    assert.deepEqual(out.results, [
      { id: '1', ok: true, file: '1-shot.png', mime: 'image/png', bytes: PNG.length },
      { id: '2', ok: true, file: '2-foto.jpg', mime: 'image/jpeg', bytes: JPEG.length },
      { id: '3', ok: false, code: 'NOT_AN_IMAGE' },
      { id: '4', ok: false, code: 'NOT_AN_IMAGE' },
      { id: '5', ok: false, code: 'HTTP_401' },
      { id: '6/../7', ok: false, code: 'BAD_ID' },
    ])
    assert.deepEqual(fs.readdirSync(path.join(w.dir, 'PROJ-7')).sort(), ['1-shot.png', '2-foto.jpg'])
    assert.equal(calls.length, 5)
    assert.ok(calls.every(c => c.url.startsWith(`${SITE}/rest/api/3/attachment/content/`)))
    // The answer never carries the credential.
    assert.equal(JSON.stringify(out).includes(AUTH), false)
    // Asked again: the file exists and is kept.
    const again = await run({ api: SITE, auth: AUTH, root: w.root, dir: w.dir, sub: 'PROJ-7', items: [{ id: '1', name: 'shot.png' }] }, { fetch })
    assert.deepEqual(again.results, [{ id: '1', ok: false, code: 'FILE_EXISTS' }])
    assert.equal(calls.length, 5) // not downloaded again
  } finally {
    w.done()
  }
})

test('run refuses a bad host, too many items, or no credential before any request', async () => {
  const w = tempWork()
  try {
    const { fetch, calls } = fakeFetch({})
    const base = { api: SITE, auth: AUTH, root: w.root, dir: w.dir, sub: 'PROJ-7', items: [{ id: '1' }] }
    assert.deepEqual(await run({ ...base, api: 'https://evil.example' }, { fetch }), { ok: false, code: 'BAD_HOST' })
    assert.deepEqual(await run({ ...base, auth: '' }, { fetch }), { ok: false, code: 'NO_AUTH' })
    assert.deepEqual(await run({ ...base, items: Array.from({ length: 11 }, (_, i) => ({ id: String(i + 1) })) }, { fetch }), { ok: false, code: 'BAD_ITEMS' })
    assert.deepEqual(await run({ ...base, dir: path.join(w.root, 'nope') }, { fetch }), { ok: false, code: 'UNSAFE_FOLDER' })
    assert.equal(calls.length, 0)
  } finally {
    w.done()
  }
})
