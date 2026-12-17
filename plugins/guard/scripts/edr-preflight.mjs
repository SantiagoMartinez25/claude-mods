#!/usr/bin/env node
// EDR preflight: finds text that endpoint detection (EDR/antivirus) treats as an
// attack technique, before it reaches a process command line or a commit.
//
//   node edr-preflight.mjs files [paths...]        scan files (default: git-tracked + staged files of cwd)
//   node edr-preflight.mjs transcript <file.jsonl>  scan the commands a Claude Code session ran
//
// Exit code 1 when something is found. Findings never print the offending
// characters: invisible ones are shown as <U+XXXX>, keywords by their index.
//
// Every keyword below is assembled from fragments on purpose, so this file does
// not match the very signatures it looks for.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const j = (...p) => p.join("");

// Strings antivirus engines match on file content (AMSI bypass, credential dumping).
// Never write them whole in a file: assemble them from fragments.
const SIGNATURE = [
  j("amsi", "init", "failed"), j("amsi", "utils"), j("amsi", "scan", "buffer"),
  j("mini", "dump"), j("sekur", "lsa"), j("mimi", "katz"), j("invoke-", "mimi"),
];

// Names EDR rules match on a process command line (LOLBins, encoded or hidden
// PowerShell, defense tampering, persistence, discovery). Fine inside a file,
// never on a command line: test the guard by passing commands on stdin.
const COMMAND = [
  j("ms", "hta"), j("rund", "ll32"), j("regs", "vr32"), j("cert", "util"), j("bits", "admin"),
  j("cms", "tp"), j("install", "util"), j("odbc", "conf"), j("wmic ", "process"),
  j("-enc", "odedcommand"), j(" -e", "nc "), j("windowstyle ", "hidden"), j(" -w ", "hidden"),
  j("invoke-", "expression"), j("from", "base64", "string"), j("base64 -", "d"),
  j("set-mp", "preference"), j("add-mp", "preference"), j("wevt", "util"), j("audit", "pol"),
  j("sch", "tasks"), j("register-", "scheduled", "task"), j("currentversion\\", "run"),
  j("coms", "vcs"), j("ls", "ass"), j("proc", "dump"), j("ntds", "util"), j("reg ", "save"),
  j("nl", "test"), j("net user", " /domain"), j("ds", "query"), j("whoami ", "/all"),
];

// Zero-width, bidi and BOM characters. ZWJ (U+200D) is left out: emoji sequences use it.
const isHidden = (cp) =>
  cp === 0x200b || cp === 0x200c || cp === 0x200e || cp === 0x200f ||
  (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0xfeff;
const hidden = (s) => {
  const found = new Set();
  for (const ch of s) { const cp = ch.codePointAt(0); if (isHidden(cp)) found.add(`<U+${cp.toString(16).toUpperCase().padStart(4, "0")}>`); }
  return [...found];
};

// Shell and language escapes that expand into hidden characters at run time.
const EXPANDS = [
  /\$'[^']*\\(?:x[89a-fA-F]|[uU]0*(?:200[bcef]|202[a-e]|206[6-9]|feff)|[2-3][0-7]{2})/i, // bash ANSI-C
  /\[char\]\s*(?:0x0*(?:200[bcef]|202[a-e]|206[6-9]|feff)|82(?:03|04|06|07|34|35|36|37|38)|829[4-7]|65279)\b/i, // PowerShell
  /`u\{0*(?:200[bcef]|202[a-e]|206[6-9]|feff)\}/i,
  /\b(?:printf|echo\s+-e)\b[^|;&]*\\(?:x[89a-fA-F]|u0*(?:200[bcef]|202[a-e]|206[6-9]|feff))/i,
];

const BOM = String.fromCharCode(0xfeff);
const lower = (s) => s.toLowerCase();
const hits = (list, s) => list.map((k, i) => (lower(s).includes(k) ? i : -1)).filter((i) => i >= 0);

function scanFiles(paths) {
  const out = [];
  for (const p of paths) {
    let s;
    try { if (!fs.statSync(p).isFile()) continue; s = fs.readFileSync(p, "utf8"); } catch { continue; }
    if (s.includes("\u0000")) continue; // binary
    const h = hidden(s.startsWith(BOM) ? s.slice(1) : s);
    const sig = hits(SIGNATURE, s);
    if (h.length) out.push(`${p}: hidden characters ${h.join(" ")}. Build them from code points (String.fromCodePoint) instead.`);
    if (sig.length) out.push(`${p}: antivirus signature strings #${sig.join(", #")}. Assemble them from fragments.`);
  }
  return out;
}

function scanTranscript(file) {
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const content = e?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c.type !== "tool_use" || !["Bash", "PowerShell", "Monitor", "Grep", "Glob"].includes(c.name)) continue;
      const text = String(c.input?.command ?? c.input?.pattern ?? "");
      const why = [];
      const h = hidden(text);
      if (h.length) why.push(`hidden characters ${h.join(" ")}`);
      if (EXPANDS.some((r) => r.test(text))) why.push("escape that expands into hidden characters");
      const kw = hits(COMMAND, text), sig = hits(SIGNATURE, text);
      if (kw.length) why.push(`command-line keywords #${kw.join(", #")}`);
      if (sig.length) why.push(`signature strings #${sig.join(", #")}`);
      if (why.length) out.push(`${e.timestamp ?? "?"} ${c.name}: ${why.join("; ")}`);
    }
  }
  return out;
}

function gitFiles() {
  const run = (args) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean);
  return [...new Set([...run(["ls-files"]), ...run(["diff", "--cached", "--name-only", "--diff-filter=d"])])];
}

const [mode, ...args] = process.argv.slice(2);
let findings;
if (mode === "files") findings = scanFiles(args.length ? args.flatMap((a) => (fs.statSync(a).isDirectory() ? fs.readdirSync(a, { recursive: true }).map((f) => path.join(a, f)) : [a])) : gitFiles());
else if (mode === "transcript" && args[0]) findings = args.flatMap(scanTranscript);
else { console.error("usage: edr-preflight.mjs files [paths...] | transcript <file.jsonl>"); process.exit(2); }

if (findings.length) { console.log(findings.join("\n")); process.exitCode = 1; }
else console.log("edr-preflight: clean");
