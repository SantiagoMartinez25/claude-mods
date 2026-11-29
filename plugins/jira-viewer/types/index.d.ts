export type JiraExtra = { label: string; md: string }

export type JiraIssue = {
  key: string
  url: string
  summary: string
  type: string
  isBug: boolean
  status: string
  statusCategory: string
  assignee: string
  assigneeId: string
  priority: string
  priorityId: string
  description: string
  acceptance: string
  hasAcceptance: boolean
  lossy: { description: boolean; acceptance: boolean }
  extra: JiraExtra[]
}

export type Peek =
  | { phase: 'idle' }
  | { phase: 'loading'; key: string; url: string }
  | { phase: 'ready'; issue: JiraIssue }
  | { phase: 'error'; key: string; url: string; message: string }

export type TextField = 'description' | 'acceptance'
export type PickField = 'status' | 'assignee' | 'priority'
export type Option = { value: string; label: string }

export type Edit =
  | { field: 'none'; error?: string }
  // A text field is edited by blocks (paragraphs, items...); `active` is the
  // block open in the small field.
  | { field: TextField; key: string; phase: 'editing' | 'saving'; blocks: string[]; active?: number; error?: string }
  | { field: PickField; key: string; phase: 'loading' | 'choosing' | 'saving'; options: Option[]; error?: string }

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

declare module 'claude-code' {
  interface PluginState {
    // excluded: the key of the open issue the person took out of Claude's
    // context ('' = the open issue is in context, the default).
    'jira-viewer': { peek: Shaped<Peek>; edit: Shaped<Edit>; search: Shaped<Search>; excluded: Shaped<string> }
  }
}
