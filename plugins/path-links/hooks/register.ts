import type { Register } from 'claude-code'

// Turns local paths in assistant replies into file:// markdown links, so the
// terminal opens them on ctrl+click: a folder in Explorer, a file in the app
// Windows associates with it. A path is linked only when it exists.
//
// A path is resolved, in order: as written (absolute or ~/), under the folder
// of the list item it is nested in, under the session's working directory or
// project root, and last against the paths this session has already seen
// (tool inputs, tool results, messages): "Mercado.md" links to the one
// absolute path ending in it that the conversation mentioned. Two different
// matches link nothing.

type Kind = 'file' | 'dir'
type Hit = { abs: string; kind: Kind }
type Ctx = { cwd: string; root: string; home: string }

const STAT_MS = 30_000
const CORPUS_MS = 3_000
const MAX_STRING = 200_000
const statCache = new Map<string, { kind: Kind | null; at: number }>()
const textCache = new Map<string, string>()
let corpus = { text: '', lower: '', at: 0, bases: [] as string[] }
const MAX_STATS = 300

// An absolute spelling, Windows (C:\ or C:/) or Git Bash (/c/).
const ABS_START = /(?:^|(?<=[\s"'`(=]))(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|~[\\/])/g
const fromBash = (p: string): string => p.replace(/^\/([A-Za-z])\//, (_, d: string) => `${d.toUpperCase()}:/`)

// The folders the session worked in: where it cd'd, and the folders (and the
// two above them) of every absolute path it wrote or read.
const basesOf = (text: string, home: string): string[] => {
  const seen = new Map<string, number>()
  const add = (raw: string, at: number) => {
    let p = fromBash(raw.trim().replace(/^["']|["']$/g, ''))
    if (/^~[\\/]/.test(p)) p = home + p.slice(1)
    if (!/^[A-Za-z]:[\\/]/.test(p)) return
    p = normalize(p)
    const parts = p.split('/')
    const looksFile = /\.[A-Za-z0-9]{1,8}$/.test(parts[parts.length - 1] ?? '')
    if (!looksFile) seen.set(p.toLowerCase() + '\0' + p, at)
    for (let up = 1; up <= 3 && parts.length - up > 2; up++) {
      const dir = parts.slice(0, parts.length - up).join('/')
      seen.set(dir.toLowerCase() + '\0' + dir, at)
    }
  }
  for (const m of text.matchAll(/\b(?:cd|Set-Location|pushd)\s+(?:-LiteralPath\s+|-Path\s+)?("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g))
    add(m[1] ?? '', m.index ?? 0)
  for (const m of text.matchAll(/(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/)[^\n"'`<>|*?:]*/g)) {
    const before = text[(m.index ?? 0) - 1]
    if (before !== undefined && !/[\s"'`(=]/.test(before)) continue
    add(m[0].replace(/[\s.,;]+$/, ''), m.index ?? 0)
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k.split('\0')[1]!)
}

// A link, an autolink or a URL: left exactly as written.
const PROTECTED = /\[[^\]]*\]\([^)]*\)|<[a-z][\w+.-]*:[^>\s]*>|\b[a-z][\w+.-]*:\/\/\S+/giu
// A code span, or a bare path-looking run (absolute paths may hold spaces).
const CANDIDATE =
  /`([^`\n]+)`|((?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/])[^\s`'"()<>|*?\[\]]+(?: [^\s`'"()<>|*?\[\]:]+)*|[\p{L}\p{N}_@.-]+(?:[\\/][\p{L}\p{N}_@. -]*[\p{L}\p{N}_@.-])*[\\/]?)/gu
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+/
const FENCE = /^\s*(```|~~~)/
const TRAILING = /[.,;:!?]+$/u
// Up to six plain words right before a name: "Mercados e Instrumentos " + "Financieros.md".
const WORDS_BEFORE = /((?:[^\s`\[\]()<>|*?"]+ ){1,6})$/u
const NAME_CHAR = /[\p{L}\p{N}_.-]/u
const BAD_IN_PREFIX = /[\n"'`<>|*?]|\]\(/

const isPathLike = (s: string): boolean => /[\\/]/.test(s) || /\.[A-Za-z0-9]{1,8}$/.test(s)

const normalize = (p: string): string => {
  const parts = p.replace(/\\/g, '/').split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '.' || (part === '' && out.length > 0)) continue
    if (part === '..' && out.length > 1) out.pop()
    else out.push(part)
  }
  return out.join('/')
}

const isAbsolute = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]/.test(p)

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

// Every string in a value, depth-first: tool inputs and results are records.
const strings = (v: unknown, out: string[], depth = 0): void => {
  if (depth > 6 || out.length > 20_000) return
  if (typeof v === 'string') out.push(v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v)
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out, depth + 1)
}

export const register: Register = on => {
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isSummary) return next(e)
    const text = e.props.text
    if (!/[\\/.]/.test(text)) return next(e)

    const ctx: Ctx = {
      cwd: await $.session.cwd(),
      root: await $.session.root().catch(() => ''),
      home: (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '',
    }

    // What this session has seen, as one searchable text.
    if (Date.now() - corpus.at > CORPUS_MS) {
      const rows = await $.session.messages().catch(() => [])
      const parts: string[] = []
      for (const row of rows) {
        strings(row.text, parts)
        for (const use of row.toolUses ?? []) {
          strings(use.input, parts)
          strings(use.text, parts)
        }
        for (const res of row.toolResults ?? []) strings(res.text, parts)
      }
      const joined = parts.join('\n')
      corpus = { text: joined, lower: joined.toLowerCase(), at: Date.now(), bases: basesOf(joined, ctx.home) }
    }

    const cacheKey = `${ctx.cwd}\n${corpus.text.length}\n${text}`
    const cached = textCache.get(cacheKey)
    if (cached !== undefined) return next({ ...e, props: { ...e.props, text: cached } })

    const kindOf = async (abs: string): Promise<Kind | null> => {
      const key = normalize(abs).toLowerCase()
      const hit = statCache.get(key)
      if (hit && Date.now() - hit.at < STAT_MS) return hit.kind
      const kind = await $.fs
        .stat(normalize(abs))
        .then(s => (s.kind === 'dir' ? 'dir' : s.kind === 'file' ? 'file' : null))
        .catch(() => null)
      statCache.set(key, { kind, at: Date.now() })
      return kind
    }

    // Where the path is written so it can be found without context.
    const resolveDirect = async (raw: string, parentDir?: string): Promise<Hit | null> => {
      const p = raw.trim()
      if (!p || !isPathLike(p) || p.includes('<') || p.length > 400) return null
      const bases: string[] = []
      if (/^~[\\/]/.test(p)) bases.push(ctx.home + p.slice(1))
      else if (isAbsolute(p)) bases.push(p)
      else {
        if (parentDir) bases.push(`${parentDir}/${p}`)
        bases.push(`${ctx.cwd}/${p}`)
        if (ctx.root && ctx.root !== ctx.cwd) bases.push(`${ctx.root}/${p}`)
      }
      for (const abs of bases) {
        const kind = await kindOf(abs)
        if (kind) return { abs: normalize(abs), kind }
      }
      return null
    }

    // An absolute path the session saw that ends in `name`, if exactly one exists.
    const resolveSeen = async (name: string): Promise<Hit | null> => {
      const p = name.trim().replace(/[\\/]+$/, '')
      if (!p || isAbsolute(p) || /^~/.test(p) || p.includes('<') || p.length > 300) return null
      const found = new Map<string, Hit>()
      let budget = MAX_STATS
      const tryPath = async (spelled: string) => {
        if (budget <= 0) return
        let abs = fromBash(spelled)
        if (/^~[\\/]/.test(abs)) abs = ctx.home + abs.slice(1)
        abs = normalize(abs)
        const key = abs.toLowerCase()
        if (found.has(key)) return
        budget--
        const kind = await kindOf(abs)
        if (kind) found.set(key, { abs, kind })
      }

      // Relative spellings the session used for it: "Notas/Mercado.md", "Mercado.md".
      const relatives = new Set<string>([p.replace(/\\/g, '/')])
      for (const form of new Set([p.replace(/\\/g, '/'), p.replace(/\//g, '\\')])) {
        const needle = form.toLowerCase()
        let at = corpus.lower.indexOf(needle)
        for (let n = 0; at !== -1 && n < 200; n++, at = corpus.lower.indexOf(needle, at + 1)) {
          const after = corpus.text[at + needle.length]
          if (after !== undefined && NAME_CHAR.test(after) && after !== '.') continue
          if (after === '.' && NAME_CHAR.test(corpus.text[at + needle.length + 1] ?? '')) continue
          const before = corpus.text[at - 1]
          if (before !== undefined && NAME_CHAR.test(before)) continue
          if (before !== '/' && before !== '\\') continue
          const name = corpus.text.slice(at, at + needle.length)
          const lineStart = Math.max(corpus.text.lastIndexOf('\n', at) + 1, at - 400)
          const head = corpus.text.slice(lineStart, at)

          // Written in full right there: C:\...\Notas\Mercado.md, /c/.../Mercado.md.
          for (const d of head.matchAll(ABS_START)) {
            const prefix = head.slice(d.index ?? 0)
            if (!BAD_IN_PREFIX.test(prefix)) await tryPath(prefix + name)
          }
          // A relative spelling: up to three folders before the name.
          const rel = /((?:[^\s"'`<>|*?\\/:()]+(?: [^\s"'`<>|*?\\/:()]+)*[\\/]){1,3})$/u.exec(head)?.[1]
          if (rel) {
            const segs = rel.replace(/\\/g, '/').split('/').filter(Boolean)
            for (let i = 0; i < segs.length; i++) {
              const words = segs[i]!.split(' ')
              for (let w = 0; w < words.length; w++)
                relatives.add([words.slice(w).join(' '), ...segs.slice(i + 1), name].join('/'))
            }
          }
        }
      }
      // Each relative spelling under each folder the session worked in, shortest first.
      if (found.size === 0) {
        const rels = [...relatives].sort((a, b) => a.split('/').length - b.split('/').length)
        for (const rel of rels) for (const base of corpus.bases) await tryPath(`${base}/${rel}`)
      }
      return found.size === 1 ? [...found.values()][0]! : null
    }

    const resolve = async (raw: string, parentDir?: string): Promise<Hit | null> =>
      (await resolveDirect(raw, parentDir)) ?? (await resolveSeen(raw))

    // A bare run may have swallowed trailing words or punctuation, and a name
    // with spaces starts in the words before it: tries the longest first.
    const resolveBare = async (run: string, wordsBefore: string, parentDir?: string) => {
      const stripped = run.replace(TRAILING, '')
      const tails = [stripped]
      let cut = stripped
      for (let i = 0; i < 6 && cut.includes(' '); i++) {
        cut = cut.slice(0, cut.lastIndexOf(' ')).replace(TRAILING, '')
        tails.push(cut)
      }
      const words = WORDS_BEFORE.exec(wordsBefore)?.[1]?.split(' ').filter(Boolean) ?? []
      for (const tail of tails) {
        if (!isPathLike(tail)) continue
        for (let k = words.length; k > 0; k--) {
          const lead = words.slice(-k).join(' ')
          const hit = await resolveSeen(`${lead} ${tail}`)
          if (hit) return { ...hit, matched: tail, lead: `${lead} ` }
        }
        const hit = await resolve(tail, parentDir)
        if (hit) return { ...hit, matched: tail, lead: '' }
      }
      return null
    }

    const linkifySegment = async (seg: string, parentDir: string | undefined, onFirst: (dir: string) => void) => {
      let out = ''
      let plainFrom = 0
      let last = 0
      let isFirst = true
      for (const m of seg.matchAll(CANDIDATE)) {
        const start = m.index ?? 0
        out += seg.slice(last, start)
        last = start + m[0].length
        if (m[1] !== undefined) {
          if (!isPathLike(m[1].trim())) {
            out += m[0]
            continue
          }
          const hit = await resolve(m[1], parentDir)
          if (isFirst && hit?.kind === 'dir') onFirst(hit.abs)
          isFirst = false
          if (!hit) {
            out += m[0]
            continue
          }
          out += `[\`${m[1]}\`](${toUrl(hit.abs, hit.kind)})`
          plainFrom = out.length
        } else {
          const run = m[2] ?? ''
          if (!isPathLike(run.replace(TRAILING, ''))) {
            out += m[0]
            continue
          }
          const hit = await resolveBare(run, out.slice(plainFrom), parentDir)
          if (isFirst && hit?.kind === 'dir') onFirst(hit.abs)
          isFirst = false
          if (!hit) {
            out += m[0]
            continue
          }
          out = out.slice(0, out.length - hit.lead.length)
          out += `[${escapeLabel(hit.lead + hit.matched)}](${toUrl(hit.abs, hit.kind)})`
          plainFrom = out.length
          out += run.slice(hit.matched.length)
        }
      }
      return out + seg.slice(last)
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
      if (inFence || !/[\\/.]/.test(line)) continue

      const item = LIST_ITEM.exec(line)
      const indent = item ? (item[1] ?? '').replace(/\t/g, '    ').length : -1
      if (item) while (dirs.length && dirs[dirs.length - 1]!.indent >= indent) dirs.pop()
      else if (line.trim() === '' || !/^\s/.test(line)) dirs.length = 0
      const parentDir = dirs.length ? dirs[dirs.length - 1]!.dir : undefined
      const onFirst = (dir: string) => {
        if (item) dirs.push({ indent, dir })
      }

      // Only an item's first path names the folder its children sit in.
      let out = ''
      let last = 0
      let firstSeen = false
      for (const m of line.matchAll(PROTECTED)) {
        const start = m.index ?? 0
        out += await linkifySegment(line.slice(last, start), parentDir, firstSeen ? () => {} : onFirst)
        firstSeen = true
        out += m[0]
        last = start + m[0].length
      }
      out += await linkifySegment(line.slice(last), parentDir, firstSeen ? () => {} : onFirst)
      lines[i] = out
    }

    const linked = lines.join('\n')
    if (textCache.size > 500) textCache.clear()
    textCache.set(cacheKey, linked)
    return next({ ...e, props: { ...e.props, text: linked } })
  })
}
