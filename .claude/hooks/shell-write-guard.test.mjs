// node --test .claude/hooks/shell-write-guard.test.mjs
// shell-write-guard (W-2392): a shell file write aimed INSIDE a session tree is refused in every form a builder
// writes it; the opt-out is logged; anything outside the wt root, and every read-only or house-tool use, passes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "./shell-write-guard.mjs";

const NOW = Date.parse("2026-12-18T10:00:00Z");
const PC_MAIN = "C:/ClaudeCode/routeflow";
const PC_WT = "C:/ClaudeCode/wt";
const T = `${PC_WT}/w1`;

const mk = (modes = { "shell-write-guard": "enforce" }) => {
  const home = mkdtempSync(join(tmpdir(), "rf-home-"));
  const root = mkdtempSync(join(tmpdir(), "rf-root-"));
  mkdirSync(join(root, ".claude", "routines"), { recursive: true });
  writeFileSync(join(root, ".claude", "routines", "modes.json"), JSON.stringify(modes));
  return { home, root, now: NOW, env: { RF_WT_ROOT: PC_WT }, cwd: PC_MAIN };
};
const hook = (ctx, command, cwd = ctx.cwd) =>
  run({ tool_input: { command }, session_id: "s1" }, { ...ctx, cwd });
const decision = (out) => (out ? JSON.parse(out).hookSpecificOutput : null);
const denied = (c, cmd, cwd) => decision(hook(c, cmd, cwd))?.permissionDecision === "deny";

test("sed -i and perl -i on a tree file are refused", () => {
  const c = mk();
  for (const cmd of [
    `sed -i 's/a/b/' apps/api/x.ts`,
    `sed --in-place -e 's/a/b/' apps/api/x.ts`,
    `sed -i.bak 's/a/b/' apps/api/x.ts`,
    `sed -ni 's/a/b/p' apps/api/x.ts`,
    `perl -i -pe 's/a/b/' apps/api/x.ts`,
    `perl -pi -e 's/a/b/' apps/api/x.ts`,
  ])
    assert.ok(denied(c, cmd, T), cmd);
});

test("redirects, heredoc cat and tee into a tree are refused", () => {
  const c = mk();
  for (const cmd of [
    `echo hi > notes.txt`,
    `echo hi >> notes.txt`,
    `cat > f.ts`,
    `cat > f.ts <<'EOF'\nexport const a = 1;\nEOF`,
    `cat <<EOF > f.ts\nx\nEOF`,
    `echo hi | tee f.txt`,
    `echo hi | tee -a f.txt`,
    `cd ${T} && echo hi > f.txt`,
    `echo hi > ${T}/f.txt`,
  ])
    assert.ok(denied(c, cmd, cmd.includes("cd ") || cmd.includes(`> ${T}`) ? PC_MAIN : T), cmd);
});

test("python and node inline writes into a tree are refused", () => {
  const c = mk();
  for (const cmd of [
    `python -c "open('f.ts','w').write('x')"`,
    `python3 -c "from pathlib import Path; Path('f.ts').write_text('x')"`,
    `py -c "open('f.ts', 'a').write('x')"`,
    `python - <<'EOF'\nopen('f.ts','w').write('x')\nEOF`,
    `node -e "require('fs').writeFileSync('f.ts','x')"`,
    `node --eval "require('fs').appendFileSync('f.ts','x')"`,
    `node - <<'EOF'\nrequire('fs').promises.writeFile('f.ts','x')\nEOF`,
    `python -c "open('${T}/f.ts','w').write('x')"`,
  ])
    assert.ok(denied(c, cmd, cmd.includes(T) ? PC_MAIN : T), cmd);
});

test("PowerShell Set-Content, Add-Content, Out-File, > and WriteAllText into a tree are refused", () => {
  const c = mk();
  for (const cmd of [
    `Set-Content -Path f.ts -Value x`,
    `Set-Content f.ts "x"`,
    `Add-Content f.ts "x"`,
    `"x" | Out-File f.ts`,
    `Get-Content a.ts | Out-File -FilePath b.ts`,
    `"x" > f.ts`,
    `[IO.File]::WriteAllText("${T}/f.ts", "x")`,
    `[System.IO.File]::WriteAllText('f.ts','x')`,
  ])
    assert.ok(denied(c, cmd, T), cmd);
});

test("the refusal names the path and form and the opt-out, on one line", () => {
  const c = mk();
  const d = decision(hook(c, `sed -i 's/a/b/' x.ts`, T));
  assert.match(
    d.permissionDecisionReason,
    /shell-write-guard \(enforce\): write c:\/ClaudeCode\/wt\/w1\/x\.ts with the Write or Edit tool, not sed -i\./i,
  );
  assert.match(d.permissionDecisionReason, /RF_SHELL_WRITE="WHY"/);
});

test("outside the wt root: scratchpad, /tmp, local-assets, the main checkout pass", () => {
  const c = mk();
  for (const [cmd, cwd] of [
    ["echo hi > out.txt", PC_MAIN],
    ["echo hi > local-assets/x.md", PC_MAIN],
    ["sed -i 's/a/b/' apps/api/x.ts", PC_MAIN],
    ["echo hi > /tmp/x", T],
    [`echo hi > C:/Users/admin/AppData/Local/Temp/claude/s/x.txt`, T],
    [`cd /tmp && echo hi > x`, T],
    [`tee /tmp/x`, T],
    [`python -c "open('/tmp/x','w').write('x')"`, PC_MAIN],
    ["echo hi > out.txt", PC_WT], // the root itself is not a tree
    [`Set-Content -Path C:/Users/admin/AppData/Local/Temp/x.txt -Value x`, T],
  ])
    assert.equal(hook(c, cmd, cwd), "", `${cmd} @ ${cwd}`);
});

test("commit and PR text, /dev/null, $null, NUL and 2>&1 pass", () => {
  const c = mk();
  for (const cmd of [
    `git commit -F - <<'EOF'\nfix: a > b\n\nBookkeeping-Follow-Up: pending\nEOF`,
    `git commit -m "chore: a > b"`,
    `gh pr create --title t --body-file body.md`,
    `gh pr comment 1 --body "a > b"`,
    `node x.mjs > /dev/null`,
    `node x.mjs > /dev/null 2>&1`,
    `npm test 2>&1 | tail -5`,
    `npm test 2>&1`,
    `Get-ChildItem > $null`,
    `dir > NUL`,
    `echo ">" literal`,
  ])
    assert.equal(hook(c, cmd, T), "", cmd);
});

test("read-only uses and house formatters pass", () => {
  const c = mk();
  for (const cmd of [
    `sed -n '1,5p' apps/api/x.ts`,
    `cat f.ts`,
    `python -c "print(1)"`,
    `python -c "print(open('f.ts').read())"`,
    `python -c "print(open('f.ts','r').read())"`,
    `node -e "console.log(1)"`,
    `node scripts/x.mjs`,
    `npx prettier --write apps/api/x.ts`,
    `npx eslint --fix apps/api/x.ts`,
    `npx jest apps/api/x.spec.ts`,
    `npx tsc --noEmit`,
    `npm run lint`,
    `Get-Content f.ts`,
    `grep -n a f.ts | head`,
  ])
    assert.equal(hook(c, cmd, T), "", cmd);
});

// R-3802 (#5737 first read): cases run with a TREE as the cwd, where the false positives were.
const SP = "C:/Users/admin/AppData/Local/Temp/claude/s/1/scratchpad";

test("python and node: the target is the write call's own path, not the cwd or a tree path elsewhere in the code", () => {
  const c = mk();
  for (const cmd of [
    `node -e "require('fs').writeFileSync('${SP}/x.json','{}')"`,
    `python -c "open('/tmp/x','w').write('x')"`,
    `python - <<'EOF'\nopen('${SP}/x.json','w').write('{}')\nEOF`,
    `python -c "from pathlib import Path; Path('${SP}/o.txt').write_text('x')"`,
    // reads a tree file, writes the scratchpad, from the main checkout
    `node -e "const fs=require('fs');fs.writeFileSync('${SP}/o.json',fs.readFileSync('${T}/a.json'))"`,
  ])
    assert.equal(hook(c, cmd, cmd.includes("readFileSync('C:") ? PC_MAIN : T), "", cmd);
  assert.ok(denied(c, `node -e "require('fs').writeFileSync('${T}/a.json','{}')"`, PC_MAIN));
  assert.ok(denied(c, `python -c "open('${T}/a.ts','w').write('x')"`, "C:/Users/admin"));
});

test("a PowerShell here-string commit or comment body is text, not shell", () => {
  const c = mk();
  for (const cmd of [
    `git commit -m @'\nfix: the builder's red -> green\n\nCo-Authored-By: X <x@y>\n'@`,
    `git commit -m @'\nfix: don't refuse > a file\n'@`,
    `gh pr comment 1 --body @"\nsays "hi" -> ok, a > b\n"@`,
  ])
    assert.equal(hook(c, cmd, T), "", cmd);
  // a write after the here-string is still seen
  assert.ok(denied(c, `git commit -m @'\nx\n'@; echo hi > f.txt`, T));
});

test("comparisons and perl modules are not file writes", () => {
  const c = mk();
  for (const cmd of [
    `if (( 3 > 1 )); then echo y; fi`,
    `[[ "a" > "b" ]] && echo y`,
    `perl -MList::Util=sum -e 'print sum(1,2)'`,
    `echo a -> b`,
    `echo a => b`,
  ])
    assert.equal(hook(c, cmd, T), "", cmd);
  assert.ok(denied(c, `perl -MList::Util -pi -e 's/a/b/' f.ts`, T));
});

test("refusal text gives the PowerShell opt-out form too", () => {
  const d = decision(hook(mk(), `echo hi > f`, T));
  assert.match(d.permissionDecisionReason, /\$env:RF_SHELL_WRITE = "WHY";/);
});

test("warn mode logs each would-be refusal as a warn-hit row", () => {
  const c = mk({ "shell-write-guard": "warn" });
  const d = decision(hook(c, `sed -i 's/a/b/' x.ts`, T));
  assert.equal(d.permissionDecision, undefined);
  assert.match(d.additionalContext, /WARN-ONLY/);
  const row = JSON.parse(readFileSync(join(c.home, "shell-write.jsonl"), "utf8").trim());
  assert.equal(row.kind, "warn-hit");
  assert.equal(row.form, "sed -i");
  assert.equal(row.session, "s1");
  assert.equal(hook(c, `sed -n 1p x.ts`, T), "");
});

test("the opt-out passes loudly and is logged once per use with its reason", () => {
  const c = mk();
  const out = decision(hook(c, `RF_SHELL_WRITE="generated file, W-1" sed -i 's/a/b/' x.ts`, T));
  assert.equal(out.permissionDecision, undefined);
  assert.match(out.additionalContext, /SHELL FILE WRITE IN A SESSION TREE/);
  const log = readFileSync(join(c.home, "shell-write.jsonl"), "utf8").trim().split("\n");
  assert.equal(log.length, 1);
  const row = JSON.parse(log[0]);
  assert.equal(row.reason, "generated file, W-1");
  assert.equal(row.form, "sed -i");
  assert.equal(row.session, "s1");
  assert.equal(row.ts, "2026-12-18T10:00:00.000Z");
  assert.equal(
    decision(hook(c, `export RF_SHELL_WRITE=why && echo a > f`, T)).permissionDecision,
    undefined,
  );
  assert.equal(
    decision(hook(c, `$env:RF_SHELL_WRITE = "why"; Set-Content f x`, T)).permissionDecision,
    undefined,
  );
  assert.equal(
    readFileSync(join(c.home, "shell-write.jsonl"), "utf8").trim().split("\n").length,
    3,
  );
  assert.ok(denied(c, `RF_SHELL_WRITE= echo a > f`, T)); // an empty reason is no opt-out
});

test("chained commands: a refused write after && ; | is still found", () => {
  const c = mk();
  for (const cmd of [
    `git status && echo hi > f`,
    `git status; sed -i 's/a/b/' f`,
    `echo a | tee f`,
  ])
    assert.ok(denied(c, cmd, T), cmd);
});

test("Windows paths: backslashes, MSYS /c/ form and drive-letter case", () => {
  const c = mk();
  for (const cmd of [
    `echo hi > C:\\ClaudeCode\\wt\\w1\\f.txt`,
    `echo hi > /c/ClaudeCode/wt/w1/f.txt`,
    `echo hi > c:/claudecode/wt/w1/f.txt`,
    `cd "C:\\ClaudeCode\\wt\\w1"; Set-Content f.txt x`,
  ])
    assert.ok(denied(c, cmd, PC_MAIN), cmd);
});

test("Mac wt root, and warn mode tells but does not block", () => {
  const c = mk();
  const mac = {
    ...c,
    env: {},
    repoRoot: "/Users/acme/code/routeflow",
    read: () => {
      throw new Error("EISDIR");
    },
  };
  assert.ok(denied(mac, "echo hi > f", "/Users/acme/code/wt/rev-1"));
  assert.equal(hook(mac, "echo hi > f", "/Users/acme/code/routeflow"), "");
  const w = mk({});
  const d = decision(hook(w, "echo hi > f", T));
  assert.equal(d.permissionDecision, undefined);
  assert.match(d.additionalContext, /WARN-ONLY/);
});

test("fails open on junk input", () => {
  const c = mk();
  for (const p of [
    {},
    { tool_input: {} },
    { tool_input: { command: 5 } },
    { tool_input: { command: "" } },
  ])
    assert.equal(run(p, { ...c, cwd: T }), "");
});

test("wired in .claude/settings.json for Bash and PowerShell, and set in modes.json", () => {
  const repo = join(import.meta.dirname, "..", "..");
  const settings = JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));
  const rows = (settings.hooks?.PreToolUse ?? []).filter((r) =>
    (r.hooks ?? []).some((h) => String(h.command).includes(".claude/hooks/shell-write-guard.mjs")),
  );
  assert.equal(rows.length, 1, "exactly one PreToolUse row runs shell-write-guard.mjs");
  for (const tool of ["Bash", "PowerShell"])
    assert.ok(new RegExp(`^(?:${rows[0].matcher})$`).test(tool), `${tool} is covered`);
  const modes = JSON.parse(readFileSync(join(repo, ".claude", "routines", "modes.json"), "utf8"));
  assert.equal(
    modes["shell-write-guard"],
    "warn",
    "ships in warn; the flip to enforce is its own diff",
  );
});
