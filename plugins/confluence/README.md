# confluence

A Claude Code mod that lets Claude read Confluence Cloud: verify access, list spaces, search with CQL, read a page with a ready citation, walk a page tree, and save a citable copy of a page or an inventory of a space inside your project. It works with any Confluence Cloud site; each person sets their own site, email and token.

## Tools

| Tool | What it does |
| --- | --- |
| `mcp__confluence__check` | Verifies the site, the token's four read scopes, and that the token is denied on an admin endpoint |
| `mcp__confluence__spaces` | Lists the spaces the account can see |
| `mcp__confluence__search` | CQL search: id, title, space, date, URL and excerpt |
| `mcp__confluence__page` | One page as text, with version, labels and a citation `confluence:SPACE/id@vN (date)` |
| `mcp__confluence__tree` | The pages under a page, by depth |
| `mcp__confluence__save_page` | Writes a `.md` copy of a page with the citation in its frontmatter |
| `mcp__confluence__inventory` | Writes every page of a space (tree, versions, dates) to a `.json` file and answers a summary |

The `read-confluence` skill tells Claude how to use them. Your own instructions (CLAUDE.md, AGENTS.md, a skill of yours) come first.

## Security

Every limit lives in the mod's code, which the model cannot skip:

- **Read-only.** Only GET requests are sent, whatever the token allows.
- **The token never reaches the model.** It is kept in Claude Code's secure storage, only goes into the Authorization header, and is scrubbed from every answer. The mod does not read environment variables.
- **Known destinations only.** The token is sent only to `https://api.atlassian.com/ex/confluence/<your cloud id>/wiki/...`; the site gets one unauthenticated request (`/_edge/tenant_info`) to find the cloud id. Next-page links from Confluence are checked on their normalized path before they are followed; `..`, encoded dots, slashes and backslashes are refused. The `network.hosts` list in `plugin.json` only informs: it blocks nothing.
- **Over-broad tokens are refused.** Before the first read, the mod calls an admin-only endpoint (`/wiki/rest/api/audit`); if it is not denied, every tool refuses to work. This catches admin scopes, **not write scopes**: create the token with only the four read scopes below.
- **Secrets in pages are hidden.** Values that look like passwords, tokens, keys or credentials in URLs are replaced with `[REDACTED]` in every answer and saved copy, and the answer says how many.
- **Bounded calls.** Each tool call makes a fixed maximum of requests, retries only on 429/5xx with a short wait, never in parallel, and caps text, results and depth. Upstream errors are cut to 300 characters.
- **Audit log.** Every tool call adds one JSON line to `~/.claude/logs/confluence-mod-<session id>.jsonl` (one file per session, so sessions never overwrite each other): time, tool, page id, space, CQL or path, whether it worked, the error code, the number of requests, the answer's size and how long it took. Never the content read, never the token. Past 2 MB a file moves to `<name>.jsonl.1`.

### Writing files

The mod writes files through Claude Code's plugin file API, which does **not** go through your permission rules or PreToolUse hooks, so these checks are the only control:

- Only `.md` (save_page) and `.json` (inventory), inside the session's working directory, under a folder named in the `save_folders` option (default `fuentes, inbox, sources`). Use the folders your tools treat as untrusted source material, so a copy is never read later as instructions. **If you add a folder to `save_folders`, add it as well to whatever marks content read from those folders as untrusted** (a taint hook, for example); otherwise a later session reads a Confluence copy without being marked.
- Never instruction files (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `GEMINI.md`, `MEMORY.md`, `SKILL.md`), and never under `.claude`, `.agents`, `.gemini`, `agent-skills`, `skills`, `commands`, `agents`, `hooks`, `.github`, `.vscode`, `.idea`, `.git`, `node_modules`, `Startup`, `AppData`, `Program Files` and similar folders.
- Windows path tricks are refused: `:` (alternate data streams), `~` (8.3 short names), reserved device names (`CON`, `NUL`, `COM1`...), names ending in a dot or a space, control characters, absolute, UNC and `..` paths, and paths over 200 characters.
- The folder must already exist (the mod never creates folders). Every segment from the working directory down must not be a symbolic link or a junction (checked by listing each parent; tested with real `mklink /J` junctions on Windows), and the folder's resolved path must match the path asked for.
- An existing file is replaced only with `overwrite: true`, and only if the mod wrote it (a copy whose frontmatter cites `confluence:SPACE/id@vN`, or an inventory marked by the mod).

### Known limits

- **Redirects.** Claude Code's HTTP client follows redirects itself and cannot be told not to; on a redirect to another origin it drops the Authorization header, so the token does not leak that way.
- **Writes are not atomic** and are capped at 4 MiB; a larger inventory is refused (lower `max_pages`).
- **Secret hiding is pattern-based.** It catches the common shapes (`Password: x`, table rows, `user:pass@host`, known token formats), not every possible one.
- **Checks and write race.** The path is checked right before writing; a link created in between is not caught.

## Configuration

Installing with `/plugin install` asks for these options; change them later with `/plugin configure confluence@claude-mods`, then run `/reload-plugins` in open sessions.

| Option | Needed | Example |
| --- | --- | --- |
| `base_url` (Confluence site) | yes | `https://your-site.atlassian.net` |
| `email` | yes | the email of the token's account |
| `api_token` | yes | stored in Claude Code's secure storage, not in settings.json |
| `save_folders` | no | `fuentes, inbox, sources` (the default) |

### Which token

A **scoped API token** (https://id.atlassian.com/manage-profile/security/api-tokens → *Create API token with scopes* → Confluence) with exactly these scopes and no write scope:

| Scope | For |
| --- | --- |
| `read:space:confluence` | spaces, space keys |
| `read:page:confluence` | pages, labels, inventory |
| `read:hierarchical-content:confluence` | tree |
| `search:confluence` | search |

Do not use a classic (unscoped) token: it can do whatever your account can.

### Changing the token

Create the new token with the same four scopes, run `/plugin configure confluence@claude-mods`, paste it, run `/reload-plugins`, call `mcp__confluence__check`, then revoke the old token in Atlassian.

## Install

```
/plugin install confluence --marketplace SantiagoMartinez25/claude-mods
```

Where mods are enabled through managed settings, add `confluence@claude-mods` to `enabledPlugins` in `managed-settings.json` too.

## Develop

```
claude plugin validate plugins/confluence
claude plugin test plugins/confluence
```
