// node --test .claude/hooks/npm-ci-guard.test.mjs
// npm-ci-guard: a plain npm ci / npm install in a session tree is refused (the store link is tree-install), in any
// shape a lane writes it; the opt-out is logged; tree-install and installs outside the wt root pass. The wt root
// follows the checkout on the PC and on the Macs. Plus the install census the janitor report prints.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { npmInstalls, run } from "./npm-ci-guard.mjs";
import { censusLine, installCensus } from "../../scripts/lib/wt-install-census.mjs";
import { commonGitDir, normPath, wtRootFor, wtTreeOf } from "../../scripts/lib/wt-root.mjs";

const NOW = Date.parse("2026-12-02T17:00:00Z");
const PC_MAIN = "C:/ClaudeCode/routeflow";
const PC_WT = "C:/ClaudeCode/wt";
// A worktree's .git file points into the main checkout's .git/worktrees/<name>.
const pcTreeGit = () => "gitdir: C:/ClaudeCode/routeflow/.git/worktrees/infra-x\n";

const mk = (modes = { "npm-ci-guard": "enforce" }) => {
  const home = mkdtempSync(join(tmpdir(), "rf-home-"));
  const root = mkdtempSync(join(tmpdir(), "rf-root-"));
  mkdirSync(join(root, ".claude", "routines"), { recursive: true });
  writeFileSync(join(root, ".claude", "routines", "modes.json"), JSON.stringify(modes));
  return { home, root, now: NOW, env: { RF_WT_ROOT: PC_WT }, cwd: PC_MAIN };
};
const hook = (ctx, command, cwd = ctx.cwd) =>
  run({ tool_input: { command }, session_id: "s1" }, { ...ctx, cwd });
const decision = (out) => (out ? JSON.parse(out).hookSpecificOutput : null);

test("plain npm ci with the cwd in a wt tree is refused and names tree-install", () => {
  const c = mk();
  const d = decision(hook(c, "npm ci", `${PC_WT}/b1594-fix`));
  assert.equal(d.permissionDecision, "deny");
  assert.match(d.permissionDecisionReason, /npm ci in session tree c:\/ClaudeCode\/wt\/b1594-fix/i);
  assert.match(d.permissionDecisionReason, /node scripts\/tree-install\.mjs --tree/);
  assert.match(d.permissionDecisionReason, /RF_PLAIN_NPM_CI=/);
});

test("`cd <wt tree> && npm ci` in one command is refused (cwd elsewhere)", () => {
  const c = mk();
  for (const cmd of [
    `cd ${PC_WT}/w1487-terms && npm ci`,
    `cd /c/ClaudeCode/wt/w1487-terms && npm ci --no-audit`,
    `cd "C:\\ClaudeCode\\wt\\w1487-terms"; npm install`,
    `(cd ../wt/w1487-terms && npm i)`,
    `Set-Location C:/ClaudeCode/wt/w1487-terms; npm ci`,
    `cd C:/ClaudeCode/wt/w1487-terms && export X=1 && npm ci 2>&1 | tail -5`,
  ])
    assert.equal(decision(hook(c, cmd))?.permissionDecision, "deny", cmd);
});

test("npm --prefix into a wt tree is refused", () => {
  const c = mk();
  for (const cmd of [
    `npm ci --prefix ${PC_WT}/if1s-pr3m`,
    `npm --prefix=${PC_WT}/if1s-pr3m install`,
  ])
    assert.equal(decision(hook(c, cmd))?.permissionDecision, "deny", cmd);
});

test("the opt-out passes, says so loudly and is logged with its reason", () => {
  const c = mk();
  const out = decision(
    hook(c, `cd ${PC_WT}/pc7-r1114-head && RF_PLAIN_NPM_CI="store check broken, B9999" npm ci`),
  );
  assert.equal(out.permissionDecision, undefined);
  assert.match(out.additionalContext, /PLAIN NPM CI IN A SESSION TREE/);
  const log = readFileSync(join(c.home, "plain-npm-ci.jsonl"), "utf8").trim().split("\n");
  assert.equal(log.length, 1);
  const row = JSON.parse(log[0]);
  assert.equal(row.reason, "store check broken, B9999");
  assert.equal(normPath(row.tree).toLowerCase(), "c:/claudecode/wt/pc7-r1114-head");
  assert.equal(row.session, "s1");
  assert.equal(row.ts, "2026-12-02T17:00:00.000Z");
  // exported earlier in the same command, or PowerShell's $env:
  assert.equal(
    decision(hook(c, `export RF_PLAIN_NPM_CI=why && cd ${PC_WT}/a && npm ci`)).permissionDecision,
    undefined,
  );
  assert.equal(
    decision(hook(c, `$env:RF_PLAIN_NPM_CI = "why"; cd ${PC_WT}/a; npm ci`)).permissionDecision,
    undefined,
  );
  assert.equal(
    readFileSync(join(c.home, "plain-npm-ci.jsonl"), "utf8").trim().split("\n").length,
    3,
  );
  // an empty reason is no opt-out
  assert.equal(
    decision(hook(c, `cd ${PC_WT}/a && RF_PLAIN_NPM_CI= npm ci`)).permissionDecision,
    "deny",
  );
});

test("tree-install, other npm commands, installs outside the wt root and global installs pass", () => {
  const c = mk();
  for (const [cmd, cwd] of [
    [`node scripts/tree-install.mjs --tree ${PC_WT}/x`, PC_MAIN],
    ["node scripts/tree-install.mjs --tree .", `${PC_WT}/x`],
    ["npm run postinstall -w apps/api", `${PC_WT}/x`],
    ["npm test", `${PC_WT}/x`],
    ["npm ci", PC_MAIN],
    ["npm ci", "C:/ClaudeCode/wt"], // the root itself is not a tree
    ["npm install -g npm@11", `${PC_WT}/x`],
    [`echo "npm ci in ${PC_WT}/x is refused"`, `${PC_WT}/x`],
    ["git log --grep 'npm ci'", `${PC_WT}/x`],
  ])
    assert.equal(hook(c, cmd, cwd), "", `${cmd} @ ${cwd}`);
});

test("warn mode tells but does not block", () => {
  const c = mk({});
  const d = decision(hook(c, "npm ci", `${PC_WT}/x`));
  assert.equal(d.permissionDecision, undefined);
  assert.match(d.additionalContext, /WARN-ONLY.*npm ci in session tree/s);
});

test("the wt root follows the checkout: PC worktree, PC main checkout, Mac worktree, Mac main, RF_WT_ROOT", () => {
  const isDir = () => {
    throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
  };
  assert.equal(
    wtRootFor({ env: {}, repoRoot: `${PC_WT}/infra-x`, read: pcTreeGit }),
    "c:/ClaudeCode/wt",
  );
  assert.equal(wtRootFor({ env: {}, repoRoot: PC_MAIN, read: isDir }), "c:/ClaudeCode/wt");
  const macTree = () => "gitdir: /Users/acme/code/routeflow/.git/worktrees/rev-1\n";
  assert.equal(
    wtRootFor({ env: {}, repoRoot: "/Users/acme/code/wt/rev-1", read: macTree }),
    "/Users/acme/code/wt",
  );
  assert.equal(
    wtRootFor({ env: {}, repoRoot: "/Users/acme/code/routeflow", read: isDir }),
    "/Users/acme/code/wt",
  );
  assert.equal(
    commonGitDir("/Users/acme/code/wt/rev-1", macTree),
    "/Users/acme/code/routeflow/.git",
  );
  assert.equal(wtRootFor({ env: { RF_WT_ROOT: "D:\\trees\\" }, repoRoot: PC_MAIN }), "d:/trees");
  assert.equal(
    wtTreeOf("/Users/acme/code/wt/rev-1/apps/api", "/Users/acme/code/wt"),
    "/Users/acme/code/wt/rev-1",
  );
  assert.equal(wtTreeOf("/Users/acme/code/wtx/rev-1", "/Users/acme/code/wt"), null);
});

test("on a Mac main checkout with no RF_WT_ROOT, `cd ~/code/wt/<tree> && npm ci` is refused", () => {
  const c = mk();
  const isDir = () => {
    throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
  };
  const mac = {
    ...c,
    env: {},
    cwd: "/Users/acme/code/routeflow",
    repoRoot: "/Users/acme/code/routeflow",
    read: isDir,
  };
  const d = decision(hook(mac, "cd /Users/acme/code/wt/rev-1 && npm ci"));
  assert.equal(d.permissionDecision, "deny");
  assert.match(d.permissionDecisionReason, /\/Users\/acme\/code\/wt\/rev-1/);
  assert.equal(hook(mac, "npm ci"), ""); // the Mac main checkout itself is not a session tree
  assert.deepEqual(
    npmInstalls("cd ../wt/rev-1 && npm ci", "/Users/acme/code/routeflow").map((h) => h.dir),
    ["/Users/acme/code/wt/rev-1"],
  );
});

test("install census: linked, plain and empty trees under the wt root", () => {
  const wt = mkdtempSync(join(tmpdir(), "wt-"));
  const tree = (name, nm, marker) => {
    mkdirSync(join(wt, name, nm ? "node_modules" : "src"), { recursive: true });
    if (marker) writeFileSync(join(wt, name, "node_modules", ".tree-install.json"), "{}");
  };
  tree("a", true, true);
  tree("b", true, true);
  tree("c", true, false);
  tree("d", false, false);
  writeFileSync(join(wt, "notes.txt"), "");
  const c = installCensus(wt);
  assert.deepEqual(c, { linked: 2, plain: 1, none: 1, plainTrees: ["c"] });
  assert.equal(
    censusLine(c),
    "wt trees: 2 linked from the store, 1 plain npm ci, 1 without node_modules",
  );
  assert.deepEqual(installCensus(join(wt, "missing")), {
    linked: 0,
    plain: 0,
    none: 0,
    plainTrees: [],
  });
});

// W-1955: the guard was tested and never called. It must be wired under PreToolUse for Bash and PowerShell, and
// switched on in modes.json (a hook with no mode key runs as warn).
test("the guard is wired in .claude/settings.json for Bash and PowerShell, and set in modes.json", () => {
  const repo = join(import.meta.dirname, "..", "..");
  const settings = JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));
  const rows = (settings.hooks?.PreToolUse ?? []).filter((r) =>
    (r.hooks ?? []).some((h) => String(h.command).includes(".claude/hooks/npm-ci-guard.mjs")),
  );
  assert.equal(rows.length, 1, "exactly one PreToolUse row runs npm-ci-guard.mjs");
  for (const tool of ["Bash", "PowerShell"])
    assert.ok(new RegExp(`^(?:${rows[0].matcher})$`).test(tool), `${tool} is covered`);
  const modes = JSON.parse(readFileSync(join(repo, ".claude", "routines", "modes.json"), "utf8"));
  assert.equal(modes["npm-ci-guard"], "warn", "ships in warn; enforcement is decided 2026-12-13");
});
