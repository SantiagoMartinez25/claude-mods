import { expect, test } from 'claude-code/testing'

const OPTIONS = { base_url: 'https://example.atlassian.net', email: 'me@example.com', api_token: 'test-token' }

const HREF = 'https://example.atlassian.net/browse/PROJ-2254'

const ISSUE = {
  key: 'PROJ-2254',
  url: HREF,
  summary: 'Login leaks passwords',
  type: 'Error',
  isBug: true,
  status: 'En revisión',
  statusCategory: 'indeterminate',
  assignee: 'Ana',
  assigneeId: 'acc-1',
  priority: 'Highest',
  priorityId: '1',
  description: 'Steps here',
  acceptance: '- Given X, then Y',
  hasAcceptance: true,
  lossy: { description: false, acceptance: false },
  extra: [],
}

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

const ok = (obj: unknown) => ({
  value: { exitCode: 0, stdout: JSON.stringify(obj), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

// Stands in for the Python bridge: answers by subcommand, records each call.
function jiraStub(on: Parameters<Parameters<typeof test>[1]>[1], issue: { current: typeof ISSUE }) {
  const calls: { argv: string[]; stdin?: string }[] = []
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_, e) => {
    const argv = [...e.argv].slice(2)
    calls.push({ argv, stdin: e.init?.stdin })
    if (argv[2] === 'options' && argv[3] === 'status')
      return ok({ options: [{ value: '31', label: 'Finalizada' }, { value: '21', label: 'En curso' }] })
    if (argv[2] === 'set') {
      if (argv[3] === 'status') issue.current = { ...issue.current, status: 'Finalizada', statusCategory: 'done' }
      if (argv[3] === 'acceptance') issue.current = { ...issue.current, acceptance: e.init?.stdin ?? '' }
      return ok({ ok: true })
    }
    return ok(issue.current)
  })
  return calls
}

async function openIssue($: Parameters<Parameters<typeof test>[1]>[0]) {
  const msg = await $.ui.mount({
    plugin: 'jira-viewer',
    component: 'AssistantMessage',
    requestId: 'm1',
    surface: 'desktop',
    props: { text: `Mirá [PROJ-2254](${HREF})`, isFirstOfReply: true },
  })
  await msg.press({ key: 'msg-m1', link: { href: HREF } })
  await msg.unmount()
}

test('clicking a Jira link in a reply opens the pane with the issue', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /Login leaks/ }))?.text).toBe('Login leaks passwords')
  expect((await pane.find({ type: 'Text', text: /CRITERIOS/ }))?.text).toBe('CRITERIOS DE ACEPTACIÓN')
  expect((await pane.find({ type: 'Text', text: /⇈/ }))?.text).toBe('⇈')
  await pane.unmount()
})

test('editing a block of the acceptance criteria saves it to Jira', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  const calls = jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'edit-acceptance' })
  await pane.press({ key: 'blk-edit-0' })
  await pane.input({ key: 'blk-input', text: '- New AC' })
  await pane.press({ key: 'save-acceptance' })

  const write = calls.find(c => c.argv[2] === 'set')
  expect(write?.argv.slice(1)).toEqual(['PROJ-2254', 'set', 'acceptance'])
  expect(write?.stdin).toBe('- New AC')
  expect(await pane.find({ type: 'Text', text: /Guardando/ })).toBeUndefined()
  await pane.unmount()
})

const LONG =
  'Hoy un evento tiene un solo cupo y esta línea es bastante más larga que el ancho del panel.\n\n' +
  '## Un título\n\n' +
  '- Un ítem de lista largo, que pasa del ancho del panel.\n' +
  '  - Un ítem anidado.\n' +
  '- Otro ítem corto.\n\n' +
  'Línea con salto forzado  \nque sigue en el mismo párrafo.\n\n' +
  '```\ncódigo\n\nque no se toca\n```\n\n' +
  '| a | b |\n|---|---|\n| 1 | 2 |'

test('a text field round-trips unchanged through the block editor', { options: OPTIONS }, async ($, on) => {
  const issue = { current: { ...ISSUE, description: LONG } }
  const calls = jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'edit-description' })
  await pane.press({ key: 'save-description' })

  expect(calls.find(c => c.argv[2] === 'set')?.stdin).toBe(LONG)
  await pane.unmount()
})

test('blocks can be added, moved and removed before saving', { options: OPTIONS }, async ($, on) => {
  const issue = { current: { ...ISSUE, description: 'Primero\n\n- a\n- b' } }
  const calls = jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'edit-description' })
  // Blocks: [Primero, - a, - b]. Add "- c" after "- b", move "- a" down, drop "Primero".
  await pane.press({ key: 'blk-add-2' })
  await pane.input({ key: 'blk-input', text: '- c' })
  await pane.press({ key: 'blk-down-1' })
  await pane.press({ key: 'blk-del-0' })
  await pane.press({ key: 'save-description' })

  expect(calls.find(c => c.argv[2] === 'set')?.stdin).toBe('- b\n- a\n- c')
  await pane.unmount()
})

test('an emptied block disappears and a paragraph after a list keeps its blank line', { options: OPTIONS }, async ($, on) => {
  const issue = { current: { ...ISSUE, description: '- a\n- b' } }
  const calls = jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'edit-description' })
  await pane.press({ key: 'blk-edit-0' })
  await pane.input({ key: 'blk-input', text: '   ' })
  await pane.press({ key: 'blk-add-0' })
  await pane.input({ key: 'blk-input', text: 'Párrafo final' })
  await pane.press({ key: 'save-description' })

  expect(calls.find(c => c.argv[2] === 'set')?.stdin).toBe('- b\n\nPárrafo final')
  await pane.unmount()
})

test('cancel leaves Jira untouched', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  const calls = jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'edit-description' })
  await pane.press({ key: 'blk-edit-0' })
  await pane.input({ key: 'blk-input', text: 'changed' })
  await pane.press({ key: 'cancel-description' })

  expect(calls.some(c => c.argv[2] === 'set')).toBe(false)
  expect((await pane.find({ type: 'Text', text: /Steps here/ })) === undefined).toBe(true) // drawn by Markdown
  await pane.unmount()
})

test('picking a status runs the transition and redraws', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  const calls = jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'edit-status' })
  await pane.select({ key: 'pick-status', value: '31' })

  expect(calls.find(c => c.argv[2] === 'set')?.argv.slice(2)).toEqual(['set', 'status', '31'])
  expect((await pane.find({ type: 'Text', text: /Finalizada/ }))?.text).toBe('● Finalizada')
  await pane.unmount()
})

test('a tool call naming the open issue refreshes the pane', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  jiraStub(on, issue)
  on('tool.call', () => ({ result: {} }))
  await openIssue($)

  issue.current = { ...ISSUE, summary: 'Renamed by an agent' }
  await $.tool.call({ tool: 'mcp__jira__jira_put', path: '/rest/api/3/issue/PROJ-2254' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /Renamed/ }))?.text).toBe('Renamed by an agent')
  await pane.unmount()
})

const CARD = (key: string, summary: string) => ({
  key,
  url: `https://example.atlassian.net/browse/${key}`,
  summary,
  type: 'Historia',
  isBug: false,
  status: 'Tareas por hacer',
  statusCategory: 'new',
  assignee: '',
  priority: 'Medium',
})

test('/jira with no key opens search with my recent issues, and a search replaces them', { options: OPTIONS }, async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'jira' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    const argv = [...e.argv].slice(2)
    if (argv[1] === 'recent') return ok({ cards: [CARD('PROJ-1', 'Mine one'), CARD('PROJ-2', 'Mine two')] })
    if (argv[1] === 'jql') {
      jqls.push(e.init?.stdin ?? '')
      return ok({ cards: [CARD('PROJ-9', 'Found by search')] })
    }
    return ok(ISSUE)
  })
  const jqls: string[] = []
  const prompts: string[] = []
  on('model.complete', (_, e) => {
    prompts.push(String(e.prompt))
    return {
      value: {
        isAnswered: true,
        text: '{"jql": "type = Error AND text ~ \\"login\\" ORDER BY created DESC", "answer": "Bugs de login."}',
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'jira', args: '' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /MIS ÚLTIMOS/ }))?.text).toBe('MIS ÚLTIMOS TICKETS CREADOS')
  expect(await pane.find({ type: 'Button', key: 'card-PROJ-1' })).toBeDefined()

  await pane.input({ key: 'search', text: 'login bugs', kind: 'submit' })
  expect(prompts[0]).toContain('Request: login bugs')
  expect(jqls).toEqual(['type = Error AND text ~ "login" ORDER BY created DESC'])
  expect((await pane.find({ type: 'Text', text: /RESULTADOS/ }))?.text).toBe('RESULTADOS')
  expect((await pane.find({ type: 'Text', text: /Bugs de login/ }))?.text).toBe('Bugs de login.')
  expect(await pane.find({ type: 'Button', key: 'card-PROJ-9' })).toBeDefined()

  await pane.press({ key: 'card-PROJ-9' })
  expect((await pane.find({ type: 'Text', text: /Login leaks/ }))?.text).toBe('Login leaks passwords')
  await pane.unmount()
})

const typed = (text: string) =>
  ({ text, wait: false, origin: { kind: 'composer' } }) as Parameters<
    Parameters<Parameters<typeof test>[1]>[0]['prompt']['submit']
  >[0]

test('the open issue rides along with what the person types, until taken out', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  jiraStub(on, issue)
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    seen.push(e.context)
    return { text: e.text, context: e.context }
  })

  await $.prompt.submit(typed('sin nada abierto'))
  await openIssue($)
  await $.prompt.submit(typed('editá esta historia'))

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

test('a reply without Jira links is left to the engine', { options: OPTIONS }, async ($, on) => {
  on('ui.render', ($, e) => {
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

test('the terminal hides text editing but keeps the pickers', { options: OPTIONS }, async ($, on) => {
  const issue = { current: ISSUE }
  jiraStub(on, issue)
  await openIssue($)

  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Button', key: 'edit-description' })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'edit-acceptance' })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'edit-status' })).toBeDefined()
  await pane.unmount()

  const desk = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await desk.find({ type: 'Button', key: 'edit-description' })).toBeDefined()
  await desk.unmount()
})

test('a pane that cannot be drawn says why instead of failing silently', { options: OPTIONS }, async ($, on) => {
  const toasts: string[] = []
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'terminal de 100 columnas, hacen falta 144' } }))
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))
    return { value: undefined }
  })
  on('process.run', () => ok(ISSUE))
  await openIssue($)
  expect(toasts.some(t => t.includes('144'))).toBe(true)
})

test('an unconfigured plugin loads and says how to configure it, without calling Jira', async ($, on) => {
  const runs: string[][] = []
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'jira' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    return ok({ cards: [] })
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'jira', args: '' })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const msg = await pane.find({ type: 'Text', text: /Falta configurar/ })
  expect(msg?.text).toContain('/plugin configure jira-viewer@claude-mods')
  expect(msg?.text).toContain('token de API')
  expect(runs).toEqual([])
  await pane.unmount()
})

test('the configured site and credentials reach the script through its environment', { options: OPTIONS }, async ($, on) => {
  const envs: (Record<string, string> | undefined)[] = []
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'jira' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    envs.push(e.init?.env as Record<string, string> | undefined)
    return ok({ cards: [] })
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'jira', args: '' })

  expect(envs[0]?.JIRA_BASE_URL).toBe('https://example.atlassian.net')
  expect(envs[0]?.JIRA_EMAIL).toBe('me@example.com')
  expect(envs[0]?.JIRA_API_TOKEN).toBe('test-token')
})
