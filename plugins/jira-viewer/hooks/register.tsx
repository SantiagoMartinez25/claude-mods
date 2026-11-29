import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Card, Edit, JiraIssue, Option, Peek, PickField, Search, TextField } from '../types'

const PANE = 'jira-viewer'
// The person's Jira site and credentials, from the plugin's userConfig options.
// register() fills it on every load; the token only goes to the script's env.
type Settings = { base: string; email: string; token: string; acField: string }
let settings: Settings = { base: '', email: '', token: '', acField: '' }

function readSettings(options: Readonly<Record<string, unknown>>): Settings {
  const s = (k: string) => (typeof options[k] === 'string' ? (options[k] as string).trim() : '')
  return { base: s('base_url').replace(/\/+$/, ''), email: s('email'), token: s('api_token'), acField: s('acceptance_field') }
}
// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const peek = atom({ plugin: 'jira-viewer', key: 'peek' } as const, { phase: 'idle' } as Peek, {
  shape: 'peek-2',
})
const edit = atom({ plugin: 'jira-viewer', key: 'edit' } as const, { field: 'none' } as Edit, {
  shape: 'edit-2',
})
const search = atom({ plugin: 'jira-viewer', key: 'search' } as const, { phase: 'recent-loading' } as Search, {
  shape: 'search-2',
})
const excluded = atom({ plugin: 'jira-viewer', key: 'excluded' } as const, '', { shape: 'excluded-1' })

// What the model reads beside each prompt while an issue is open, the way an
// IDE shares the open file. Kept short: the agent reads Jira for the content.
function issueContext(it: JiraIssue): string {
  return [
    `The user has Jira issue ${it.key} open in the jira-viewer side pane: "${it.summary}" (${it.type}, status "${it.status}", ${it.url}).`,
    `When they say "this story", "this issue", "esta historia", "este ticket" or similar without naming another issue, they mean ${it.key}.`,
    'The pane may lag Jira by a few seconds: read the issue from Jira before editing it. This may or may not be relevant to the current request.',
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

const FIELD_LABEL: Record<PickField | TextField, string> = {
  status: 'estado',
  assignee: 'persona asignada',
  priority: 'prioridad',
  description: 'descripción',
  acceptance: 'criterios de aceptación',
}

// Last width the transcript was laid out at, to size the pane to ~25%.
let lastColumns = 0

// The pane's width: ~25% of the transcript.
function paneColumns(): { columns?: number } {
  if (lastColumns <= 0) return {}
  return { columns: Math.max(32, Math.round(lastColumns * 0.25)) }
}

// --- Block editing ------------------------------------------------------------
// The terminal's Input draws only the line the cursor is on, so a long field is
// edited by blocks: each paragraph, heading, list item, table or code fence is
// shown whole (wrapped) and opened alone in a small field. Saving joins the
// blocks back: list items one per line, everything else a blank line apart.
const LIST_MARK = /^(\s*)([-*+]|\d+[.)])\s+/
const FENCE = /^\s*```/
const HEADING = /^#{1,6}\s/
const TABLE = /^\s*\|/

function toBlocks(md: string): string[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  let i = 0
  const starts = (l: string) => LIST_MARK.test(l) || FENCE.test(l) || HEADING.test(l) || TABLE.test(l)
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    if (FENCE.test(line)) {
      const body = [line]
      i++
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++])
      if (i < lines.length) body.push(lines[i++])
      blocks.push(body.join('\n'))
      continue
    }
    if (TABLE.test(line)) {
      const body: string[] = []
      while (i < lines.length && TABLE.test(lines[i])) body.push(lines[i++])
      blocks.push(body.join('\n'))
      continue
    }
    if (HEADING.test(line)) {
      blocks.push(line)
      i++
      continue
    }
    // A list item keeps its continuation lines; a paragraph its hard breaks.
    const body = [line]
    i++
    while (i < lines.length && lines[i].trim() && !starts(lines[i])) body.push(lines[i++])
    blocks.push(body.join('\n'))
  }
  return blocks
}

function fromBlocks(blocks: string[]): string {
  const kept = blocks.map(b => b.replace(/\s+$/, '')).filter(b => b.trim())
  return kept
    .map((b, i) => (i === 0 ? b : (LIST_MARK.test(kept[i - 1]) && LIST_MARK.test(b) ? '\n' : '\n\n') + b))
    .join('')
}

type ScriptOut = { error?: string; ok?: boolean; options?: Option[]; cards?: Card[] } & Partial<JiraIssue>

const CONFIGURE = '/plugin configure jira-viewer@claude-mods'

// What the person still has to set before the pane can reach Jira.
function missingSettings(): string[] {
  return [
    ['URL de Jira', settings.base],
    ['email', settings.email],
    ['token de API', settings.token],
  ].filter(([, v]) => !v).map(([n]) => n as string)
}

async function runScript($: EngineInterface, args: string[], stdin?: string): Promise<ScriptOut> {
  const missing = missingSettings()
  if (missing.length) return { error: `Falta configurar el plugin (${missing.join(', ')}). Ejecutá ${CONFIGURE}` }
  try {
    const script = `${$.plugin.root}/scripts/jira_viewer.py`
    const ran = await $.process.run(['python', script, ...args], {
      timeoutMs: 45_000,
      env: {
        PYTHONIOENCODING: 'utf-8',
        JIRA_BASE_URL: settings.base,
        JIRA_EMAIL: settings.email,
        JIRA_API_TOKEN: settings.token,
        JIRA_AC_FIELD: settings.acField,
      },
      ...(stdin !== undefined ? { stdin } : {}),
    })
    const text = ran.stdout.trim()
    if (!text) return { error: ran.stderr.trim() || 'Respuesta vacía' }
    return JSON.parse(text) as ScriptOut
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function baseOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return settings.base
  }
}

async function fetchPeek($: EngineInterface, base: string, key: string): Promise<Peek> {
  const url = `${base}/browse/${key}`
  const got = await runScript($, [base, key])
  return got.error || !got.key
    ? { phase: 'error', key, url, message: got.error ?? 'Respuesta vacía' }
    : { phase: 'ready', issue: got as JiraIssue }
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

async function show($: EngineInterface, base: string, key: string) {
  const url = `${base}/browse/${key}`
  const opened = openPane($, key)
  await update($, edit, (): Edit => ({ field: 'none' }))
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
  await update($, edit, (): Edit => ({ field: 'none' }))
  await update($, peek, (): Peek => ({ phase: 'idle' }))
  await update($, search, (): Search => ({ phase: 'recent-loading' }))
  await opened
  await loadRecent($)
}

// From an issue back to the search view, keeping the last results.
async function backToSearch($: EngineInterface) {
  await update($, edit, (): Edit => ({ field: 'none' }))
  await update($, peek, (): Peek => ({ phase: 'idle' }))
  const s = await read($, search)
  if (s.phase === 'recent-loading') await loadRecent($)
}

async function loadRecent($: EngineInterface) {
  await update($, search, (): Search => ({ phase: 'recent-loading' }))
  const res = await runScript($, [settings.base, 'recent'])
  await update($, search, (cur): Search => {
    if (cur.phase !== 'recent-loading') return cur
    return res.error ? { phase: 'error', query: '', message: res.error } : { phase: 'recent', cards: res.cards ?? [] }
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

// Natural-language search: Claude writes the JQL, Jira runs it (no Rovo credits).
async function runSearch($: EngineInterface, raw: string) {
  const query = raw.trim()
  if (!query) return loadRecent($)
  await update($, search, (): Search => ({ phase: 'searching', query }))
  let next: Search
  try {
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
    let res = await runScript($, [settings.base, 'jql'], jql)
    if (plan && (res.error || (res.cards ?? []).length === 0)) {
      jql = textJql(query)
      answer = `No encontré resultados con la interpretación; busqué el texto «${query}».`
      res = await runScript($, [settings.base, 'jql'], jql)
    }
    next = res.error
      ? { phase: 'error', query, message: res.error }
      : { phase: 'results', query, answer, jql, cards: res.cards ?? [] }
  } catch (err) {
    next = { phase: 'error', query, message: err instanceof Error ? err.message : String(err) }
  }
  // A newer search may have started meanwhile.
  await update($, search, cur => (cur.phase === 'searching' && cur.query === query ? next : cur))
}

async function cancelEdit($: EngineInterface) {
  await update($, edit, (): Edit => ({ field: 'none' }))
}

async function startText($: EngineInterface, field: TextField) {
  const p = await read($, peek)
  if (p.phase !== 'ready') return
  await update($, edit, (): Edit => ({
    field,
    key: p.issue.key,
    phase: 'editing',
    blocks: toBlocks(field === 'description' ? p.issue.description : p.issue.acceptance),
  }))
}

type TextEdit = Extract<Edit, { field: TextField }>

// Applies a change to the text field being edited; anything else is left as is.
async function editBlocks($: EngineInterface, fn: (cur: TextEdit) => TextEdit) {
  await update($, edit, cur => (cur.field === 'description' || cur.field === 'acceptance' ? fn(cur) : cur))
}

// Opens one block in the small field.
function openBlock($: EngineInterface, i: number) {
  return editBlocks($, cur => ({ ...cur, active: i }))
}

// A submitted block replaces the old one; an empty one is removed.
function setBlock($: EngineInterface, i: number, text: string) {
  return editBlocks($, cur => {
    const blocks = [...cur.blocks]
    if (text.trim()) blocks[i] = text.replace(/\s+$/, '')
    else blocks.splice(i, 1)
    return { ...cur, blocks, active: undefined }
  })
}

// Inserts an empty block after `i` (-1 = at the top) and opens it.
function addBlock($: EngineInterface, i: number) {
  return editBlocks($, cur => {
    const blocks = [...cur.blocks]
    blocks.splice(i + 1, 0, '')
    return { ...cur, blocks, active: i + 1 }
  })
}

function removeBlock($: EngineInterface, i: number) {
  return editBlocks($, cur => ({ ...cur, blocks: cur.blocks.filter((_, j) => j !== i), active: undefined }))
}

function moveBlock($: EngineInterface, i: number, by: -1 | 1) {
  return editBlocks($, cur => {
    const j = i + by
    if (j < 0 || j >= cur.blocks.length) return cur
    const blocks = [...cur.blocks]
    ;[blocks[i], blocks[j]] = [blocks[j], blocks[i]]
    return { ...cur, blocks, active: undefined }
  })
}

async function saveText($: EngineInterface) {
  const cur = await read($, edit)
  if (cur.field !== 'description' && cur.field !== 'acceptance') return
  if (cur.phase === 'saving') return
  const p = await read($, peek)
  if (p.phase !== 'ready' || p.issue.key !== cur.key) return
  const base = baseOf(p.issue.url)
  await update($, edit, (): Edit => ({ ...cur, phase: 'saving', active: undefined, error: undefined }))
  const res = await runScript($, [base, cur.key, 'set', cur.field], fromBlocks(cur.blocks))
  if (res.error) {
    await update($, edit, (): Edit => ({ ...cur, phase: 'editing', error: res.error }))
    return
  }
  await refresh($, cur.key, base)
  await update($, edit, (): Edit => ({ field: 'none' }))
  void $.ui.toast(`${cur.key}: ${FIELD_LABEL[cur.field]} actualizada en Jira`)
}

async function startPick($: EngineInterface, field: PickField) {
  const p = await read($, peek)
  if (p.phase !== 'ready') return
  const key = p.issue.key
  await update($, edit, (): Edit => ({ field, key, phase: 'loading', options: [] }))
  const res = await runScript($, [baseOf(p.issue.url), key, 'options', field])
  await update($, edit, (cur): Edit => {
    if (cur.field !== field || cur.phase !== 'loading') return cur
    return res.error || !res.options
      ? { field: 'none', error: `No se pudieron cargar las opciones de ${FIELD_LABEL[field]}: ${res.error ?? ''}` }
      : { field, key, phase: 'choosing', options: res.options }
  })
}

async function choose($: EngineInterface, field: PickField, value: string) {
  const cur = await read($, edit)
  if (cur.field !== field || cur.phase !== 'choosing') return
  const p = await read($, peek)
  if (p.phase !== 'ready' || p.issue.key !== cur.key) return
  const current = field === 'assignee' ? p.issue.assigneeId : field === 'priority' ? p.issue.priorityId : ''
  if (field !== 'status' && value === current) return cancelEdit($)
  const base = baseOf(p.issue.url)
  await update($, edit, (): Edit => ({ ...cur, phase: 'saving' }))
  const res = await runScript($, [base, cur.key, 'set', field, value])
  if (res.error) {
    await update($, edit, (): Edit => ({ ...cur, phase: 'choosing', error: res.error }))
    return
  }
  await refresh($, cur.key, base)
  await update($, edit, (): Edit => ({ field: 'none' }))
  const label = cur.options.find(o => o.value === value)?.label ?? value
  void $.ui.toast(`${cur.key}: ${FIELD_LABEL[field]} → ${label}`)
}

export const register: Register = (on, options) => {
  settings = readSettings(options)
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
    if (e.id === PANE) {
      await update($, peek, (): Peek => ({ phase: 'idle' }))
      await update($, edit, (): Edit => ({ field: 'none' }))
    }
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
    void show($, fromUrl?.base ?? settings.base, key)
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
    // The mobile app draws no fields: there the pane stays read-only.
    const Input = 'Input' in ui ? ui.Input : undefined
    const Select = 'Select' in ui ? ui.Select : undefined
    const canEdit = Boolean(Input && Select)
    // The terminal's Input draws one line at a time: long text fields are
    // edited only where the field is a real text area (desktop, VS Code).
    const canEditText = canEdit && e.surface !== 'terminal'
    const state = await read($, peek)
    const ed = await read($, edit)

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
        s.phase === 'results' || s.phase === 'searching'
          ? 'RESULTADOS'
          : s.phase === 'error' && s.query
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
                    : `${s.cards.length} ${s.cards.length === 1 ? 'ticket' : 'tickets'}${s.cards.length === 15 ? ' (los 15 primeros)' : ''}`}
                </Text>
                <Text dimColor mono size="caption">
                  {s.jql}
                </Text>
              </Box>
            ) : null}
            {s.phase === 'recent' && s.cards.length === 0 ? <Text dimColor>Todavía no creaste tickets.</Text> : null}
            {s.phase === 'recent' || s.phase === 'results' ? s.cards.map(cardView) : null}
          </Box>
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
        </Box>
      )
    }

    const it = state.issue
    const mine = ed.field !== 'none' && ed.key === it.key
    const statusColor =
      it.statusCategory === 'done' ? 'success' : it.statusCategory === 'indeterminate' ? 'suggestion' : 'inactive'
    const typeColor = typeColorOf(it.type, it.isBug)
    const prio = priorityLook(it.priority)

    const pencil = (field: PickField | TextField) =>
      (field === 'description' || field === 'acceptance' ? canEditText : canEdit) && !mine ? (
        <Button
          key={`edit-${field}`}
          plain
          label="✎"
          onPress={() => void (field === 'description' || field === 'acceptance' ? startText($, field) : startPick($, field))}
        />
      ) : null

    // One labelled row of the meta block; swaps to a picker while editing.
    const meta = (field: PickField, label: string, value: JSX.Element) => {
      const editing = mine && ed.field === field
      return (
        <Box flexDirection="column" gap={0}>
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Box width={11} flexShrink={0}>
              <Text dimColor size="footnote">
                {label}
              </Text>
            </Box>
            {editing ? null : value}
            {pencil(field)}
          </Box>
          {editing && ed.field === field && Select ? (
            <Box flexDirection="column" gap={0} paddingLeft={1}>
              {ed.phase === 'loading' ? <Text dimColor>Cargando opciones…</Text> : null}
              {ed.phase === 'saving' ? <Text dimColor>Guardando en Jira…</Text> : null}
              {ed.phase === 'choosing' ? (
                <Select
                  key={`pick-${field}`}
                  autoFocus
                  options={ed.options}
                  value={field === 'assignee' ? it.assigneeId : field === 'priority' ? it.priorityId : undefined}
                  onSelect={v => void choose($, field, v)}
                />
              ) : null}
              {ed.error ? <Text color="error">{ed.error}</Text> : null}
              {ed.phase !== 'saving' ? (
                <Button key={`cancel-${field}`} label="Cancelar" onPress={() => void cancelEdit($)} />
              ) : null}
            </Box>
          ) : null}
        </Box>
      )
    }

    // A card per field: coloured border + bold header with its pencil.
    const section = (
      field: TextField | undefined,
      icon: string,
      label: string,
      md: string,
      empty: string,
      accent: string,
    ) => {
      const editing = field && mine && ed.field === field ? ed : undefined
      const lossy = field ? it.lossy[field] : false
      return (
        <Box flexDirection="column" gap={1} paddingX={1} paddingY={1} borderStyle="round" borderColor={accent}>
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Text color={accent} weight="bold">
              {icon}
            </Text>
            <Text color={accent} weight="bold" size="body">
              {label.toUpperCase()}
            </Text>
            {field ? pencil(field) : null}
          </Box>
          {editing && Input && (editing.field === 'description' || editing.field === 'acceptance') ? (
            <Box flexDirection="column" gap={1}>
              {lossy ? (
                <Text color="warning" size="footnote">
                  ⚠ Este campo tiene elementos que no se pueden editar acá (imágenes, tablas, menciones o
                  colores). Si guardás, se pierden.
                </Text>
              ) : null}
              <Text dimColor size="footnote">
                ✎ edita un bloque · ＋ agrega uno debajo · ↑ ↓ lo mueven · ✕ lo borra. Un ítem empieza con «- ».
              </Text>
              <Button key="blk-add-top" plain label="＋ Agregar al principio" onPress={() => void addBlock($, -1)} />
              {editing.blocks.map((b, i) =>
                editing.active === i ? (
                  <Input
                    key="blk-input"
                    rows={3}
                    autoFocus
                    value={b}
                    submitLabel="listo"
                    onSubmit={v => void setBlock($, i, v)}
                  />
                ) : (
                  <Box flexDirection="column" gap={0} paddingLeft={1} borderStyle="quote" borderDimColor>
                    {b.trim() ? <Markdown text={b} /> : <Text dimColor italic>(vacío)</Text>}
                    <Box flexDirection="row" columnGap={1}>
                      <Button key={`blk-edit-${i}`} plain label="✎" onPress={() => void openBlock($, i)} />
                      <Button key={`blk-add-${i}`} plain label="＋" onPress={() => void addBlock($, i)} />
                      <Button key={`blk-up-${i}`} plain label="↑" onPress={() => void moveBlock($, i, -1)} />
                      <Button key={`blk-down-${i}`} plain label="↓" onPress={() => void moveBlock($, i, 1)} />
                      <Button key={`blk-del-${i}`} plain label="✕" onPress={() => void removeBlock($, i)} />
                    </Box>
                  </Box>
                ),
              )}
              {editing.error ? <Text color="error">No se pudo guardar: {editing.error}</Text> : null}
              {editing.phase === 'saving' ? (
                <Text dimColor>Guardando en Jira…</Text>
              ) : (
                <Box flexDirection="row" columnGap={2}>
                  <Button key={`save-${editing.field}`} variant="primary" label="✓ Guardar" onPress={() => void saveText($)} />
                  <Button key={`cancel-${editing.field}`} label="✕ Cancelar" onPress={() => void cancelEdit($)} />
                </Box>
              )}
            </Box>
          ) : md ? (
            <Markdown text={md} />
          ) : (
            <Text dimColor italic>
              {empty}
            </Text>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        {/* Header: type chip + key, then the title */}
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Text backgroundColor={typeColor} color="inverseText" weight="bold" size="footnote">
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

        {/* Meta block */}
        <Box flexDirection="column" gap={0} borderStyle="round" borderDimColor paddingX={1}>
          {meta(
            'status',
            'Estado',
            <Text weight="semibold" color={statusColor}>
              ● {it.status}
            </Text>,
          )}
          {meta(
            'assignee',
            'Asignado',
            <Text weight="semibold" color={it.assignee ? undefined : 'warning'}>
              {it.assignee || 'Sin asignar'}
            </Text>,
          )}
          {meta(
            'priority',
            'Prioridad',
            <Box flexDirection="row" columnGap={1}>
              <Text color={prio.color} weight="bold">
                {prio.icon}
              </Text>
              <Text weight="semibold">{it.priority || '—'}</Text>
            </Box>,
          )}
        </Box>
        {ed.field === 'none' && ed.error ? <Text color="error">{ed.error}</Text> : null}

        <Link href={it.url} label="Abrir en Jira ↗" />

        {it.hasAcceptance || it.acceptance
          ? section('acceptance', '✓', 'Criterios de aceptación', it.acceptance, 'Sin criterios de aceptación.', 'success')
          : null}
        {section('description', '≡', 'Descripción', it.description, 'Sin descripción.', 'suggestion')}
        {it.extra.map(x => section(undefined, '▸', x.label, x.md, '', 'warning'))}
      </Box>
    )
  })
}
