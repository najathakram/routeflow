#!/usr/bin/env node
// Hygiene step 7, A2 (architect panel 2026-12-02, hygiene program): one command starts a session in a fresh tree.
//
//   node scripts/fleet/session-tree.mjs <name> [--branch <new branch>] [--role builder|reviewer|sa|lead|infra]
//                                       [--no-install]
//
// 1. Fetches origin master, so the tree starts at the real tip, never at the caller's stale origin/master.
// 2. Makes <wt root>/<name> with `git worktree add`: on a NEW branch from that tip (--branch), else detached (reads).
//    The wt root is RF_WT_ROOT, else the folder `wt` beside the main checkout (C:/ClaudeCode/wt on the PC).
// 3. Installs with the NEW tree's own scripts/tree-install.mjs (the shared hardlink store, A1; plain npm ci only via
//    its kill switch). node_modules must come out a real directory: a junction or symlink fails the start.
//    --no-install skips it (a read-only review tree); git hooks are still ensured so no push skips the gate.
// 4. Records the session in <the tree's git dir>/session-tree.json (name, role, branch, base, machine, time), for the
//    prune job's box 4; it is outside the work tree, so the tree stays clean.
//
// Refuses (exit 2, nothing created): a bad name or flag; an existing folder; a branch that exists here or on origin;
// an install with under 20 GB free (MIN_FREE_GB, the house floor). Exit 1: the tree was made but its install failed
// or left a linked node_modules; the message names the recovery.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import { MIN_FREE_GB } from "../lib/install-floor.mjs";

export const MARKER = "session-tree.json";
export const ROLES = ["builder", "reviewer", "sa", "lead", "infra"];
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const SELF = fileURLToPath(import.meta.url);

class Refusal extends Error {}

// Every git call runs with the environment scrubbed of GIT_* (R-1341): a git hook exports GIT_DIR / GIT_WORK_TREE into
// every child, and inherited they would point git at the hook's repository, so the worktree and branch would land there.
const gitIn =
  (cwd, env = process.env) =>
  (args, opts = {}) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeout ?? 120_000,
      env: scrubbedGitEnv(env),
    }).trim();

/** Whether `p` is `dir` itself or inside it. */
const within = (p, dir) => {
  const r = path.relative(dir, p);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

const nearestExisting = (p) => (fs.existsSync(p) ? p : nearestExisting(path.dirname(p)));
const freeGbOf = (dir) => {
  const s = fs.statfsSync(nearestExisting(dir));
  return (s.bavail * s.bsize) / 1e9;
};

async function defaultEnsureHooks(tree) {
  const { ensureGitHooks } = await import("../lib/check-git-hooks.mjs");
  return ensureGitHooks({ cwd: tree }).message;
}

export function parseArgs(argv) {
  const o = { install: true, branch: null, role: null, name: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-install") o.install = false;
    else if (a === "--branch" && argv[i + 1]) o.branch = argv[++i];
    else if (a === "--role" && argv[i + 1]) o.role = argv[++i];
    else if (!a.startsWith("-") && o.name === null) o.name = a;
    else throw new Refusal(`unknown argument ${JSON.stringify(a)}`);
  }
  if (!o.name)
    throw new Refusal("usage: session-tree.mjs <name> [--branch <b>] [--role <r>] [--no-install]");
  if (!NAME_RE.test(o.name))
    throw new Refusal(`name ${JSON.stringify(o.name)}: letters, digits, . _ - only`);
  if (o.role && !ROLES.includes(o.role))
    throw new Refusal(`role must be one of ${ROLES.join(", ")}`);
  return o;
}

/** The folder new trees go in: RF_WT_ROOT, else `wt` beside the main checkout (whichever tree this runs from).
 *  RF_WT_ROOT must resolve outside the repository: not in the main checkout, this tree, or the git dir. */
export function wtRootFor(cwd, env, git = gitIn(cwd, env)) {
  const common = path.resolve(cwd, git(["rev-parse", "--git-common-dir"]));
  const fallback = path.join(path.dirname(path.dirname(common)), "wt");
  if (!env.RF_WT_ROOT) return fallback;
  const want = path.resolve(env.RF_WT_ROOT);
  const top = path.resolve(cwd, git(["rev-parse", "--show-toplevel"]));
  for (const dir of [path.dirname(common), top, common])
    if (within(want, dir))
      throw new Refusal(
        `RF_WT_ROOT ${want} is inside the repository (${dir}); trees go outside it, e.g. ${fallback}`,
      );
  return want;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const { cwd = process.cwd(), env = process.env, log = console.log } = deps;
  const freeGb = deps.freeGb ?? freeGbOf;
  const ensureHooks = deps.ensureHooks ?? defaultEnsureHooks;
  let o;
  try {
    o = parseArgs(argv);
    const gitEnv = scrubbedGitEnv(env);
    const git = gitIn(cwd, env);
    const root = wtRootFor(cwd, env, git);
    const tree = path.join(root, o.name);
    if (fs.existsSync(tree)) throw new Refusal(`${tree} already exists; pick another name`);
    if (o.install) {
      const free = freeGb(root);
      if (!(free >= MIN_FREE_GB))
        throw new Refusal(
          `${free.toFixed(1)} GB free; a session tree with an install needs ${MIN_FREE_GB} GB. ` +
            `Free disk first, or use --no-install for a read-only tree (git show / git diff only).`,
        );
    }
    if (o.branch) {
      if (
        spawnSync("git", ["check-ref-format", "--branch", o.branch], { cwd, env: gitEnv })
          .status !== 0
      )
        throw new Refusal(`${JSON.stringify(o.branch)} is not a valid branch name`);
      const local = spawnSync(
        "git",
        ["show-ref", "--verify", "--quiet", `refs/heads/${o.branch}`],
        { cwd, env: gitEnv },
      );
      if (local.status === 0)
        throw new Refusal(`branch ${o.branch} already exists here; pick a new name`);
      const remote = spawnSync("git", ["ls-remote", "--exit-code", "--heads", "origin", o.branch], {
        cwd,
        env: gitEnv,
        timeout: 60_000,
      });
      if (remote.status === 0)
        throw new Refusal(`branch ${o.branch} already exists on origin; pick a new name`);
      if (remote.status !== 2)
        throw new Refusal(
          `could not ask origin whether ${o.branch} exists (exit ${remote.status})`,
        );
    }
    git(["fetch", "--quiet", "origin", "master"]);
    const base = git(["rev-parse", "origin/master"]);
    fs.mkdirSync(root, { recursive: true });
    const add = o.branch
      ? ["worktree", "add", "-b", o.branch, tree, base]
      : ["worktree", "add", "--detach", tree, base];
    git(add);
    const gitDir = path.resolve(tree, gitIn(tree, env)(["rev-parse", "--git-dir"]));
    const marker = {
      name: o.name,
      role: o.role,
      branch: o.branch,
      base,
      machine: os.hostname(),
      install: o.install,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(gitDir, MARKER), JSON.stringify(marker, null, 2) + "\n");
    log(
      `session-tree: ${tree} at ${base.slice(0, 10)} (${o.branch ? `new branch ${o.branch}` : "detached"})`,
    );

    if (!o.install) {
      log(await ensureHooks(tree));
      log(`session-tree: no install (--no-install); read-only use. cd ${tree}`);
      return 0;
    }
    const script = path.join(tree, "scripts", "tree-install.mjs");
    const r = spawnSync(process.execPath, [script, "--tree", tree], {
      cwd: tree,
      env: gitEnv, // tree-install's postinstall and hook steps run git too
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (r.status !== 0) {
      log(
        `session-tree: tree-install exited ${r.status}; the tree is kept without a usable install. ` +
          `Recover: remove ${path.join(tree, "node_modules")} if present, then node ${script} --tree ${tree}`,
      );
      return 1;
    }
    const nm = fs.lstatSync(path.join(tree, "node_modules"), { throwIfNoEntry: false });
    if (!nm || nm.isSymbolicLink() || !nm.isDirectory()) {
      log(
        `session-tree: ${tree}${path.sep}node_modules is a link or missing, not a real directory; ` +
          `junctioned or borrowed node_modules are never allowed. Remove the link (rmdir, never a recursive delete) ` +
          `and re-run node ${script} --tree ${tree}`,
      );
      return 1;
    }
    log(`session-tree: ready. cd ${tree}`);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      log(`session-tree: refused: ${e.message}`);
      return 2;
    }
    const why = e?.stderr ? String(e.stderr).trim() : e instanceof Error ? e.message : String(e);
    log(`session-tree: failed: ${why}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) process.exit(await main());
