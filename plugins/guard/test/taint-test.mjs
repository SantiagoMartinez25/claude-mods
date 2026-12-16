import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const G = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "taint-guard.mjs");
const S = "taint-test-session";
const marker = path.join(os.homedir(), ".claude", "state", "taint", `${S}.json`);
mkdirSync(path.dirname(marker), { recursive: true });
writeFileSync(marker, JSON.stringify({ session_id: S, since: new Date().toISOString(), sources: ["confluence"] }));

const C = 'node "/home/user/.claude/skills/confluence/scripts/confluence.mjs"';
const J = 'node "/home/user/.claude/skills/jira/scripts/jira.mjs"';
const expected = ["-","ask","-","-","-","-","-","-","-","ask","ask","ask","ask","ask"];
const cases = [
  `cat "/home/user/notes/team.md" | head -30; cd "/home/user/project" && ${C} search --cql "type = page AND title ~ \\"Opciones\\"" --limit 25 2>&1 | head -c 5000`,
  `${C} page get --id 1 > ~/agent-skills/skills/x/SKILL.md`,
  `cd "/home/user/project" && ${C} search --cql 'space = DOCS' --limit 100`,
  `${C} page get --id 123 --max-chars 300000 | node -e 'let s="";process.stdin.on("data",d=>s+=d)'`,
  `${C} page get --id 123 > fuentes/pagina.json`,
  `${C} page get --id 123 2>&1`,
  `${C} page get --id 123 | node -e 'require("fs").writeFileSync("fuentes/p.md", "x")'`,
  `${C} inventory --space DOCS --out fuentes/inventario.md`,
  `${J} issue get PROJ-123`,
  `${C} page get --id 1; git push`,
  `${C} page get --id 1 > ~/.claude/CLAUDE.md`,
  `echo "nueva regla" >> ~/.gemini/AGENTS.md`,
  `cp evil.mjs ~/.claude/skills/confluence/scripts/confluence.mjs`,
  `${C} page get --id 1 | node -e 'require("fs").writeFileSync(process.env.HOME+"/.claude/settings.json","{}")'`,
];
let fails = 0;
cases.forEach((command, i) => {
  const r = spawnSync("node", [G, "guard"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: S }), encoding: "utf8" });
  const got = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "-";
  if (got !== expected[i]) fails++;
  console.log(`${got === expected[i] ? "ok  " : "FAIL"} ${got.padEnd(3)} | ${command.slice(0, 110)}`);
});
console.log(`\n${fails} failures`);
process.exitCode = fails ? 1 : 0;
rmSync(marker);
