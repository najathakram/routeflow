// node --test scripts/fleet/session-tree.test.mjs
// Hygiene step 7 (A2, panel 2026-12-02): every builder, reviewer and SA session starts in a fresh tree cut from a
// freshly fetched origin/master. Pins: the base is the fetched tip (not the caller's stale origin/master); the 20 GB
// floor refuses an install before anything is created; node_modules comes only from the NEW tree's tree-install and
// must be a real directory (never a junction or symlink); nothing is ever overwritten; the session marker the prune job
// reads is written into the tree's own git dir (so the work tree stays clean).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as session from "./session-tree.mjs";
import { MARKER, main } from "./session-tree.mjs";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";

// Fixture repos never inherit a hook's GIT_DIR / GIT_INDEX_FILE (fixture-git-env-scrub.spec.ts).
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: scrubbedGitEnv(),
  }).trim();

// A fake tree-install for the fixture repo. FAKE_TI=junction makes node_modules a junction (the thing A2 must refuse),
// FAKE_TI=fail exits 1. It stamps which copy ran, so a test can prove the NEW tree's script was the one used.
const FAKE_TREE_INSTALL = (stamp) => `import fs from "node:fs"; import path from "node:path";
const i = process.argv.indexOf("--tree"); const tree = path.resolve(process.argv[i + 1]);
const mode = process.env.FAKE_TI ?? "ok";
if (mode === "fail") process.exit(1);
const nm = path.join(tree, "node_modules");
if (mode === "junction") { const t = path.join(tree, "..", "elsewhere-nm"); fs.mkdirSync(t, { recursive: true }); fs.symlinkSync(t, nm, "junction"); }
else fs.mkdirSync(nm);
fs.writeFileSync(path.join(nm, "ran.txt"), ${JSON.stringify(stamp)});
`;

/** origin (bare) + a "home" clone whose origin/master is one commit behind the real origin tip. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "session-tree-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const home = path.join(root, "home");
  git(root, "init", "-q", "--bare", "-b", "master", origin);
  git(root, "init", "-q", "-b", "master", seed);
  git(seed, "config", "user.email", "t@example.test");
  git(seed, "config", "user.name", "t");
  fs.mkdirSync(path.join(seed, "scripts"));
  fs.writeFileSync(path.join(seed, "scripts", "tree-install.mjs"), FAKE_TREE_INSTALL("old"));
  fs.writeFileSync(path.join(seed, "package-lock.json"), "{}");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "one");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "master");
  git(root, "clone", "-q", origin, home);
  // origin moves on after the clone: the caller's origin/master is now stale
  fs.writeFileSync(path.join(seed, "scripts", "tree-install.mjs"), FAKE_TREE_INSTALL("new"));
  git(seed, "commit", "-q", "-am", "two");
  git(seed, "push", "-q", "origin", "master");
  const tip = git(seed, "rev-parse", "HEAD");
  return { root, origin, seed, home, tip, wt: path.join(root, "wt") };
}

const run = async (f, argv, over = {}) => {
  const logs = [];
  const deps = {
    cwd: f.home,
    env: { ...process.env, ...(over.env ?? {}) },
    freeGb: () => over.freeGb ?? 100,
    log: (m) => logs.push(String(m)),
    ensureHooks: (tree) => (logs.push(`hooks ${tree}`), "ensure-git-hooks: stub"),
    ...over.deps,
  };
  let code;
  try {
    code = await main(argv, deps);
  } catch (e) {
    code = e;
  }
  return { code, logs, out: logs.join("\n") };
};

test("a detached tree at the FETCHED origin/master tip, under <home>/../wt, installed by the new tree's own script", async () => {
  const f = fixture();
  const stale = git(f.home, "rev-parse", "origin/master");
  assert.notEqual(stale, f.tip, "fixture: the caller's origin/master is behind");
  const r = await run(f, ["rev-a"]);
  assert.equal(r.code, 0, r.out);
  const tree = path.join(f.wt, "rev-a");
  assert.equal(git(tree, "rev-parse", "HEAD"), f.tip);
  assert.equal(git(tree, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached");
  assert.equal(fs.readFileSync(path.join(tree, "node_modules", "ran.txt"), "utf8"), "new");
  assert.equal(
    git(tree, "status", "--porcelain", "--untracked-files=all", "--", ".", ":!node_modules"),
    "",
  );
});

test("--branch makes a new branch from the fetched tip; the marker sits in the tree's git dir, not the work tree", async () => {
  const f = fixture();
  const r = await run(f, ["build-x", "--branch", "fix/x", "--role", "builder"]);
  assert.equal(r.code, 0, r.out);
  const tree = path.join(f.wt, "build-x");
  assert.equal(git(tree, "rev-parse", "--abbrev-ref", "HEAD"), "fix/x");
  assert.equal(git(tree, "rev-parse", "HEAD"), f.tip);
  const gitDir = path.resolve(tree, git(tree, "rev-parse", "--git-dir"));
  const m = JSON.parse(fs.readFileSync(path.join(gitDir, MARKER), "utf8"));
  assert.equal(m.name, "build-x");
  assert.equal(m.role, "builder");
  assert.equal(m.branch, "fix/x");
  assert.equal(m.base, f.tip);
  assert.equal(m.machine, os.hostname());
  assert.equal(m.install, true);
  assert.ok(!Number.isNaN(Date.parse(m.createdAt)));
  assert.ok(!fs.existsSync(path.join(tree, MARKER)));
});

test("under 20 GB free an install is refused before anything is created: no folder, no branch", async () => {
  const f = fixture();
  const r = await run(f, ["low", "--branch", "fix/low"], { freeGb: 19.9 });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /19\.9 GB free.*20 GB/);
  assert.match(r.out, /--no-install/);
  assert.ok(!fs.existsSync(path.join(f.wt, "low")));
  assert.equal(git(f.home, "branch", "--list", "fix/low"), "");
});

test("--no-install under the floor: the tree is made, no node_modules, git hooks still ensured", async () => {
  const f = fixture();
  const r = await run(f, ["read-only", "--no-install"], { freeGb: 3 });
  assert.equal(r.code, 0, r.out);
  const tree = path.join(f.wt, "read-only");
  assert.equal(git(tree, "rev-parse", "HEAD"), f.tip);
  assert.ok(!fs.existsSync(path.join(tree, "node_modules")));
  assert.match(r.out, new RegExp(`hooks ${tree.replace(/\\/g, "\\\\")}`));
});

test("a node_modules that is a junction (never allowed) fails the start and says so", async () => {
  const f = fixture();
  const r = await run(f, ["jn"], { env: { FAKE_TI: "junction" } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /node_modules is a link/);
});

test("a failed install exits 1, keeps the tree and names the recovery", async () => {
  const f = fixture();
  const r = await run(f, ["bad-install"], { env: { FAKE_TI: "fail" } });
  assert.equal(r.code, 1, r.out);
  assert.ok(fs.existsSync(path.join(f.wt, "bad-install")));
  assert.match(r.out, /tree-install exited 1/);
  assert.match(r.out, /tree-install\.mjs --tree/);
});

test("nothing is overwritten: an existing folder, a local branch or an origin branch of that name is refused", async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.wt, "taken"), { recursive: true });
  const a = await run(f, ["taken"]);
  assert.equal(a.code, 2);
  assert.match(a.out, /already exists/);

  git(f.home, "branch", "fix/local");
  const b = await run(f, ["t2", "--branch", "fix/local"]);
  assert.equal(b.code, 2);
  assert.match(b.out, /branch fix\/local already exists/);
  assert.ok(!fs.existsSync(path.join(f.wt, "t2")));

  git(f.seed, "push", "-q", "origin", "master:refs/heads/fix/remote");
  const c = await run(f, ["t3", "--branch", "fix/remote"]);
  assert.equal(c.code, 2);
  assert.match(c.out, /fix\/remote already exists on origin/);
  assert.ok(!fs.existsSync(path.join(f.wt, "t3")));
});

test("bad arguments are refused: a name with a path in it, an unknown flag, no name", async () => {
  const f = fixture();
  for (const argv of [["../up"], ["a/b"], ["ok", "--bogus"], [], ["ok", "--role", "boss"]]) {
    const r = await run(f, argv);
    assert.equal(r.code, 2, `${JSON.stringify(argv)}: ${r.out}`);
  }
  assert.ok(!fs.existsSync(f.wt));
});

test("RF_WT_ROOT moves the parent folder", async () => {
  const f = fixture();
  const other = path.join(f.root, "elsewhere");
  const r = await run(f, ["moved", "--no-install"], { env: { RF_WT_ROOT: other } });
  assert.equal(r.code, 0, r.out);
  assert.equal(git(path.join(other, "moved"), "rev-parse", "HEAD"), f.tip);
});

// R-1341: a git hook exports GIT_DIR / GIT_WORK_TREE into every child. session-tree's own git calls must never follow
// them: under a pre-push hook in the real checkout they would add worktrees and branches to that repository.
test("a hook's GIT_DIR / GIT_WORK_TREE pointing at another repo: that repo gains no worktree and no branch", async () => {
  const f = fixture();
  const poison = path.join(f.root, "poison");
  git(f.root, "clone", "-q", f.origin, poison); // has an origin, so every git step would succeed there
  const before = git(poison, "worktree", "list", "--porcelain");
  // A hook sets these on the process itself, so they reach every child that inherits process.env.
  const hookEnv = { GIT_DIR: path.join(poison, ".git"), GIT_WORK_TREE: poison };
  const saved = Object.fromEntries(Object.keys(hookEnv).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hookEnv);
  let r;
  try {
    r = await run(f, ["safe", "--branch", "fix/x", "--no-install"]);
  } finally {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
  assert.equal(r.code, 0, r.out);
  assert.equal(
    git(poison, "worktree", "list", "--porcelain"),
    before,
    "no worktree added to the poison repo",
  );
  assert.equal(git(poison, "branch", "--list", "fix/x"), "", "no branch made in the poison repo");
  const tree = path.join(f.wt, "safe");
  assert.equal(git(tree, "rev-parse", "--abbrev-ref", "HEAD"), "fix/x");
  assert.notEqual(
    git(f.home, "branch", "--list", "fix/x"),
    "",
    "the branch is in the caller's repo",
  );
});

test("RF_WT_ROOT inside the repository (work tree or .git) is refused, and nothing is created", async () => {
  const f = fixture();
  for (const inside of [path.join(f.home, "wt"), path.join(f.home, ".git", "wt"), f.home]) {
    const r = await run(f, ["in-repo", "--no-install"], { env: { RF_WT_ROOT: inside } });
    assert.equal(r.code, 2, `${inside}: ${r.out}`);
    assert.match(r.out, /RF_WT_ROOT .* is inside the repository/);
    assert.ok(!fs.existsSync(path.join(inside, "in-repo")));
  }
  assert.equal(
    git(f.home, "worktree", "list", "--porcelain").split("\n\n").filter(Boolean).length,
    1,
  );
});

// --at <sha> (B1659/B1660 reads, 2026-12-04): a reader needs a read-only tree at a PR head. guard.mjs blocks
// `git checkout --detach <sha>` in a shared checkout, so the tree itself must start there.
/** A commit that exists on origin only (a PR head branch pushed after home cloned): home has never fetched it. */
function prHead(f) {
  git(f.seed, "checkout", "-q", "-b", "feat/pr");
  fs.writeFileSync(path.join(f.seed, "pr-only.txt"), "pr head");
  git(f.seed, "add", ".");
  git(f.seed, "commit", "-q", "-m", "pr head");
  const sha = git(f.seed, "rev-parse", "HEAD");
  git(f.seed, "push", "-q", "origin", "feat/pr");
  git(f.seed, "checkout", "-q", "master");
  return sha;
}

test("--at <sha>: a detached tree at that origin commit, no install by default, marker records the sha", async () => {
  const f = fixture();
  const sha = prHead(f);
  assert.throws(
    () => git(f.home, "cat-file", "-e", sha + "^{commit}"),
    "fixture: home has never fetched the PR head",
  );
  const r = await run(f, ["pr-read", "--at", sha, "--role", "reviewer"]);
  assert.equal(r.code, 0, r.out);
  const tree = path.join(f.wt, "pr-read");
  assert.equal(git(tree, "rev-parse", "HEAD"), sha);
  assert.equal(git(tree, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached");
  assert.equal(fs.readFileSync(path.join(tree, "pr-only.txt"), "utf8"), "pr head");
  assert.ok(!fs.existsSync(path.join(tree, "node_modules")), "--at implies --no-install");
  assert.match(r.out, /hooks /, "git hooks are still ensured");
  const gitDir = path.resolve(tree, git(tree, "rev-parse", "--git-dir"));
  const m = JSON.parse(fs.readFileSync(path.join(gitDir, MARKER), "utf8"));
  assert.equal(m.base, sha);
  assert.equal(m.branch, null);
  assert.equal(m.install, false);
  assert.equal(m.role, "reviewer");
});

test("--at <short sha> of a commit already here resolves to the full sha", async () => {
  const f = fixture();
  const sha = git(f.home, "rev-parse", "origin/master"); // on origin and local
  const r = await run(f, ["short-at", "--at", sha.slice(0, 9)]);
  assert.equal(r.code, 0, r.out);
  assert.equal(git(path.join(f.wt, "short-at"), "rev-parse", "HEAD"), sha);
});

test("--at with --install installs from the tree's own script; the 20 GB floor applies again", async () => {
  const f = fixture();
  const sha = prHead(f);
  const ok = await run(f, ["at-inst", "--at", sha, "--install"]);
  assert.equal(ok.code, 0, ok.out);
  const tree = path.join(f.wt, "at-inst");
  assert.equal(git(tree, "rev-parse", "HEAD"), sha);
  assert.ok(fs.existsSync(path.join(tree, "node_modules", "ran.txt")));
  const low = await run(f, ["at-low", "--at", sha, "--install"], { freeGb: 5 });
  assert.equal(low.code, 2, low.out);
  assert.match(low.out, /20 GB/);
  assert.ok(!fs.existsSync(path.join(f.wt, "at-low")));
});

test("--at an unknown sha is refused and nothing is created", async () => {
  const f = fixture();
  const r = await run(f, ["nope", "--at", "0".repeat(40)]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /not on origin/);
  assert.ok(!fs.existsSync(path.join(f.wt, "nope")));
  assert.equal(
    git(f.home, "worktree", "list", "--porcelain").split("\n\n").filter(Boolean).length,
    1,
  );
});

test("--at a commit that exists only in the caller's clone (never pushed) is refused: origin is the judge", async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, "local-only.txt"), "x");
  git(f.home, "add", ".");
  git(
    f.home,
    "-c",
    "user.email=t@example.test",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "local only",
  );
  const local = git(f.home, "rev-parse", "HEAD");
  const r = await run(f, ["local-only", "--at", local]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /not on origin/);
  assert.ok(!fs.existsSync(path.join(f.wt, "local-only")));
});

test("--at is refused together with --branch, with --no-install and --install together, and with a non-sha", async () => {
  const f = fixture();
  const sha = git(f.home, "rev-parse", "origin/master");
  for (const argv of [
    ["x1", "--at", sha, "--branch", "fix/x"],
    ["x2", "--at", sha, "--install", "--no-install"],
    ["x3", "--at", "feat/pr"],
    ["x4", "--at"],
    ["x5", "--at", "--no-install"],
  ]) {
    const r = await run(f, argv);
    assert.equal(r.code, 2, `${JSON.stringify(argv)}: ${r.out}`);
  }
  assert.ok(!fs.existsSync(f.wt));
  const both = await run(f, ["x1", "--at", sha, "--branch", "fix/x"]);
  assert.match(both.out, /--at.*--branch|--branch.*--at/);
});

test("without --at nothing changes: the default is still an install at the fetched tip", async () => {
  const f = fixture();
  const r = await run(f, ["plain", "--install"]);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(f.wt, "plain", "node_modules", "ran.txt")));
});

// I-249: hygiene, never destructive. Fixture repos only; the real repo's config is never touched.
const cfg = (cwd) => {
  try {
    return git(cwd, "config", "--get", "fetch.prune");
  } catch {
    return "";
  }
};

test("I-249: a new tree sets fetch.prune true once when it is unset, and says so", async () => {
  const f = fixture();
  assert.equal(cfg(f.home), "");
  const r = await run(f, ["p1", "--no-install"]);
  assert.equal(r.code, 0, r.out);
  assert.equal(cfg(f.home), "true");
  assert.match(r.out, /set fetch\.prune true/);
  const again = await run(f, ["p2", "--no-install"]);
  assert.doesNotMatch(again.out, /set fetch\.prune/);
});

test("I-249: an existing fetch.prune value, even false, is left alone", async () => {
  const f = fixture();
  git(f.home, "config", "fetch.prune", "false");
  const r = await run(f, ["p3", "--no-install"]);
  assert.equal(r.code, 0, r.out);
  assert.equal(cfg(f.home), "false");
  assert.doesNotMatch(r.out, /set fetch\.prune/);
});

test("I-249: --role builder prints one stale-branch line (merged, not checked out); it removes nothing", async () => {
  const f = fixture();
  git(f.home, "branch", "old/merged-a");
  git(f.home, "branch", "old/merged-b");
  const r = await run(f, ["b1", "--branch", "fix/b1", "--role", "builder", "--no-install"]);
  assert.equal(r.code, 0, r.out);
  const lines = r.logs.filter((l) => /local branches are already merged/.test(l));
  assert.equal(lines.length, 1, r.out);
  assert.match(lines[0], /session-tree: 2 local branches/);
  assert.match(lines[0], /janitor\.mjs --stale-branches --md/);
  assert.match(git(f.home, "branch", "--list", "old/*"), /merged-a[\s\S]*merged-b/);
});

test("I-249: other roles, and a builder with nothing stale, print no stale-branch line", async () => {
  const f = fixture();
  git(f.home, "branch", "old/merged-a");
  const other = await run(f, ["r1", "--role", "reviewer", "--no-install"]);
  assert.doesNotMatch(other.out, /local branches are already merged/);
  const g = fixture();
  const none = await run(g, ["b2", "--branch", "fix/b2", "--role", "builder", "--no-install"]);
  assert.doesNotMatch(none.out, /local branches are already merged/);
});

// W-1928: a builder starts a new branch at a PR head (a stacked change); everyone else keeps the refusal.
test("--at with --branch --role builder: a new branch at that commit, installed by default", async () => {
  const f = fixture();
  const sha = prHead(f);
  const r = await run(f, ["stack", "--at", sha, "--branch", "fix/stack", "--role", "builder"]);
  assert.equal(r.code, 0, r.out);
  const tree = path.join(f.wt, "stack");
  assert.equal(git(tree, "rev-parse", "--abbrev-ref", "HEAD"), "fix/stack");
  assert.equal(git(tree, "rev-parse", "HEAD"), sha);
  assert.ok(fs.existsSync(path.join(tree, "node_modules", "ran.txt")), "installed");
});

test("--at with --branch is still refused for every other role", async () => {
  const f = fixture();
  const sha = git(f.home, "rev-parse", "origin/master");
  const r = await run(f, ["x", "--at", sha, "--branch", "fix/x", "--role", "reviewer"]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /--role builder/);
  assert.ok(!fs.existsSync(f.wt));
});

// W-2276: a slow disk outruns the 120 s every other git call gets; killing `worktree add` leaves git's children writing.
test("`worktree add` gets 15 minutes, and running out says not to reuse the name", async () => {
  assert.equal(session.WORKTREE_ADD_TIMEOUT_MS, 15 * 60_000);
  const f = fixture();
  const r = await run(f, ["slow", "--no-install"], { deps: { addTimeoutMs: 1 } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /`git worktree add` did not finish/);
  assert.match(r.out, /may still be writing/);
  assert.match(r.out, /do not reuse the name "slow"/);
});
