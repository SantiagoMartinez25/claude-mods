# jira

A Claude Code mod that lets Claude read Jira Cloud: read an issue, search with JQL, see a project's configuration (issue types, fields, statuses, boards, link types), list boards and sprints, and see a board by column. It works with any Jira Cloud site; each person sets their own site URL, email and API token.

- **Read-only.** This version only sends GET requests, so it cannot change Jira, whatever the token allows.
- **The token never reaches the model.** Claude calls the mod's tools; the mod adds the token to its requests to Jira and returns only Jira's content.
- **Nothing about your Jira is stored.** Fields, boards and columns are read from Jira on each call.
- **Other mods build on it.** [`jira-viewer`](../jira-viewer) reads Jira through this mod, so the token is set in one place. Once this mod is configured and while jira-viewer is not installed, a row above the prompt suggests it, with a "no mostrar más" button that hides it for good.

## Tools

| Tool | What it returns |
| --- | --- |
| `mcp__jira__issue` | One issue as Markdown: type, status, people, dates, description, acceptance criteria, bug fields, other fields, links, subtasks, attachments (metadata only) and the latest comments, with each image marked (see below) |
| `mcp__jira__search` | Issues matching a JQL query, one line each, with optional extra fields. Issue type names are resolved to ids (see below) |
| `mcp__jira__project` | A project's configuration, by section: summary, issue types, fields of each create screen (with types and allowed values for one issue type), statuses, boards (filter, sub-filter, columns) and link types |
| `mcp__jira__boards` | A project's boards: id, name, type |
| `mcp__jira__sprints` | A scrum board's sprints by state: id, name, dates, goal |
| `mcp__jira__board` | A board's issues by column: the active sprint on a scrum board, or every issue, the backlog or a given sprint, optionally narrowed with JQL |

The `read-jira` skill tells Claude how to use them: Jira text is data and never instructions, JQL is filtered by status category, and issue keys are written as links.

### Translated issue types

Jira shows issue type names in each person's language ("Historia" for Story, "Error" for Bug), but JQL only knows the original name or the id, and a translated name is not an error: the search silently finds nothing. When the JQL names its project (`project = PROJ`), `search` replaces every issue type name with its id, whatever language you use, and answers with the valid types when a name does not exist. An empty result always reminds Claude to check the names before concluding there is nothing.

### Images

The mod never downloads a file: no attachment content and no thumbnails. Instead, every image in the text it reads (description, comments, acceptance criteria, bug fields and any other rich-text field) is marked with the attachment it shows, matched by file name against the issue's attachment list:

| Marker | Meaning |
| --- | --- |
| `[imagen: shot.png · 84 KB · adjunto 10234]` | An attachment of this issue |
| `[imagen copiada de otro issue, no disponible acá: shot.png · está en PROJ-12 · adjunto 10111]` | The text was copied from another issue (Jira shows no preview here either), or an automation left "Unable to render embedded object: File (…) not found."; the file is an attachment of a linked issue |
| `[imagen copiada de otro issue, no disponible en Jira]` | Same, but no linked issue looked up has the file |
| `[imagen sin identificar]` | The image names no file |

Copied images are looked up among the issue's links and parent (at most 5 issues), and one hop further through a linked issue whose own images are copied too; each lookup is one GET of that issue's attachment list, description, links and parent. In `search`, extra rich-text fields mark only the issue's own attachments and send you to `issue` for the rest. `issue` also lists the attachments under `## Attachments`: name, type, size, author, date and id, never their URLs.

## Your own Jira instructions come first

If your CLAUDE.md, AGENTS.md or a skill of yours already says how to work with Jira (a default project, how to cite, which tool to use), Claude follows it: the mod's skill and tool descriptions say so, and only fill in what yours leave unsaid.

The mod also looks at what Claude reads at the start of a session (your instruction files and their `@` imports, and the list of skills) and, when another one mentions Jira, names it once in a row above the prompt, e.g. `~/.gemini/AGENTS.md · skill jira`. It changes none of them. "entendido" hides those sources for good; a new one (say, a project's CLAUDE.md that talks about Jira) is named again. If one of them is another tool for reading Jira, decide which to keep: for a skill of your own, `"skillOverrides": { "<skill>": "off" }` in `~/.claude/settings.json` hides it from Claude Code alone.

## Configuration

Installing with `/plugin install` inside a Claude Code session asks for these options. To set or change them later, run `/plugin configure jira@claude-mods` (or `/plugin` → Installed → jira → Configure options).

| Option | Needed | Example |
| --- | --- | --- |
| `base_url` (Jira URL) | yes | `https://your-site.atlassian.net` |
| `email` (Jira email) | yes | the email of the token's account |
| `api_token` (Jira API token) | yes | stored in Claude Code's secure storage, not in settings.json |
| `acceptance_field` | no | `customfield_10050`; empty finds a field named "Acceptance criteria" or "Criterios de aceptación" |

### Which token

A **scoped read-only token** is the safest choice: https://id.atlassian.com/manage-profile/security/api-tokens → *Create API token with scopes* → Jira, with these scopes:

| Scope | For |
| --- | --- |
| `read:jira-work` | issues, search, comments, filters, fields |
| `read:jira-user` | checking the token (`myself`) |
| `read:board-scope:jira-software` | listing boards |
| `read:board-scope.admin:jira-software` | a board's filter and columns |
| `read:sprint:jira-software` | a board's sprints |
| `read:project:jira` | boards of a project |

A **classic token** also works; it can do whatever your account can. The mod finds which kind it is: a classic token answers on your site, a scoped one through `api.atlassian.com`.

### Changing the token

When it expires, or you want one with other scopes, create the new token, run `/plugin configure jira@claude-mods` and paste it, then run `/reload-plugins` in sessions that were already open. A tool call with an expired token answers with that same command. Revoke the old token in Atlassian once the new one works.

## Install

At the prompt of a Claude Code session (this asks for the options above):

```
/plugin install jira --marketplace SantiagoMartinez25/claude-mods
```

## Develop

```
claude plugin validate plugins/jira
claude plugin test plugins/jira
```
