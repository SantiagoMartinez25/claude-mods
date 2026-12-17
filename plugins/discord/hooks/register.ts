import type { EngineInterface, HttpInit, HttpResponse, Register } from 'claude-code'

// Send-only Discord access for the model: a direct message from the user's own
// private bot to a recipient on an allowlist. Every limit lives here, in code
// the model cannot skip:
// - only a bot token works: requests always carry `Bot <token>`, and before the
//   first send the token must belong to a bot (users/@me `bot: true`) whose
//   application is private (no Public Bot) and has no privileged intents;
// - requests go only to six fixed paths under https://discord.com/api/v10
//   (`network.hosts` in plugin.json only informs; it blocks nothing);
// - recipients come only from the mod's options; the model names an alias,
//   never an ID; and right before each send the recipient must still be a
//   member of the configured server (the team's), which the bot must be in;
// - each message is screened before anyone is asked: no invisible or control
//   characters, no links but https links to the sites the user listed
//   (link_domains), nothing that looks like a card number, a CBU, a token or
//   a key;
// - the user confirms every message in a dialog that shows it whole; anything
//   but the exact "Send" answer, and any failure to ask, sends nothing;
// - link previews and mentions are always off (flags SUPPRESS_EMBEDS,
//   allowed_mentions parse []);
// - one message per call, a cap per session, no parallel calls, and a message
//   is never re-posted after an answer that leaves its delivery in doubt;
// - every call is written to an audit log: who, how long, the message's
//   sha256, never its text and never the token.
// The token comes from the mod's options (Claude Code's secure storage), stays
// in this module and only goes into the Authorization header; it is also
// scrubbed from every answer, as a second layer.

const API = 'https://discord.com/api/v10'
const VERSION = '0.1.0'
const USER_AGENT = `DiscordBot (https://github.com/SantiagoMartinez25/claude-mods, ${VERSION}) claude-mods-discord`
const CONFIGURE = '/plugin configure discord@claude-mods'
const AUDIT_FILE = 'discord-mod.jsonl'
const AUDIT_MAX_CHARS = 2_000_000

const MAX_CHARS = 2000
const MAX_SENDS_PER_SESSION = 20
const MAX_RETRIES = 2
const MAX_RETRY_WAIT_MS = 10_000
const SUPPRESS_EMBEDS = 1 << 2
// Application flags for the privileged gateway intents (presence, guild
// members, message content), each with its "limited" twin.
const PRIVILEGED_INTENTS = (1 << 12) | (1 << 13) | (1 << 14) | (1 << 15) | (1 << 18) | (1 << 19)
const BUDGET: Record<string, number> = { check: 8, send_dm: 12 }

const SNOWFLAKE_RE = /^\d{17,20}$/
const ALIAS_RE = /^[a-z0-9_-]{1,32}$/
const TOKEN_RE = /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/

type Fetch = (url: string, init?: HttpInit) => Promise<HttpResponse>
type Recipient = { alias: string; id: string }
/** A site links may point to: a host, and optionally a path prefix on it. */
type LinkRule = { host: string; path: string }
type Settings = { token: string; serverId: string; recipients: Recipient[]; badRecipients: string[]; linkRules: LinkRule[]; badLinkRules: string[] }
type Bot = { id: string; name: string; server: string; flags: string }
type Io = { fetch: Fetch; sleep: (ms: number) => Promise<void>; ask: (q: string) => Promise<string>; calls: number; budget: number }

let settings: Settings = { token: '', serverId: '', recipients: [], badRecipients: [], linkRules: [], badLinkRules: [] }
// The bot behind the token, checked once per load.
let vetted: Promise<Bot> | undefined
let sends = 0

/** An error the model can act on: a stable code, whether retrying can help, and what to do. */
class DcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint = '',
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
  get retryable(): boolean {
    return RETRYABLE.has(this.code)
  }
}
const RETRYABLE = new Set(['RATE_LIMITED', 'NETWORK_ERROR', 'UPSTREAM_UNAVAILABLE'])

// --- Settings ----------------------------------------------------------------

export function readSettings(options: Readonly<Record<string, unknown>>): Settings {
  const s = (k: string) => (typeof options[k] === 'string' ? (options[k] as string).trim() : '')
  const recipients: Recipient[] = []
  const badRecipients: string[] = []
  for (const pair of s('recipients').split(',').map(x => x.trim()).filter(Boolean)) {
    const m = /^([^=\s]+)\s*=\s*(\S+)$/.exec(pair)
    const alias = m?.[1]?.toLowerCase() ?? ''
    const id = m?.[2] ?? ''
    if (!m || !ALIAS_RE.test(alias) || !SNOWFLAKE_RE.test(id) || recipients.some(r => r.alias === alias)) badRecipients.push(pair.slice(0, 60))
    else recipients.push({ alias, id })
  }
  const linkRules: LinkRule[] = []
  const badLinkRules: string[] = []
  for (const entry of s('link_domains').split(/[,\s]+/).filter(Boolean)) {
    const raw = entry.replace(/^https:\/\//i, '').replace(/\/+$/, '')
    const slash = raw.indexOf('/')
    const host = (slash < 0 ? raw : raw.slice(0, slash)).toLowerCase()
    const path = slash < 0 ? '' : raw.slice(slash).toLowerCase()
    if (HOST_RE.test(host) && LINK_PATH_RE.test(path)) linkRules.push({ host, path })
    else badLinkRules.push(entry.slice(0, 80))
  }
  return { token: s('bot_token').replace(/^Bot\s+/i, ''), serverId: s('server_id'), recipients, badRecipients, linkRules, badLinkRules }
}

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/
const LINK_PATH_RE = /^(?:\/[a-z0-9._~-]+)*$/

/** An https link with no credentials or port, to a listed host and under its path prefix. */
export function linkAllowed(u: URL): boolean {
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  // Encoded slashes, backslashes and dots could step out of a path prefix once a server decodes them.
  if (/%2f|%5c|%2e|\\/i.test(u.pathname)) return false
  const path = u.pathname.toLowerCase()
  return settings.linkRules.some(r => u.hostname === r.host && (!r.path || path === r.path || path.startsWith(`${r.path}/`)))
}

function requireToken(): void {
  if (!settings.token)
    throw new DcError('MISSING_CREDENTIALS', 'The discord mod has no bot token.', `Ask the user to run ${CONFIGURE}. Never ask for the token in the chat.`)
  if (!TOKEN_RE.test(settings.token))
    throw new DcError('INVALID_TOKEN_FORMAT', 'The configured value does not look like a Discord bot token.', `Ask the user to paste the bot token again with ${CONFIGURE}.`)
  if (!SNOWFLAKE_RE.test(settings.serverId))
    throw new DcError('MISSING_SERVER', 'The discord mod has no valid server ID: the bot may only write to members of that server.', `Ask the user to set server_id (right-click the server → Copy Server ID) with ${CONFIGURE}.`)
}

// --- HTTP ----------------------------------------------------------------------

/** The only six requests the mod ever makes; the server is always the configured one. */
export function allowedRequest(method: string, url: string): boolean {
  if (!url.startsWith(`${API}/`) || /%|\\|\?|#|\/\.\.?(\/|$)/.test(url.slice(API.length))) return false
  const path = url.slice(API.length)
  const server = `/guilds/${settings.serverId}`
  const isServerPath = SNOWFLAKE_RE.test(settings.serverId) && (path === server || (path.startsWith(`${server}/members/`) && SNOWFLAKE_RE.test(path.slice(server.length + 9))))
  if (method === 'GET') return path === '/users/@me' || path === '/applications/@me' || isServerPath
  if (method === 'POST') return path === '/users/@me/channels' || /^\/channels\/\d{17,20}\/messages$/.test(path)
  return false
}

function parseBody(text: string): Record<string, any> {
  try {
    const d = JSON.parse(text)
    return d && typeof d === 'object' ? d : {}
  } catch {
    return {}
  }
}

function retryAfterMs(res: HttpResponse, body: Record<string, any>): number {
  const fromBody = typeof body.retry_after === 'number' ? body.retry_after : NaN
  const fromHeader = Number(res.headers['retry-after'])
  const secs = Number.isFinite(fromBody) ? fromBody : Number.isFinite(fromHeader) ? fromHeader : 1
  return Math.max(0, Math.ceil(secs * 1000))
}

/**
 * One request. `isSafeToRepeat` says whether a network error or a 5xx may be
 * retried: never for posting the message, whose delivery is then in doubt.
 */
async function request(io: Io, method: 'GET' | 'POST', path: string, body?: unknown, isSafeToRepeat = method === 'GET'): Promise<Record<string, any>> {
  const url = `${API}${path}`
  if (!allowedRequest(method, url))
    throw new DcError('BLOCKED_URL', 'Refused a request outside the Discord API paths this mod uses.', 'This is a bug in the mod: report it, do not retry.')
  for (let attempt = 0; ; attempt++) {
    if (io.calls >= io.budget)
      throw new DcError('CALL_BUDGET_EXCEEDED', `This tool call already made ${io.budget} requests to Discord, the most it may make.`, 'Do not retry in a loop; tell the user.')
    io.calls++
    let res: HttpResponse
    try {
      res = await io.fetch(url, {
        method,
        headers: {
          Authorization: `Bot ${settings.token}`,
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch (err) {
      if (isSafeToRepeat && attempt < MAX_RETRIES) {
        await io.sleep(500 * (attempt + 1))
        continue
      }
      const what = (err instanceof Error ? err.message : String(err)).slice(0, 300)
      if (!isSafeToRepeat)
        throw new DcError('DELIVERY_UNKNOWN', `The connection failed while posting the message, so it may or may not have been delivered: ${what}`, 'Do not send it again on your own: tell the user, who can check the DM in Discord.')
      throw new DcError('NETWORK_ERROR', `No connection to Discord: ${what}`, 'Retry later or check the connection to discord.com.')
    }
    const data = parseBody(res.text)
    const code = typeof data.code === 'number' ? data.code : 0
    const upstream = typeof data.message === 'string' ? data.message.slice(0, 300) : `HTTP ${res.status}`
    if (res.status === 429) {
      // A 429 is never processed, so even the message post may be repeated.
      const wait = retryAfterMs(res, data)
      if (attempt < MAX_RETRIES && wait <= MAX_RETRY_WAIT_MS) {
        await io.sleep(wait)
        continue
      }
      throw new DcError('RATE_LIMITED', `Discord asks to wait ${Math.ceil(wait / 1000)} s.`, 'Tell the user and make the next call only after the wait; never run calls in parallel.', wait)
    }
    if (res.status >= 500) {
      if (isSafeToRepeat && attempt < MAX_RETRIES) {
        await io.sleep(1000 * (attempt + 1))
        continue
      }
      if (!isSafeToRepeat)
        throw new DcError('DELIVERY_UNKNOWN', `Discord answered HTTP ${res.status} while posting the message, so it may or may not have been delivered.`, 'Do not send it again on your own: tell the user, who can check the DM in Discord.')
      throw new DcError('UPSTREAM_UNAVAILABLE', `Discord answered HTTP ${res.status}.`, 'Retry later; do not retry in a loop.')
    }
    if (res.status === 401) {
      vetted = undefined
      throw new DcError('UNAUTHENTICATED', 'Discord rejected the token (401): it was reset, revoked, or is not a bot token.', `Ask the user to set the bot token again with ${CONFIGURE}. Do not retry.`)
    }
    if (code === 50278) throw new DcError('NO_MUTUAL_SERVER', 'The bot shares no server with this person, so it cannot DM them.', 'Tell the user: the person must be in a server the bot is in.')
    if (code === 50007) throw new DcError('CANNOT_DM', 'Discord does not let the bot DM this person: they share no server with it, or they turned off DMs from server members.', 'Tell the user; do not retry.')
    if (code === 40003) throw new DcError('OPENING_DMS_TOO_FAST', 'Discord says the bot is opening DMs too fast.', 'Stop sending and tell the user; try much later.')
    if (code === 10007) throw new DcError('NOT_A_MEMBER', 'This person is not a member of the configured server, so the bot may not write to them.', 'Tell the user; only members of the server can receive messages.')
    if (code === 10004 || code === 50001) throw new DcError('BOT_NOT_IN_SERVER', 'The bot is not in the configured server, or cannot see it.', `Ask the user to invite the bot to the server, or to fix server_id with ${CONFIGURE}.`)
    if (code === 10013 || res.status === 404) throw new DcError('UNKNOWN_USER', 'Discord does not know this user, or the bot cannot see them.', 'Ask the user to check the ID in the mod options.')
    if (res.status === 403) throw new DcError('FORBIDDEN', `Discord refused the request (403): ${upstream}`, 'Do not retry.')
    if (res.status >= 300 && res.status < 400) throw new DcError('UNEXPECTED_REDIRECT', `Discord answered a redirect (HTTP ${res.status}).`, 'Do not retry; tell the user.')
    if (!res.ok) throw new DcError(res.status === 400 ? 'REQUEST_REJECTED' : 'UPSTREAM_ERROR', `Discord rejected the request: ${upstream}`, 'Do not retry in a loop.')
    return data
  }
}

/** The token must be a private bot's, with no privileged intents. Once per load. */
async function vet(io: Io): Promise<Bot> {
  requireToken()
  vetted ??= (async () => {
    const me = await request(io, 'GET', '/users/@me')
    if (me.bot !== true)
      throw new DcError('NOT_A_BOT_TOKEN', 'The token does not belong to a bot account. This mod only works with a bot token; automating a user account breaks Discord\'s terms.', `Ask the user to set a bot token with ${CONFIGURE}.`)
    const app = await request(io, 'GET', '/applications/@me')
    if (app.bot_public !== false)
      throw new DcError('PUBLIC_BOT', 'The bot is public: anyone could add it to a server.', 'Ask the user to turn off Public Bot in the Developer Portal (Bot tab), then call check again.')
    // `flags` is the legacy 31-bit field; `flags_new` is a string with every
    // bit. Read both, and refuse when neither is there: unknown is not "none".
    const legacy = typeof app.flags === 'number' && Number.isSafeInteger(app.flags) ? BigInt(app.flags) : undefined
    const full = typeof app.flags_new === 'string' && /^\d{1,40}$/.test(app.flags_new) ? BigInt(app.flags_new) : undefined
    if (legacy === undefined && full === undefined)
      throw new DcError('INTENTS_UNKNOWN', 'Discord did not say which intents the bot has (no application flags in its answer), so the mod cannot confirm that none are privileged.', 'Tell the user; do not retry. The mod refuses to send until Discord reports the flags.')
    const flags = (legacy ?? 0n) | (full ?? 0n)
    if (flags & BigInt(PRIVILEGED_INTENTS))
      throw new DcError('PRIVILEGED_INTENTS', `The bot has privileged intents turned on (presence, server members or message content), which a send-only bot does not need (application flags ${flags}).`, 'Ask the user to turn them off in the Developer Portal (Bot tab), then call check again.')
    const guild = await request(io, 'GET', `/guilds/${settings.serverId}`)
    return { id: String(me.id ?? ''), name: String(me.global_name ?? me.username ?? 'the bot').slice(0, 80), server: String(guild.name ?? settings.serverId).slice(0, 100), flags: `flags ${legacy ?? 'absent'}, flags_new ${full ?? 'absent'}` }
  })()
  try {
    return await vetted
  } catch (err) {
    vetted = undefined
    throw err
  }
}

// --- Screening the text ------------------------------------------------------

// Control and format characters that hide or reorder text: what the user
// approves must be what is sent. Tabs and line feeds pass; emoji variation
// selectors pass.
// Built from code points so no invisible character sits in this file.
const INVISIBLE_RANGES: [number, number][] = [
  [0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5],
  [0x180b, 0x180e], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0d], [0xfeff, 0xfeff],
  [0xffa0, 0xffa0], [0xfff0, 0xfffb], [0xe0000, 0xe01ef],
]
function isInvisible(text: string): boolean {
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0
    if (INVISIBLE_RANGES.some(([a, b]) => c >= a && c <= b)) return true
  }
  return false
}
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi
// What still reads as a link once the allowed URLs are taken out.
const LINK_RES = [/\b[a-z][a-z0-9+.-]*:\/\/?\S/i, /\bwww\.\S/i, /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\/\S*/i, /\b(?:discord\.gg|discord\.com\/invite)\b/i]
const SECRET_RES: [string, RegExp][] = [
  ['a JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['a Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['an Atlassian token', /\bATATT[A-Za-z0-9_=-]{20,}/],
  ['an AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['an API key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['a Discord token', /\b[A-Za-z0-9_-]{20,30}\.[A-Za-z0-9_-]{5,8}\.[A-Za-z0-9_-]{25,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a long key-like string', /[A-Za-z0-9+/_-]{40,}={0,2}/],
]

export function luhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return sum % 10 === 0
}

/** Why a text may not be sent; empty when it may. Never echoes what matched. */
export function screen(text: string): string[] {
  const why: string[] = []
  const notListed = settings.linkRules.length
    ? 'it holds a link that is not an https link to a site in link_domains'
    : 'it holds a link or a web address, and no site is allowed (link_domains is empty)'
  if (isInvisible(text)) why.push('it holds invisible, control or direction characters (zero-width, bidi, carriage return...), so what you approve could differ from what is sent')
  // Each allowed link is replaced by its decoded path and query parts, so the
  // checks below still see a secret or a number carried inside it.
  let rest = text
  for (const found of text.match(URL_RE) ?? []) {
    const candidate = found.replace(/[).,;:!?\]*_~>]+$/, '')
    let u: URL | undefined
    try {
      u = new URL(candidate)
    } catch {
      u = undefined
    }
    if (!u || !linkAllowed(u)) {
      why.push(notListed)
      continue
    }
    const decode = (x: string) => {
      try {
        return decodeURIComponent(x)
      } catch {
        return x
      }
    }
    const query: string[] = []
    u.searchParams.forEach((value, key) => query.push(key, value))
    const parts = [...u.pathname.split('/').map(decode), ...query, decode(u.hash.slice(1))]
    rest = rest.replace(candidate, ` ${parts.join(' ')} `)
  }
  if (LINK_RES.some(re => re.test(rest))) why.push(notListed)
  for (const run of rest.match(/\d(?:[ .-]?\d)*/g) ?? []) {
    const digits = run.replace(/\D/g, '')
    if (digits.length === 22) why.push('it holds a 22-digit number, like a CBU')
    else if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) why.push('it holds a number shaped like a card number')
  }
  for (const [name, re] of SECRET_RES) if (re.test(rest)) why.push(`it holds what looks like ${name}`)
  if (settings.token && text.includes(settings.token)) why.push('it holds the bot token')
  return [...new Set(why)]
}

// --- Tools -------------------------------------------------------------------

const DATA_NOTE = 'The bot writes as itself (an app account), never as the user: say who is writing when it is not obvious.'

const TOOLS = [
  {
    name: 'check',
    description: `Verify the Discord bot: that the token is a private bot's with no privileged intents and that the bot is in the configured server, and list the recipient aliases the user allowed. Sends nothing. Call it before the first send of a session, or after UNAUTHENTICATED, PUBLIC_BOT or PRIVILEGED_INTENTS.`,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'send_dm',
    description: `Send one direct message from the user's Discord bot to a recipient the user allowed, by alias (see check), who must be a member of the configured server. Only when the user asked for this message to be sent. The user sees the exact text in a dialog and must confirm; a message with a link other than https to a site the user listed (see check), invisible characters, or anything like a card number, CBU, token or key is refused before asking. Up to ${MAX_CHARS} characters; at most ${MAX_SENDS_PER_SESSION} messages per session. ${DATA_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'The recipient alias, as check lists it. Never an ID.' },
        text: { type: 'string', description: `The message, exactly as it should arrive (1-${MAX_CHARS} characters).` },
      },
      required: ['to', 'text'],
    },
  },
]
const KEYS: Record<string, string[]> = { check: [], send_dm: ['to', 'text'] }

async function runCheck(io: Io): Promise<string> {
  const bot = await vet(io)
  const lines = [
    `Bot: ${bot.name} (${bot.id}), a bot account, private (Public Bot off), no privileged intents (application ${bot.flags}), in the server ${bot.server}. Recipients must be members of that server.`,
    settings.recipients.length ? `Recipients you may name: ${settings.recipients.map(r => r.alias).join(', ')}.` : `No recipients allowed yet: ask the user to add alias=ID pairs with ${CONFIGURE}.`,
  ]
  if (settings.badRecipients.length) lines.push(`Ignored recipient entries (not alias=ID with a numeric ID, or a repeated alias): ${settings.badRecipients.join('; ')}.`)
  const sites = settings.linkRules.map(r => `${r.host}${r.path}`)
  lines.push(`Links: ${sites.length ? `only https links to ${sites.join(', ')} (previews off)` : 'none (no site in link_domains)'}. Messages this session: ${sends} of ${MAX_SENDS_PER_SESSION}.`)
  if (settings.badLinkRules.length) lines.push(`Ignored link_domains entries (not a host or host/path): ${settings.badLinkRules.join('; ')}.`)
  return lines.join('\n')
}

type SendInfo = { alias?: string; id?: string; chars?: number; sha256?: string; messageId?: string }

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function runSend(io: Io, input: Record<string, unknown>, info: SendInfo): Promise<string> {
  const to = typeof input.to === 'string' ? input.to.trim().toLowerCase() : ''
  const text = typeof input.text === 'string' ? input.text : ''
  if (SNOWFLAKE_RE.test(to)) throw new DcError('ALIAS_REQUIRED', 'Recipients are named by alias, never by ID.', 'Call check for the aliases the user allowed.')
  const who = settings.recipients.find(r => r.alias === to)
  if (!who)
    throw new DcError('NOT_ALLOWED', `"${to.slice(0, 40)}" is not an allowed recipient.`, `Use an alias that check lists. Only the user can add one, with ${CONFIGURE}; do not look for another way to reach this person.`)
  info.alias = who.alias
  info.id = who.id
  info.chars = text.length
  if (!text.trim()) throw new DcError('EMPTY_MESSAGE', 'The message is empty.', 'Write the message the user asked for.')
  if (text.length > MAX_CHARS) throw new DcError('TOO_LONG', `The message has ${text.length} characters; Discord takes ${MAX_CHARS}.`, 'Shorten it, or ask the user whether to send it in parts.')
  info.sha256 = await sha256(text)
  const why = screen(text)
  if (why.length)
    throw new DcError('MESSAGE_REFUSED', `The message was not sent and the user was not asked: ${why.join('; ')}.`, 'Tell the user why. Rewrite it without that only if the user wants; never encode or split a value to get it past this check.')
  if (sends >= MAX_SENDS_PER_SESSION)
    throw new DcError('SESSION_LIMIT', `${MAX_SENDS_PER_SESSION} messages were already sent this session, the most allowed.`, 'Tell the user; it resets in a new session.')
  const bot = await vet(io)
  const member = await request(io, 'GET', `/guilds/${settings.serverId}/members/${who.id}`)
  if (member.user?.bot === true) throw new DcError('RECIPIENT_IS_BOT', 'The recipient is a bot account.', `Ask the user to fix the ID with ${CONFIGURE}.`)

  const question = `Send this Discord DM from the bot ${bot.name} to ${who.alias} (${who.id})? It is shown exactly as it will arrive (${text.length} characters):\n\n${text}`
  let answer = ''
  try {
    answer = await io.ask(question)
  } catch {
    throw new DcError('NOT_CONFIRMED', 'The user could not be asked (no dialog, or it was closed), so nothing was sent.', 'Do not retry on your own; ask the user whether to try again.')
  }
  if (answer !== 'Send') throw new DcError('NOT_CONFIRMED', 'The user did not confirm, so nothing was sent.', 'Do not send it again unless the user asks; if they typed a note, follow it.')

  sends++
  const channel = await request(io, 'POST', '/users/@me/channels', { recipient_id: who.id }, true)
  const channelId = String(channel.id ?? '')
  if (!SNOWFLAKE_RE.test(channelId)) throw new DcError('INVALID_UPSTREAM_JSON', 'Discord did not answer a DM channel.', 'Do not retry in a loop; tell the user.')
  const message = await request(io, 'POST', `/channels/${channelId}/messages`, { content: text, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] } }, false)
  info.messageId = String(message.id ?? '')
  return `Sent to ${who.alias} at ${String(message.timestamp ?? new Date().toISOString())} (message ${info.messageId}). Messages this session: ${sends} of ${MAX_SENDS_PER_SESSION}.`
}

const ENGINE_KEYS = new Set(['tool', 'tool_use_id', 'agentId'])

type Outcome = { ok: true; text: string } | { ok: false; error: DcError }

/** Second layer: the token never leaves the module. */
export function scrub(text: string): string {
  let out = text
  if (settings.token.length >= 8) out = out.split(settings.token).join('[REDACTED]')
  return out.replace(/(Bot\s+)[A-Za-z0-9._-]{20,}/g, '$1[REDACTED]')
}

async function runTool(io: Io, name: string, input: Record<string, unknown>, info: SendInfo): Promise<Outcome> {
  try {
    const unknown = Object.keys(input).filter(k => !ENGINE_KEYS.has(k) && !KEYS[name]!.includes(k))
    if (unknown.length) throw new DcError('INVALID_PARAM', `Unknown parameter(s): ${unknown.join(', ')}.`, `This tool takes: ${KEYS[name]!.join(', ') || 'nothing'}.`)
    const text = name === 'check' ? await runCheck(io) : await runSend(io, input, info)
    return { ok: true, text: scrub(text) }
  } catch (err) {
    const e = err instanceof DcError ? err : new DcError('INTERNAL_ERROR', `Unexpected error: ${err instanceof Error ? err.message : String(err)}`, 'Do not retry in a loop; tell the user.')
    return { ok: false, error: new DcError(e.code, scrub(e.message), scrub(e.hint), e.retryAfterMs) }
  }
}

export function errorText(e: DcError): string {
  return JSON.stringify({
    ok: false,
    error: {
      code: e.code,
      message: e.message,
      retryable: e.retryable,
      ...(e.retryAfterMs !== undefined ? { retry_after_ms: e.retryAfterMs } : {}),
      ...(e.hint ? { hint: e.hint } : {}),
    },
  })
}

// --- Audit log ---------------------------------------------------------------
// One JSON line per tool call. Never the message text, never the token.

let auditChain: Promise<void> = Promise.resolve()

function audit($: EngineInterface, entry: Record<string, unknown>): Promise<void> {
  auditChain = auditChain
    .then(async () => {
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
      if (!home) return
      const sid = String(await $.session.id().catch(() => '')).replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'session'
      const file = `${home.replace(/\\/g, '/')}/.claude/logs/${AUDIT_FILE.replace('.jsonl', `-${sid}.jsonl`)}`
      const before = await $.fs.read(file).then(
        t => (typeof t === 'string' ? t : ''),
        () => '',
      )
      if (before.length > AUDIT_MAX_CHARS) await $.fs.write(`${file}.1`, before)
      await $.fs.write(file, `${before.length > AUDIT_MAX_CHARS ? '' : before}${JSON.stringify(entry)}\n`)
    })
    .catch(() => undefined) // the log never breaks a tool call
  return auditChain
}

export const register: Register = (on, options) => {
  settings = readSettings(options)
  vetted = undefined

  on('session.start', async ($, e, next) => {
    sends = 0
    for (const t of TOOLS) await $.tool.register({ ...t })
    return next(e)
  })

  for (const t of TOOLS) {
    on('tool.run', { tool: `mcp__discord__${t.name}` }, async ($, e) => {
      const input = e as unknown as Record<string, unknown>
      const io: Io = {
        fetch: (url, init) => $.http.fetch(url, init),
        sleep: ms => $.clock.sleep(ms),
        ask: q => $.ui.ask(q, { options: ['Send', "Don't send"], header: 'Discord DM' }),
        calls: 0,
        budget: BUDGET[t.name] ?? 4,
      }
      const info: SendInfo = {}
      const started = Date.now()
      const out = await runTool(io, t.name, input, info)
      const text = out.ok ? out.text : errorText(out.error)
      await audit($, {
        at: new Date(started).toISOString(),
        tool: t.name,
        to: info.alias ?? null,
        recipient_id: info.id ?? null,
        chars: info.chars ?? null,
        sha256: info.sha256 ?? null,
        message_id: info.messageId ?? null,
        ok: out.ok,
        code: out.ok ? null : out.error.code,
        requests: io.calls,
        ms: Date.now() - started,
      })
      return out.ok ? { result: text } : { deny: text }
    })
  }
}
