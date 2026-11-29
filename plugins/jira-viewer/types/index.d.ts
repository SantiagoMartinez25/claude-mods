export type JiraExtra = { label: string; md: string }

// The part of the jira mod's issue the pane draws and keeps.
export type JiraIssue = {
  key: string
  url: string
  summary: string
  type: string
  isBug: boolean
  status: string
  statusCategory: string
  assignee: string
  priority: string
  description: string
  acceptance: string
  hasAcceptance: boolean
  extra: JiraExtra[]
}

export type Peek =
  | { phase: 'idle' }
  | { phase: 'loading'; key: string; url: string }
  | { phase: 'ready'; issue: JiraIssue }
  | { phase: 'error'; key: string; url: string; message: string }

export type Card = {
  key: string
  url: string
  summary: string
  type: string
  isBug: boolean
  status: string
  statusCategory: string
  assignee: string
  priority: string
}

// The pane's empty state: my latest issues, or a search's results. A search
// asks Claude for JQL and a one-line answer, then runs the JQL on Jira.
export type Search =
  | { phase: 'recent-loading' }
  | { phase: 'recent'; cards: Card[] }
  | { phase: 'searching'; query: string }
  | { phase: 'results'; query: string; answer: string; jql: string; cards: Card[] }
  | { phase: 'error'; query: string; message: string }

// What the pane says about its way to Jira, which is the jira mod.
export type Access =
  | { state: 'unknown' }
  | { state: 'missing-mod' }
  | { state: 'unconfigured'; missing: string[]; configure: string }
  | { state: 'failed'; error: string; configure: string }
  | { state: 'ready'; site: string; user: string; tokenKind: 'scoped' | 'classic' }

declare module 'claude-code' {
  interface PluginState {
    // excluded: the key of the open issue the person took out of Claude's
    // context ('' = the open issue is in context, the default).
    'jira-viewer': { peek: Shaped<Peek>; search: Shaped<Search>; excluded: Shaped<string>; access: Shaped<Access> }
  }
}
