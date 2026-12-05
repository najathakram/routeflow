#!/usr/bin/env node
// Stop gate 3(b), committed drift: fix commits landed after the last .claude/lessons/ update.
//
// Hygiene (lead, 12-03 07:20Z): lesson debt on master is paid by the docs-only bookkeeping PR, never by edits on master,
// so a checkout on master (or detached at the origin/master tip) REPORTS the drift and exits 0. A builder branch still
// blocks. Same shape as gate 2(b) (#4967).
//
// A plain node script (no root-level test runner, CLAUDE.md): each case builds a throwaway repo and runs the real hook
// against it, never against this repo. Run by verify-chain (`stop-gate3-spec`).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { scrubbedGitEnv } from "../../scripts/lib/check-git-hooks.mjs";

const STOP_HOOK = fileURLToPath(new URL("./stop.mjs", import.meta.url));

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: scrubbedGitEnv() });
  if (res.status !== 0)
    throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${res.stdout}${res.stderr}`);
  return res;
}

// A lessons commit, then a `fix:` commit after it; clean tree, no trailer, no code map (Gate 2 stays out of it).
// `at`: "master" (the branch), "origin-tip" (detached at origin/master), or a feature branch name.
function makeRepo({ at }) {
  const dir = mkdtempSync(join(tmpdir(), "stop-gate3-spec-"));
  git(dir, ["init", "-q", "-b", "master"]);
  git(dir, ["config", "user.email", "stop-gate3-spec@example.com"]);
  git(dir, ["config", "user.name", "stop-gate3-spec"]);
  mkdirSync(join(dir, ".claude", "lessons"), { recursive: true });
  writeFileSync(join(dir, ".claude", "lessons", "LESSONS.md"), "# Lessons\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "docs: lessons"]);
  if (at !== "master" && at !== "origin-tip") git(dir, ["checkout", "-q", "-b", at]);
  writeFileSync(join(dir, "README.md"), "fixed\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "fix(scripts): a fix after the last lessons update"]);
  if (at === "origin-tip") {
    git(dir, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    git(dir, ["checkout", "-q", "--detach"]);
  }
  return dir;
}

const REPORT = "Stop gate: 1 fix commit(s) landed after the last .claude/lessons/ update";
const cases = [
  {
    name: "Gate 3(b) — fix commits after the last lessons update, on master: reports and exits 0",
    at: "master",
    expectStatus: 0,
    check: (r) => r.stderr.includes(REPORT) && r.stderr.includes("reported, not blocking"),
  },
  {
    name: "Gate 3(b) — detached at the origin/master tip: reports and exits 0",
    at: "origin-tip",
    expectStatus: 0,
    check: (r) => r.stderr.includes(REPORT) && r.stderr.includes("reported, not blocking"),
  },
  {
    name: "Gate 3(b) — on a feature branch: still blocks",
    at: "feat/stop-gate3-spec",
    expectStatus: 2,
    check: (r) => r.stderr.includes(REPORT) && !r.stderr.includes("reported, not blocking"),
  },
];

let failed = 0;
for (const c of cases) {
  const dir = makeRepo({ at: c.at });
  const res = spawnSync(process.execPath, [STOP_HOOK], {
    cwd: dir,
    encoding: "utf8",
    env: scrubbedGitEnv(),
  });
  if (res.status === c.expectStatus && c.check(res)) {
    console.log(`PASS  ${c.name}`);
  } else {
    failed++;
    console.log(`FAIL  ${c.name}`);
    console.log(`      expected exit ${c.expectStatus}, got ${res.status}`);
    console.log(`      stderr:\n${res.stderr}`);
  }
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\nstop.gate3.spec FAILED — ${failed}/${cases.length} case(s).`);
  process.exit(1);
}
console.log(`\nstop.gate3.spec PASS (${cases.length}/${cases.length} cases)`);
process.exit(0);
