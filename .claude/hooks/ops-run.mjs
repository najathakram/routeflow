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
 *   RF_OPS_TREE=<path>  use that tree as the ops tree
 *
 * FAIL OPEN: a path that is not .claude/hooks/ops-*.mjs runs nothing (exit 0); an ops-tree copy that
 * cannot be imported falls back to this tree's copy; if that fails too, exit 0.
 */
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const OWN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HOOK_RE = /^\.claude\/hooks\/ops-(?!run\.mjs$)[a-z][a-z-]*\.mjs$/;

/** Absolute, forward slashes, no trailing slash, lower-cased on case-insensitive platforms. */
function sameTreeKey(p, platform) {
  const flavour = platform === "win32" ? win32 : posix;
  let s = flavour.resolve(String(p)).replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return platform === "win32" || platform === "darwin" ? s.toLowerCase() : s;
}

/** The ops tree: RF_OPS_TREE (a path), else the scheduler heartbeat's checkout, else null. */
export function opsTree({
  env = process.env,
  home = homedir(),
  read = (f) => readFileSync(f, "utf8"),
} = {}) {
  const forced = env.RF_OPS_TREE?.trim();
  if (forced && forced !== "local") return resolve(forced);
  try {
    const hb = JSON.parse(read(join(home, ".routeflow", "fleet", "scheduler-heartbeat.json")));
    return typeof hb?.checkout === "string" && hb.checkout ? resolve(hb.checkout) : null;
  } catch {
    return null;
  }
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

async function runModule(file) {
  process.argv[1] = file; // the hook's main guard compares its own URL with argv[1]
  await import(pathToFileURL(file).href);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const plan = resolveHook(process.argv[2], { tree: opsTree() });
  if (plan) {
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
