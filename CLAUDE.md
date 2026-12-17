# Working on these mods: EDR-safe engineering

These mods are built and tested on machines watched by an endpoint detection
system (EDR) and a SOC. The EDR does not judge intent: it flags what a process
**looks like**. A harmless command that resembles an attack technique raises an
alert. That already happened once (MITRE T1036.002, a grep whose argument held a
right-to-left override). These rules apply to every agent working in this repo,
**before** any guard rule exists to catch the mistake.

## What the EDR sees

- **The Bash tool puts the whole command text on the command line of `bash.exe`.**
  That includes heredocs, grep patterns, comments and quoted strings. Whatever you
  type in a Bash or PowerShell call is visible to the EDR as a process parameter.
- **Shell escapes expand before the process starts.** `$'\xe2\x80\xae'` is ASCII in
  the transcript but becomes a real U+202E in the argv of the program it runs.
- **Files are scanned by the antivirus on write.** Some strings (AMSI bypass,
  credential dumping tool names) match file signatures wherever they appear.
- **The Write and Edit tools may decode `\uXXXX` escapes into real characters.**
  Writing `"\u202e"` in source code can leave a literal invisible character on disk.

## Rules

1. **No hidden characters anywhere.** Never put zero-width, bidi or BOM characters
   (U+200B, U+200C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069, U+FEFF) in a
   command, a Grep or Glob pattern, or a file. Never use an escape that expands into
   them on a command line (`$'\x..'`, `printf`/`echo -e`, PowerShell `[char]0x..` or
   `` `u{..} ``).
2. **Build them from code points inside a file.** Use
   `String.fromCodePoint(0x202e)` or `String.fromCharCode(0xfeff)`, never an escape
   in a string literal, because the Write tool may decode it.
3. **To search for them, let the tool decode the escape.** Use `rg '\x{202E}'`, the
   Grep tool with `\x{202E}`, or a small node script; never the character itself.
4. **Test the guard with commands as data.** Tests send the dangerous command to the
   hook on **stdin** (`spawnSync(node, [hook], { input })`). Never run the dangerous
   command itself to "see if the guard catches it", and never put it in argv.
5. **Assemble sensitive keywords from fragments** in rules and tests
   (`["ms", "hta"].join("")`), so neither the file nor a command line carries the
   whole string. This applies to LOLBin names, encoded or hidden PowerShell flags,
   defense tampering, persistence and discovery commands.
6. **Write files with the Write tool, not with a heredoc through Bash.** A heredoc
   puts the entire file content on the bash command line.
7. **Keep commands boring.** Prefer plain, short commands. Avoid bursts of discovery
   commands (`whoami /all`, `systeminfo`, `net user /domain`), base64 decoding into a
   shell, hidden windows, scheduled tasks, registry Run keys and event log clearing,
   even when the goal is harmless.

## Preflight before every commit

```
node plugins/guard/scripts/edr-preflight.mjs files
node plugins/guard/scripts/edr-preflight.mjs transcript <session.jsonl>
```

The first scans tracked and staged files for hidden characters and antivirus
signature strings. The second scans the commands the current Claude Code session
ran (`~/.claude/projects/<project>/<session>.jsonl`). Both must print
`edr-preflight: clean`. If they do not, fix the file or tell the user which command
already ran, so they can report it to the SOC before it becomes an alert.
