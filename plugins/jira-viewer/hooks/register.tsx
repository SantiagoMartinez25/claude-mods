import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Access, Card, JiraIssue, Peek, Search } from '../types'

// The pane reads Jira through the jira mod (`$.jira`), which holds the site and
// the token: this mod has no credentials of its own. This version only reads.

const PANE = 'jira-viewer'
const INSTALL_JIRA = '/plugin install jira@claude-mods'

// The part of the jira mod's noun this pane calls (its contract is the jira mod's
// types/index.d.ts; kept to what is used, so the pane still loads without it).
type Result<T> = { value: T; error?: undefined } | { error: string; value?: undefined }
type JiraAccess =
  | { state: 'unconfigured'; missing: string[]; configure: string }
  | { state: 'failed'; site: string; error: string; configure: string }
  | { state: 'ready'; site: string; user: string; tokenKind: 'scoped' | 'classic'; configure: string }
type JiraApi = {
  access: () => Promise<JiraAccess>
  issue: (input: { key: string }) => Promise<Result<JiraIssue>>
  search: (input: { jql: string; limit?: number }) => Promise<Result<Card[]>>
  recent: (input?: { limit?: number }) => Promise<Result<Card[]>>
}

// `$.jira` is there only while the jira mod is installed and loaded: a call
// without it throws, and the pane says to install it.
type WithJira = EngineInterface & { jira: JiraApi }
const MISSING_MOD = `Este panel lee Jira con el mod jira, que no está instalado: ${INSTALL_JIRA}`

// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const peek = atom({ plugin: 'jira-viewer', key: 'peek' } as const, { phase: 'idle' } as Peek, { shape: 'peek-3' })
const search = atom({ plugin: 'jira-viewer', key: 'search' } as const, { phase: 'recent-loading' } as Search, {
  shape: 'search-2',
})
const excluded = atom({ plugin: 'jira-viewer', key: 'excluded' } as const, '', { shape: 'excluded-1' })
const access = atom({ plugin: 'jira-viewer', key: 'access' } as const, { state: 'unknown' } as Access, { shape: 'access-1' })

// What the model reads beside each prompt while an issue is open, the way an
// IDE shares the open file. Kept short: the agent reads Jira for the content.
function issueContext(it: JiraIssue): string {
  return [
    `The user has Jira issue ${it.key} open in the jira-viewer side pane: "${it.summary}" (${it.type}, status "${it.status}", ${it.url}).`,
    `When they say "this story", "this issue", "esta historia", "este ticket" or similar without naming another issue, they mean ${it.key}.`,
    'The pane may lag Jira by a few seconds: read the issue with the jira tools for its full, current content. This may or may not be relevant to the current request.',
  ].join('\n')
}

async function openInContext($: EngineInterface): Promise<JiraIssue | undefined> {
  const p = await read($, peek)
  if (p.phase !== 'ready') return undefined
  return (await read($, excluded)) === p.issue.key ? undefined : p.issue
}

// https://<site>.atlassian.net/browse/ABC-123 (also ?selectedIssue=ABC-123)
const JIRA_LINK = /https:\/\/[a-z0-9-]+\.atlassian\.net\/[^\s)\]>"']*/gi
const KEY = /\b([A-Z][A-Z0-9_]+-\d+)\b/

function parseJira(href: string): { base: string; key: string } | undefined {
  try {
    const url = new URL(href)
    if (!url.hostname.endsWith('.atlassian.net')) return undefined
    const fromPath = url.pathname.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/i)?.[1]
    const fromQuery = url.searchParams.get('selectedIssue') ?? undefined
    const key = (fromPath ?? fromQuery)?.toUpperCase()
    if (!key || !KEY.test(key)) return undefined
    return { base: url.origin, key }
  } catch {
    return undefined
  }
}

// Jira's own colours (read from Jira Cloud's icons): priority glyph and
// colour by English or Spanish name, and the issue type's colour by name.
const RED = '#F15B50'
const ORANGE = '#E06C00'
const BLUE = '#4688EC'
const PRIORITY: Record<string, { icon: string; color: string }> = {
  highest: { icon: '⇈', color: RED },
  'más alta': { icon: '⇈', color: RED },
  high: { icon: '↑', color: RED },
  alta: { icon: '↑', color: RED },
  medium: { icon: '=', color: ORANGE },
  media: { icon: '=', color: ORANGE },
  low: { icon: '↓', color: BLUE },
  baja: { icon: '↓', color: BLUE },
  lowest: { icon: '⇊', color: BLUE },
  'más baja': { icon: '⇊', color: BLUE },
}
function priorityLook(name: string): { icon: string; color: string } {
  return PRIORITY[name.trim().toLowerCase()] ?? { icon: '•', color: 'subtle' }
}

const TYPE_COLOR: Record<string, string> = {
  historia: '#6A9A23',
  story: '#6A9A23',
  epic: '#BF63F3',
  epica: '#BF63F3',
  error: RED,
  bug: RED,
  defecto: RED,
  tarea: BLUE,
  task: BLUE,
  subtarea: BLUE,
  subtask: BLUE,
  design: BLUE,
  qa: BLUE,
}
function typeColorOf(type: string, isBug: boolean): string {
  const name = type.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  return TYPE_COLOR[name] ?? (isBug ? RED : 'inactive')
}

// Last width the transcript was laid out at, to size the pane to ~25%.
let lastColumns = 0

function paneColumns(): { columns?: number } {
  if (lastColumns <= 0) return {}
  return { columns: Math.max(32, Math.round(lastColumns * 0.25)) }
}

// Asks the jira mod what the token reaches, for the pane's footer; an error
// message when there is no way to Jira yet.
async function checkAccess($: EngineInterface): Promise<string | undefined> {
  let a: JiraAccess
  try {
    a = await ($ as WithJira).jira.access()
  } catch {
    await update($, access, (): Access => ({ state: 'missing-mod' }))
    return MISSING_MOD
  }
  const next: Access =
    a.state === 'ready'
      ? { state: 'ready', site: a.site, user: a.user, tokenKind: a.tokenKind }
      : a.state === 'unconfigured'
        ? { state: 'unconfigured', missing: a.missing, configure: a.configure }
        : { state: 'failed', error: a.error, configure: a.configure }
  await update($, access, (): Access => next)
  if (a.state === 'unconfigured') return `Falta configurar el mod jira (${a.missing.join(', ')}): ${a.configure}`
  if (a.state === 'failed') return a.error
  return undefined
}

const pick = (it: JiraIssue): JiraIssue => ({
  key: it.key,
  url: it.url,
  summary: it.summary,
  type: it.type,
  isBug: it.isBug,
  status: it.status,
  statusCategory: it.statusCategory,
  assignee: it.assignee,
  priority: it.priority,
  description: it.description,
  acceptance: it.acceptance,
  hasAcceptance: it.hasAcceptance,
  extra: it.extra.map(x => ({ label: x.label, md: x.md })),
})

async function fetchPeek($: EngineInterface, base: string, key: string): Promise<Peek> {
  const url = `${base}/browse/${key}`
  const problem = await checkAccess($)
  if (problem) return { phase: 'error', key, url, message: problem }
  const a = await read($, access)
  if (a.state === 'ready' && base !== a.site)
    return { phase: 'error', key, url, message: `Este ticket es de ${base}, pero el mod jira está configurado para ${a.site}` }
  const got = await ($ as WithJira).jira.issue({ key })
  return got.error !== undefined ? { phase: 'error', key, url, message: got.error } : { phase: 'ready', issue: pick(got.value) }
}

function keyOf(p: Peek): string {
  return p.phase === 'ready' ? p.issue.key : p.phase === 'idle' ? '' : p.key
}

// Asks for the pane before anything else is awaited, so the open counts as the
// person's own (their click or command): an asked pane is placed at any width,
// an unasked one only from 144 columns. Says why when it still is not drawn.
function openPane($: EngineInterface, title: string): Promise<void> {
  return $.ui.open({ id: PANE, title, closeOnEscape: true, ...paneColumns() }).then(opened => {
    if (!opened.isPlaced) void $.ui.toast(`Jira: el panel no se pudo mostrar (${opened.reason ?? 'sin motivo'})`)
  })
}

async function siteOf($: EngineInterface): Promise<string> {
  const a = await read($, access)
  return a.state === 'ready' ? a.site : ''
}

async function show($: EngineInterface, base: string, key: string) {
  const url = `${base}/browse/${key}`
  const opened = openPane($, key)
  await update($, peek, (): Peek => ({ phase: 'loading', key, url }))
  await opened

  const next = await fetchPeek($, base, key)
  // A later click may have replaced this one while it loaded.
  await update($, peek, cur => (keyOf(cur) === key ? next : cur))
}

// Re-read the issue without the loading flash; redraws only when Jira changed.
async function refresh($: EngineInterface, key: string, base: string) {
  const next = await fetchPeek($, base, key)
  if (next.phase !== 'ready') return
  await update($, peek, cur => {
    if (keyOf(cur) !== key) return cur
    if (cur.phase === 'ready' && JSON.stringify(cur.issue) === JSON.stringify(next.issue)) return cur
    return next
  })
}

function baseOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

const POLL_MS = 20_000
let polling = false

// Keeps the open issue in step with Jira: edits by hand, other sessions, agents.
async function poll($: EngineInterface) {
  if (polling) return
  const p = await read($, peek)
  if (p.phase !== 'ready') return
  polling = true
  try {
    await refresh($, p.issue.key, baseOf(p.issue.url))
  } finally {
    polling = false
  }
}

// After a tool call that names the open issue (an agent editing it), re-read it.
async function afterTool($: EngineInterface, input: unknown) {
  const p = await read($, peek)
  if (p.phase !== 'ready') return
  let text = ''
  try {
    text = JSON.stringify(input) ?? ''
  } catch {
    return
  }
  if (!new RegExp(`\\b${p.issue.key}\\b`, 'i').test(text)) return
  await refresh($, p.issue.key, baseOf(p.issue.url))
}

// The empty state: open the pane on the search view with my latest issues.
async function openSearch($: EngineInterface) {
  const opened = openPane($, 'Jira')
  await update($, peek, (): Peek => ({ phase: 'idle' }))
  await update($, search, (): Search => ({ phase: 'recent-loading' }))
  await opened
  await loadRecent($)
}

// From an issue back to the search view, keeping the last results.
async function backToSearch($: EngineInterface) {
  await update($, peek, (): Peek => ({ phase: 'idle' }))
  const s = await read($, search)
  if (s.phase === 'recent-loading') await loadRecent($)
}

async function loadRecent($: EngineInterface) {
  await update($, search, (): Search => ({ phase: 'recent-loading' }))
  const problem = await checkAccess($)
  const res = problem ? { error: problem } : await ($ as WithJira).jira.recent({ limit: 5 })
  await update($, search, (cur): Search => {
    if (cur.phase !== 'recent-loading') return cur
    return res.error !== undefined ? { phase: 'error', query: '', message: res.error } : { phase: 'recent', cards: res.value ?? [] }
  })
}

const JQL_SYSTEM = `You turn a Spanish or English request into one Jira Cloud JQL query.
Reply with JSON only, no fences: {"jql": "...", "answer": "..."}.
- "answer": one short sentence in neutral Spanish saying what you searched for (e.g. "Bugs de login creados esta semana, del más nuevo al más viejo.").
- Use currentUser() for "yo", "mí", "mis". People by display name in quotes (assignee = "Ana García").
- Free text goes in text ~ "words". Issue types here are named in Spanish: Historia, Tarea, Error (bug), Épica, Subtarea.
- Use statusCategory (Done, "In Progress", "To Do") for open/closed, relative dates like -7d or startOfWeek().
- Always end with an ORDER BY (default: ORDER BY updated DESC). Never add LIMIT.`

function parseJqlReply(text: string): { jql: string; answer: string } | undefined {
  const raw = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try {
    const got = JSON.parse(raw) as { jql?: unknown; answer?: unknown }
    if (typeof got.jql !== 'string' || !got.jql.trim()) return undefined
    return { jql: got.jql.trim(), answer: typeof got.answer === 'string' ? got.answer.trim() : '' }
  } catch {
    return undefined
  }
}

// Plain full-text search: the fallback when Claude's JQL fails or finds nothing.
function textJql(query: string): string {
  return `text ~ "${query.replace(/["\\]/g, ' ')}" ORDER BY updated DESC`
}

const SEARCH_LIMIT = 15

// Natural-language search: Claude writes the JQL, Jira runs it (no Rovo credits).
async function runSearch($: EngineInterface, raw: string) {
  const query = raw.trim()
  if (!query) return loadRecent($)
  await update($, search, (): Search => ({ phase: 'searching', query }))
  let next: Search
  try {
    const problem = await checkAccess($)
    if (problem) throw new Error(problem)
    const today = new Date().toISOString().slice(0, 10)
    const reply = await $.model.complete({
      model: 'haiku',
      system: JQL_SYSTEM,
      prompt: `Today is ${today}.\nRequest: ${query}`,
      maxTokens: 400,
      timeoutMs: 20_000,
    })
    const plan = reply.isAnswered ? parseJqlReply(reply.text) : undefined

    let jql = plan?.jql ?? textJql(query)
    let answer = plan?.answer ?? `Búsqueda de texto: «${query}».`
    let res = await ($ as WithJira).jira.search({ jql, limit: SEARCH_LIMIT })
    if (plan && (res.error !== undefined || res.value.length === 0)) {
      jql = textJql(query)
      answer = `No encontré resultados con la interpretación; busqué el texto «${query}».`
      res = await ($ as WithJira).jira.search({ jql, limit: SEARCH_LIMIT })
    }
    next =
      res.error !== undefined
        ? { phase: 'error', query, message: res.error }
        : { phase: 'results', query, answer, jql, cards: res.value }
  } catch (err) {
    next = { phase: 'error', query, message: err instanceof Error ? err.message : String(err) }
  }
  // A newer search may have started meanwhile.
  await update($, search, cur => (cur.phase === 'searching' && cur.query === query ? next : cur))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'jira',
      description: 'Jira side pane: /jira opens search, /jira PROJ-123 opens an issue',
    })
    $.clock.every(POLL_MS, () => void poll($))
    return next(e)
  })

  // Closing the pane stops the polling.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) await update($, peek, (): Peek => ({ phase: 'idle' }))
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    // Only calls naming the open issue wait on the re-read (one Jira GET).
    await afterTool($, e)
    return result
  })

  on('command.run', { command: 'jira' }, async ($, e) => {
    const arg = e.args.trim()
    const fromUrl = parseJira(arg)
    const key = fromUrl?.key ?? (/^[A-Za-z][A-Za-z0-9_]+-\d+$/.test(arg) ? arg.toUpperCase() : undefined)
    if (!key) {
      // No issue named: open the search view, searching right away if text was given.
      await openSearch($)
      if (arg) void runSearch($, arg)
      return { text: arg ? `Buscando en Jira: ${arg}` : 'Buscador de Jira abierto.' }
    }
    if (!fromUrl) await checkAccess($)
    void show($, fromUrl?.base ?? (await siteOf($)), key)
    return { text: `Abriendo ${key}…` }
  })

  // The open issue rides along with what the person types, unless they took it out.
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return next(e)
    const it = await openInContext($)
    if (!it) return next(e)
    return next({ ...e, context: [...(e.context ?? []), issueContext(it)] })
  })

  // Above the prompt: which issue Claude sees, and a toggle to take it out.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const p = await read($, peek)
    if (e.props.hasSurvey || p.phase !== 'ready') return next(e)
    const key = p.issue.key
    const isIn = (await read($, excluded)) !== key
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" columnGap={1} alignItems="center">
        <Text color={isIn ? 'suggestion' : 'inactive'} weight="bold">
          ⧉
        </Text>
        <Text dimColor={!isIn} weight="semibold" mono>
          {key}
        </Text>
        <Text dimColor>{isIn ? 'en contexto' : 'fuera de contexto'}</Text>
        <Button
          key="context-toggle"
          plain
          label={isIn ? 'quitar' : 'incluir'}
          onPress={() => void update($, excluded, () => (isIn ? key : ''))}
        />
      </Box>
    )
  })

  // Take over clicks on Jira links in assistant replies.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.viewport?.columns) lastColumns = e.viewport.columns
    const text = e.props.text
    const links = [...new Set(text.match(JIRA_LINK) ?? [])].filter(h => parseJira(h))
    if (links.length === 0) return next(e)

    const { Markdown } = $.ui.resolve(e)
    return (
      <Markdown
        key={`msg-${e.requestId}`}
        text={text}
        pressableLinks={links.slice(0, 256)}
        onLinkPress={link => {
          const hit = parseJira(link.href)
          if (hit) return show($, hit.base, hit.key)
        }}
      />
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Link, Markdown, Button } = ui
    // The mobile app draws no fields: there the search box is left out.
    const Input = 'Input' in ui ? ui.Input : undefined
    const state = await read($, peek)
    const a = await read($, access)

    // What the token reaches, under every view. This version only reads.
    const footer =
      a.state === 'ready' ? (
        <Text key="access" dimColor size="footnote">
          {`Solo lectura · token ${a.tokenKind === 'scoped' ? 'acotado' : 'clásico'}${a.user ? ` de ${a.user}` : ''}`}
        </Text>
      ) : null

    if (state.phase === 'idle') {
      const s = await read($, search)
      const cardView = (c: Card) => {
        const look = priorityLook(c.priority)
        const sColor =
          c.statusCategory === 'done' ? 'success' : c.statusCategory === 'indeterminate' ? 'suggestion' : 'inactive'
        return (
          <Box flexDirection="column" gap={0} paddingX={1} borderStyle="round" borderDimColor>
            <Box flexDirection="row" columnGap={1} alignItems="center">
              <Text backgroundColor={typeColorOf(c.type, c.isBug)} color="inverseText" weight="bold" size="caption">
                {` ${c.type.toUpperCase()} `}
              </Text>
              <Text dimColor mono size="footnote">
                {c.key}
              </Text>
              <Text color={look.color} weight="bold">
                {look.icon}
              </Text>
            </Box>
            <Button key={`card-${c.key}`} plain label={c.summary} onPress={() => void show($, baseOf(c.url), c.key)} />
            <Box flexDirection="row" columnGap={2} flexWrap="wrap">
              <Text color={sColor} size="footnote" weight="semibold">
                ● {c.status}
              </Text>
              <Text dimColor size="footnote">
                {c.assignee || 'Sin asignar'}
              </Text>
            </Box>
          </Box>
        )
      }
      const heading =
        s.phase === 'results' || s.phase === 'searching' || (s.phase === 'error' && s.query)
          ? 'RESULTADOS'
          : 'MIS ÚLTIMOS TICKETS CREADOS'
      return (
        <Box flexDirection="column" gap={1} padding={1}>
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Text color="suggestion" weight="bold">
              ◆
            </Text>
            <Text weight="bold" size="heading">
              Buscar en Jira
            </Text>
          </Box>
          {Input ? (
            <Input
              key="search"
              autoFocus
              placeholder="Ej.: bugs de login de esta semana"
              submitLabel="buscar"
              value={s.phase === 'searching' || s.phase === 'results' || s.phase === 'error' ? s.query : ''}
              onSubmit={v => void runSearch($, v)}
            />
          ) : null}
          <Box flexDirection="column" gap={1} paddingX={1} paddingY={1} borderStyle="round" borderColor="suggestion">
            <Box flexDirection="row" columnGap={1} alignItems="center">
              <Text color="suggestion" weight="bold">
                {heading}
              </Text>
              {s.phase === 'results' || (s.phase === 'error' && s.query) ? (
                <Button key="clear-search" plain label="✕ limpiar" onPress={() => void loadRecent($)} />
              ) : null}
            </Box>
            {s.phase === 'recent-loading' ? <Text dimColor>Cargando…</Text> : null}
            {s.phase === 'searching' ? <Text dimColor>Buscando «{s.query}»…</Text> : null}
            {s.phase === 'error' ? <Text color="error">No se pudo completar: {s.message}</Text> : null}
            {s.phase === 'results' ? (
              <Box flexDirection="column" gap={0}>
                <Text>{s.answer}</Text>
                <Text weight="semibold">
                  {s.cards.length === 0
                    ? 'Sin resultados.'
                    : `${s.cards.length} ${s.cards.length === 1 ? 'ticket' : 'tickets'}${s.cards.length === SEARCH_LIMIT ? ` (los ${SEARCH_LIMIT} primeros)` : ''}`}
                </Text>
                <Text dimColor mono size="caption">
                  {s.jql}
                </Text>
              </Box>
            ) : null}
            {s.phase === 'recent' && s.cards.length === 0 ? <Text dimColor>Todavía no creaste tickets.</Text> : null}
            {s.phase === 'recent' || s.phase === 'results' ? s.cards.map(cardView) : null}
          </Box>
          {footer}
        </Box>
      )
    }
    if (state.phase === 'loading') {
      return (
        <Box flexDirection="column" gap={1} padding={1}>
          <Text dimColor>{state.key}</Text>
          <Text dimColor>Cargando…</Text>
        </Box>
      )
    }
    if (state.phase === 'error') {
      return (
        <Box flexDirection="column" gap={1} padding={1}>
          <Text bold>{state.key}</Text>
          <Text color="error">No se pudo cargar: {state.message}</Text>
          <Link href={state.url} label="Abrir en Jira ↗" />
          <Button key="back-to-search" plain label="◆ Buscar" onPress={() => void backToSearch($)} />
        </Box>
      )
    }

    const it = state.issue
    const statusColor =
      it.statusCategory === 'done' ? 'success' : it.statusCategory === 'indeterminate' ? 'suggestion' : 'inactive'
    const prio = priorityLook(it.priority)

    const meta = (label: string, value: JSX.Element) => (
      <Box flexDirection="row" columnGap={1} alignItems="center">
        <Box width={11} flexShrink={0}>
          <Text dimColor size="footnote">
            {label}
          </Text>
        </Box>
        {value}
      </Box>
    )

    // A card per field: coloured border + bold header.
    const section = (icon: string, label: string, md: string, empty: string, accent: string) => (
      <Box flexDirection="column" gap={1} paddingX={1} paddingY={1} borderStyle="round" borderColor={accent}>
        <Box flexDirection="row" columnGap={1} alignItems="center">
          <Text color={accent} weight="bold">
            {icon}
          </Text>
          <Text color={accent} weight="bold" size="body">
            {label.toUpperCase()}
          </Text>
        </Box>
        {md ? (
          <Markdown text={md} />
        ) : (
          <Text dimColor italic>
            {empty}
          </Text>
        )}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        {/* Header: type chip + key, then the title */}
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Text backgroundColor={typeColorOf(it.type, it.isBug)} color="inverseText" weight="bold" size="footnote">
              {` ${it.type.toUpperCase()} `}
            </Text>
            <Text dimColor weight="semibold" mono>
              {it.key}
            </Text>
            <Box flexGrow={1} />
            <Button key="back-to-search" plain label="◆ Buscar" onPress={() => void backToSearch($)} />
          </Box>
          <Text weight="bold" size="title">
            {it.summary}
          </Text>
        </Box>

        <Box flexDirection="column" gap={0} borderStyle="round" borderDimColor paddingX={1}>
          {meta(
            'Estado',
            <Text weight="semibold" color={statusColor}>
              ● {it.status}
            </Text>,
          )}
          {meta(
            'Asignado',
            <Text weight="semibold" color={it.assignee ? undefined : 'warning'}>
              {it.assignee || 'Sin asignar'}
            </Text>,
          )}
          {meta(
            'Prioridad',
            <Box flexDirection="row" columnGap={1}>
              <Text color={prio.color} weight="bold">
                {prio.icon}
              </Text>
              <Text weight="semibold">{it.priority || '—'}</Text>
            </Box>,
          )}
        </Box>

        <Link href={it.url} label="Abrir en Jira ↗" />

        {it.hasAcceptance || it.acceptance
          ? section('✓', 'Criterios de aceptación', it.acceptance, 'Sin criterios de aceptación.', 'success')
          : null}
        {section('≡', 'Descripción', it.description, 'Sin descripción.', 'suggestion')}
        {it.extra.map(x => section('▸', x.label, x.md, '', 'warning'))}
        {footer}
      </Box>
    )
  })
}
