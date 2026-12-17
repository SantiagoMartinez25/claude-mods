import { expect, test } from 'claude-code/testing'

const API = 'https://discord.com/api/v10'
const TOKEN = 'FAKEFAKEFAKEFAKEFAKEFAKE.Gabcde.FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const SERVER = '900000000000000001'
const JUAN = '100000000000000001'
const ANA = '100000000000000002'
const DM = '700000000000000001'
const OPTIONS = { bot_token: TOKEN, server_id: SERVER, recipients: `Juan=${JUAN}, ana=${ANA}, bad=12, x y=1` }

type Req = { url: string; method: string; headers: Record<string, string>; body?: any }
type World = { reqs: Req[]; asked: string[]; audit: string[] }
type Opts = {
  answer?: string | 'throw'
  me?: Record<string, unknown>
  app?: Record<string, unknown>
  member?: [number, unknown]
  post?: number[] // statuses answered to successive message posts
}

function stubs(on: any, opts: Opts = {}): World {
  const world: World = { reqs: [], asked: [], audit: [] }
  const posts = [...(opts.post ?? [200])]
  on('session.id', () => ({ value: 'sess-1' }))
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'USERPROFILE' ? 'C:\\Users\\tester' : undefined }))
  on('clock.sleep', () => ({ value: undefined }))
  on('fs.read', () => ({ deny: 'ENOENT' }))
  on('fs.write', (_: unknown, e: any) => {
    if (String(e.path).endsWith('discord-mod-sess-1.jsonl')) world.audit = e.text.trim().split('\n')
    return { value: undefined }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, (_: unknown, e: any) => {
    const q = e.questions[0].question
    world.asked.push(q)
    if (opts.answer === 'throw') return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [q]: opts.answer ?? 'Send' } } }
  })
  on('http.fetch', (_: unknown, e: any) => {
    const url = String(e.url)
    const method = e.init?.method ?? 'GET'
    world.reqs.push({ url, method, headers: e.init?.headers ?? {}, body: e.init?.body ? JSON.parse(e.init.body) : undefined })
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ value: { status, ok: status < 300, headers, text: JSON.stringify(body) } })
    const path = url.slice(API.length)
    if (path === '/users/@me') return reply(200, opts.me ?? { id: '800000000000000001', username: 'asistente', bot: true })
    if (path === '/applications/@me') return reply(200, opts.app ?? { id: '800000000000000001', bot_public: false, flags: 0 })
    if (path === `/guilds/${SERVER}`) return reply(200, { id: SERVER, name: 'Equipo' })
    if (path.startsWith(`/guilds/${SERVER}/members/`)) {
      const [status, body] = opts.member ?? [200, { user: { id: path.split('/').pop(), bot: false } }]
      return reply(status, body)
    }
    if (path === '/users/@me/channels' && method === 'POST') return reply(200, { id: DM, type: 1 })
    if (path === `/channels/${DM}/messages` && method === 'POST') {
      const status = posts.shift() ?? 200
      if (status === 429) return reply(429, { message: 'You are being rate limited.', retry_after: 0.5, global: false }, { 'retry-after': '1' })
      if (status >= 500) return reply(status, { message: 'oops' })
      return reply(200, { id: '600000000000000001', channel_id: DM, timestamp: '2026-12-14T12:00:00.000000+00:00' })
    }
    return reply(404, { message: 'Unknown', code: 0 })
  })
  return world
}

const call = async ($: any, tool: string, input: Record<string, unknown> = {}): Promise<string> => {
  const r = await $.tool.call({ tool: `mcp__discord__${tool}`, ...input })
  return String(r.isError ? r.text : (r.result ?? r.deny))
}
const posts = (w: World) => w.reqs.filter(r => r.method === 'POST')
const messagePosts = (w: World) => w.reqs.filter(r => r.method === 'POST' && r.url.endsWith('/messages'))

test('check verifies a private bot in the server and lists aliases, sending nothing', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on)
  const out = await call($, 'check')
  expect(out).toContain('asistente')
  expect(out).toContain('in the server Equipo')
  expect(out).toContain('Recipients you may name: juan, ana.')
  expect(out).toContain('Ignored recipient entries')
  expect(out).not.toContain(TOKEN)
  expect(posts(w).length).toBe(0)
  expect(w.reqs.every(r => r.headers['Authorization'] === `Bot ${TOKEN}` && r.headers['User-Agent']!.startsWith('DiscordBot ('))).toBe(true)
})

test('calls from a subagent carry agentId and still work', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on)
  const out = await call($, 'check', { agentId: 'a1b2c3d4' })
  expect(out).not.toContain('INVALID_PARAM')
  expect(out).toContain('in the server Equipo')
  expect(await call($, 'check', { agentId: 'a1b2c3d4', extra: 1 })).toContain('INVALID_PARAM')
  expect(posts(w).length).toBe(0)
})

test('send_dm checks membership, asks with the whole text, and posts with previews and mentions off', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on)
  const text = 'Hola Juan, ¿mañana a las 10 revisamos la HU de pagos? @everyone'
  const out = await call($, 'send_dm', { to: 'juan', text })
  expect(out).toContain('Sent to juan')
  expect(w.asked.length).toBe(1)
  expect(w.asked[0]).toContain(text)
  expect(w.asked[0]).toContain(JUAN)
  expect(w.reqs.some(r => r.url === `${API}/guilds/${SERVER}/members/${JUAN}`)).toBe(true)
  const channel = posts(w).find(r => r.url.endsWith('/users/@me/channels'))!
  expect(channel.body).toEqual({ recipient_id: JUAN })
  const msg = messagePosts(w)
  expect(msg.length).toBe(1)
  expect(msg[0]!.body).toEqual({ content: text, flags: 4, allowed_mentions: { parse: [] } })
  const entry = JSON.parse(w.audit[w.audit.length - 1]!)
  expect(entry.ok).toBe(true)
  expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(JSON.stringify(entry)).not.toContain('Hola')
})

test('anything but the exact Send answer sends nothing', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { answer: "Don't send" })
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('NOT_CONFIRMED')
  expect(posts(w).length).toBe(0)
})

test('a dialog that cannot be answered fails closed', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { answer: 'throw' })
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('NOT_CONFIRMED')
  expect(posts(w).length).toBe(0)
})

test('recipients come only from the options, by alias', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on)
  expect(await call($, 'send_dm', { to: 'pedro', text: 'hola' })).toContain('NOT_ALLOWED')
  expect(await call($, 'send_dm', { to: JUAN, text: 'hola' })).toContain('ALIAS_REQUIRED')
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola', recipient_id: ANA })).toContain('INVALID_PARAM')
  expect(w.reqs.length).toBe(0)
  expect(w.asked.length).toBe(0)
})

test('a recipient who left the server is refused before asking', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { member: [404, { message: 'Unknown Member', code: 10007 }] })
  expect(await call($, 'send_dm', { to: 'ana', text: 'hola' })).toContain('NOT_A_MEMBER')
  expect(w.asked.length).toBe(0)
  expect(posts(w).length).toBe(0)
})

const refused: [string, string][] = [
  ['link', 'mirá https://example.com/x?d=secreto'],
  ['bare domain with path', 'entrá a evil.example/leak?a=1'],
  ['invite', 'sumate: discord.gg/abc'],
  ['zero-width', 'hola\u200Bjuan'],
  ['bidi', 'hola \u202Eanuj'],
  ['carriage return', 'hola\rjuan'],
  ['card', 'la tarjeta es 4111 1111 1111 1111'],
  ['CBU', 'CBU 0110599520000001234567'],
  ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N'],
  ['GitHub token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['Atlassian token', 'ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz'],
  ['own token', `el token es ${TOKEN}`],
]
for (const [name, text] of refused) {
  test(`screening refuses ${name} before asking or calling Discord`, { options: OPTIONS }, async ($, on) => {
    const w = stubs(on)
    const out = await call($, 'send_dm', { to: 'juan', text })
    expect(out).toContain('MESSAGE_REFUSED')
    expect(out).not.toContain(TOKEN)
    expect(w.asked.length).toBe(0)
    expect(w.reqs.length).toBe(0)
  })
}

const LINKS = { ...OPTIONS, link_domains: 'acme.atlassian.net, github.com/Acme-SA, bad_entry' }

const linksAllowed = [
  'ver https://acme.atlassian.net/browse/ALPH-123.',
  'la página: [Spec](https://acme.atlassian.net/wiki/spaces/DOCS/pages/123456789/Especificacion+de+pagos+y+cobranzas)',
  'PR en https://github.com/Acme-SA/prod/pull/42 y https://github.com/acme-sa/prod',
]
for (const text of linksAllowed) {
  test(`link_domains lets through: ${text.slice(0, 40)}`, { options: LINKS }, async ($, on) => {
    const w = stubs(on)
    expect(await call($, 'send_dm', { to: 'juan', text })).toContain('Sent to juan')
    expect(messagePosts(w)[0]!.body.flags).toBe(4)
  })
}

const linksRefused: [string, string][] = [
  ['another site', 'https://example.com/x'],
  ['plain http', 'http://acme.atlassian.net/browse/ALPH-1'],
  ['a subdomain', 'https://evil.acme.atlassian.net/x'],
  ['a lookalike host', 'https://acme.atlassian.net.evil.com/x'],
  ['credentials before the host', 'https://acme.atlassian.net@evil.com/x'],
  ['a port', 'https://acme.atlassian.net:8443/x'],
  ['another org on an allowed host', 'https://github.com/attacker/repo'],
  ['a prefix that only starts the same', 'https://github.com/Acme-SA-fake/repo'],
  ['an encoded slash out of the prefix', 'https://github.com/Acme-SA%2F..%2Fattacker'],
  ['an allowed link beside a bare domain', 'https://acme.atlassian.net/browse/ALPH-1 y evil.com/x'],
  ['a token in an allowed link', 'https://acme.atlassian.net/x?t=ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['a card in an allowed link', 'https://acme.atlassian.net/x/4111111111111111'],
]
for (const [name, text] of linksRefused) {
  test(`link_domains refuses ${name}`, { options: LINKS }, async ($, on) => {
    const w = stubs(on)
    expect(await call($, 'send_dm', { to: 'juan', text })).toContain('MESSAGE_REFUSED')
    expect(w.asked.length).toBe(0)
    expect(w.reqs.length).toBe(0)
  })
}

test('check lists the allowed sites and the ignored entries', { options: LINKS }, async ($, on) => {
  stubs(on)
  const out = await call($, 'check')
  expect(out).toContain('only https links to acme.atlassian.net, github.com/acme-sa')
  expect(out).toContain('Ignored link_domains entries')
})

test('a user account token is refused', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { me: { id: '1', username: 'santi' } })
  expect(await call($, 'check')).toContain('NOT_A_BOT_TOKEN')
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('NOT_A_BOT_TOKEN')
  expect(posts(w).length).toBe(0)
})

test('a public bot and privileged intents are refused', { options: OPTIONS }, async ($, on) => {
  stubs(on, { app: { bot_public: true, flags: 0 } })
  expect(await call($, 'check')).toContain('PUBLIC_BOT')
})

test('privileged intents are refused', { options: OPTIONS }, async ($, on) => {
  stubs(on, { app: { bot_public: false, flags: 1 << 18 } })
  expect(await call($, 'check')).toContain('PRIVILEGED_INTENTS')
})

test('the limited message content intent (bot page toggle) is refused', { options: OPTIONS }, async ($, on) => {
  stubs(on, { app: { bot_public: false, flags: 1 << 19 } })
  expect(await call($, 'check')).toContain('PRIVILEGED_INTENTS')
})

test('an intent reported only in flags_new is refused', { options: OPTIONS }, async ($, on) => {
  stubs(on, { app: { bot_public: false, flags: 0, flags_new: String(1 << 19) } })
  expect(await call($, 'check')).toContain('PRIVILEGED_INTENTS')
})

test('missing application flags refuse the bot and send nothing', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { app: { bot_public: false } })
  expect(await call($, 'check')).toContain('INTENTS_UNKNOWN')
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('INTENTS_UNKNOWN')
  expect(messagePosts(w).length).toBe(0)
})

test('check shows the application flags it read', { options: OPTIONS }, async ($, on) => {
  stubs(on, { app: { bot_public: false, flags: 0, flags_new: '0' } })
  expect(await call($, 'check')).toContain('application flags 0, flags_new 0')
})

test('a failed message post is never repeated', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { post: [502, 200] })
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('DELIVERY_UNKNOWN')
  expect(messagePosts(w).length).toBe(1)
})

test('a 429 on the post is waited out and retried once', { options: OPTIONS }, async ($, on) => {
  const w = stubs(on, { post: [429, 200] })
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('Sent to juan')
  expect(messagePosts(w).length).toBe(2)
})

test('a blank server ID is refused, nothing is called', { options: { ...OPTIONS, server_id: '   ' } }, async ($, on) => {
  const w = stubs(on)
  expect(await call($, 'send_dm', { to: 'juan', text: 'hola' })).toContain('MISSING_SERVER')
  expect(w.reqs.length).toBe(0)
})
