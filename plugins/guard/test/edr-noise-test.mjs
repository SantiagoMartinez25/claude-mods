// Tests for edr-noise.mjs. Run: node test/edr-noise-test.mjs
// No literal invisible characters here: they are built from code points, and "#B" stands for a backslash.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check } from "../scripts/edr-noise.mjs";

const ch = (...cps) => String.fromCodePoint(...cps);
const RLO = ch(0x202e), ZWSP = ch(0x200b), ZWJ = ch(0x200d), NBSP = ch(0xa0), BOM = ch(0xfeff), TAG_A = ch(0xe0041);
const b = (s) => s.replace(/#B/g, "\\");
const CYR_ES = ch(0x0441); // Cyrillic small es, looks like Latin "c"

const CASES = [
  // [expected, tool, input, title]
  // --- The incident, exactly as the agent typed it (ASCII only) ---
  ["deny", "Bash", { command: b(`cd ~/claude-mods/plugins/discord/hooks && grep -n $'#Bxe2#Bx80#Bx8b#B|#Bxe2#Bx80#Bxae' register.test.ts | head; grep -c "u200B" register.test.ts`) }, "incident: ANSI-C bytes to ZWSP|RLO"],
  ["deny", "Bash", { command: b(`grep -n $'#Bxe2'$'#Bx80#Bxae' f.ts`) }, "ANSI-C split across adjacent segments"],
  ["deny", "Bash", { command: b(`grep $'#Bu202e' f.ts`) }, "ANSI-C unicode escape"],
  ["deny", "Bash", { command: b(`grep $'#BU0000202E' f.ts`) }, "ANSI-C long unicode escape"],
  ["deny", "Bash", { command: b(`grep $'#B342#B200#B256' f.ts`) }, "ANSI-C octal bytes"],
  ["deny", "Bash", { command: b(`grep $'#Bxe2#Bx80' f.ts`) }, "ANSI-C broken high bytes"],
  ["deny", "Bash", { command: b(`grep -n "$(printf '#Bu202e')" f.ts`) }, "printf in command substitution"],
  ["deny", "Bash", { command: b(`printf '#Bxe2#Bx80#Bxae' | xargs grep -n`) }, "printf piped to xargs"],
  ["ask", "Bash", { command: b(`printf '#Bxe2#Bx80#Bxae' > fixture.txt`) }, "printf writing a fixture file"],
  ["ask", "Bash", { command: b(`echo -e '#Bu200b' >> fixture.txt`) }, "echo -e writing a fixture file"],
  // --- Literal characters built from code points ---
  ["deny", "Bash", { command: `grep -n "${ZWSP}|${RLO}" register.test.ts` }, "literal ZWSP and RLO in Bash"],
  ["deny", "Bash", { command: `ls "invoice${RLO}fdp.exe"` }, "literal RLO file name"],
  ["deny", "Bash", { command: `echo ${BOM}hello` }, "literal BOM in Bash"],
  ["deny", "Grep", { pattern: `${ZWSP}|${RLO}`, path: "." }, "Grep tool with literal pattern"],
  ["deny", "Glob", { pattern: `**/*${RLO}*` }, "Glob tool with literal RLO"],
  ["deny", "Monitor", { command: `tail -f log | grep ${ZWSP}` }, "Monitor tool with literal ZWSP"],
  ["ask", "Bash", { command: `git commit -m "fix${NBSP}typo"` }, "no-break space in a command"],
  ["ask", "Bash", { command: `${CYR_ES}url --version` }, "Cyrillic homoglyph in a command name"],
  // --- PowerShell ---
  ["deny", "PowerShell", { command: 'Get-ChildItem -Recurse | Where-Object Name -match "`u{202E}"' }, "PowerShell backtick-u escape"],
  ["deny", "PowerShell", { command: "$x = [char]0x202E; grep.exe -n $x f.ts" }, "PowerShell [char]0x202E"],
  ["deny", "PowerShell", { command: "rg ([char]8238) f.ts" }, "PowerShell [char]8238 decimal"],
  ["deny", "PowerShell", { command: "[System.Char]::ConvertFromUtf32(0x200B)" }, "PowerShell ConvertFromUtf32"],
  ["deny", "Bash", { command: 'powershell -NoProfile -c "[char]0x202E"' }, "powershell inside Bash"],
  ["deny", "PowerShell", { command: "cmd /c p^o^w^e^r^s^h^e^l^l -c dir" }, "caret obfuscation"],
  ["deny", "PowerShell", { command: "cmd /c %COMSPEC:~0,1%" }, "env-var substring obfuscation"],
  ["deny", "PowerShell", { command: "Inv`oke-Ex`pression 'dir'" }, "backtick identifier obfuscation"],
  // --- Inline interpreters ---
  ["ask", "Bash", { command: b(`node -e "console.log('#Bu202e')"`) }, "node -e prints RLO"],
  ["ask", "Bash", { command: `node -e "process.stdout.write(String.fromCodePoint(0x202e))"` }, "node -e fromCodePoint"],
  ["deny", "Bash", { command: b(`node -e "require('child_process').execSync('grep #Bu202e f')"`) }, "node -e spawns with RLO"],
  ["ask", "Bash", { command: `python -c "print(chr(0x200b))"` }, "python -c chr"],
  ["ask", "Bash", { command: b(`python3 -c "print('#BN{RIGHT-TO-LEFT OVERRIDE}')"`) }, "python -c named escape"],
  ["deny", "Bash", { command: b(`python -c "import subprocess; subprocess.run(['grep', '#Bu202e', 'f'])"`) }, "python -c spawns with RLO"],
  // --- File content (root cause) ---
  ["deny", "Write", { file_path: "C:/x/register.ts", content: `const RLO = "${RLO}";` }, "Write content with literal RLO"],
  ["deny", "Write", { file_path: "C:/x/a.ts", content: `hidden ${TAG_A} tag` }, "Write content with tag character"],
  ["ask", "Write", { file_path: "C:/x/a.ts", content: `const ZW = "${ZWSP}";` }, "Write content with literal ZWSP"],
  ["deny", "Write", { file_path: `C:/x/report${RLO}fdp.exe`, content: "x" }, "Write file path with RLO"],
  ["deny", "Edit", { file_path: "C:/x/a.ts", old_string: "a", new_string: `a${RLO}` }, "Edit adds RLO"],
  ["allow", "Edit", { file_path: "C:/x/a.ts", old_string: `const RLO = "${RLO}";`, new_string: "const RLO = String.fromCodePoint(0x202e);" }, "Edit removes literal RLO"],
  ["allow", "Write", { file_path: "C:/x/a.ts", content: "const RLO = String.fromCodePoint(0x202e);" }, "Write builds RLO from code point"],
  // --- Other tools ---
  ["deny", "mcp__discord__send_dm", { content: `hola ${RLO}` }, "MCP tool with RLO"],
  ["allow", "mcp__discord__send_dm", { content: `hola${ZWSP}` }, "MCP tool with ZWSP (left to the mod's own screen)"],
  // --- Benign commands that must pass ---
  ["allow", "Bash", { command: 'grep -rn "configuración" docs/' }, "accented Spanish"],
  ["allow", "Bash", { command: `git commit -m "feat: añade validación de cuotas ${ch(0x1f680)}"` }, "emoji in commit"],
  ["allow", "Bash", { command: `git commit -m "docs: ${ch(0x1f468, 0x200d, 0x1f4bb)} y ${ch(0x1f469, 0x1f3fd, 0x200d, 0x1f52c)} ${ch(0x2764, 0xfe0f)}"` }, "ZWJ emoji sequences"],
  ["allow", "Bash", { command: `echo "${ch(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f)}"` }, "subdivision flag with tags"],
  ["allow", "Bash", { command: b(`IFS=$'#Bn'; for f in $(ls); do echo "$f"; done`) }, "ANSI-C newline"],
  ["allow", "Bash", { command: b(`paste -d $'#Bt' a b; read -r -d $'#B0' x`) }, "ANSI-C tab and NUL"],
  ["allow", "Bash", { command: b(`echo $'#Be[31mrojo#Be[0m'; printf '%s#Bn' ok`) }, "ANSI-C escape color and printf"],
  ["allow", "Bash", { command: b(`grep -nP '#Bx{202E}|#Bx{200B}' register.test.ts`) }, "safe alternative: grep -P escapes"],
  ["allow", "Grep", { pattern: b("#Bu{202E}|#Bu{200B}"), path: "." }, "safe alternative: Grep tool escapes"],
  ["allow", "PowerShell", { command: b("Select-String -Path f.ts -Pattern '#Bu202E'") }, "safe alternative: Select-String escape"],
  ["allow", "PowerShell", { command: "$e = [char]0x00E9; Write-Output \"caf$e\"" }, "PowerShell [char] of a normal letter"],
  ["allow", "PowerShell", { command: 'git commit -m "fix `code` sample"' }, "PowerShell backticks in a message"],
  ["allow", "Bash", { command: "awk '{print $1}' f | grep 'foo$' | sort" }, "dollar-quote lookalikes"],
  ["allow", "Bash", { command: 'echo "${HASH:0:7}"' }, "bash substring expansion"],
  ["allow", "Bash", { command: "git commit -m \"Документация обновлена\"" }, "pure Cyrillic text"],
  ["allow", "Bash", { command: b(`node -e "console.log('#Bu00e9')"`) }, "node -e with a normal escape"],
  ["allow", "Write", { file_path: "C:/x/n.md", content: "Configuración: año, señal, ñandú. ¿Qué tal? " + ch(0x1f44d) }, "Spanish file content"],
];

let failed = 0;
for (const [expected, tool, input, title] of CASES) {
  const { decision, reason } = check(tool, input);
  const ok = decision === expected;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${expected.padEnd(5)} got ${decision.padEnd(5)} ${tool.padEnd(22)} ${title}${ok ? "" : `\n      ${reason}`}`);
}
// The reason text must never carry literal suspicious characters back into the transcript.
const sample = check("Bash", { command: `grep ${RLO} f` }).reason;
const leaks = Array.from(sample).some((c) => { const cp = c.codePointAt(0); return cp === 0x202e || cp === 0x200b; });
if (leaks) { failed++; console.log("FAIL reason leaks a literal character"); } else console.log("ok   reason renders characters as U+XXXX");
// Hook mode: the command travels on stdin, never in argv, exactly as Claude Code sends it.
const HOOK = fileURLToPath(new URL("../scripts/edr-noise.mjs", import.meta.url));
const hook = (stdin) => spawnSync(process.execPath, [HOOK, "guard"], { input: stdin, encoding: "utf8" });
const HOOK_CASES = [
  ["deny", JSON.stringify({ tool_name: "Bash", tool_input: CASES[0][2] }), "hook denies the incident"],
  ["", JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }), "hook stays silent on a benign command"],
  ["ask", "{not json", "hook asks when its input is unreadable"],
];
let hookTotal = 0;
for (const [expected, stdin, title] of HOOK_CASES) {
  hookTotal++;
  const r = hook(stdin);
  let got = "";
  try { got = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : ""; } catch { got = "bad-json"; }
  const ok = got === expected && r.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${title} (got "${got}", exit ${r.status})`);
}
console.log(`\n${CASES.length + 1 + hookTotal - failed}/${CASES.length + 1 + hookTotal} passed`);
process.exit(failed ? 1 : 0);
