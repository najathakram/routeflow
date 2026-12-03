import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// scripts/verify-mode-current.mjs: the pre-push hook's verify mode comes from the ALWAYS-CURRENT master
// copy (the ops tree, the #4725 pattern), never from the pushing tree's own commit.
//
// Why (owner 12-03 ~02:35Z, "Always, run only the required tests. Full tests can always run on GIT"):
// B1 (#4730) made the pre-push default `static` (types + lint, no Jest), but every tree runs its OWN
// committed hook and scripts, so a tree cut before B1 still ran the full suite, and a DETACHED tree (the
// fleet's `git worktree add --detach` rule) read as trunk and ran full too. On 12-03 that queued 28 pushes
// behind 6 verify seats at ~43 min each.
//
// Every case drives the REAL resolver in a throwaway "lane tree" whose own verify-mode.mjs predates B1,
// against a throwaway "ops tree" holding the current scripts.

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const HOOK = path.join(REPO_ROOT, ".husky/pre-push");

const { scrubbedGitEnv } = require("../../../../scripts/lib/scrubbed-git-env.cjs") as {
  scrubbedGitEnv: () => NodeJS.ProcessEnv;
};

const ZERO = "0".repeat(40);
// A verify-mode.mjs from before B1: it never answers `static`.
const PRE_B1_MODE = 'console.log("full");\n';
const OPS_FILES = [
  "scripts/verify-mode.mjs",
  "scripts/lib/verify-scope.mjs",
  "scripts/lib/check-git-hooks.mjs",
  "scripts/lib/scrubbed-git-env.cjs",
];
const LANE_FILES = ["scripts/verify-mode-current.mjs", ".claude/hooks/ops-run.mjs"];

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: scrubbedGitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function copyIn(root: string, rel: string) {
  const dest = path.join(root, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
}

function initRepo(dir: string) {
  git(dir, "init", "-q", "-b", "master");
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
}

function commitAll(dir: string, msg: string): string {
  git(dir, "add", "--", ".");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}

describe("verify-mode-current.mjs: the verify mode comes from the always-current copy", () => {
  let tmp: string;
  let lane: string;
  let ops: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vm-current-"));
    home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, ".routeflow", "fleet"), { recursive: true });

    // The ops tree: current scripts, clean, HEAD on origin/master.
    ops = path.join(tmp, "ops");
    fs.mkdirSync(ops);
    initRepo(ops);
    for (const f of OPS_FILES) copyIn(ops, f);
    const opsHead = commitAll(ops, "current master");
    git(ops, "update-ref", "refs/remotes/origin/master", opsHead);

    // The lane tree: its own verify-mode.mjs predates B1.
    lane = path.join(tmp, "lane");
    fs.mkdirSync(lane);
    initRepo(lane);
    for (const f of LANE_FILES) copyIn(lane, f);
    fs.writeFileSync(path.join(lane, "scripts/verify-mode.mjs"), PRE_B1_MODE);
    const base = commitAll(lane, "base");
    git(lane, "update-ref", "refs/remotes/origin/master", base);
    git(lane, "checkout", "-q", "-b", "feat/x");
    fs.writeFileSync(path.join(lane, "a.txt"), "a\n");
    commitAll(lane, "work");
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function resolveMode(opts: { env?: Record<string, string>; refs?: string; branch?: string }) {
    const branch = opts.branch ?? git(lane, "rev-parse", "--abbrev-ref", "HEAD");
    return spawnSync(
      process.execPath,
      [path.join(lane, "scripts/verify-mode-current.mjs"), "--branch", branch],
      {
        cwd: lane,
        encoding: "utf8",
        input: opts.refs ?? "",
        env: {
          ...scrubbedGitEnv(),
          HOME: home,
          USERPROFILE: home,
          CI: "",
          FULL_VERIFY: "",
          RF_VERIFY_JEST: "",
          RF_OPS_TREE: ops,
          ...opts.env,
        },
      },
    );
  }

  const pushLine = (ref: string) =>
    `refs/heads/${ref} ${git(lane, "rev-parse", "HEAD")} refs/heads/${ref} ${ZERO}\n`;

  it("a tree whose own verify-mode predates B1 still runs static: the ops tree's copy decides", () => {
    const r = resolveMode({ refs: pushLine("feat/x") });
    expect(r.stdout.trim()).toBe("static");
    expect(r.status).toBe(0);
  });

  it("a DETACHED tree pushing a feature ref runs static, not full", () => {
    git(lane, "checkout", "-q", "--detach");
    const r = resolveMode({ refs: pushLine("fix/y") });
    expect(r.stdout.trim()).toBe("static");
  });

  it("a detached tree whose pushed refs include master is judged as trunk (full)", () => {
    git(lane, "checkout", "-q", "--detach");
    const r = resolveMode({ refs: pushLine("master") });
    expect(r.stdout.trim()).toBe("full");
  });

  it("FULL_VERIFY=1 still runs everything", () => {
    const r = resolveMode({ refs: pushLine("feat/x"), env: { FULL_VERIFY: "1" } });
    expect(r.stdout.trim()).toBe("full");
  });

  it("an ops tree that fails its check (uncommitted changes) falls back to static, never full, and says why", () => {
    fs.writeFileSync(path.join(ops, "dirty.txt"), "x\n");
    const r = resolveMode({ refs: pushLine("feat/x") });
    expect(r.stdout.trim()).toBe("static");
    expect(r.stderr).toMatch(/uncommitted/);
  });

  it("no ops tree known at all (no heartbeat) falls back to static", () => {
    const r = resolveMode({ refs: pushLine("feat/x"), env: { RF_OPS_TREE: "" } });
    expect(r.stdout.trim()).toBe("static");
  });

  it("an ops tree whose verify-mode gives no answer falls back to static", () => {
    fs.writeFileSync(path.join(ops, "scripts/verify-mode.mjs"), "process.exit(3);\n");
    commitAll(ops, "broken");
    git(ops, "update-ref", "refs/remotes/origin/master", git(ops, "rev-parse", "HEAD"));
    const r = resolveMode({ refs: pushLine("feat/x") });
    expect(r.stdout.trim()).toBe("static");
  });

  it("the fallback still honours FULL_VERIFY=1", () => {
    const r = resolveMode({ refs: pushLine("feat/x"), env: { RF_OPS_TREE: "", FULL_VERIFY: "1" } });
    expect(r.stdout.trim()).toBe("full");
  });

  it(".husky/pre-push asks the current copy with the pushed refs, and an unknown answer is static", () => {
    const hook = fs.readFileSync(HOOK, "utf8");
    expect(hook).toContain(
      'verify_mode="$(printf \'%s\\n\' "$refs" | node scripts/verify-mode-current.mjs --branch "$branch")" || verify_mode=static',
    );
    expect(hook).toMatch(/full\) unset RF_VERIFY_MODE ;;/);
    expect(hook).toMatch(/\*\) verify_mode=static; export RF_VERIFY_MODE=static ;;/);
    expect(hook).not.toContain("node scripts/verify-mode.mjs --branch");
  });
});
