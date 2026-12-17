// EDR-noise check for AI agent tool calls (prototype for the guard mod, Node 20+).
//
// The command guard asks "is this action dangerous?". This layer asks a different question:
// "would this process command line look like an attack technique to an EDR?" A harmless
// `grep` whose argv carries a right-to-left override (U+202E) is a MITRE T1036.002 alert.
//
//   check(toolName, toolInput) -> { decision: "allow" | "ask" | "deny", reason, findings }
//   node edr-noise.mjs guard          -> PreToolUse hook (stdin JSON, stdout hook decision)
//   node edr-noise.mjs audit <file>   -> scans a JSONL log or transcript and prints findings
//
// This source file must never contain literal invisible or bidi characters, nor the text
// backslash-u followed by four hex digits: every code point here is written as a number.
import { readFileSync } from "node:fs";

// Tools whose input reaches a process command line (argv) directly.
const PROCESS_TOOLS = new Set(["Bash", "PowerShell", "Monitor", "Grep", "Glob", "LSP", "REPL"]);
// Tools that write file content. The file path is held to the process standard.
const CONTENT_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

const RANK = { allow: 0, ask: 1, deny: 2 };
const u = (cp) => "U+" + cp.toString(16).toUpperCase().padStart(4, "0");

const NAMES = new Map([
  [0x200b, "ZERO WIDTH SPACE"], [0x200c, "ZERO WIDTH NON-JOINER"], [0x200d, "ZERO WIDTH JOINER"],
  [0x200e, "LEFT-TO-RIGHT MARK"], [0x200f, "RIGHT-TO-LEFT MARK"], [0x202a, "LEFT-TO-RIGHT EMBEDDING"],
  [0x202b, "RIGHT-TO-LEFT EMBEDDING"], [0x202c, "POP DIRECTIONAL FORMATTING"], [0x202d, "LEFT-TO-RIGHT OVERRIDE"],
  [0x202e, "RIGHT-TO-LEFT OVERRIDE"], [0x2066, "LEFT-TO-RIGHT ISOLATE"], [0x2067, "RIGHT-TO-LEFT ISOLATE"],
  [0x2068, "FIRST STRONG ISOLATE"], [0x2069, "POP DIRECTIONAL ISOLATE"], [0xfeff, "BYTE ORDER MARK"],
  [0x00ad, "SOFT HYPHEN"], [0x061c, "ARABIC LETTER MARK"], [0x2060, "WORD JOINER"], [0x00a0, "NO-BREAK SPACE"],
]);
const label = (cp) => `${u(cp)}${NAMES.has(cp) ? ` (${NAMES.get(cp)})` : ""}`;

const CF = /\p{Cf}/u;
const PICTO = /\p{Extended_Pictographic}/u;
const isPicto = (cp) => cp !== undefined && PICTO.test(String.fromCodePoint(cp));
const isSkinTone = (cp) => cp >= 0x1f3fb && cp <= 0x1f3ff;
const HANGUL_FILLERS = [0x034f, 0x115f, 0x1160, 0x3164, 0xffa0, 0x17b4, 0x17b5];

// Class of a code point: "bidi" | "tag" | "invisible" | "control" | "space" | null (fine).
export function classify(cp) {
  if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x200e || cp === 0x200f || cp === 0x061c) return "bidi";
  if (cp >= 0xe0000 && cp <= 0xe007f) return "tag";
  if (cp === 0xfe0e || cp === 0xfe0f) return null; // emoji / text presentation selectors
  if ((cp >= 0xfe00 && cp <= 0xfe0d) || (cp >= 0xe0100 && cp <= 0xe01ef) || HANGUL_FILLERS.includes(cp)) return "invisible";
  if (CF.test(String.fromCodePoint(cp))) return "invisible"; // ZWSP, ZWJ, BOM, soft hyphen, word joiner...
  if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return "control";
  if (cp === 0xa0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x202f || cp === 0x205f || cp === 0x3000 || cp === 0x2028 || cp === 0x2029) return "space";
  return null;
}

// Literal suspicious characters in a string. Emoji sequences are allowed: a ZWJ between two
// pictographs (family, "technologist") and tag characters inside a subdivision flag.
export function findChars(text) {
  const cps = Array.from(String(text), (c) => c.codePointAt(0));
  const out = [];
  let inFlag = false;
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    if (cp === 0x1f3f4) { inFlag = true; continue; }
    const cls = classify(cp);
    if (cls === "tag" && inFlag) { if (cp === 0xe007f) inFlag = false; continue; }
    inFlag = false;
    if (!cls) continue;
    if (cp === 0x200d) {
      let p = i - 1;
      while (p >= 0 && (cps[p] === 0xfe0f || isSkinTone(cps[p]))) p--;
      if (isPicto(cps[p]) && isPicto(cps[i + 1])) continue;
    }
    out.push({ cp, cls });
  }
  return out;
}

// ---------- Escape decoders (ASCII text that becomes a character at run time) ----------
const utf8 = (cp) => [...Buffer.from(String.fromCodePoint(cp), "utf8")];

// Bash ANSI-C quoting $'...' (also the escapes of printf and echo -e): returns the produced bytes.
function decodeEscapes(body) {
  const bytes = [];
  let rawHigh = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") { bytes.push(...utf8(body.codePointAt(i))); if (body.codePointAt(i) > 0xffff) i++; continue; }
    const n = body[++i];
    let m;
    const rest = body.slice(i + 1);
    if (n === "x" && (m = /^[0-9a-fA-F]{1,2}/.exec(rest))) { const b = parseInt(m[0], 16); if (b >= 0x80) rawHigh = true; bytes.push(b); i += m[0].length; }
    else if (n === "u" && (m = /^[0-9a-fA-F]{1,4}/.exec(rest))) { bytes.push(...utf8(parseInt(m[0], 16))); i += m[0].length; }
    else if (n === "U" && (m = /^[0-9a-fA-F]{1,8}/.exec(rest))) { const cp = parseInt(m[0], 16); if (cp <= 0x10ffff) bytes.push(...utf8(cp)); i += m[0].length; }
    else if (/[0-7]/.test(n ?? "")) { m = /^0?[0-7]{1,3}/.exec(body.slice(i)); const b = parseInt(m[0], 8) & 0xff; if (b >= 0x80) rawHigh = true; bytes.push(b); i += m[0].length - 1; }
    else if (n === "c" && rest.length) { bytes.push(rest.charCodeAt(0) & 0x1f); i++; }
    else { const simple = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11 }; bytes.push(simple[n] ?? (n ? n.charCodeAt(0) : 92)); }
  }
  return { bytes, rawHigh };
}

// Produced text, and whether raw high bytes failed to form valid UTF-8 (split sequences).
function bytesToText({ bytes, rawHigh }) {
  const text = Buffer.from(bytes).toString("utf8");
  return { text, broken: rawHigh && text.includes(String.fromCodePoint(0xfffd)) };
}

const RUNTIME_CLASSES = new Set(["bidi", "tag", "invisible"]);
const dangerousIn = (text) => findChars(text).filter((f) => RUNTIME_CLASSES.has(f.cls));

// Bash $'...' segments; adjacent segments ($'a'$'b') are joined, as bash joins them in one word.
function ansiC(command) {
  const re = /\$'((?:[^'\\]|\\[\s\S])*)'/g;
  const groups = [];
  let m, last = -1;
  while ((m = re.exec(command))) {
    const dec = decodeEscapes(m[1]);
    if (m.index === last && groups.length) {
      const g = groups[groups.length - 1];
      g.bytes.push(...dec.bytes); g.rawHigh ||= dec.rawHigh; g.src += m[0];
    } else groups.push({ ...dec, src: m[0] });
    last = re.lastIndex;
  }
  return groups;
}

// printf FORMAT / echo -e STRING whose escapes produce a suspicious character.
function printfEcho(command) {
  const re = /(\$\(\s*|`\s*)?\b(printf(?:\s+-v\s+\S+)?|echo(?:\s+-[neE]+)+)\s+(['"])((?:(?!\3)[^\\]|\\[\s\S])*)\3/g;
  const hits = [];
  let m;
  while ((m = re.exec(command))) {
    const { text, broken } = bytesToText(decodeEscapes(m[4]));
    const found = dangerousIn(text);
    if (!found.length && !broken) continue;
    const after = command.slice(re.lastIndex, re.lastIndex + 200);
    const intoArgv = Boolean(m[1]) || /^[^;&\n]*\|\s*xargs\b/.test(after);
    hits.push({ found, broken, intoArgv, src: m[0] });
  }
  return hits;
}

// PowerShell: "`u{202E}", [char]0x202E, [char]8238, [char]::ConvertFromUtf32(0x202E).
function powershellBuilt(command) {
  const cps = [];
  const num = (s) => (/^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10));
  for (const m of command.matchAll(/`u\{([0-9a-fA-F]{1,6})\}/g)) cps.push(parseInt(m[1], 16));
  for (const m of command.matchAll(/\[(?:system\.)?char\]\s*(?:\[int\]\s*)?(0x[0-9a-f]+|\d+)/gi)) cps.push(num(m[1]));
  for (const m of command.matchAll(/convertfromutf32\(\s*(0x[0-9a-f]+|\d+)\s*\)/gi)) cps.push(num(m[1]));
  return cps.filter((cp) => cp <= 0x10ffff && RUNTIME_CLASSES.has(classify(cp)));
}

// Inline interpreters (node -e, python -c, perl -e...): escapes and chr()/fromCharCode() calls.
const INLINE = /\b(?:node|nodejs|bun|deno|python[0-9.]*|py|perl|ruby|osascript|php)(?:\.exe)?\b[^\n;&|]*?\s(?:-e|-p|-c|-E|-r|--eval|--print|eval)\s/i;
const SPAWN_API = /child_process|\bspawn|\bexecSync|\bexecFile|\bexec\(|subprocess|os\.system|\bPopen|\bsystem\(|Start-Process|Process\.Start/i;
const NAMED = /RIGHT-TO-LEFT|LEFT-TO-RIGHT|ZERO WIDTH|POP DIRECTIONAL|BYTE ORDER MARK|SOFT HYPHEN|WORD JOINER|(?:FIRST STRONG|DIRECTIONAL) ISOLATE|TAG [A-Z ]+/i;
function inlineBuilt(command) {
  const m = INLINE.exec(command);
  if (!m) return null;
  const code = command.slice(m.index);
  const cps = [];
  const num = (s) => (/^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10));
  for (const x of code.matchAll(/\\u\{([0-9a-fA-F]{1,6})\}|\\x\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})/g)) {
    cps.push(parseInt(x[1] ?? x[2] ?? x[3] ?? x[4], 16));
  }
  for (const x of code.matchAll(/(?:fromCharCode|fromCodePoint|\bchr|\bunichr)\(\s*(0x[0-9a-f]+|\d+)/gi)) cps.push(num(x[1]));
  for (const run of code.matchAll(/(?:\\x[0-9a-fA-F]{2})+/g)) {
    const bytes = run[0].split("\\x").filter(Boolean).map((h) => parseInt(h, 16));
    for (const ch of Buffer.from(bytes).toString("utf8")) cps.push(ch.codePointAt(0));
  }
  const named = [...code.matchAll(/\\N\{([^}]+)\}/g)].some((x) => NAMED.test(x[1]));
  const bad = cps.filter((cp) => cp <= 0x10ffff && RUNTIME_CLASSES.has(classify(cp)));
  if (!bad.length && !named) return null;
  return { cps: bad, named, spawns: SPAWN_API.test(code) };
}

// Words that mix Latin with Cyrillic, Greek, Armenian or Cherokee letters (homoglyphs), and fullwidth Latin.
const SCRIPTS = ["Latin", "Cyrillic", "Greek", "Armenian", "Cherokee"].map((s) => new RegExp(`\\p{Script=${s}}`, "u"));
function homoglyphs(text) {
  const words = String(text).split(/[^\p{L}\p{M}]+/u).filter((w) => /[^\x00-\x7f]/.test(w));
  const mixed = words.filter((w) => SCRIPTS.filter((re) => re.test(w)).length > 1);
  const fullwidth = Array.from(String(text)).some((c) => { const cp = c.codePointAt(0); return cp >= 0xff01 && cp <= 0xff5e; });
  return { mixed, fullwidth };
}

// ---------- The check ----------
function stringsOf(value, key = "", out = []) {
  if (typeof value === "string") out.push([key, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => stringsOf(v, `${key}[${i}]`, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) stringsOf(v, key ? `${key}.${k}` : k, out);
  return out;
}

const count = (text, cp) => Array.from(text).filter((c) => c.codePointAt(0) === cp).length;
const listCps = (cps) => [...new Set(cps)].map(label).join(", ");

export function check(toolName, toolInput = {}) {
  const tool = String(toolName ?? "");
  const findings = [];
  const add = (decision, msg) => findings.push({ decision, msg });
  const isProcess = PROCESS_TOOLS.has(tool);
  const isContent = CONTENT_TOOLS.has(tool);

  // 1. Literal characters in any field.
  for (const [key, value] of stringsOf(toolInput)) {
    const found = findChars(value);
    if (!found.length) continue;
    const strictField = isProcess || (isContent && /(^|\.)(file_path|notebook_path|path)$/.test(key));
    for (const cls of ["bidi", "tag", "invisible", "control", "space"]) {
      const cps = found.filter((f) => f.cls === cls).map((f) => f.cp);
      if (!cps.length) continue;
      let decision;
      if (cls === "bidi" || cls === "tag") decision = "deny";
      else if (strictField) decision = cls === "space" ? "ask" : "deny";
      else if (isContent) decision = cls === "invisible" ? "ask" : "allow";
      else decision = "allow";
      // Edit may remove characters that are already in the file: old_string can carry them,
      // and new_string may keep them as long as it does not add any.
      if (tool === "Edit" && key === "new_string") {
        const old = String(toolInput.old_string ?? "");
        if (cps.every((cp) => count(value, cp) <= count(old, cp))) decision = "allow";
      }
      if (tool === "Edit" && key === "old_string") decision = "allow";
      if (decision !== "allow") add(decision, `el campo "${key}" contiene caracteres ${cls} literales: ${listCps(cps)}`);
    }
  }

  // 2. Constructs that build those characters at run time (only for tools that run commands).
  if (tool === "Bash" || tool === "Monitor" || tool === "PowerShell") {
    const command = String(toolInput.command ?? "");
    if (tool !== "PowerShell") {
      for (const g of ansiC(command)) {
        const { text, broken } = bytesToText(g);
        const cps = dangerousIn(text).map((f) => f.cp);
        if (cps.length) add("deny", `la comilla ANSI-C ${g.src.slice(0, 60)} expande a ${listCps(cps)} dentro del argv`);
        else if (broken) add("deny", `la comilla ANSI-C ${g.src.slice(0, 60)} arma bytes no ASCII sueltos en el argv`);
      }
      for (const h of printfEcho(command)) {
        const what = h.found.length ? listCps(h.found.map((f) => f.cp)) : "bytes no ASCII sueltos";
        add(h.intoArgv ? "deny" : "ask", `${h.src.slice(0, 40)} genera ${what}${h.intoArgv ? " y lo pasa como argumento" : ""}`);
      }
    }
    if (tool === "PowerShell" || /\b(powershell|pwsh)(\.exe)?\b/i.test(command)) {
      const cps = powershellBuilt(command);
      if (cps.length) add("deny", `PowerShell construye ${listCps(cps)} en tiempo de ejecución`);
    }
    const inl = inlineBuilt(command);
    if (inl) {
      const what = inl.cps.length ? listCps(inl.cps) : "un carácter invisible por nombre";
      add(inl.spawns ? "deny" : "ask", `un intérprete en línea (-e/-c) genera ${what}${inl.spawns ? " y lanza procesos" : ""}`);
    }
    // Command obfuscation that EDRs score (MITRE T1027.010), meaningful only for cmd.exe and PowerShell.
    const cmdLike = tool === "PowerShell" || /\bcmd(\.exe)?\b/i.test(command);
    if (cmdLike && /\w(?:\^\w){3,}/.test(command)) add("deny", "usa acentos circunflejos (^) para partir palabras, ofuscación típica de cmd.exe");
    if (cmdLike && /%\w+:~-?\d+(?:,-?\d+)?%/.test(command)) add("deny", "extrae subcadenas de variables de entorno (%VAR:~n,m%), ofuscación típica de cmd.exe");
    if (tool === "PowerShell" && /[A-Za-z]`[c-dg-mo-qswx-zC-DG-MO-QSWX-Z]/.test(command)) add("deny", "parte identificadores con acentos graves (`), ofuscación típica de PowerShell");
  }

  // 3. Homoglyphs in command-line tools.
  if (isProcess) {
    const { mixed, fullwidth } = homoglyphs(stringsOf(toolInput).map(([, v]) => v).join(" "));
    if (mixed.length) add("ask", `mezcla alfabetos en una misma palabra (posible homoglifo): ${mixed.slice(0, 3).map((w) => Array.from(w, (c) => (c.codePointAt(0) < 0x80 ? c : u(c.codePointAt(0)))).join("")).join(", ")}`);
    if (fullwidth) add("ask", "usa letras de ancho completo (fullwidth) en un comando");
  }

  if (!findings.length) return { decision: "allow", reason: "", findings };
  const decision = findings.reduce((d, f) => (RANK[f.decision] > RANK[d] ? f.decision : d), "allow");
  const reason =
    `Ruido para el EDR (T1036.002 / T1027): ${findings.map((f) => f.msg).join("; ")}. ` +
    "Un EDR marca como ataque los procesos con caracteres invisibles o de control bidireccional en su línea de comandos, " +
    "aunque la intención sea inocente. No los pongas en un comando ni los armes con $'\\x..', printf, [char] o `u{}. " +
    "Para buscarlos, usa escapes ASCII que interprete la herramienta (rg o grep -P con \\x{202E}, Select-String con '\\u202E' en comillas simples). " +
    "Para generarlos en un archivo, escribe un script que los construya desde el número de código (String.fromCodePoint(0x202e)).";
  return { decision, reason, findings };
}

// ---------- Audit of logs and transcripts ----------
export function auditLine(line) {
  const out = [];
  const lit = findChars(line).filter((f) => f.cls !== "space" && f.cls !== "control");
  if (lit.length) out.push(`caracteres literales: ${listCps(lit.map((f) => f.cp))}`);
  for (const g of ansiC(line.replace(/\\\\/g, "\\"))) {
    const { text, broken } = bytesToText(g);
    const cps = dangerousIn(text).map((f) => f.cp);
    if (cps.length || broken) out.push(`ANSI-C que expande a ${cps.length ? listCps(cps) : "bytes sueltos"}`);
  }
  return out;
}

// ---------- CLI ----------
const mode = process.argv[2];
if (mode === "audit") {
  const file = process.argv[3];
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  let hits = 0;
  lines.forEach((line, i) => {
    const f = auditLine(line);
    if (!f.length) return;
    hits++;
    let tool = "";
    try { tool = JSON.parse(line).tool ?? ""; } catch { /* transcript lines differ */ }
    console.log(`${file}:${i + 1} ${tool} -> ${f.join("; ")}`);
  });
  console.log(`${hits} línea(s) con hallazgos de ${lines.length}.`);
} else if (mode === "guard") {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    let result;
    try {
      const input = JSON.parse(raw);
      result = check(input.tool_name, input.tool_input);
    } catch (err) {
      result = { decision: "ask", reason: `El control de ruido EDR falló (${err?.message ?? err}). Apruébala solo si la reconoces.` };
    }
    if (result.decision !== "allow") {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: result.decision, permissionDecisionReason: result.reason },
      }));
    }
    process.exit(0);
  });
}
