import { expect, test } from 'claude-code/testing'

const SITE = 'https://example.atlassian.net'
const HREF = `${SITE}/browse/PROJ-2254`

const ISSUE = {
  key: 'PROJ-2254',
  url: HREF,
  summary: 'Login leaks passwords',
  type: 'Error',
  isBug: true,
  status: 'En revisión',
  statusCategory: 'indeterminate',
  assignee: 'Ana',
  priority: 'Highest',
  description: 'Steps here',
  acceptance: '- Given X, then Y',
  hasAcceptance: true,
  extra: [],
  // Fields of the jira mod's issue the pane does not keep.
  comments: [{ author: 'Ana', created: '2026-11-01', md: 'hola' }],
}

const CARD = (key: string, summary: string) => ({
  key,
  url: `${SITE}/browse/${key}`,
  summary,
  type: 'Historia',
  isBug: false,
  status: 'Tareas por hacer',
  statusCategory: 'new',
  assignee: '',
  priority: 'Medium',
})

const PANE = {
  plugin: 'jira-viewer',
  component: 'Pane',
  requestId: 'jira-viewer',
  props: {
    title: 'PROJ-2254',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// Stands in for the jira mod: adds `$.jira`, whose every call goes out as a
// fetch to jira-stub.test that the test answers (an inline plugin closes over
// nothing of the test file).
const JIRA = {
  name: 'jira',
  register(on: any) {
    const noun = (ask: (what: string, arg: unknown) => Promise<unknown>) => ({
      access: () => ask('access', null),
      issue: (input: unknown) => ask('issue', input),
      search: (input: unknown) => ask('search', input),
      recent: (input: unknown) => ask('recent', input),
    })
    on('engine.create', async ($: any, e: any, next: any) => {
      const beneath = await next(e)
      const ask = async (what: string, arg: unknown) =>
        JSON.parse((await beneath.http.fetch(`https://jira-stub.test/${what}`, { method: 'POST', body: JSON.stringify(arg) })).text)
      return { ...beneath, jira: noun(ask) }
    })
  },
}

type World = {
  access?: unknown
  issue: typeof ISSUE
  recent?: unknown[]
  found?: unknown[]
}

const READY = { state: 'ready', site: SITE, user: 'Me', tokenKind: 'scoped', canEdit: false, configure: '/plugin configure jira@claude-mods' }

// Answers the stand-in's calls from `world`, and records them.
function jiraWorld(on: any, world: World, opts: { isPlaced?: boolean } = {}) {
  const calls: { what: string; arg: any }[] = []
  if (opts.isPlaced !== false) on('ui.open', () => ({ value: { isPlaced: true } }))
  on('http.fetch', (_: unknown, e: any) => {
    const what = String(e.url).replace('https://jira-stub.test/', '')
    const arg = JSON.parse(String(e.init?.body ?? 'null'))
    calls.push({ what, arg })
    const value =
      what === 'access'
        ? (world.access ?? READY)
        : what === 'issue'
          ? { value: world.issue }
          : what === 'recent'
            ? { value: world.recent ?? [] }
            : { value: world.found ?? [] }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(value) } }
  })
  return calls
}

async function openIssue($: any, href = HREF) {
  const msg = await $.ui.mount({
    plugin: 'jira-viewer',
    component: 'AssistantMessage',
    requestId: 'm1',
    surface: 'desktop',
    props: { text: `Mirá [PROJ-2254](${href})`, isFirstOfReply: true },
  })
  await msg.press({ key: 'msg-m1', link: { href } })
  await msg.unmount()
}

const startSession = async ($: any, on: any) => {
  on('command.register', () => ({ value: { command: 'jira' } }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

test('clicking a Jira link opens the issue, read through the jira mod, with no editing', { plugins: [JIRA] }, async ($, on) => {
  const calls = jiraWorld(on, { issue: ISSUE })
  await openIssue($)

  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({ ...PANE, surface })
    expect((await pane.find({ type: 'Text', text: /Login leaks/ }))?.text).toBe('Login leaks passwords')
    expect((await pane.find({ type: 'Text', text: /CRITERIOS/ }))?.text).toBe('CRITERIOS DE ACEPTACIÓN')
    expect((await pane.find({ type: 'Text', text: /⇈/ }))?.text).toBe('⇈')
    expect((await pane.find({ type: 'Text', text: /Solo lectura/ }))?.text).toBe('Solo lectura · token acotado de Me')
    for (const field of ['status', 'assignee', 'priority', 'description', 'acceptance'])
      expect(await pane.find({ type: 'Button', key: `edit-${field}` })).toBeUndefined()
    await pane.unmount()
  }
  expect(calls.map(c => c.what)).toEqual(['access', 'issue'])
  expect(calls[1]?.arg).toEqual({ key: 'PROJ-2254' })
})

test('a tool call naming the open issue refreshes the pane', { plugins: [JIRA] }, async ($, on) => {
  const world: World = { issue: ISSUE }
  jiraWorld(on, world)
  on('tool.call', () => ({ result: {} }))
  await openIssue($)

  world.issue = { ...ISSUE, summary: 'Renamed by an agent' }
  await $.tool.call({ tool: 'mcp__jira__issue', key: 'PROJ-2254' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /Renamed/ }))?.text).toBe('Renamed by an agent')
  await pane.unmount()
})

test('/jira with no key opens search with my recent issues, and a search replaces them', { plugins: [JIRA] }, async ($, on) => {
  const calls = jiraWorld(on, {
    issue: ISSUE,
    recent: [CARD('PROJ-1', 'Mine one'), CARD('PROJ-2', 'Mine two')],
    found: [CARD('PROJ-9', 'Found by search')],
  })
  const prompts: string[] = []
  on('model.complete', (_: unknown, e: any) => {
    prompts.push(String(e.prompt))
    return {
      value: {
        isAnswered: true,
        text: '{"jql": "type = Error AND text ~ \\"login\\" ORDER BY created DESC", "answer": "Bugs de login."}',
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }
  })

  await startSession($, on)
  await $.command.run({ command: 'jira', args: '' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /MIS ÚLTIMOS/ }))?.text).toBe('MIS ÚLTIMOS TICKETS CREADOS')
  expect(await pane.find({ type: 'Button', key: 'card-PROJ-1' })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: /Solo lectura/ }))?.text).toBe('Solo lectura · token acotado de Me')

  await pane.input({ key: 'search', text: 'login bugs', kind: 'submit' })
  expect(prompts[0]).toContain('Request: login bugs')
  expect(calls.filter(c => c.what === 'search').map(c => c.arg.jql)).toEqual(['type = Error AND text ~ "login" ORDER BY created DESC'])
  expect((await pane.find({ type: 'Text', text: /Bugs de login/ }))?.text).toBe('Bugs de login.')
  expect(await pane.find({ type: 'Button', key: 'card-PROJ-9' })).toBeDefined()

  await pane.press({ key: 'card-PROJ-9' })
  expect((await pane.find({ type: 'Text', text: /Login leaks/ }))?.text).toBe('Login leaks passwords')
  await pane.unmount()
})

const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' } }) as any

test('the open issue rides along with what the person types, until taken out', { plugins: [JIRA] }, async ($, on) => {
  jiraWorld(on, { issue: ISSUE })
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_: unknown, e: any) => {
    seen.push(e.context)
    return { text: e.text, context: e.context }
  })

  await $.prompt.submit(typed('sin nada abierto'))
  await openIssue($)
  await $.prompt.submit(typed('qué falta en esta historia'))

  const band = await $.ui.mount({
    plugin: 'jira-viewer',
    component: 'AbovePrompt',
    requestId: 'band',
    surface: 'desktop',
    props: { hasSurvey: false, bodyColumns: 80 },
  } as Parameters<typeof $.ui.mount>[0])
  expect((await band.find({ type: 'Text', text: /en contexto/ }))?.text).toBe('en contexto')
  await band.press({ key: 'context-toggle' })
  await $.prompt.submit(typed('y ahora'))
  expect((await band.find({ type: 'Text', text: /fuera de contexto/ }))?.text).toBe('fuera de contexto')
  await band.unmount()

  expect(seen[0]).toBeUndefined()
  expect(seen[1]?.[0]).toContain('PROJ-2254')
  expect(seen[1]?.[0]).toContain('Login leaks passwords')
  expect(seen[2]).toBeUndefined()
})

test('a reply without Jira links is left to the engine', { plugins: [JIRA] }, async ($, on) => {
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const msg = await $.ui.mount({
    plugin: 'jira-viewer',
    component: 'AssistantMessage',
    requestId: 'm2',
    surface: 'desktop',
    props: { text: 'Hola [docs](https://example.com)', isFirstOfReply: true },
  })
  expect((await msg.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await msg.unmount()
})

test('a pane that cannot be drawn says why instead of failing silently', { plugins: [JIRA] }, async ($, on) => {
  const toasts: string[] = []
  jiraWorld(on, { issue: ISSUE }, { isPlaced: false })
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'terminal de 100 columnas, hacen falta 144' } }))
  on('ui.toast', (_: unknown, e: any) => {
    toasts.push(String(e.text))
    return { value: undefined }
  })
  await openIssue($)
  expect(toasts.some(t => t.includes('144'))).toBe(true)
})

test('without the jira mod the pane says to install it', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  await startSession($, on)
  await $.command.run({ command: 'jira', args: '' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /no está instalado/ }))?.text).toContain('/plugin install jira@claude-mods')
  await pane.unmount()
})

test('an unconfigured jira mod is named with how to configure it, and Jira is not read', { plugins: [JIRA] }, async ($, on) => {
  const calls = jiraWorld(on, {
    issue: ISSUE,
    access: { state: 'unconfigured', missing: ['email', 'token de API'], configure: '/plugin configure jira@claude-mods' },
  })
  await startSession($, on)
  await $.command.run({ command: 'jira', args: '' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const msg = (await pane.find({ type: 'Text', text: /Falta configurar/ }))?.text
  expect(msg).toContain('Falta configurar el mod jira (email, token de API): /plugin configure jira@claude-mods')
  expect(calls.map(c => c.what)).toEqual(['access'])
  await pane.unmount()
})

test('a link to another Jira site is refused before reading it', { plugins: [JIRA] }, async ($, on) => {
  const calls = jiraWorld(on, { issue: ISSUE })
  await openIssue($, 'https://other.atlassian.net/browse/PROJ-2254')

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /otro|configurado para/ }))?.text).toContain(
    `pero el mod jira está configurado para ${SITE}`,
  )
  expect(calls.map(c => c.what)).toEqual(['access'])
  await pane.unmount()
})
