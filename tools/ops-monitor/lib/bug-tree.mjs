// Where `rf bug file` and `rf triage promote` run scripts/campaign/bugs.mjs. bugs.mjs writes the
// register into its own checkout, and rf used to run it in rf's own checkout: the ops tree the
// scheduler publishes. That tree must stay clean on origin/master (R-708), and a filing left there
// (B1532-B1535, 12-01) blocked every ops hook until it was copied out by hand. So a filing goes to
// its own scratch worktree, and rf refuses to file while the ops tree is dirty.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";

export const SCRATCH_NAME = "rf-bug-filing";
const GIT_TIMEOUT_MS = 60_000;

/** The same folder, whatever the slash style or (on Windows and macOS) the letter case. */
export function sameTree(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const key = (p) => {
    const abs = (platform === "win32" ? win32 : posix).resolve(p).replace(/\\/g, "/");
    const trimmed = abs.replace(/\/+$/, "");
    return platform === "win32" || platform === "darwin" ? trimmed.toLowerCase() : trimmed;
  };
  return key(a) === key(b);
}

const runGit = (args) =>
  spawnSync("git", args, { encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true });

/** The checkout the scheduler heartbeat publishes as the ops tree, or null when unknown. */
function opsTreeOf(fleetDir) {
  try {
    const hb = JSON.parse(readFileSync(join(fleetDir, "scheduler-heartbeat.json"), "utf8"));
    return typeof hb?.checkout === "string" && hb.checkout.trim() ? hb.checkout.trim() : null;
  } catch {
    return null;
  }
}

/** <main checkout>/../wt: the house worktree folder, from the repo's shared .git. */
function wtRootOf(repoRoot, git) {
  const r = git(["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (r.error || r.status !== 0 || !r.stdout?.trim()) return null;
  return join(dirname(dirname(resolve(r.stdout.trim()))), "wt");
}

/**
 * { tree, created } to file in, or { refused } with the words to print. RF_BUG_TREE names the tree
 * outright (used as is); otherwise <RF_WT_ROOT or main/../wt>/rf-bug-filing, added detached off
 * origin/master when missing and fast-forwarded when present (a failed fast-forward still files:
 * bugs.mjs refuses a stale register in its own words).
 */
export function bugFilingTree({
  env = process.env,
  repoRoot,
  fleetDir = env.RF_FLEET_DIR || join(homedir(), ".routeflow", "fleet"),
  git = runGit,
  exists = existsSync,
} = {}) {
  const ops = opsTreeOf(fleetDir);
  if (ops) {
    const st = git(["-C", ops, "status", "--porcelain"]);
    // git not answering says nothing about the tree, and the filing does not use it: go on.
    const dirty = !st.error && st.status === 0 ? String(st.stdout ?? "").trimEnd() : "";
    if (dirty) {
      const paths = dirty.split("\n").map((l) => l.slice(3));
      const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ", ..." : "");
      return {
        refused:
          `refused: the ops tree ${ops} has uncommitted changes (${shown}). ` +
          "Copy them to local-assets, have them landed as a PR, and restore that tree first " +
          "(ask the lead); rf never files into the ops tree.\n",
      };
    }
  }
  if (env.RF_BUG_TREE?.trim()) {
    const tree = resolve(env.RF_BUG_TREE.trim());
    if (sameTree(tree, ops))
      return {
        refused: `refused: RF_BUG_TREE ${tree} is the ops tree; file from a scratch tree.\n`,
      };
    return { tree, created: false };
  }
  const root = env.RF_WT_ROOT?.trim() ? resolve(env.RF_WT_ROOT.trim()) : wtRootOf(repoRoot, git);
  if (!root)
    return {
      refused: `refused: cannot find the worktree folder from ${repoRoot}; set RF_BUG_TREE.\n`,
    };
  const tree = join(root, SCRATCH_NAME);
  if (sameTree(tree, ops))
    return { refused: `refused: the scratch tree ${tree} is the ops tree; set RF_BUG_TREE.\n` };
  git(["-C", repoRoot, "fetch", "--quiet", "origin", "master"]);
  if (exists(tree)) {
    git(["-C", tree, "merge", "--ff-only", "--quiet", "origin/master"]);
    return { tree, created: false };
  }
  const add = git(["-C", repoRoot, "worktree", "add", "--detach", tree, "origin/master"]);
  if (add.error || add.status !== 0)
    return {
      refused: `refused: could not add the scratch tree ${tree}: ${String(add.stderr || add.error?.message || "").trim()}\n`,
    };
  return { tree, created: true };
}
