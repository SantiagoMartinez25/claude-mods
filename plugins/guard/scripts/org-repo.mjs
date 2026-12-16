// Recognises read-only GitHub queries about the company's organisation, so taint-guard.mjs does not treat
// them as egress. The organisation comes from the mod's github_org option (CLAUDE_PLUGIN_OPTION_GITHUB_ORG,
// one or more names separated by commas); with none configured, nothing is exempt. Writes (push, PR/issue create/comment/edit, merges...) are never exempt here.
//
// Exempt: `gh pr|issue|repo|run|release|workflow view|list|diff|checks|status` whose repo belongs to ORG
// (from -R/--repo or every git remote of the directory), and `gh api` GET calls to repos/ORG/... or
// orgs/ORG/... with no -X/--method other than GET, no -f/-F/--field/--raw-field/--input and no graphql.
// Anything that cannot be resolved to ORG is not exempt.
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const ORGS = new Set(String(process.env.CLAUDE_PLUGIN_OPTION_GITHUB_ORG ?? "")
  .split(",").map((o) => o.trim().toLowerCase()).filter((o) => /^[a-z0-9][a-z0-9-]*$/.test(o)));

const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 4000, windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
};

// owner/repo from a GitHub remote URL (https, ssh or scp-like); null for anything else.
export function ownerRepoOf(url) {
  const m = String(url).match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

const isOrg = (ownerRepo) => Boolean(ownerRepo) && ORGS.has(ownerRepo.split("/")[0]);
const unquote = (s) => s.replace(/^["']|["']$/g, "");
const tokens = (s) => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(unquote);

// Directory the segment runs in: an earlier `cd <dir>` in the same command, or the session cwd.
function dirFor(previousSegments, cwd) {
  let dir = cwd;
  for (const seg of previousSegments) {
    const t = tokens(seg);
    if (t[0] === "cd" && t[1]) dir = path.resolve(dir, t[1].replace(/^~(?=[\\/]|$)/, os.homedir()).replace(/^\/([a-z])\//i, "$1:/"));
  }
  return dir;
}

function repoIsOrg(t, prev, cwd) {
  const r = t.findIndex((a) => a === "-R" || a === "--repo");
  if (r >= 0) return isOrg(String(t[r + 1] ?? "").toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, ""));
  const dir = dirFor(prev, cwd);
  const remotes = (run("git", ["-C", dir, "remote"], dir) ?? "").split(/\r?\n/).filter(Boolean);
  const urls = remotes.flatMap((name) => (run("git", ["-C", dir, "remote", "get-url", "--all", name], dir) ?? "").split(/\r?\n/).filter(Boolean));
  return urls.length > 0 && urls.every((u) => isOrg(ownerRepoOf(u)));
}

const GH_READ = /^gh(\.exe)?\s+(pr|issue|repo|run|release|workflow)\s+(view|list|diff|checks|status)(\s|$)/i;
const GH_API = /^gh(\.exe)?\s+api\s/i;
const API_WRITE = /(^|\s)(-X|--method)(\s+|=)(?!get\b)\S+|(^|\s)(-f|-F|--field|--raw-field|--input)(\s|=)|(^|\s)graphql(\s|$)/i;

function isOrgApiRead(t, segment) {
  if (API_WRITE.test(segment)) return false;
  const endpoint = t.slice(2).find((a) => !a.startsWith("-") && /^\/?(repos|orgs)\//i.test(a));
  if (!endpoint) return false;
  const m = endpoint.replace(/^\//, "").match(/^(repos|orgs)\/([^/?\s]+)/i);
  return Boolean(m) && ORGS.has(m[2].toLowerCase());
}

// Simple variables set in the same command: `F=x` / `export F=x` (bash) and `$F = "x"` (PowerShell).
function variablesOf(command) {
  const vars = {};
  const re = /(?:^|[;&|\n{(]\s*)(?:export\s+)?\$?([A-Za-z_]\w*)\s*=\s*("[^"$`]*"|'[^']*'|[^\s;&|$`()]+)/g;
  for (const m of command.matchAll(re)) vars[m[1]] = unquote(m[2]);
  return vars;
}
const expand = (s, vars) => s.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name) => (name in vars ? vars[name] : all));

// Every gh invocation, wherever it sits (start of a segment, inside a function body, a $(...) or a pipe),
// runs up to the next separator. Each one is judged on its own, with the command's variables expanded.
const GH_CALL = /(^|[\s;&|({`"'])(gh(?:\.exe)?\s[^;&|\n})]*)/g;

// Returns the command with every exempt org read replaced by a placeholder, so the caller runs its usual
// checks on whatever is left (a push, a curl, a query to another owner, a gh call that is not exempt...).
export function stripOrgReads(command, cwd) {
  const text = String(command);
  if (ORGS.size === 0) return text;
  return text.replace(GH_CALL, (all, lead, call, offset) => {
    // Only assignments made before this call count: a later reassignment cannot launder an earlier call.
    const segment = expand(call.trim(), variablesOf(text.slice(0, offset)));
    if (/--hostname\s+(?!github\.com\b)/i.test(segment)) return all; // GitHub Enterprise or another host
    const t = tokens(segment);
    const before = text.slice(0, offset).split(/&&|\|\||;|\||\r?\n/).map((s) => s.trim());
    const ok = (GH_READ.test(segment) && repoIsOrg(t, before, cwd)) || (GH_API.test(segment) && isOrgApiRead(t, segment));
    return ok ? `${lead}ORG_REPO_READ ` : all; // no < or >: they would look like a redirect
  });
}
