# guard

Security hooks for Claude Code on a monitored corporate machine (Windows and macOS).

| Hook | Event | What it does |
|---|---|---|
| `claude-guard.mjs guard` | PreToolUse (Bash, PowerShell) | Denies commands that look like an attack, even when the user asks: downloads, installs, admin rights, changes to antivirus, firewall, Gatekeeper or system protection, persistence (LaunchAgents, cron), credential reads (files, macOS keychain, environment) and browser data. |
| `edr-noise.mjs guard` | PreToolUse (Bash, PowerShell, Monitor, Grep, Glob, LSP, REPL, Write, Edit, NotebookEdit, MCP tools) | Keeps tool calls from looking like an attack to an EDR, whatever the intent: denies invisible and bidi characters (zero width, right-to-left override, MITRE T1036.002) in commands, patterns, paths and written files, and the escapes that expand into them at run time (bash `$'\x..'`, `printf`, PowerShell `[char]`, inline `node -e` / `python -c`), plus cmd and PowerShell obfuscation (T1027.010). Asks on homoglyphs and odd spaces. The check runs before any process starts. |
| `claude-guard.mjs log` | PostToolUse (all tools) | Appends one redacted line per tool call to `~/.claude/logs/agent-activity.jsonl`. |
| `taint-guard.mjs mark` | PostToolUse | Marks the session once it reads untrusted content (web, connectors, raw material folders, other agents). |
| `taint-guard.mjs guard` | PreToolUse | In a marked session, asks before anything goes out (web, git push, gh, mail, `open <url>`, `osascript`, sockets, DNS with computed names...) and before agent instructions are edited. Edits to the guard itself (its plugin folder, hooks, settings, managed settings, plugin bookkeeping) and `claude plugin disable/uninstall` always ask. |

Every PreToolUse hook uses `"onFailure": "block"`: if a hook cannot run, the action is blocked instead of allowed.

## Install

```
/plugin install guard --marketplace SantiagoMartinez25/claude-mods
```

Update it by hand (`claude plugin update guard@<marketplace>`) after reading what changed: this mod is your security control, so it should never change without you looking.

## Layers

The hooks match patterns, so they stop the usual tools, not every possible one. They are one of three layers:

1. **Managed settings deny rules**: cannot be overridden by the user or the model. Start from `templates/managed-settings.macos.json` on macOS. It goes in `/Library/Application Support/ClaudeCode/managed-settings.json`, which needs administrator rights: ask IT to deploy it (by MDM or by hand). Never have the agent install it.
2. **Auto mode rules** (`autoMode.hard_deny`) in the user's settings.
3. **This mod.**

On a Mac with only this mod installed, layers 1 and 2 are missing: deploy the template before relying on it.

## macOS notes

- The hooks run `node`. If Claude Code is started from the Dock or an IDE, its `PATH` may not include Homebrew's `node` (`/opt/homebrew/bin`). Then every PreToolUse hook fails and, because of `onFailure: "block"`, every guarded tool call is blocked: safe, but unusable. Check with one harmless command after installing.
- The keychain is where Claude Code, `gh` and browsers keep tokens on a Mac; `security find-*-password`, `dump-keychain` and `export` are always denied.

## Tests

```sh
node test/guard-test.mjs && node test/mac-test.mjs && node test/taint-test.mjs && node test/memory-test.mjs && node test/org-test.mjs && node test/edr-noise-test.mjs
```

Each exits non-zero on a failure. They test the scripts in this folder, not an installed copy. Tests hand the risky commands to the hooks as data on stdin; they never run them.

## EDR preflight

`scripts/edr-preflight.mjs` scans files (`files [paths]`, default: the git-tracked and staged files) and a session transcript (`transcript <session.jsonl>`) for hidden characters, escapes that expand into them, and strings that endpoint detection matches on. Run it before every commit, and see `CLAUDE.md` at the repo root for the rules behind it.
