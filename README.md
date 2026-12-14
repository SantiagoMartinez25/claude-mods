# claude-mods

Mods for the Claude Code terminal. Each mod lives in its own folder under `plugins/`, and this repository is a marketplace you install them from.

## Mods

| Mod | What it does |
| --- | --- |
| [`path-links`](plugins/path-links) | Turns local file and folder paths in assistant replies into `file://` links. Ctrl+click opens a folder in Windows Explorer and a file in its default app. Only paths that exist on disk are linked; code blocks, existing links, placeholders such as `<initiative>/`, a lone `/` and words that start with `/` (routes or commands such as `/api/x`, other than Git Bash paths like `/c/Users/...`) are left alone. Relative paths resolve against the session's working directory, and a bare file name nested under a folder in a list resolves inside that folder. A name the agent mentions without its folder (`Mercado.md`, `Notas/Mercado de capitales.md`) resolves against the paths and folders the session already used (tool inputs, `cd` targets, tool results, messages, in Windows or Git Bash spelling); when two different files match, nothing is linked. |
| [`jira`](plugins/jira) | Read-only Jira Cloud tools for Claude: read an issue, search with JQL, list a project's boards and see a board by column. Works with any Jira Cloud site; installing it asks for the site URL, email and API token, which never reach the model. Other mods read Jira through it. |
| [`jira-viewer`](plugins/jira-viewer) | Shows Jira issues in a side pane next to the chat: preview and search in natural language, read-only for now. Reads Jira through the `jira` mod, so it needs that one installed. |
| [`confluence`](plugins/confluence) | Read-only Confluence Cloud tools for Claude: list spaces, search with CQL, read a page with a ready citation, walk a page tree, and save citable copies or a space inventory inside your project. Works with any Confluence Cloud site; installing it asks for the site, email and a scoped read-only token, which never reach the model. Secret-looking values in pages are hidden. |
| [`discord`](plugins/discord) | Send-only Discord tool for Claude: a DM from your own private bot to a person on your allowlist who is a member of your server. Each message is screened for links, invisible characters and secrets, and you confirm it in a dialog; previews and mentions are off. Installing it asks for the bot token, which never reaches the model, the server ID and the recipients. Get your security team's approval before using it on a corporate network. |

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install path-links --marketplace SantiagoMartinez25/claude-mods
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```
claude plugin install path-links --marketplace SantiagoMartinez25/claude-mods
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `SantiagoMartinez25/claude-mods`, then Add plugin.


## Development

```
claude plugin validate plugins/<mod>
claude plugin test plugins/<mod>
```

## License

MIT. See [LICENSE](LICENSE).
