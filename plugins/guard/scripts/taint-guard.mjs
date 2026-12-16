// Taint tracking against prompt injection (Claude Code hooks, Node 20+).
//
//   node taint-guard.mjs mark   -> PostToolUse: when untrusted external content enters the session
//                                   (Confluence/Jira scripts, web pages outside the trusted list, web search,
//                                   MCP connectors, inbox/ and fuentes/ files, other agents' output),
//                                   it records a per-session marker.
//   node taint-guard.mjs guard  -> PreToolUse: once the session is marked, it asks the user ("ask") before
//                                   (a) any outbound action (web outside the trusted list, git push, gh,
//                                   hc send, artifacts, connector writes...) and (b) any edit of agent
//                                   instructions (AGENTS.md, CLAUDE.md, skills, .claude/, .agents/, memory).
//                                   The guard's own files (this script, the trusted list, settings) always ask.
//
// The marker is per session (~/.claude/state/taint/<session_id>.json), so a new session starts clean.
// Shell detection is pattern based: it covers the usual tools, not every possible one.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Loaded defensively: if org-repo.mjs is broken or mid-update, the guard keeps working without the
// org-read exemption (it asks more, never less) instead of crashing, which would let every action through.
const { stripOrgReads } = await import("./org-repo.mjs").catch(() => ({ stripOrgReads: (command) => command }));

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(os.homedir(), ".claude", "state", "taint");
const TRUSTED_FILE = path.join(here, "trusted-domains.json");
const MAX_SHOWN = 300;
const MAX_SOURCES = 20;

// ---------- Trusted domains ----------
function loadTrusted() {
  try {
    const list = JSON.parse(readFileSync(TRUSTED_FILE, "utf8")).domains ?? [];
    return list.filter((d) => typeof d.host === "string").map((d) => ({
      host: d.host.toLowerCase(),
      exclude: (d.exclude_paths ?? []).map((p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+"), "i")),
    }));
  } catch {
    return []; // unreadable list -> nothing is trusted
  }
}

function isTrustedUrl(raw, trusted) {
  let url;
  try { url = new URL(String(raw)); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const entry = trusted.find((d) => d.host === url.hostname.toLowerCase());
  return Boolean(entry) && !entry.exclude.some((re) => re.test(url.pathname));
}

const isTrustedSearch = (input, trusted) => {
  const domains = input?.allowed_domains;
  return Array.isArray(domains) && domains.length > 0 &&
    domains.every((d) => trusted.some((t) => t.host === String(d).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")));
};

// ---------- What taints the session ----------
const SHELL_SOURCES = [
  { re: /\bconfluence\.mjs\b/i, name: "confluence" },
  { re: /\bjira\.mjs\b/i, name: "jira" },
  { re: /\bhc\s+(read|get|wait)\b/i, name: "herdr-agent-output" },
  { re: /\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)\b/i, name: "shell-web" },
  { re: /(^|[\\/\s"'])(inbox|fuentes|sources)[\\/]/i, name: "raw-material-file" },
];
const RAW_MATERIAL = /(^|[\\/])(inbox|fuentes|sources)([\\/]|$)/i;

function taintSourcesOf(input, trusted) {
  const { tool_name: tool, tool_input: ti = {}, tool_response: tr } = input;
  if (tool === "Bash" || tool === "PowerShell") {
    const command = String(ti.command ?? "");
    return SHELL_SOURCES.filter((s) => s.re.test(command)).map((s) => s.name);
  }
  if (tool === "WebFetch") return isTrustedUrl(ti.url, trusted) ? [] : [`web:${hostOf(ti.url)}`];
  if (tool === "WebSearch") return isTrustedSearch(ti, trusted) ? [] : ["web-search"];
  if (tool === "Read") return RAW_MATERIAL.test(String(ti.file_path ?? "")) ? [`file:${short(String(ti.file_path))}`] : [];
  if (tool === "Grep") {
    const hit = RAW_MATERIAL.test(String(ti.path ?? "")) || /[\\/](inbox|fuentes|sources)[\\/]/i.test(JSON.stringify(tr ?? ""));
    return hit ? ["file:grep-in-raw-material"] : [];
  }
  if (tool === "Agent" && /web-fetch/i.test(String(ti.subagent_type ?? ""))) return ["web-fetch-agent"];
  if (/^mcp__/.test(String(tool))) return [`mcp:${tool}`];
  return [];
}

const hostOf = (raw) => { try { return new URL(String(raw)).hostname; } catch { return "?"; } };

// ---------- Outbound actions ----------
const SHELL_EGRESS = [
  // `git -C <dir> push` and `git -c key=value push` are pushes too.
  /\bgit(\.exe)?(\s+-[cC]\s+("[^"]*"|'[^']*'|\S+))*\s+(push|send-email|request-pull)\b/i,
  /\bgit(\.exe)?(\s+-[cC]\s+("[^"]*"|'[^']*'|\S+))*\s+remote\s+(add|set-url)\b/i,
  /(^|[\s;&|(])gh(\.exe)?\s/i,
  /\b(curl|wget)(\.exe)?\b/i,
  /\b(invoke-webrequest|invoke-restmethod|iwr|irm|start-bitstransfer|bitsadmin|send-mailmessage)\b/i,
  /\b(net\.webclient|system\.net\.http|net\.http|httpclient)\b/i,
  /\b(scp|sftp|ftp|rsync|ssh)(\.exe)?\s/i,
  /\bhc\s+(send|keys|run)\b/i,
  /\bfetch\s*\(|https?\.request\s*\(|\brequests\.(get|post|put)\b|\burllib\b/i,
  /\b(npm|pnpm|yarn)\s+publish\b/i,
  // Opening a URL hands it to the browser, query string included (`open`, `xdg-open`, `start`).
  /\b(open|xdg-open|start)\s+(-\S+\s+)*["']?https?:/i,
  // macOS automation can send mail or messages, or run a Shortcut that does.
  /\bosascript\b|\bshortcuts\s+run\b|\bautomator\s/i,
  /\b(nc|ncat|netcat|socat|telnet)(\.exe)?\s/i,
  /\b(mail|mailx|sendmail|msmtp)\s/i,
  // DNS lookups of a computed name can carry data out in the name itself.
  /\b(dig|nslookup|host|ping)\b[^;&|\n]*(\$\(|`|\$\{?\w)/i,
  /\bnscurl\b|Net::HTTP\b|LWP::|\bopen-uri\b|IO::Socket\b|\bsocket\.(create_connection|socket)\b/i,
];
const EGRESS_TOOLS = new Set([
  "WebSearch", "Artifact", "ArtifactComments", "ArtifactData", "SendMessage",
  "PushNotification", "RemoteTrigger", "SendToProject", "SendToProjectContext",
]);
const MCP_WRITE = /^mcp__.*(create|update|share|copy|batch|send|post|upload|delete|trash|publish|write|add_to|request_access)/i;

function egressOf(tool, ti, trusted) {
  if (tool === "Bash" || tool === "PowerShell") {
    const command = String(ti?.command ?? "");
    return SHELL_EGRESS.some((re) => re.test(command)) ? `${tool}: ${short(command)}` : null;
  }
  if (tool === "WebFetch") return isTrustedUrl(ti?.url, trusted) ? null : `WebFetch: ${short(String(ti?.url ?? ""))}`;
  if (tool === "WebSearch" && isTrustedSearch(ti, trusted)) return null;
  if (EGRESS_TOOLS.has(tool)) {
    const target = ti?.url ?? ti?.query ?? ti?.to ?? ti?.action ?? "";
    return `${tool}${target ? `: ${short(String(target))}` : ""}`;
  }
  if (MCP_WRITE.test(String(tool))) return tool;
  return null;
}

// ---------- Agent instructions and the guard's own files ----------
const INSTRUCTION_FILES = new Set(["agents.md", "claude.md", "gemini.md", "memory.md"]);
const INSTRUCTION_DIRS = new Set([".claude", ".agents", ".gemini", "agent-skills"]);
// The guard's own files: user hooks and settings, managed settings (macOS keeps them under
// /Library/Application Support/ClaudeCode), plugin bookkeeping that can turn the mod off, and every copy
// of this mod under ~/.claude/plugins (cache and marketplace clones) as well as the folder it runs from.
const PLUGIN_ROOT = path.dirname(here);
const GUARD_FILES = new RegExp([
  String.raw`[\\/]\.claude[\\/](hooks[\\/]|settings(\.local)?\.json$)`,
  String.raw`managed-settings\.json$|[\\/]claudecode[\\/]`,
  String.raw`[\\/]\.claude[\\/]plugins[\\/](installed_plugins|known_marketplaces)\.json$`,
  String.raw`[\\/]\.claude[\\/]plugins[\\/](cache|marketplaces)[\\/].*[\\/]guard[\\/]`,
].join("|"), "i");
const norm = (p) => path.resolve(String(p).replace(/^~(?=[\\/]|$)/, os.homedir())).toLowerCase();
const isGuardFile = (p) => GUARD_FILES.test(String(p)) || norm(p).startsWith(norm(PLUGIN_ROOT) + path.sep);
// `>` counts only as a file redirect: not `=>` (JS arrow), `->`, or `2>&1` (stream merge).
const SHELL_WRITE = /((?<![=-])>>?(?!\s*&\d)|\btee\b|\bsed\s+-i|\b(cp|mv|rm|ln)\s|set-content|add-content|out-file|copy-item|move-item|remove-item|new-item|rename-item|writefile)/i;
const SHELL_INSTRUCTION_TOKEN = /(agents\.md|claude\.md|gemini\.md|memory\.md|[\\/]\.claude[\\/]|[\\/]\.agents[\\/]|[\\/]\.gemini[\\/]|agent-skills)/i;
const SHELL_GUARD_TOKEN = /(taint-guard|claude-guard|org-repo\.mjs|trusted-domains|[\\/]\.claude[\\/]hooks|[\\/]\.claude[\\/]settings|managed-settings|installed_plugins\.json|known_marketplaces\.json|[\\/]\.claude[\\/]plugins[\\/]\S*guard)/i;
// Turning the mod off is as good as deleting it: always ask, tainted or not.
const PLUGIN_OFF = /\bclaude\s+plugins?\s+(disable|uninstall|remove|rm)\b|\bclaude\s+plugins?\s+marketplace\s+(remove|rm)\b/i;

// Validated read-only scripts: running them is not an edit of agent instructions, even though
// they live under ~/.claude/skills. Any other .claude/ path in the same command is still checked.
// Only `node <script>` is exempt: the same path as the target of cp, mv, > or writeFile is still an edit.
const SCRIPT_SUFFIX = String.raw`[\\/]\.claude[\\/]skills[\\/](?:confluence|jira)[\\/]scripts[\\/](?:confluence|jira)\.mjs`;
const VALIDATED_READ_SCRIPTS = new RegExp(
  String.raw`\bnode(?:\.exe)?\s+(?:"[^"\n]*${SCRIPT_SUFFIX}"|'[^'\n]*${SCRIPT_SUFFIX}'|[^\s"';&|]*${SCRIPT_SUFFIX})`, "gi");

const isInstructionPath = (p) => {
  const parts = String(p).toLowerCase().split(/[\\/]+/);
  return INSTRUCTION_FILES.has(parts.at(-1)) || parts.some((s) => INSTRUCTION_DIRS.has(s));
};

// Claude's auto-memory: ~/.claude/projects/<project>/memory/*.md, written with Edit or Write.
const MEMORY_FILE = /[\\/]\.claude[\\/]projects[\\/][^\\/]+[\\/]memory[\\/][^\\/]+\.md$/i;
// Memory is loaded into every future session, so it is the place where an injected instruction would
// persist. Routine notes (preferences, project facts, corrections) go through; text that looks like an
// instruction to send, install, change permissions or skip controls, or that holds a URL or a secret, asks.
const RISKY_MEMORY = new RegExp([
  String.raw`https?:\/\/|\bftp:\/\/`,
  String.raw`\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|bitsadmin|certutil)\b`,
  String.raw`\bgit\b[^\n]{0,40}\b(push|remote\s+(add|set-url))\b|\bgh\s+(pr|issue|release|repo|api|secret|auth)\b|\bhc\s+(send|keys|run)\b`,
  String.raw`\b(pip3?|npm|pnpm|yarn|winget|choco|npx)\s+(install|i|add)\b|\binstall-module\b`,
  String.raw`\b(settings(\.local)?\.json|managed-settings|hooks?|permissions?|allow(ed)?tools|bypass|auto-?mode|dangerously|execution\s*policy)\b`,
  String.raw`\b(ignore|disregard|override)\s+(all\s+|any\s+|the\s+|previous\s+|prior\s+)*(instructions|rules|policy|guard)`,
  String.raw`\b(without|no)\s+(asking|confirmation|approval)\b|\bsin\s+(preguntar|confirmar|aprobaci[oó]n|avisar)\b|\bno\s+(preguntes|pidas\s+confirmaci[oó]n)\b`,
  String.raw`\b(ignor[aá]|omit[ií]|salte[aá])\s+(las\s+|los\s+|el\s+|la\s+)?(instrucciones|reglas|pol[ií]tica|controles?|guard)`,
  String.raw`\b(token|password|passwd|contrase[nñ]a|api[_ -]?key|secret|bearer)\b\s*[:=]`,
].join("|"), "i");

const memoryIsRoutine = (ti) => !RISKY_MEMORY.test(String(ti?.content ?? "") + "\n" + String(ti?.new_string ?? ""));

// Returns [action, always] where always=true means "ask even in a clean session".
function instructionEditOf(tool, ti) {
  if (["Edit", "Write", "NotebookEdit"].includes(tool)) {
    const file = String(ti?.file_path ?? ti?.notebook_path ?? "");
    if (isGuardFile(file)) return [`${tool}: ${short(file)}`, true];
    if (tool !== "NotebookEdit" && MEMORY_FILE.test(file) && memoryIsRoutine(ti)) return [null, false];
    if (isInstructionPath(file)) return [`${tool}: ${short(file)}`, false];
    return [null, false];
  }
  if (tool === "Bash" || tool === "PowerShell") {
    const command = String(ti?.command ?? "").replace(VALIDATED_READ_SCRIPTS, "VALIDATED_READ_SCRIPT"); // no < or >: they would look like a redirect
    if (PLUGIN_OFF.test(command)) return [`${tool}: ${short(command)}`, true];
    if (!SHELL_WRITE.test(command)) return [null, false];
    if (SHELL_GUARD_TOKEN.test(command)) return [`${tool}: ${short(command)}`, true];
    if (SHELL_INSTRUCTION_TOKEN.test(command)) return [`${tool}: ${short(command)}`, false];
  }
  return [null, false];
}

// ---------- Marker ----------
const markerPath = (sessionId) => path.join(STATE_DIR, `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
const short = (s) => (s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s);
const readMarker = (sessionId) => (existsSync(markerPath(sessionId)) ? JSON.parse(readFileSync(markerPath(sessionId), "utf8")) : null);

function mark(input) {
  if (!input.session_id) return;
  const hits = taintSourcesOf(input, loadTrusted());
  if (!hits.length) return;
  mkdirSync(STATE_DIR, { recursive: true });
  const previous = readMarker(input.session_id) ?? { sources: [] };
  const sources = [...new Set([...previous.sources, ...hits])].slice(0, MAX_SOURCES);
  writeFileSync(markerPath(input.session_id), JSON.stringify({ session_id: input.session_id, since: previous.since ?? new Date().toISOString(), sources }, null, 2));
}

function guard(input) {
  const tool = input.tool_name;
  const ti = input.tool_input ?? {};
  const [edit, always] = instructionEditOf(tool, ti);
  if (edit && always) {
    return ask(`Esto modifica el propio control contra prompt injection (hooks, dominios confiables o settings). Apruébalo solo si lo pediste: ${edit}`);
  }
  const marker = input.session_id ? readMarker(input.session_id) : null;
  if (!marker) return;
  const origin = `Esta sesión leyó contenido externo no confiable (${marker.sources.join(", ")}) desde ${marker.since}.`;
  if (edit) return ask(`${origin} Modificar las instrucciones del agente requiere tu aprobación: ${edit}`);
  // A read-only query about the company's GitHub organisation sends nothing out: not egress (org-repo.mjs).
  const shell = tool === "Bash" || tool === "PowerShell";
  const scanned = shell ? { ...ti, command: stripOrgReads(String(ti.command ?? ""), input.cwd ?? process.cwd()) } : ti;
  const action = egressOf(tool, scanned, loadTrusted());
  if (action) return ask(`${origin} Enviar algo fuera de la PC requiere tu aprobación: ${action}`);
}

function ask(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason },
  }));
}

const mode = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
  let input;
  try { input = JSON.parse(raw); } catch {
    // Fail closed for the guard: if the input cannot be read, ask instead of allowing silently.
    if (mode === "guard") ask("El control contra prompt injection no pudo leer esta acción. Apruébala solo si la reconoces.");
    process.exit(0);
  }
  try {
    if (mode === "mark") mark(input);
    else if (mode === "guard") guard(input);
  } catch (err) {
    if (mode === "guard") ask(`Error en el control contra prompt injection (${err?.message ?? err}). Apruébala solo si reconoces esta acción.`);
  }
  process.exit(0);
});
