#!/usr/bin/env node
/**
 * Trampoline for every Ops hook: `node .claude/hooks/ops-run.mjs .claude/hooks/ops-<name>.mjs`.
 *
 * Hooks fire from whatever tree a session runs in, and a long-lived tree can be hundreds of commits
 * behind, so the board would be fed by old code. This runs the named hook from the ops tree instead:
 * the scheduler checkout recorded in ~/.routeflow/fleet/scheduler-heartbeat.json (`checkout`), which
 * the fleet's runner-refresh job fast-forwards to origin/master (--ff-only) every 5 minutes.
 *
 * In-process, no extra spawn: process.argv[1] is pointed at the target and the module is imported,
 * so the hook's own main guard runs it with this process's stdin, stdout, stderr and exit code.
 *
 *   RF_OPS_TREE=local   always run this tree's copy (a builder testing a hook change live)
 *   RF_OPS_TREE=<path>  use that tree as the ops tree (it still has to pass the check below)
 *
 * REFUSED, LOUDLY (runs this tree's copy, one stderr line, and ~/.routeflow/fleet/ops-run-alert.txt,
 * which ops-health turns RED on; the next good run removes it):
 *   - the heartbeat is older than HEARTBEAT_MAX_MS (a dead scheduler leaves a tree nobody refreshes);
 *   - the ops tree fails treeProblem(): uncommitted or untracked files, or a HEAD that is not on
 *     origin/master (R-708). The result is cached for CHECK_TTL_MS so a hook does not spawn git on every tool call.
 *
 * FAIL OPEN: a path that is not .claude/hooks/ops-*.mjs runs nothing (exit 0); an ops-tree copy that
 * cannot be imported falls back to this tree's copy; if that fails too, exit 0.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const OWN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HOOK_RE = /^\.claude\/hooks\/ops-(?!run\.mjs$)[a-z][a-z-]*\.mjs$/;
export const HEARTBEAT_MAX_MS = 30 * 60_000;
const CHECK_TTL_MS = 60_000;
/**
 * Each git call in a hook gets GIT_TIMEOUT_MS; both fit inside the 5 s ops hook timeout in
 * settings.json with room for node itself. The scheduler has no such budget and waits longer.
 */
export const GIT_TIMEOUT_MS = 1_500;
export const SCHEDULER_GIT_TIMEOUT_MS = 15_000;
/** treeProblem's answer when git did not finish in time: not a verdict on the tree. */
export const UNKNOWN = "git did not answer in time";

/** Absolute, forward slashes, no trailing slash, lower-cased on case-insensitive platforms. */
function sameTreeKey(p, platform) {
  const flavour = platform === "win32" ? win32 : posix;
  let s = flavour.resolve(String(p)).replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return platform === "win32" || platform === "darwin" ? s.toLowerCase() : s;
}

/**
 * Why `tree` may not serve hooks (null when it may): it must be a clean checkout (no uncommitted
 * or untracked files) whose HEAD is a commit on origin/master. The scheduler's heartbeat writer runs
 * the same check before it publishes a tree.
 */
export function treeProblem(tree, { timeoutMs = GIT_TIMEOUT_MS, run } = {}) {
  const git =
    run ??
    ((args) =>
      spawnSync("git", ["-C", tree, ...args], {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
      }));
  const st = git(["status", "--porcelain"]);
  if (st.error || st.status === null) return UNKNOWN;
  if (st.status !== 0) return "not a git checkout";
  if (st.stdout.trim()) return "has uncommitted changes";
  const on = git(["merge-base", "--is-ancestor", "HEAD", "origin/master"]);
  if (on.error || on.status === null) return UNKNOWN;
  if (on.status === 1) return "HEAD is not on origin/master";
  if (on.status !== 0) return "cannot tell whether HEAD is on origin/master";
  return null;
}

/** treeProblem, remembered per tree for CHECK_TTL_MS in <fleet>/ops-tree-check.json. */
function cachedCheck(fleet, now) {
  const file = join(fleet, "ops-tree-check.json");
  return (tree) => {
    try {
      const c = JSON.parse(readFileSync(file, "utf8"));
      if (c.tree === tree && now() - c.at < CHECK_TTL_MS) return c.problem ?? null;
    } catch {
      // no cache yet
    }
    const problem = treeProblem(tree);
    if (problem === UNKNOWN) return problem; // not cached: the next hook asks git again
    try {
      writeFileSync(file, JSON.stringify({ tree, at: now(), problem }));
    } catch {
      // the cache is an optimisation
    }
    return problem;
  };
}

/**
 * The ops tree and, when one was named but refused, why: { tree, problem }.
 * RF_OPS_TREE (a path), else the scheduler heartbeat's checkout; RF_OPS_TREE=local or no heartbeat
 * at all is a quiet { tree: null, problem: null }.
 */
export function chooseTree({
  env = process.env,
  home = homedir(),
  read = (f) => readFileSync(f, "utf8"),
  now = Date.now,
  check,
} = {}) {
  const forced = env.RF_OPS_TREE?.trim();
  if (forced === "local") return { tree: null, problem: null };
  const test = check ?? cachedCheck(join(home, ".routeflow", "fleet"), now);
  const vet = (tree) => {
    const why = test(tree);
    // a slow git (load) says nothing about the tree: this tree's copy, no alert either way
    if (why === UNKNOWN) return { tree: null, problem: null, unknown: true };
    return why ? { tree: null, problem: `ops tree ${tree}: ${why}` } : { tree, problem: null };
  };
  if (forced) return vet(resolve(forced));
  let hb;
  try {
    hb = JSON.parse(read(join(home, ".routeflow", "fleet", "scheduler-heartbeat.json")));
  } catch {
    return { tree: null, problem: null };
  }
  if (typeof hb?.checkout !== "string" || !hb.checkout) {
    return hb?.checkoutRefused
      ? { tree: null, problem: `the scheduler refused the ops tree ${hb.checkoutRefused}` }
      : { tree: null, problem: null };
  }
  const at = Date.parse(hb.at ?? "");
  if (!Number.isFinite(at)) return { tree: null, problem: "scheduler heartbeat has no time" };
  if (now() - at > HEARTBEAT_MAX_MS)
    return {
      tree: null,
      problem: `scheduler heartbeat ${Math.round((now() - at) / 60_000)} min old`,
    };
  return vet(resolve(hb.checkout));
}

/**
 * Which copy of `rel` to run. Pure apart from `exists`.
 * Returns { target, fallback, from: "ops-tree" | "own" }, or null when `rel` is not an ops hook path.
 */
export function resolveHook(
  rel,
  { env = process.env, ownRoot = OWN_ROOT, tree, exists = existsSync, platform = process.platform },
) {
  if (typeof rel !== "string" || !HOOK_RE.test(rel)) return null;
  const own = join(ownRoot, rel);
  const useTree =
    env.RF_OPS_TREE?.trim() !== "local" &&
    tree &&
    sameTreeKey(tree, platform) !== sameTreeKey(ownRoot, platform) &&
    exists(join(tree, rel));
  return useTree
    ? { target: join(tree, rel), fallback: own, from: "ops-tree" }
    : { target: own, fallback: null, from: "own" };
}

/** A refusal is said once per run on stderr and kept in the alert file; a good run clears it. */
function report(problem, rel) {
  const alert = join(homedir(), ".routeflow", "fleet", "ops-run-alert.txt");
  try {
    if (!problem) {
      if (existsSync(alert)) rmSync(alert, { force: true });
      return;
    }
    process.stderr.write(`ops-run: ${problem}; ran this tree's ${basename(rel)}\n`);
    mkdirSync(dirname(alert), { recursive: true });
    writeFileSync(alert, `${new Date().toISOString()} ops-run: ${problem}\n`);
  } catch {
    // fail open
  }
}

async function runModule(file) {
  process.argv[1] = file; // the hook's main guard compares its own URL with argv[1]
  await import(pathToFileURL(file).href);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const rel = process.argv[2];
  let chosen = { tree: null, problem: null };
  try {
    if (typeof rel === "string" && HOOK_RE.test(rel)) chosen = chooseTree();
  } catch {
    // fail open: this tree's copy
  }
  const plan = resolveHook(rel, { tree: chosen.tree });
  if (plan) {
    if (process.env.RF_OPS_TREE?.trim() !== "local" && !chosen.unknown) report(chosen.problem, rel);
    try {
      await runModule(plan.target);
    } catch {
      if (plan.fallback) {
        try {
          await runModule(plan.fallback);
        } catch {
          // fail open
        }
      }
    }
  }
}
