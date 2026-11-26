import { expect, test } from 'claude-code/testing'

// A long session: 3000 rows with big tool outputs full of absolute paths, and a
// disk that counts stats. Drawing a long reply must stay well inside the
// engine's 30 s budget, with few stats.
const HOME = 'C:/Users/Ada Dev'
const NOTE = `${HOME}/Vault/Notas (ref)/Notas/Mercado de capitales.md`

const filler = (i: number) =>
  Array.from({ length: 40 }, (_, j) => `${HOME}/proj${i % 50}/src/mod${j}/file-${i}-${j}.ts:12: const x = 1`).join('\n')

const ROWS: any[] = Array.from({ length: 2000 }, (_, i) => ({
  role: 'assistant',
  text: `Paso ${i}: revisé src/mod${i % 40}/index.ts y el informe-final.`,
  toolUses: [
    {
      tool_use_id: `t${i}`,
      tool: i === 1500 ? 'Bash' : 'Grep',
      input: i === 1500 ? { command: `cd "/c/Users/Ada Dev/Vault/Notas (ref)" && ls Notas` } : { pattern: 'x', path: `${HOME}/proj${i % 50}` },
      text: i === 1500 ? 'Notas/Mercado de capitales.md' : filler(i),
    },
  ],
}))

const REPLY = Array.from(
  { length: 60 },
  (_, i) =>
    `- En Mercado de capitales.md y en src/mod${i % 40}/index.ts, el mal-nombre-${i} y la nota v1.${i} e.g. algo.md más palabras sueltas de relleno.`,
).join('\n')

test('a long session and a long reply draw fast, with few stats', async ($, on) => {
  let stats = 0
  let seen = ''
  on('session.cwd', () => ({ value: `${HOME}/proj0` }))
  on('session.root', () => ({ value: `${HOME}/proj0` }))
  on('session.messages', () => ({ value: ROWS }))
  on('env.get', () => ({ value: HOME }))
  on('fs.stat', (_: unknown, e: any) => {
    stats++
    if (String(e.path).split('\\').join('/') !== NOTE) throw new Error('stat failed: ENOENT')
    return { value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } }
  })
  on('ui.render', { component: 'AssistantMessage' }, (_: unknown, e: any, next: any) => {
    seen = e.props.text
    return next(e)
  })

  const started = Date.now()
  const ui = await $.ui.mount({
    plugin: 'path-links',
    surface: 'terminal',
    component: 'AssistantMessage',
    props: { text: REPLY, isFirstOfReply: true },
  })
  await ui.unmount()
  const ms = Date.now() - started

  expect(stats).toBeLessThan(200)
  expect(seen).toContain('[Mercado de capitales.md](file:///')
  expect(ms).toBeLessThan(5000)

})
