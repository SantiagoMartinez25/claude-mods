import { expect, test } from 'claude-code/testing'

const HOME = 'C:/Users/Ada Dev'
const VAULT = `${HOME}/Vault/Notas (ref)`
const FILES: Record<string, string> = {
  [`${HOME}/.claude`]: 'dir',
  [`${HOME}/proj`]: 'dir',
  [`${HOME}/proj/inbox`]: 'dir',
  [`${HOME}/proj/1`]: 'file',
  [`${HOME}/.claude/CLAUDE.md`]: 'file',
  [`${HOME}/proj/prod/AGENTS.md`]: 'file',
  [`${VAULT}/Notas/Mercado.md`]: 'file',
  [`${VAULT}/Libros/Mercados e Instrumentos Financieros.md`]: 'file',
  [`${VAULT}/Notas/Mercado de capitales.md`]: 'file',
  [`${VAULT}/Templates/Nota literaria - Template.md`]: 'file',
  [`${HOME}/.claude/skills/agenda-equipo`]: 'dir',
  [`${HOME}/a/README.md`]: 'file',
  [`${HOME}/b/README.md`]: 'file',
  [`${HOME}/proj/iniciativas/topes/decisiones.md`]: 'file',
  [`${HOME}/proj/plantillas/iniciativa/decisiones.md`]: 'file',
}

// What the session saw: a Read with a backslash path, a Glob result, and two
// different README.md files.
const ROWS = [
  {
    role: 'assistant',
    text: '',
    toolUses: [
      { tool_use_id: '1', tool: 'Read', input: { file_path: `${VAULT}/Notas/Mercado.md`.split('/').join('\\') }, text: 'ok' },
      { tool_use_id: '2', tool: 'Glob', input: { pattern: '**/*.md' }, text: `${VAULT}/Libros/Mercados e Instrumentos Financieros.md\n${HOME}/a/README.md` },
      { tool_use_id: '3', tool: 'Grep', input: { pattern: 'x' }, text: `${HOME}/b/README.md:3: x` },
      // Two decisiones.md: one edited, one only printed by a listing after cd.
      { tool_use_id: '6', tool: 'Edit', input: { file_path: `${HOME}\\proj\\iniciativas\\topes\\decisiones.md`, old_string: 'a', new_string: 'b' }, text: 'ok' },
      { tool_use_id: '7', tool: 'Bash', input: { command: `cd "${HOME}/proj/plantillas" && head */*` }, text: '=== iniciativa/decisiones.md\n# Decisiones' },
    ],
  },
  {
    // The study session's way: cd in Git Bash spelling, then relative names.
    role: 'assistant',
    text: '',
    toolUses: [
      {
        tool_use_id: '4',
        tool: 'Bash',
        input: { command: `cd "/c/Users/Ada Dev/Vault/Notas (ref)" && ls Notas` },
        text: '== Notas/Mercado de capitales.md\nAhorro.md',
      },
      {
        tool_use_id: '5',
        tool: 'Bash',
        input: { command: `cat "/c/Users/Ada Dev/Vault/Notas (ref)/Templates/Nota literaria - Template.md"` },
        text: '# Template',
      },
    ],
  },
]

const draw = async ($: any, on: any, text: string): Promise<string> => {
  let seen = ''
  on('session.cwd', () => ({ value: `${HOME}/proj` }))
  on('session.root', () => ({ value: `${HOME}/proj` }))
  on('session.messages', () => ({ value: ROWS }))
  on('env.get', () => ({ value: HOME }))
  on('fs.stat', (_: unknown, e: any) => {
    const kind = FILES[String(e.path).split('\\').join('/')]
    if (!kind) throw new Error('stat failed: ENOENT')
    return { value: { kind, size: 0, mtimeMs: 0, isLink: false } }
  })
  on('ui.render', { component: 'AssistantMessage' }, (_: unknown, e: any, next: any) => {
    seen = e.props.text
    return next(e)
  })
  const ui = await $.ui.mount({
    plugin: 'path-links',
    surface: 'terminal',
    component: 'AssistantMessage',
    props: { text, isFirstOfReply: true },
  })
  await ui.unmount()
  return seen
}

const url = (p: string) => `file:///${p.split(' ').join('%20').replace('(', '%28').replace(')', '%29')}`

test('links paths written in full, under a list folder, or under the cwd', async ($, on) => {
  const text = [
    'Cambios:',
    '- ~/.claude/',
    '  - CLAUDE.md: reglas globales.',
    '  - no-existe.md: no se toca.',
    '- `~/.claude/CLAUDE.md` en código.',
    '- prod/AGENTS.md: sección nueva.',
    'Ver C:\\Users\\Ada Dev\\.claude\\CLAUDE.md para más.',
    '- [ya enlazado](https://example.com/a/b.md) y v1.2 y e.g. nada.',
    'Capital × (CER al retirar / CER al invertir) y a // b y ./ y ../ quedan.',
    'La ruta /api/inbox, el comando /inbox, la nota /1 y /n quedan; inbox/ y /c/Users/Ada Dev/.claude/ no.',
    '```',
    '~/.claude/',
    '```',
  ].join('\n')
  const out = await draw($, on, text)
  expect(out).toContain(`- [~/.claude/](${url(`${HOME}/.claude/`)})`)
  expect(out).toContain(`  - [CLAUDE.md](${url(`${HOME}/.claude/CLAUDE.md`)}): reglas`)
  expect(out).toContain('  - no-existe.md: no se toca.')
  expect(out).toContain(`[\`~/.claude/CLAUDE.md\`](${url(`${HOME}/.claude/CLAUDE.md`)})`)
  expect(out).toContain(`[prod/AGENTS.md](${url(`${HOME}/proj/prod/AGENTS.md`)}): sección`)
  expect(out).toContain(`Ver [C:\\Users\\Ada Dev\\.claude\\CLAUDE.md](${url(`${HOME}/.claude/CLAUDE.md`)}) para más.`)
  expect(out).toContain('[ya enlazado](https://example.com/a/b.md) y v1.2 y e.g. nada.')
  expect(out).toContain('```\n~/.claude/\n```')
  expect(out).toContain('Capital × (CER al retirar / CER al invertir) y a // b y ./ y ../ quedan.')
  expect(out).toContain('La ruta /api/inbox, el comando /inbox, la nota /1 y /n quedan; ')
  expect(out).toContain(`[inbox/](${url(`${HOME}/proj/inbox/`)}) y [/c/Users/Ada Dev/.claude/](${url(`${HOME}/.claude/`)}) no.`)
})

test('links names the session saw elsewhere, and skips ambiguous ones', async ($, on) => {
  const text = [
    'Libros/Mercados e Instrumentos Financieros.md quedó con el contenido.',
    '¿Qué diferencia hay con tu nota Mercado.md y un "mercado financiero"?',
    'La fuente es Mercados e Instrumentos Financieros.md, ya creada.',
    'Mirá el README.md del proyecto.',
    'Lo registré en los hallazgos y en decisiones.md. Un instrumento sale del padre.',
    '- En Mercado de capitales.md hoy dice "es un tipo de [[mercado]]".',
    'y lo revisé: Templates/Nota literaria - Template.md quedó exactamente como lo armamos.',
    'Armalo como una skill global, igual que agenda-equipo, para todos. Un mal-nombre no se toca.',
  ].join('\n')
  const out = await draw($, on, text)
  const book = url(`${VAULT}/Libros/Mercados e Instrumentos Financieros.md`)
  expect(out).toContain(`[Libros/Mercados e Instrumentos Financieros.md](${book}) quedó`)
  expect(out).toContain(`tu nota [Mercado.md](${url(`${VAULT}/Notas/Mercado.md`)}) y un`)
  expect(out).toContain(`La fuente es [Mercados e Instrumentos Financieros.md](${book}), ya creada.`)
  expect(out).toContain('Mirá el README.md del proyecto.')
  expect(out).toContain(`y en [decisiones.md](${url(`${HOME}/proj/iniciativas/topes/decisiones.md`)}). Un instrumento`)
  expect(out).toContain(`igual que [agenda-equipo](${url(`${HOME}/.claude/skills/agenda-equipo/`)}), para todos. Un mal-nombre no se toca.`)
  expect(out).toContain(`revisé: [Templates/Nota literaria - Template.md](${url(`${VAULT}/Templates/Nota literaria - Template.md`)}) quedó`)
  expect(out).toContain(`- En [Mercado de capitales.md](${url(`${VAULT}/Notas/Mercado de capitales.md`)}) hoy dice "es un tipo de [[mercado]]".`)
})
