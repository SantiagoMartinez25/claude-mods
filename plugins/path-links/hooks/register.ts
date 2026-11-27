import type { Register, SessionMessage } from 'claude-code'

// Turns local paths in assistant replies into file:// markdown links, so the
// terminal opens them on ctrl+click: a folder in Explorer, a file in the app
// Windows associates with it.
//
// Three parts:
// 1. A ledger of the paths this session has used. It is fed incrementally from
//    the session's rows (tool inputs, tool results, messages): every absolute
//    path (Windows or Git Bash spelling), and every relative path a shell
//    command printed after `cd`-ing somewhere, joined to that folder. Paths are
//    indexed by their trailing segments: "mercado.md", "notas/mercado.md", ...
// 2. One pass over each reply, word by word, trying the longest span first:
//    a path written in full, a path relative to the list folder it sits under
//    or the working directory, or a name the ledger knows.
// 3. A name links only when exactly one existing file or folder matches.
//    Names without an extension need a hyphen or underscore and must be a
//    folder: a skill folder, or one the ledger knows.
//
// Drawing does map lookups and a capped number of cached stats, never a
// rescan of the history.

type Kind = 'file' | 'dir'
type Hit = { abs: string; kind: Kind }
type Ctx = { cwd: string; root: string; home: string }
type Word = { start: number; end: number }

const STAT_MS = 30_000
const CATCHUP_MS = 1_000
const RENDER_MS = 1_500
const MAX_STATS = 60
const MAX_SPAN_WORDS = 8
const SUFFIX_DEPTH = 3
const MAX_PER_KEY = 16
const MAX_KEYS = 300_000
const MAX_STRING = 200_000

// ---------------------------------------------------------------- helpers

const ABS_START = /^(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~[\\/])/
const HAS_EXT = /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/
const HYPHENATED = /^[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+$/u
const LEAD = /^[`"'(«¿¡*_\[]+/u
const TRAIL = /[`"'),.;:!?»*_…\]]+$/u
const PROTECTED = /\[[^\]\n]*\]\([^)\n]*\)|<[a-z][\w+.-]*:[^>\s]*>|\b[a-z][\w+.-]*:\/\/\S+/giu
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+/
const FENCE = /^\s*(?:```|~~~)/
const CD = /\b(?:cd|Set-Location|pushd)\s+(?:-LiteralPath\s+|-Path\s+)?("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g
// Absolute runs: the class has no quantified group after it, so no backtracking.
const ABS_RUN = /(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~[\\/])[^\n"'`<>|*?]*/g

const isPathLike = (s: string): boolean => /[\\/]/.test(s) || HAS_EXT.test(s)
const fromBash = (p: string): string => p.replace(/^\/([A-Za-z])\//, (_, d: string) => `${d.toUpperCase()}:/`)
const keyOf = (s: string): string => s.normalize('NFC').toLowerCase()

const normalize = (p: string): string => {
  const parts = p.normalize('NFC').replace(/\\/g, '/').split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '.' || (part === '' && out.length > 0)) continue
    if (part === '..' && out.length > 1) out.pop()
    else out.push(part)
  }
  return out.join('/')
}

const toAbs = (raw: string, home: string): string | null => {
  let p = fromBash(raw.trim().replace(/^["']|["']$/g, ''))
  if (/^~[\\/]/.test(p)) p = home + p.slice(1)
  return /^[A-Za-z]:[\\/]/.test(p) ? normalize(p) : null
}

const toUrl = (abs: string, kind: Kind): string => {
  const segs = normalize(abs)
    .split('/')
    .map((s, i) =>
      i === 0 && /^[A-Za-z]:$/.test(s)
        ? s
        : // Parentheses would end the markdown link; encodeURIComponent keeps them.
          encodeURIComponent(s).replace(/[()!'*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
  return `file:///${segs.join('/').replace(/^\/+/, '')}${kind === 'dir' ? '/' : ''}`
}

const escapeLabel = (s: string): string => s.replace(/([\[\]])/g, '\\$1')

// ---------------------------------------------------------------- ledger

// Two generations: keys land in `suffixes`; when it fills, it becomes `older`
// and the generation before is dropped whole, so a long session keeps what it
// used lately at a constant cost per path.
// A key holds one path as a plain string (the common case, and the cheap one)
// or several as an array.
type Paths = string | string[]
const ledger = {
  suffixes: new Map<string, Paths>(),
  older: new Map<string, Paths>(),
  version: 0,
  lastUuid: undefined as string | undefined,
  baseByTool: new Map<string, string>(),
  // Paths a file tool was called on (file_path, notebook_path): the strongest
  // evidence of which file a name means.
  touched: new Set<string>(),
  at: 0,
}
let catchingUp: Promise<void> | null = null

const pathsOf = (key: string): readonly string[] => {
  const v = ledger.suffixes.get(key) ?? ledger.older.get(key)
  return v === undefined ? [] : typeof v === 'string' ? [v] : v
}

const remember = (abs: string) => {
  const segs = abs.split('/')
  for (let i = Math.max(1, segs.length - SUFFIX_DEPTH); i < segs.length; i++) {
    const key = keyOf(segs.slice(i).join('/'))
    if (!key) continue
    let v = ledger.suffixes.get(key)
    if (v === undefined) {
      if (ledger.suffixes.size >= MAX_KEYS) {
        ledger.older = ledger.suffixes
        ledger.suffixes = new Map()
      }
      v = ledger.older.get(key)
    }
    if (v === abs || (Array.isArray(v) && (v.includes(abs) || v.length >= MAX_PER_KEY))) {
      if (!ledger.suffixes.has(key)) ledger.suffixes.set(key, v)
      continue
    }
    ledger.suffixes.set(key, v === undefined ? abs : typeof v === 'string' ? [v, abs] : [...v, abs])
    ledger.version++
  }
}

// Every absolute spelling in a text; a run that carries prose after the path
// is also kept cut at each of its last few spaces.
const rememberAbsolute = (text: string, home: string) => {
  for (const m of text.matchAll(ABS_RUN)) {
    const before = text[(m.index ?? 0) - 1]
    if (before !== undefined && !/[\s"'`(=]/.test(before)) continue
    // No ":" past the drive letter belongs to a Windows path: grep's
    // "path:12: text" ends the path there.
    const run = m[0]
    const colon = run.indexOf(':', /^[A-Za-z]:/.test(run) ? 2 : 0)
    let abs = toAbs((colon === -1 ? run : run.slice(0, colon)).replace(/[\s.,;:)]+$/, ''), home)
    if (!abs) continue
    remember(abs)
    for (let i = 0; i < 4; i++) {
      const tail = abs.slice(abs.lastIndexOf('/') + 1)
      const space = tail.lastIndexOf(' ')
      if (space <= 0) break
      abs = abs.slice(0, abs.length - tail.length + space).replace(/[.,;:]+$/, '')
      remember(abs)
    }
  }
}

// Relative paths a command printed or named, joined to where it ran: every
// chunk holding a separator and ending in an extension, from each word start.
const rememberRelative = (text: string, base: string) => {
  for (const line of text.split('\n')) {
    if (line.length > 2000 || !/[\\/]/.test(line)) continue
    for (const chunk of line.split(/[\t"'`|<>*?]|: /)) {
      const c = chunk.trim().replace(/[.,;:)]+$/, '')
      if (!/[\\/]/.test(c) || !HAS_EXT.test(c) || ABS_START.test(c) || c.length > 300) continue
      const words = c.split(' ')
      for (let w = 0; w < words.length && w < 6; w++) {
        const rel = words.slice(w).join(' ')
        if (/^[\\/]/.test(rel)) continue
        remember(normalize(`${base}/${rel}`))
      }
    }
  }
}

const strings = (v: unknown, out: string[], depth = 0): void => {
  if (depth > 6 || out.length > 5_000) return
  if (typeof v === 'string') out.push(v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v)
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out, depth + 1)
}

const ingest = (row: SessionMessage, ctx: Ctx) => {
  const texts: string[] = []
  strings(row.text, texts)
  for (const use of row.toolUses ?? []) {
    const input: string[] = []
    strings(use.input, input)
    const output: string[] = []
    strings(use.text, output)
    for (const t of [...input, ...output]) rememberAbsolute(t, ctx.home)
    for (const field of ['file_path', 'notebook_path']) {
      const v = use.input[field]
      const abs = typeof v === 'string' ? toAbs(v, ctx.home) : null
      if (abs && ledger.touched.size < 50_000 && !ledger.touched.has(keyOf(abs))) {
        ledger.touched.add(keyOf(abs))
        ledger.version++
      }
    }

    // Where the call ran: its last cd, its `path` argument, else the cwd.
    let base: string | null = null
    const command = typeof use.input.command === 'string' ? use.input.command : ''
    for (const m of command.matchAll(CD)) base = toAbs(m[1] ?? '', ctx.home) ?? base
    if (!base && typeof use.input.path === 'string') base = toAbs(use.input.path, ctx.home)
    base ??= ctx.cwd ? normalize(ctx.cwd) : null
    if (base) {
      ledger.baseByTool.set(use.tool_use_id, base)
      for (const t of [command, ...output]) rememberRelative(t, base)
    }
  }
  for (const res of row.toolResults ?? []) {
    const out: string[] = []
    strings(res.text, out)
    const base = ledger.baseByTool.get(res.tool_use_id)
    for (const t of out) {
      rememberAbsolute(t, ctx.home)
      if (base) rememberRelative(t, base)
    }
  }
  for (const t of texts) rememberAbsolute(t, ctx.home)
}

type ReadRows = (args: { last: number } | { after: string }) => Promise<SessionMessage[] | { deny: string }>

// Reads only the rows added since the last read; all of them the first time
// (or after a compaction moved the anchor away).
const catchUp = async (read: ReadRows, ctx: Ctx) => {
  if (Date.now() - ledger.at < CATCHUP_MS) return
  catchingUp ??= (async () => {
    let rows = ledger.lastUuid
      ? await read({ after: ledger.lastUuid }).catch(() => ({ deny: 'failed' }))
      : null
    if (!Array.isArray(rows)) rows = await read({ last: 4096 }).catch(() => [])
    if (!Array.isArray(rows)) rows = []
    for (const row of rows) ingest(row, ctx)
    const last = rows[rows.length - 1]
    if (last?.uuid) ledger.lastUuid = last.uuid
    ledger.at = Date.now()
  })().finally(() => {
    catchingUp = null
  })
  await catchingUp
}

// ---------------------------------------------------------------- drawing

const statCache = new Map<string, { kind: Kind | null; at: number }>()
const textCache = new Map<string, string>()

export const register: Register = on => {
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isSummary) return next(e)
    const text = e.props.text
    if (!/[\\/.\-_]/.test(text)) return next(e)

    const ctx: Ctx = {
      cwd: await $.session.cwd(),
      root: await $.session.root().catch(() => ''),
      home: (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '',
    }
    await catchUp(args => ("after" in args ? $.session.messages({ after: args.after }) : $.session.messages({ last: args.last })), ctx)

    const cacheKey = `${ctx.cwd}\n${ledger.version}\n${text}`
    const cached = textCache.get(cacheKey)
    if (cached !== undefined) return next({ ...e, props: { ...e.props, text: cached } })

    const deadline = Date.now() + RENDER_MS
    let budget = MAX_STATS
    let isCut = false

    const kindOf = async (abs: string): Promise<Kind | null> => {
      const key = keyOf(abs)
      const hit = statCache.get(key)
      if (hit && Date.now() - hit.at < STAT_MS) return hit.kind
      if (budget <= 0 || Date.now() > deadline) {
        isCut = true
        return null
      }
      budget--
      const kind = await $.fs
        .stat(abs)
        .then(s => (s.kind === 'dir' ? 'dir' : s.kind === 'file' ? 'file' : null))
        .catch(() => null)
      statCache.set(key, { kind, at: Date.now() })
      return kind
    }

    const first = async (paths: string[]): Promise<Hit | null> => {
      for (const abs of paths) {
        const kind = await kindOf(abs)
        if (kind) return { abs, kind }
      }
      return null
    }

    // The ledger's paths for a name: the one existing match; among several,
    // the one the session read, edited or wrote with a file tool, if only
    // one was; else nothing.
    const fromLedger = async (core: string, onlyDir: boolean): Promise<Hit | null> => {
      const key = keyOf(core.replace(/\\/g, '/').replace(/\/+$/, ''))
      const set = pathsOf(key)
      if (set.length === 0) return null
      const found: Hit[] = []
      for (const abs of set) {
        const kind = await kindOf(abs)
        if (kind && (!onlyDir || kind === 'dir')) found.push({ abs, kind })
      }
      if (found.length === 1) return found[0]!
      const touched = found.filter(h => ledger.touched.has(keyOf(h.abs)))
      return touched.length === 1 ? touched[0]! : null
    }

    const resolveSpan = async (core: string, isSingle: boolean, parentDir?: string): Promise<Hit | null> => {
      if (!core || core.length > 400 || core.includes('<')) return null
      // A lone "/" (a division), "." or ".." names no file: it would link the cwd.
      if (!/[\p{L}\p{N}]/u.test(core)) return null
      if (ABS_START.test(core)) {
        const abs = toAbs(core, ctx.home)
        return abs ? first([abs]) : null
      }
      // "/1", "/n", "/api/x", "/init": a route, a command or an index, never a
      // path under the cwd (Git Bash "/c/..." is handled above).
      if (/^[\\/]/.test(core)) return null
      if (isSingle && isPathLike(core)) {
        const rel = core.replace(/\\/g, '/')
        const bases = [parentDir, ctx.cwd, ctx.root].filter((b): b is string => !!b)
        const direct = await first([...new Set(bases.map(b => normalize(`${b}/${rel}`)))])
        if (direct) return direct
        return fromLedger(core, false)
      }
      if (isSingle && HYPHENATED.test(core)) {
        const skills = [ctx.cwd, ctx.root, ctx.home]
          .filter(Boolean)
          .map(d => normalize(`${d}/.claude/skills/${core}`))
        const skill = await first([...new Set(skills)])
        if (skill?.kind === 'dir') return skill
        return fromLedger(core, true)
      }
      // Several words: only a name the ledger knows ends in an extension or a slash.
      if (!isSingle && (HAS_EXT.test(core) || /[\\/]$/.test(core))) return fromLedger(core, false)
      return null
    }

    const linkLine = async (line: string, parentDir: string | undefined, onDir: (abs: string) => void) => {
      const words: Word[] = [...line.matchAll(/\S+/g)].map(m => ({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length }))
      const isProtected = new Array<boolean>(words.length).fill(false)
      for (const m of line.matchAll(PROTECTED)) {
        const s = m.index ?? 0
        const t = s + m[0].length
        words.forEach((w, k) => {
          if (w.start < t && w.end > s) isProtected[k] = true
        })
      }
      let out = ''
      let copied = 0
      let isFirstPath = true
      for (let i = 0; i < words.length; i++) {
        if (isProtected[i]) continue
        let linked = false
        const maxJ = Math.min(words.length - 1, i + MAX_SPAN_WORDS - 1)
        for (let j = maxJ; j >= i && !linked; j--) {
          if (isProtected.slice(i, j + 1).some(Boolean)) continue
          const raw = line.slice(words[i]!.start, words[j]!.end)
          const lead = LEAD.exec(raw)?.[0] ?? ''
          let core = raw.slice(lead.length)
          const trail = TRAIL.exec(core)?.[0] ?? ''
          core = core.slice(0, core.length - trail.length)
          // A trailing ")" belongs to the path when the path opened one.
          if (trail.startsWith(')') && core.includes('(') && !core.includes(')')) core += ')'
          const tail = raw.slice(lead.length + core.length)
          const hit = await resolveSpan(core, i === j, parentDir)
          if (!hit) continue
          if (isFirstPath && hit.kind === 'dir') onDir(hit.abs)
          isFirstPath = false
          const isCode = lead.endsWith('`') && tail.startsWith('`')
          const label = isCode ? `\`${core}\`` : escapeLabel(core)
          out += line.slice(copied, words[i]!.start)
          out += (isCode ? lead.slice(0, -1) : lead) + `[${label}](${toUrl(hit.abs, hit.kind)})` + (isCode ? tail.slice(1) : tail)
          copied = words[j]!.end
          i = j
          linked = true
        }
      }
      return out + line.slice(copied)
    }

    const lines = text.split('\n')
    const dirs: { indent: number; dir: string }[] = []
    let inFence = false
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ''
      if (FENCE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence || line.length > 2000 || !/[\\/.\-_]/.test(line)) continue
      const item = LIST_ITEM.exec(line)
      const indent = item ? (item[1] ?? '').replace(/\t/g, '    ').length : -1
      if (item) while (dirs.length && dirs[dirs.length - 1]!.indent >= indent) dirs.pop()
      else if (line.trim() === '' || !/^\s/.test(line)) dirs.length = 0
      const parentDir = dirs.length ? dirs[dirs.length - 1]!.dir : undefined
      // Only a list item's first path names the folder its children sit in.
      lines[i] = await linkLine(line, parentDir, dir => {
        if (item) dirs.push({ indent, dir })
      })
    }

    const linked = lines.join('\n')
    // A drawing cut short by the budget is not kept: the next one finishes it.
    if (!isCut) {
      if (textCache.size > 500) textCache.clear()
      textCache.set(cacheKey, linked)
    }
    return next({ ...e, props: { ...e.props, text: linked } })
  })
}
