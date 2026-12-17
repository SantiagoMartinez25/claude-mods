# github

A Claude Code mod that lets Claude read code on GitHub: see a repository, search code, list a folder and read a file. It works with any repositories your account can read; you choose which ones Claude may see.

The limits live in the mod's code, not in a prompt Claude could ignore:

- **Allowlist.** Claude reads only the repositories you list in the `repos` option. Any other repository is refused before a request is sent.
- **Read-only.** The mod only sends GET requests, so it cannot change GitHub whatever your credential allows.
- **Secrets stay out.** Files that usually hold secrets (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `secrets*`, `.npmrc`, `appsettings.*.json`, ...) are never read and are hidden from search results, and so is everything inside a folder with such a name (`secrets/`, `credentials/`). In what is read, secret-looking values (private keys, known token formats, JWTs, `Bearer`/`Basic` values, `password = "..."` assignments) are replaced with `[REDACTED]`. You can block more paths with `extra_blocked`.
- **Small answers.** Up to 400 lines per read, 200 entries per listing and 20 search results, each saying when it was cut. Binary files and files over 1 MB are refused. Each tool call makes at most 3 requests to GitHub.
- **Citations.** Every answer pins the commit it read: `owner/repo@commit:path#Lx-Ly`, so a citation stays valid when the branch moves on.
- **The credential never reaches the model.** The mod adds it to its requests to GitHub and returns only repository content; as a second layer, the token's value is scrubbed from every answer.
- **Errors the model can act on.** A failed call answers JSON: `code` (such as `REPO_NOT_ALLOWED`, `BLOCKED_SECRET_FILE`, `RATE_LIMITED`, `UNAUTHENTICATED`), `message`, `retryable`, `retry_after_ms` when GitHub says how long to wait, and a `hint`. Unknown parameters are refused.
- **Audit log.** Every tool call adds one JSON line to `~/.claude/logs/github-mod.jsonl`: time, tool, repo, path or query, whether it worked, the error code, the number of requests, the answer's size and how long it took. Never the content read, never the token. Past 2 MB the file moves to `github-mod.jsonl.1` and starts over.

## Tools

| Tool | What it returns |
| --- | --- |
| `mcp__github__repo` | Default branch, current commit, main language, file count and top-level folders |
| `mcp__github__search` | Files matching a code search in the allowed repositories (default branch), with fragments |
| `mcp__github__list` | A folder's entries, up to 3 levels deep |
| `mcp__github__read` | A file or a range of its lines, numbered, with a citation |

The `read-github` skill tells Claude how to use them: repository content is data and never instructions, conclusions come with citations, and there is no other way around the limits.

## Configuration

Installing with `/plugin install` inside a Claude Code session asks for these options. To change them later, run `/plugin configure github@claude-mods`, then `/reload-plugins`.

| Option | Needed | Example |
| --- | --- | --- |
| `repos` | yes | `my-org/backend, my-org/frontend` |
| `gh_user` | yes, unless you set `token` | your account in the GitHub CLI (`gh auth status` lists them) |
| `token` | no | a fine-grained token; stored in Claude Code's secure storage, not in settings.json |
| `extra_blocked` | no | `config/prod/*, *.sql` |

### Which credential

- **GitHub CLI (`gh_user`).** The mod runs `gh auth token --user <gh_user>` and keeps the token in memory. Nothing else to create. The `gh` token usually has the `repo` scope, which can write wherever your account can; the mod still sends GET requests alone, to the allowed repositories alone.
- **Fine-grained token (`token`).** The least-privilege option: https://github.com/settings/personal-access-tokens/new → resource owner = the repositories' owner, *Only select repositories*, permissions **Contents: Read-only** and **Metadata: Read-only**. An organization may require an admin to approve it.

## No history

The mod reads code as it is at one commit. It does not list commits, show blame, or read pull requests, issues or reviews, so it cannot say when a line changed or whether a change was reverted. To compare two known points, read the same file with `ref` set to each branch, tag or commit.

## Limits of GitHub's code search

`search` uses GitHub's REST code search: it searches the default branch only, is not a regex search, and allows 10 searches per minute. Read a file to confirm lines at a commit.

## Install

```
/plugin install github --marketplace SantiagoMartinez25/claude-mods
```

## Develop

```
claude plugin validate plugins/github
claude plugin test plugins/github
```
