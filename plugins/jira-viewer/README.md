# jira-viewer

A Claude Code mod that shows Jira issues in a side pane next to the chat. It works with any Jira Cloud site: each person sets their own site URL, email and API token.

- **Preview**: clicking a Jira link (`*.atlassian.net/browse/KEY`) in a reply opens the issue: type, key, title, status, assignee, priority, acceptance criteria, description and bug fields. `/jira PROJ-123` does the same.
- **Edit**: the pencil next to each field edits it in place. Description and acceptance criteria open a text editor with Save / Cancel; status, assignee and priority open a picker that saves on choice. Writes go to Jira as the token's owner.
- **Live**: the pane re-reads the issue after any tool call that names it, and every 20 seconds while it is open.
- **Search**: `/jira` (no key) or the pane's "◆ Buscar" opens a search view with your last 5 created issues. A natural-language query is turned into JQL by Claude (Haiku) and run on Jira; no Rovo credits are used.

Rich text is edited as Markdown. Fields holding images, tables, mentions, colours or checklists lose them on save; the pane warns before saving such a field.

## Requirements

- Python 3.11+ on `PATH` as `python`.
- A Jira Cloud account and an API token: https://id.atlassian.com/manage-profile/security/api-tokens

## Configuration

Installing with `/plugin install` inside a Claude Code session asks for these options. A shell install (`claude plugin install`) does not ask: pass them with `--config KEY=VALUE`, or set them afterwards. To set or change them later, run `/plugin configure jira-viewer@claude-mods` in a session (or `/plugin` → Installed → jira-viewer → Configure options).

Until the URL, email and token are set, the plugin still loads and the pane says what is missing and how to configure it.

| Option | Needed | Example |
|---|---|---|
| `base_url` (Jira URL) | yes | `https://your-site.atlassian.net` |
| `email` (Jira email) | yes | the email of the token's account |
| `api_token` (Jira API token) | yes | stored in Claude Code's secure storage, not in settings.json |
| `acceptance_field` | no | `customfield_10050`; empty finds a field named "Acceptance criteria" or "Criterios de aceptación" |

The token reaches only `scripts/jira_viewer.py`, through its environment; it never reaches the model. Links to a Jira site other than the configured one show an error instead of opening.

## Install

At the prompt of a Claude Code session (this asks for the options above):

```
/plugin install jira-viewer --marketplace SantiagoMartinez25/claude-mods
```

## Develop

```
claude plugin validate plugins/jira-viewer
claude plugin test plugins/jira-viewer
```
