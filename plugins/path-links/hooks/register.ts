import type { Register } from 'claude-code'

// Turns local paths in assistant replies into file:// markdown links, so the
// terminal opens them on ctrl+click: a folder in Explorer, a file in the app
// Windows associates with it. A path is linked only when it exists.

type Kind = 'file' | 'dir'
type Ctx = { cwd: string; root: string; home: string }

const CACHE_MS = 30_000
const statCache = new Map<string, { kind: Kind | null; at: number }>()
const textCache = new Map<string, string>()

// A link, an autolink or a URL: left exactly as written.
const PROTECTED = /\[[^\]]*\]\([^)]*\)|<[a-z][\w+.-]*:[^>\s]*>|\b[a-z][\w+.-]*:\/\/\S+/gi
// A code span, or a bare path-looking run (absolute paths may hold spaces).
const CANDIDATE =
  /`([^`\n]+)`|((?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/])[^\s`'"()<>|*?\[\]]+(?: [^\s`'"()<>|*?\[\]:]+)*|[\w@.-]+(?:[\\/][\w@. -]*[\w@.-])*[\\/]?)/g
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+/
const FENCE = /^\s*(```|~~~)/

const isPathLike = (s: string): boolean =>
  /[\\/]/.test(s) || /\.[A-Za-z0-9]{1,8}$/.test(s)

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
  const segs = normalize(abs).split('/').map((s, i) =>
    i === 0 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s),
  )
  return `file:///${segs.join('/').replace(/^\/+/, '')}${kind === 'dir' ? '/' : ''}`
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
    const cacheKey = `${ctx.cwd}\n${text}`
    const cached = textCache.get(cacheKey)
    if (cached !== undefined) return next({ ...e, props: { ...e.props, text: cached } })

    const kindOf = async (abs: string): Promise<Kind | null> => {
      const key = normalize(abs).toLowerCase()
      const hit = statCache.get(key)
      if (hit && Date.now() - hit.at < CACHE_MS) return hit.kind
      const kind = await $.fs
        .stat(normalize(abs))
        .then(s => (s.kind === 'dir' ? 'dir' : s.kind === 'file' ? 'file' : null))
        .catch(() => null)
      statCache.set(key, { kind, at: Date.now() })
      return kind
    }

    // Tries the path where it could live; answers the absolute path and kind.
    const resolve = async (raw: string, parentDir?: string) => {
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

    // A bare run may have swallowed trailing words or punctuation: tries it
    // whole, then shorter at each space, longest first.
    const resolveBare = async (run: string, parentDir?: string) => {
      const stripped = run.replace(/[.,;:!?]+$/, '')
      const variants = [stripped]
      let cut = stripped
      for (let i = 0; i < 6 && cut.includes(' '); i++) {
        cut = cut.slice(0, cut.lastIndexOf(' ')).replace(/[.,;:!?]+$/, '')
        variants.push(cut)
      }
      for (const v of variants) {
        const hit = await resolve(v, parentDir)
        if (hit) return { ...hit, matched: v }
      }
      return null
    }

    const linkifySegment = async (seg: string, parentDir: string | undefined, onFirst: (dir: string) => void) => {
      let out = ''
      let last = 0
      let isFirst = true
      for (const m of seg.matchAll(CANDIDATE)) {
        const start = m.index ?? 0
        out += seg.slice(last, start)
        last = start + m[0].length
        if (m[1] !== undefined) {
          const hit = await resolve(m[1], parentDir)
          if (!isPathLike(m[1].trim())) { out += m[0]; continue }
          if (isFirst && hit?.kind === 'dir') onFirst(hit.abs)
          isFirst = false
          out += hit ? `[\`${m[1]}\`](${toUrl(hit.abs, hit.kind)})` : m[0]
        } else {
          if (!isPathLike((m[2] ?? '').replace(/[.,;:!?]+$/, ''))) { out += m[0]; continue }
          const hit = await resolveBare(m[2] ?? '', parentDir)
          if (isFirst && hit?.kind === 'dir') onFirst(hit.abs)
          isFirst = false
          if (!hit) {
            out += m[0]
            continue
          }
          out += `[${hit.matched.replace(/([\[\]])/g, '\\$1')}](${toUrl(hit.abs, hit.kind)})`
          out += (m[2] ?? '').slice(hit.matched.length)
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
