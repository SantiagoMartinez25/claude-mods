import { expect, test } from 'claude-code/testing'

const draw = async ($: any, on: any, text: string): Promise<string> => {
  let seen = ''
  const HOME = 'C:/Users/Santiago Martinez'
  const FILES: Record<string, string> = {
    [`${HOME}/.claude`]: 'dir',
    [`${HOME}/.claude/CLAUDE.md`]: 'file',
    [`${HOME}/proj/prod/AGENTS.md`]: 'file',
  }
  on('session.cwd', () => ({ value: `${HOME}/proj` }))
  on('session.root', () => ({ value: `${HOME}/proj` }))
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

test('links home-relative folders, nested files and leaves the rest', async ($, on) => {
  const text = [
    'Cambios:',
    '- ~/.claude/',
    '  - CLAUDE.md: reglas globales.',
    '  - no-existe.md: no se toca.',
    '- `~/.claude/CLAUDE.md` en código.',
    '- prod/AGENTS.md: sección nueva.',
    'Ver C:\\Users\\Santiago Martinez\\.claude\\CLAUDE.md para más.',
    '- [ya enlazado](https://example.com/a/b.md) y v1.2 y e.g. nada.',
    '```',
    '~/.claude/',
    '```',
  ].join('\n')
  const out = await draw($, on, text)
  expect(out).toContain('[~/.claude/](file:///')
  expect(out).toContain('/.claude/)')
  expect(out).toContain('[CLAUDE.md](file:///')
  expect(out).toContain('/.claude/CLAUDE.md)')
  expect(out).toContain('  - no-existe.md: no se toca.')
  expect(out).toContain('[`~/.claude/CLAUDE.md`](file:///')
  expect(out).toContain('[ya enlazado](https://example.com/a/b.md) y v1.2 y e.g. nada.')
  expect(out).toContain('```\n~/.claude/\n```')
  expect(out).toContain('Santiago%20Martinez')
  expect(out).toContain('[prod/AGENTS.md](file:///C:/Users/Santiago%20Martinez/proj/prod/AGENTS.md): sección')
  expect(out).toContain('Ver [C:\\Users\\Santiago Martinez\\.claude\\CLAUDE.md](file:///C:/Users/Santiago%20Martinez/.claude/CLAUDE.md) para más.')
})
