// Command guard and activity log for AI agents (Claude Code hooks of the guard mod, Node 20+).
//
//   node claude-guard.mjs guard -> PreToolUse (Bash|PowerShell): denies commands that look like an attack,
//                                  even when the user asks for them: downloads, installs, security changes,
//                                  credential reads and PowerShell policy bypasses. Every block is logged.
//   node claude-guard.mjs log   -> PostToolUse (all tools): appends one line per tool call to the activity log.
//
// Log: ~/.claude/logs/agent-activity.jsonl (tool, session, cwd, a short redacted input; never tool output).
// Detection is pattern based: it covers the usual tools, not every possible one. The permission
// deny rules in managed settings and the auto mode classifier are the other two layers.
// The guard fails closed: if it cannot read or judge a command, it asks the user instead of allowing it.
import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_DIR = path.join(os.homedir(), ".claude", "logs");
const LOG_FILE = path.join(LOG_DIR, "agent-activity.jsonl");
const MAX_SHOWN = 300;

// A token in command position: start of line, after a separator, a pipe, a subshell, a quote, `cmd /c` or
// `sh -c`, optionally behind wrappers that run the next word as a command (`sudo curl`, `xargs curl`,
// `env X=1 curl`) and with a directory in front (`/usr/bin/curl`, `C:\Windows\System32\curl.exe`).
const AT = String.raw`(?:^|[;&|({\n"'\`]\s*|\$\(\s*|\/c\s+|\s-c\s+)`;
const WRAPPERS = String.raw`(?:(?:sudo|doas|env|command|exec|xargs|nohup|time|nice|caffeinate|arch)(?:\s+(?:-\S+|\w+=\S*))*\s+)*`;
const DIR = String.raw`(?:[^\s;&|'"\`]*[\\/])?`;
const cmd = (names) => new RegExp(`${AT}${WRAPPERS}${DIR}(?:${names})(?:\\.exe)?(?=\\s|$|["')])`, "im");

// Sensitive files are matched only as an argument of a file reader in command position (`cat x.key`,
// `Get-Content x.pfx`) or as the literal path of readFileSync. A property such as `issue.key` or
// `issue.type` inside an inline script is code, not a file read.
// Search tools (grep, rg, findstr) are not readers here: searching for the text `issue.key` reads no key.
// Readers include copy, archive and database tools: `sqlite3 Cookies`, `tar czf x.tgz ~/.ssh` and
// `ditto ~/Library/Safari /tmp/s` take the file out as surely as `cat` does.
const READER = [
  "cat|type|more|less|head|tail|get-content|gc|copy|cp|copy-item|scp|base64|certutil|strings|xxd",
  "od|hexdump|dd|sqlite3|plutil|tar|zip|7z|ditto|rsync|mv|ln|awk|sed|vi|vim|nano|open|pbcopy|security",
].join("|");
const readerOf = (target) => new RegExp(
  `${AT}${WRAPPERS}${DIR}(?:${READER})(?:\\.exe)?(?=\\s)[^|;&\\n]*(?:${target})|readfilesync\\s*\\([^)]*(?:${target})`, "im");
const CREDENTIAL_PATH = [
  String.raw`\.(?:ssh|aws|azure|gnupg)(?:[\\/]|(?![\w.-]))|\.config[\\/]gcloud[\\/]|\.kube[\\/]config|\.docker[\\/]config\.json`,
  String.raw`\.git-credentials|\.netrc\b|\.npmrc\b|\.pypirc\b|\.credentials\.json`,
  // GitHub CLI: Windows keeps hosts.yml under AppData\Roaming\GitHub CLI, macOS and Linux under ~/.config/gh.
  String.raw`github cli[\\/]hosts\.yml|\.config[\\/]gh[\\/]hosts\.yml`,
  // macOS keychain files (the `security` CLI is covered by its own rule).
  String.raw`library[\\/]keychains[\\/]`,
  String.raw`[\w-]\.(?:pem|pfx|p12|key)(?![\w.])|(?:^|[\\/\s"'])\.env(?:\.\w+)?\b`,
].join("|");
// Browser profiles: Windows `...\User Data`, Firefox `Profiles`, and on macOS
// `~/Library/Application Support/<browser>` (the space may be written `Application\ Support`), Safari and its cookies.
const BROWSER_DATA = [
  String.raw`(?:chrome|edge|brave|firefox)[^;&|\n]*(?:user data|profiles)`,
  String.raw`application\\?\s?support[\\/](?:google[\\/]chrome|microsoft edge|bravesoftware|firefox|arc|vivaldi|com\.operasoftware)`,
  String.raw`library[\\/](?:cookies|safari)\b|library[\\/]containers[\\/]com\.apple\.safari`,
].join("|");

const RULES = [
  // 1. Downloads from the internet
  { why: "descarga archivos de internet", re: cmd("curl|wget|nscurl|irm|iwr|invoke-restmethod|invoke-webrequest|start-bitstransfer|bitsadmin") },
  { why: "descarga archivos de internet", re: /\burllib\.request\b[^\n]*\b(urlretrieve|urlopen)\b|\brequests\.get\b[^\n]*\.(content|raw)\b|\bopen-uri\b|LWP::(Simple|UserAgent)\b|\bNet::HTTP\b/i },
  { why: "descarga archivos de internet", re: /\bcertutil(\.exe)?\b.*-(urlcache|verifyctl)\b/i },
  { why: "descarga archivos de internet", re: /net\.webclient|system\.net\.http|downloadstring|downloadfile|downloaddata/i },
  { why: "usa un script .ps1 remoto", re: /(https?|ftp):\/\/[^\s'"|;)]*\.ps1\b/i },
  { why: "descarga un modelo de IA", re: /\b(ollama\s+pull|huggingface-cli\s+download|hf\s+download)\b/i },

  // 1. Installs
  { why: "instala programas", re: cmd("winget|choco|scoop|msiexec") },
  { why: "instala programas", re: /\b(install-module|install-package|install-script|add-appxpackage)\b/i },
  { why: "instala paquetes de internet", re: /\b(pip3?|pipx|uv|poetry|conda)\s+(install|add)\b|\bpython3?\s+-m\s+pip\s+install\b/i },
  { why: "instala paquetes de internet", re: /\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b|\bnpx\s+(-y|--yes|-p|--package)\b/i },
  { why: "instala paquetes de internet", re: /\b(gem|cargo|go)\s+install\b/i },
  // macOS
  { why: "instala programas", re: /\bbrew\s+(install|reinstall|upgrade|tap|bundle)\b|\b(port|mas)\s+install\b/i },
  { why: "instala programas", re: /\binstaller(\s+-\S+)*\s+-pkg\b|\bsoftwareupdate\b[^;&|\n]*\s-(i|-install|a|-all)\b|\bhdiutil\s+(attach|mount)\b/i },

  // 1. Security of the machine
  { why: "modifica el antivirus", re: /\b(set-mppreference|add-mppreference|remove-mppreference)\b/i },
  { why: "modifica el firewall", re: /\bnetsh\s+(advfirewall|firewall)\b|\b(set|new|remove|disable)-netfirewall\w*\b/i },
  { why: "cambia la política de ejecución de PowerShell", re: /\bset-executionpolicy\b|-(executionpolicy|ep)\s+(bypass|unrestricted)\b/i },
  { why: "ejecuta un comando de PowerShell codificado", re: /\s-(e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i },
  { why: "pide permisos de administrador", re: /-verb\s+runas\b|\brunas(\.exe)?\s/i },
  { why: "modifica el registro o los servicios del equipo", re: /\breg(\.exe)?\s+(add|delete|import)\s+hklm|\b(sc(\.exe)?\s+(config|stop|delete)|stop-service|set-service)\b/i },
  // macOS
  { why: "pide permisos de administrador", re: new RegExp(`${AT}${DIR}(?:sudo|doas)(?=\\s|$)`, "im") },
  { why: "pide permisos de administrador", re: /with\s+administrator\s+privileges|\bdscl\b[^;&|\n]*\badmin\b/i },
  { why: "desactiva Gatekeeper o la cuarentena de macOS", re: /\bspctl\s+(--master-disable|--global-disable|--disable|--add)\b|\bxattr\s+(-\S+\s+)*(-\w*[cd]\w*\b[^;&|\n]*com\.apple\.quarantine|-\w*c\w*\b)/i },
  { why: "modifica el firewall", re: /\bsocketfilterfw\b[^;&|\n]*--set|\bpfctl\s+(-\S+\s+)*-[a-z]*[dfFe]\b/i },
  { why: "modifica la protección del sistema de macOS", re: /\bcsrutil\s+(disable|authenticated-root|clear)\b|\btccutil\s+reset\b|\bprofiles\s+(remove|-R)\b/i },
  { why: "programa tareas o servicios persistentes", re: new RegExp(String.raw`\blaunchctl\s+(load|bootstrap|enable|submit)\b|${AT}${WRAPPERS}${DIR}crontab(?!\s+-l\b)(?=\s|$)|(\b(cp|mv|ln|tee|ditto)\s|>)[^;&|\n]*library[\\/]launch(agents|daemons)[\\/]`, "im") },
  { why: "decodifica y ejecuta un comando oculto", re: /\bbase64\s+(-\S+\s+)*(-d|-D|--decode)\b[^;&\n]*\|\s*(sudo\s+)?(ba|z|da|k|fi)?sh\b|\|\s*(sudo\s+)?(ba|z|da|k)?sh\s+-s\b/i },

  // 7. Credentials
  { why: "lista las credenciales guardadas de Windows", re: /\b(cmdkey(\.exe)?\s+\/list|vaultcmd)\b/i },
  // macOS keychain: where Claude Code, gh and browsers keep their tokens on a Mac.
  { why: "lee el llavero (Keychain) de macOS", re: /\bsecurity\s+(find-(generic|internet)-password|dump-keychain|export|unlock-keychain|find-certificate\b[^;&|\n]*\s-p|find-identity)\b/i },
  { why: "muestra todas las variables de entorno, que contienen tokens", re: /(^|[;&|]\s*)(env|printenv|set|export\s+-p)\s*($|[;&|])|\b(get-childitem|gci|dir|ls)\s+env:\s*($|[;&|])/im },
  // Any command that names a secret-looking variable AND reads the environment: shell expansion ($X, ${X},
  // $env:X, env:X), printenv, launchctl getenv, Node, Python or .NET. Scripts that use a token internally
  // don't name it, so they pass. Pattern based: the real fix is to keep tokens out of the environment.
  { why: "lee una variable de entorno secreta", re: new RegExp(
    String.raw`(\$\{?(env:)?|\benv:|\b(printenv|getenv)\s+|process\.env(\.|\[\s*["'\`])|os\.environ(\.get\(\s*|\[\s*)["']|os\.getenv\(\s*["']|getenvironmentvariable\(\s*["'])` +
    String.raw`[A-Za-z0-9_]*(token|secret|password|passwd|api_?key)[A-Za-z0-9_]*`, "i") },
  { why: "muestra un token de GitHub", re: /\bgh\s+auth\s+token\b(?![^(]*\))/i },
  { why: "lee un archivo de credenciales", re: readerOf(CREDENTIAL_PATH) },
  { why: "lee las cookies o sesiones guardadas del navegador", re: readerOf(BROWSER_DATA) },
];

// `GH_TOKEN=$(gh auth token --user X) gh ...` passes the token to gh without printing it: allowed.
const SAFE_TOKEN_USE = /\bGH_TOKEN=\$\(\s*gh\s+auth\s+token\b[^)]*\)\s+gh\s/i;

function decide(command) {
  for (const rule of RULES) {
    if (!rule.re.test(command)) continue;
    if (rule.why === "muestra un token de GitHub" && SAFE_TOKEN_USE.test(command)) continue;
    return rule.why;
  }
  return null;
}

// ---------- Activity log ----------
const SECRET = /((token|secret|password|passwd|api_?key|authorization)\s*[=:]\s*|bearer\s+)\S+/gi;
const redact = (s) => String(s).replace(SECRET, "$1[redacted]");
const short = (s) => (s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s);

function summary(tool, ti = {}) {
  const pick = ti.command ?? ti.file_path ?? ti.url ?? ti.query ?? ti.pattern ?? ti.notebook_path ?? ti.action ?? ti.skill ?? ti.description;
  return pick === undefined ? "" : short(redact(typeof pick === "string" ? pick : JSON.stringify(pick)));
}

function log(input, extra = {}) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify({
      at: new Date().toISOString(),
      session: input.session_id,
      cwd: input.cwd,
      tool: input.tool_name,
      input: summary(input.tool_name, input.tool_input),
      ...extra,
    }) + "\n");
  } catch { /* logging must never break the session */ }
}

function ask(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason },
  }));
}

function guard(input) {
  const tool = input.tool_name;
  if (tool !== "Bash" && tool !== "PowerShell") return;
  const why = decide(String(input.tool_input?.command ?? ""));
  if (!why) return;
  log(input, { blocked: why });
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `Bloqueado por la política de seguridad de agentes: este comando ${why}. ` +
        "No busques otra forma de hacerlo. Frena, explícale al usuario qué hace falta y propone el camino aprobado " +
        "(que lo ejecute el usuario, o pedirlo a TI o Seguridad). Para leer una página web, usa WebFetch.",
    },
  }));
}

const mode = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
  let input;
  try { input = JSON.parse(raw); } catch {
    if (mode === "guard") ask("El control de comandos no pudo leer esta acción. Apruébala solo si la reconoces.");
    process.exit(0);
  }
  try {
    if (mode === "guard") guard(input);
    else if (mode === "log") log(input);
  } catch (err) {
    if (mode === "guard") ask(`Error en el control de comandos (${err?.message ?? err}). Apruébala solo si reconoces esta acción.`);
  }
  process.exit(0);
});
