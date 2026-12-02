// `rf bug file` and `rf triage promote` file into their own scratch tree, never the ops tree (the
// published fleet checkout), and refuse while the ops tree is dirty (B1532-B1535 dirtied it, 12-01).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bugFilingTree, sameTree } from "../lib/bug-tree.mjs";

const OPS = resolve("/w/wt/fleet-master");
const REPO = resolve("/w/routeflow");
const SCRATCH = resolve("/w/wt/rf-bug-filing");

/** A fleet dir whose heartbeat names `checkout` (none when checkout is null). */
function fleet(checkout) {
  const dir = mkdtempSync(join(tmpdir(), "bug-tree-"));
  if (checkout) writeFileSync(join(dir, "scheduler-heartbeat.json"), JSON.stringify({ checkout }));
  return dir;
}

/** A fake git: answers from `replies` by the first matching key, records every call. */
function fakeGit(replies = {}) {
  const calls = [];
  const git = (args) => {
    calls.push(args.join(" "));
    const line = args.join(" ");
    for (const [key, r] of Object.entries(replies)) if (line.includes(key)) return r;
    return { status: 0, stdout: "", stderr: "" };
  };
  return { git, calls };
}

const commonDir = { "--git-common-dir": { status: 0, stdout: `${REPO}/.git\n`, stderr: "" } };

test("a dirty ops tree refuses, naming the tree and its paths, and touches nothing else", () => {
  const { git, calls } = fakeGit({
    "status --porcelain": { status: 0, stdout: " M .claude/campaign/bugs.jsonl\n?? x/B1.md\n" },
  });
  const got = bugFilingTree({
    env: {},
    repoRoot: REPO,
    fleetDir: fleet(OPS),
    git,
    exists: () => true,
  });
  assert.equal(got.tree, undefined);
  assert.match(got.refused, /ops tree/);
  assert.ok(got.refused.includes(OPS), got.refused);
  assert.match(got.refused, /bugs\.jsonl/);
  assert.ok(!calls.some((c) => /worktree|merge|fetch/.test(c)), calls.join("\n"));
});

test("git not answering on the ops tree is not a refusal: the filing does not use that tree", () => {
  const { git } = fakeGit({
    "status --porcelain": { status: null, error: new Error("ETIMEDOUT") },
    ...commonDir,
  });
  const got = bugFilingTree({
    env: {},
    repoRoot: REPO,
    fleetDir: fleet(OPS),
    git,
    exists: () => true,
  });
  assert.equal(got.refused, undefined);
  assert.ok(sameTree(got.tree, SCRATCH), got.tree);
});

test("RF_BUG_TREE is used as is: no fetch, no merge, no worktree add", () => {
  const { git, calls } = fakeGit();
  const mine = resolve("/w/wt/my-filing");
  const got = bugFilingTree({
    env: { RF_BUG_TREE: mine },
    repoRoot: REPO,
    fleetDir: fleet(OPS),
    git,
    exists: () => true,
  });
  assert.deepEqual(got, { tree: mine, created: false });
  assert.ok(!calls.some((c) => /worktree|merge|fetch/.test(c)), calls.join("\n"));
});

test("RF_BUG_TREE naming the ops tree is refused (any case or slash style on Windows)", () => {
  const { git } = fakeGit();
  const shout = process.platform === "win32" ? OPS.toUpperCase().replace(/\\/g, "/") : OPS;
  const got = bugFilingTree({
    env: { RF_BUG_TREE: shout },
    repoRoot: REPO,
    fleetDir: fleet(OPS),
    git,
    exists: () => true,
  });
  assert.match(got.refused ?? "", /is the ops tree/);
});

test("default: <main checkout>/../wt/rf-bug-filing, created detached off origin/master when missing", () => {
  const { git, calls } = fakeGit(commonDir);
  const got = bugFilingTree({
    env: {},
    repoRoot: OPS,
    fleetDir: fleet(OPS),
    git,
    exists: () => false,
  });
  assert.ok(sameTree(got.tree, SCRATCH), got.tree);
  assert.equal(got.created, true);
  const add = calls.find((c) => c.includes("worktree add"));
  assert.ok(add, calls.join("\n"));
  assert.match(add, /worktree add --detach .+rf-bug-filing origin\/master$/);
  assert.ok(calls.findIndex((c) => c.includes("fetch")) < calls.indexOf(add), "fetch before add");
});

test("default, already there: fast-forward only onto origin/master; a failed fast-forward still files", () => {
  const { git, calls } = fakeGit({
    ...commonDir,
    "merge --ff-only": { status: 1, stdout: "", stderr: "Not possible to fast-forward" },
  });
  const got = bugFilingTree({
    env: {},
    repoRoot: OPS,
    fleetDir: fleet(OPS),
    git,
    exists: () => true,
  });
  assert.ok(sameTree(got.tree, SCRATCH), got.tree);
  assert.equal(got.created, false);
  const ff = calls.find((c) => c.includes("merge --ff-only"));
  assert.ok(ff && ff.includes("rf-bug-filing") && ff.endsWith("origin/master"), calls.join("\n"));
  assert.ok(!calls.some((c) => c.includes("worktree add")));
  assert.ok(!calls.some((c) => /checkout|reset|switch|stash/.test(c)), calls.join("\n"));
});

test("a failed worktree add refuses with git's words", () => {
  const { git } = fakeGit({
    ...commonDir,
    "worktree add": { status: 128, stdout: "", stderr: "fatal: no space left" },
  });
  const got = bugFilingTree({
    env: {},
    repoRoot: OPS,
    fleetDir: fleet(OPS),
    git,
    exists: () => false,
  });
  assert.match(got.refused ?? "", /no space left/);
});

test("RF_WT_ROOT moves the default scratch tree; no heartbeat means no ops-tree check", () => {
  const { git, calls } = fakeGit();
  const root = mkdtempSync(join(tmpdir(), "wt-root-"));
  mkdirSync(join(root, "rf-bug-filing"));
  const got = bugFilingTree({
    env: { RF_WT_ROOT: root },
    repoRoot: REPO,
    fleetDir: fleet(null),
    git,
    exists: () => true,
  });
  assert.ok(sameTree(got.tree, join(root, "rf-bug-filing")), got.tree);
  assert.ok(!calls.some((c) => c.includes("status --porcelain")), calls.join("\n"));
});
