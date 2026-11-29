# jira-viewer

A Claude Code mod that shows Jira issues in a side pane next to the chat. It reads Jira through the [`jira`](../jira) mod, which holds the site URL, email and token: this mod asks for no credentials of its own.

- **Preview**: clicking a Jira link (`*.atlassian.net/browse/KEY`) in a reply opens the issue: type, key, title, status, assignee, priority, acceptance criteria, description and bug fields. `/jira PROJ-123` does the same.
- **Read-only**: this version shows issues and does not edit them. The pane's footer says what the token is (`Solo lectura · token acotado` or `clásico`).
- **Live**: the pane re-reads the issue after any tool call that names it, and every 20 seconds while it is open.
- **In context**: while an issue is open, Claude is told which one it is, so "esta historia" means it; the row above the prompt takes it out of context and back.
- **Search**: `/jira` (no key) or the pane's "◆ Buscar" opens a search view with your last 5 created issues. A natural-language query is turned into JQL by Claude (Haiku) and run on Jira; no Rovo credits are used.

## Requirements

- The [`jira`](../jira) mod, configured with your Jira site, email and token. It is a declared dependency: installing jira-viewer installs and enables it at the same scope, and Claude Code keeps jira-viewer disabled while `jira` is missing or disabled ([plugin dependencies](https://code.claude.com/docs/en/plugins/dependencies.md)).

## Install

At the prompt of a Claude Code session:

```
/plugin install jira-viewer --marketplace SantiagoMartinez25/claude-mods
```

If `jira` was not configured yet, run `/plugin configure jira@claude-mods` (see the [jira README](../jira/README.md)); until then the pane says what is missing.

## Develop

```
claude plugin validate plugins/jira-viewer
claude plugin test plugins/jira-viewer
```

The tests load a stand-in for the jira mod, so they run without Jira.
