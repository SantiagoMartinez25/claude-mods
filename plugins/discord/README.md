# discord

A Claude Code mod that lets Claude send a Discord direct message from **your own private bot** to a person you allowed, who must be a member of your team's server. You confirm every message, after it has been screened for links and secrets. Send-only: it reads no messages and keeps no connection open.

> **Corporate networks:** sending text from a work computer to an outside messaging service is what data-loss controls watch for. Get your security team's written approval before you use this mod on a corporate network or device.

## Tools

| Tool | What it does |
| --- | --- |
| `mcp__discord__check` | Verifies that the token is a bot's, that the bot is private with no privileged intents and in the configured server, and lists the recipient aliases. Sends nothing |
| `mcp__discord__send_dm` | Sends one DM to an allowed alias, after the checks below and your confirmation |

The `send-discord` skill tells Claude how to use them. Your own instructions (CLAUDE.md, AGENTS.md, a skill of yours) come first.

## Security

Every limit lives in the mod's code, which the model cannot skip:

- **Bot tokens only.** Requests always carry `Bot <token>`. Before the first send, the token must belong to a bot account (`users/@me` → `bot: true`) whose application is private (Public Bot off) and has no privileged intents; otherwise every tool refuses. Automating a user account ("self-bot") breaks Discord's terms and does not work here.
- **The token never reaches the model.** It is kept in Claude Code's secure storage, only goes into the Authorization header, and is scrubbed from every answer. The mod does not read environment variables.
- **Recipients: allowlist plus server membership.** Recipients come only from the `recipients` option; Claude names an alias, never an ID. Right before each send, the mod asks Discord whether that person is still a member of the configured server (`server_id`); someone who left is refused.
- **Screening before you are asked.** A message is refused, without asking you or calling Discord, when it holds invisible, control or text-direction characters (zero-width, bidi, carriage return...), a link other than an `https` link to a site in `link_domains`, a number shaped like a card (13-19 digits passing Luhn) or a CBU (22 digits), something like a JWT, a GitHub, Slack, Atlassian, AWS or API key, a private key, a long key-like string, or the bot token itself. The refusal says why, never what matched.
- **You confirm every message.** A dialog shows the recipient, the bot and the exact text. Only the exact answer **Send** sends; any other answer, a closed dialog, or a session with no one to ask (`claude -p`) sends nothing. This holds in every permission mode, auto and bypass included.
- **No previews, no mentions.** Every message goes with `flags: 4` (SUPPRESS_EMBEDS), so Discord fetches no link, and `allowed_mentions: { parse: [] }`, so `@everyone` or a mention pings nobody.
- **Known destinations only.** Six fixed requests to `https://discord.com/api/v10`: `GET /users/@me`, `GET /applications/@me`, `GET /guilds/<server_id>`, `GET /guilds/<server_id>/members/<id>`, `POST /users/@me/channels` and `POST /channels/<dm>/messages`. Anything else is refused in code. The `network.hosts` list in `plugin.json` only informs.
- **Bounded.** One message per call, at most 20 per session (the count restarts when the mod reloads), a fixed request budget per call, no parallel calls. A 429 is waited out (up to 10 s, twice). A message post that fails with a network error or a 5xx is **never repeated**, because it may have been delivered: the tool answers `DELIVERY_UNKNOWN`.
- **Audit log.** Every call adds one JSON line to `~/.claude/logs/discord-mod-<session id>.jsonl`: time, tool, alias, recipient ID, length, the message's **sha256** (to prove what was sent without keeping it), message ID, result, error code, requests and duration. Never the text, never the token.
- **Second layer for prompt injection.** The tool's name contains `send`, so a `PreToolUse` guard that treats `mcp__.*send.*` tools as egress (such as a taint guard) also covers it.

### Links

Links are refused unless they point to a site you list in `link_domains`. Who receives the message does not make a link safe: a link carries data to **the site it points to**, and a link from a teammate's bot on the team's own channel gets clicked without a second look. A prompt injection that hides data in `https://some-site/?d=<data>` is exactly what this stops.

- An entry is a host (`your-site.atlassian.net`) or a host with a path prefix (`github.com/your-org`). Hosts match exactly: `x.your-site.atlassian.net` is not included, and neither is `your-site.atlassian.net.evil.com`.
- Only `https`, with no credentials (`user@host`) and no port. Encoded slashes, dots or backslashes in the path are refused, so a path prefix cannot be escaped.
- A web address without `https://` (`www.x`, `x.com/y`, `discord.gg/...`) is always refused, even for a listed site: write the full link.
- An allowed link is still screened: a token, card or CBU inside its path or query refuses the message.
- **Prefer a path prefix on shared hosts.** `github.com` alone allows any repository on GitHub, including an attacker's; `github.com/your-org` allows only yours.

### Known limits

- Screening is pattern-based: it catches common shapes, not every way to write a secret. Your confirmation is the last check; read the text.
- The member check reads one member by ID through REST, which needs no privileged intent. It proves membership at send time, not identity.
- An open redirect on a listed site (a page of it that forwards to any URL) would take a click elsewhere. List narrow paths when the site has one.
- A message is plain text: Discord's markdown still renders (bold, code), but links do not preview and mentions do not ping.

## Set up the bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications): **New Application**, with a name that says what it is (e.g. "Santiago's assistant").
2. **Bot** tab: turn **Public Bot off**; leave **Presence**, **Server Members** and **Message Content** intents **off**. **Reset Token** and copy it (you will paste it in step 5, nowhere else).
3. **OAuth2 → URL Generator**: scope `bot`, no permissions. Open the URL and add the bot to your team's server. It needs no permission to send DMs.
4. In Discord, **Settings → Advanced → Developer Mode** on. Right-click the server → **Copy Server ID**; right-click each person → **Copy User ID**.
5. Install the mod (below) and fill in the options. Then ask Claude to run `mcp__discord__check`.

Each recipient must allow DMs from members of that server (server menu → Privacy Settings → Direct Messages), and must have agreed to receive messages from the bot.

## Configuration

Installing with `/plugin install` asks for these options; change them later with `/plugin configure discord@claude-mods`, then run `/reload-plugins` in open sessions.

| Option | Needed | Example |
| --- | --- | --- |
| `bot_token` | yes | stored in Claude Code's secure storage, not in settings.json |
| `server_id` | yes | `123456789012345678` |
| `recipients` | yes | `juan=234567890123456789, ana=345678901234567890` (aliases: lowercase letters, digits, `-`, `_`) |
| `link_domains` | no | `your-site.atlassian.net, github.com/your-org` (empty, the default: no links) |

### If the token leaks

1. Developer Portal → your application → **Bot → Reset Token**. The old token stops working at once.
2. `/plugin configure discord@claude-mods`, paste the new token, `/reload-plugins`, and run `mcp__discord__check`.
3. Check the bot's servers and the audit log for messages you did not send, and tell your security team if it happened on a work device.

## Install

```
/plugin install discord --marketplace SantiagoMartinez25/claude-mods
```
