// Downloads Jira attachment images to a folder the jira mod already checked.
// The mod cannot handle binary bodies ($.http.fetch returns text, $.fs.write
// writes text), so it starts this script with node, by argv and without a shell.
//
// Input: one JSON object on stdin (never argv or env, because it carries the
// Authorization header). Output: one JSON object on stdout with what was
// written or why not. The script never echoes its input, never prints a URL or
// a header, and writes nothing to stderr on purpose.
//
// What it enforces, again, whatever the mod sent:
// - GET only, to <api>/rest/api/3/attachment/content/<id>?redirect=false, where
//   <api> is https://<site>.atlassian.net or https://api.atlassian.com/ex/jira/<cloudId>;
//   redirects are refused and every request has a timeout;
// - at most MAX_ITEMS files, each at most its byte cap, counted while reading;
// - only PNG, JPEG, GIF and WebP, told by their first bytes; the extension
//   written follows the detected type;
// - the folder must be a real folder (no link) inside the working directory;
//   the issue subfolder is the only folder it creates; files are created with
//   exclusive create, so nothing is ever replaced;
// - nothing is written unless the whole body was read and passed the checks.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const MAX_ITEMS = 10
export const MAX_BYTES = 10 * 1024 * 1024
export const TIMEOUT_MS = 30_000

const SITE_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/
const GATEWAY_RE = /^https:\/\/api\.atlassian\.com\/ex\/jira\/[A-Za-z0-9-]{1,64}$/
const ID_RE = /^\d{1,20}$/
const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/

/** Whether `api` is exactly one of the two Jira Cloud bases the mod may use. */
export function validApi(api) {
  return typeof api === 'string' && (SITE_RE.test(api) || GATEWAY_RE.test(api))
}

export function contentUrl(api, id) {
  if (!validApi(api)) throw new HelperError('BAD_HOST')
  if (!ID_RE.test(String(id))) throw new HelperError('BAD_ID')
  return `${api}/rest/api/3/attachment/content/${id}?redirect=false`
}

const startsWith = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x)
const ascii = s => [...s].map(c => c.charCodeAt(0))

/** The image type told by the first bytes, or null: never by name or Content-Type. */
export function detectType(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: 'png' }
  if (startsWith(b, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' }
  if (startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a'))) return { mime: 'image/gif', ext: 'gif' }
  if (startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8)) return { mime: 'image/webp', ext: 'webp' }
  return null
}

/** A file name stem from Jira's name: ASCII letters, digits, '_' and '-', at most 60. */
export function sanitizeStem(name) {
  const stem = String(name ?? '').replace(/\.[^.]*$/, '')
  const clean = stem
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 60)
    .replace(/[-_]+$/, '')
  return clean || 'imagen'
}

export function fileName(id, name, ext) {
  if (!ID_RE.test(String(id))) throw new HelperError('BAD_ID')
  return `${id}-${sanitizeStem(name)}.${ext}`
}

const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p)

/** Whether `child` is strictly inside `parent` (both real, absolute paths). */
export function isInside(parent, child) {
  const rel = path.relative(norm(parent), norm(child))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const same = (a, b) => norm(path.resolve(a)) === norm(path.resolve(b))

/** Reads a body stream, failing as soon as it passes `max` bytes (Content-Length is not trusted). */
export async function readCapped(body, max) {
  if (!body || typeof body.getReader !== 'function') throw new HelperError('NO_BODY')
  const reader = body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => undefined)
      throw new HelperError('TOO_LARGE')
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

export class HelperError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

/** One attachment's bytes and type, or a HelperError with a stable code. */
export async function fetchImage({ fetch, api, auth, id, maxBytes, timeoutMs = TIMEOUT_MS }) {
  const url = contentUrl(api, id)
  let res
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: auth, Accept: 'image/png, image/jpeg, image/gif, image/webp' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    // The message may name the URL; only a code leaves this script.
    const why = `${err?.name ?? ''} ${err?.cause?.message ?? err?.message ?? ''}`
    if (/redirect/i.test(why)) throw new HelperError('REDIRECT_REFUSED')
    if (/timeout|abort/i.test(why)) throw new HelperError('TIMEOUT')
    throw new HelperError('NETWORK_ERROR')
  }
  if (res.status !== 200) {
    await res.body?.cancel?.().catch(() => undefined)
    throw new HelperError(res.status >= 300 && res.status < 400 ? 'REDIRECT_REFUSED' : `HTTP_${res.status}`)
  }
  const declared = Number(res.headers?.get?.('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel?.().catch(() => undefined)
    throw new HelperError('TOO_LARGE')
  }
  const bytes = await readCapped(res.body, maxBytes)
  const type = detectType(bytes)
  if (!type) throw new HelperError('NOT_AN_IMAGE')
  return { bytes, type }
}

/** The issue subfolder inside `dir`, made if missing: no link anywhere, real path inside `root`. */
export function prepareFolder(root, dir, sub, io = fs) {
  if (typeof root !== 'string' || typeof dir !== 'string' || !path.isAbsolute(root) || !path.isAbsolute(dir)) throw new HelperError('BAD_FOLDER')
  if (!KEY_RE.test(String(sub))) throw new HelperError('BAD_FOLDER')
  const realRoot = io.realpathSync.native(root)
  const st = io.lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) throw new HelperError('UNSAFE_FOLDER')
  const realDir = io.realpathSync.native(dir)
  if (!same(realDir, dir) || !isInside(realRoot, realDir)) throw new HelperError('UNSAFE_FOLDER')
  const target = path.join(realDir, sub)
  try {
    io.mkdirSync(target) // not recursive: only this one folder
  } catch (err) {
    if (err?.code !== 'EEXIST') throw new HelperError('FOLDER_NOT_CREATED')
  }
  const sst = io.lstatSync(target)
  if (sst.isSymbolicLink() || !sst.isDirectory()) throw new HelperError('UNSAFE_FOLDER')
  const realTarget = io.realpathSync.native(target)
  if (!same(realTarget, target) || !isInside(realDir, realTarget)) throw new HelperError('UNSAFE_FOLDER')
  return realTarget
}

/** Writes a new file in `folder`; an existing name is never replaced. */
export function writeNew(folder, name, bytes, io = fs) {
  if (name !== path.basename(name)) throw new HelperError('BAD_NAME')
  const target = path.join(folder, name)
  if (!isInside(folder, target)) throw new HelperError('BAD_NAME')
  let fd
  try {
    fd = io.openSync(target, 'wx')
  } catch (err) {
    throw new HelperError(err?.code === 'EEXIST' ? 'FILE_EXISTS' : 'WRITE_FAILED')
  }
  try {
    io.writeSync(fd, bytes)
  } finally {
    io.closeSync(fd)
  }
  return target
}

/** The whole job: input as the mod sends it, an injectable fetch and file system. */
export async function run(input, deps = {}) {
  const fetch = deps.fetch ?? globalThis.fetch
  const io = deps.fs ?? fs
  const items = Array.isArray(input?.items) ? input.items : []
  if (!validApi(input?.api)) return { ok: false, code: 'BAD_HOST' }
  if (typeof input?.auth !== 'string' || !input.auth) return { ok: false, code: 'NO_AUTH' }
  if (!items.length || items.length > MAX_ITEMS) return { ok: false, code: 'BAD_ITEMS' }
  let folder
  try {
    folder = prepareFolder(input.root, input.dir, input.sub, io)
  } catch (err) {
    return { ok: false, code: err instanceof HelperError ? err.code : 'UNSAFE_FOLDER' }
  }
  const results = []
  for (const item of items) {
    const id = String(item?.id ?? '')
    const maxBytes = Math.min(MAX_BYTES, Math.max(1, Math.floor(Number(item?.maxBytes) || MAX_BYTES)))
    try {
      if (!ID_RE.test(id)) throw new HelperError('BAD_ID')
      // Already downloaded (any type): not asked again, and never replaced.
      if (io.readdirSync(folder).some(n => n.startsWith(`${id}-`))) throw new HelperError('FILE_EXISTS')
      const { bytes, type } = await fetchImage({ fetch, api: input.api, auth: input.auth, id, maxBytes, timeoutMs: deps.timeoutMs })
      const name = fileName(id, item?.name, type.ext)
      writeNew(folder, name, bytes, io)
      results.push({ id, ok: true, file: name, mime: type.mime, bytes: bytes.byteLength })
    } catch (err) {
      results.push({ id, ok: false, code: err instanceof HelperError ? err.code : 'FAILED' })
    }
  }
  return { ok: true, results }
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

async function main() {
  let input
  try {
    input = JSON.parse(await readStdin())
  } catch {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'BAD_INPUT' })}\n`)
    process.exitCode = 2
    return
  }
  let out
  try {
    out = await run(input)
  } catch {
    out = { ok: false, code: 'FAILED' }
  }
  process.stdout.write(`${JSON.stringify(out)}\n`)
  process.exitCode = out.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
