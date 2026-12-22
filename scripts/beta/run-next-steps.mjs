// The tick's small pure helpers, split from run-next.mjs so their test reads only node built-ins and session-tree.mjs (W-1728).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { wtRootFor } from "../fleet/session-tree.mjs";

export const must = (r, what) => {
  if (r.status !== 0) throw new Error(`${what}: ${r.stderr || r.stdout || r.error?.code}`);
  return r.stdout;
};
/** runner.mjs exits 0 (ok) or 4 (a row failed); anything else died in setup: keep its output, throw its first stderr line. */
export const runnerResult = (r, outDir) => {
  writeFileSync(path.join(outDir, "runner.err"), `${r.stdout ?? ""}${r.stderr ?? ""}`);
  if (r.status === 0 || r.status === 4) return { failed: r.status === 4 ? 1 : 0 };
  const line = String(r.stderr ?? "")
    .split("\n")
    .find(Boolean);
  throw new Error(`runner setup: ${line || r.error?.code || `exit ${r.status}`}`);
};
/** Plain `git worktree remove` (never --force): a dirty tree is kept and named, the tick goes on. */
export const removeTree = (git, tree, log = console.error) => {
  const r = git(["worktree", "remove", tree]);
  if (r.status === 0) return true;
  log(`beta: kept tree ${tree}: ${String(r.stderr || r.error?.code || `exit ${r.status}`).trim()}`);
  return false;
};
/** Where session-tree.mjs puts a tree: wtRootFor, not a path guessed from ROOT (a linked worktree differs). */
export const treePathFor = (root, treeName, env = process.env) =>
  path.join(wtRootFor(root, env), treeName);
/** `docker builder prune` args for the opt-in BETA_PRUNE_RESERVED cap (e.g. "4gb"), or null (unset, empty or invalid: no prune). `help` is `docker builder prune --help`. */
export const pruneArgs = (value, help) => {
  const v = String(value ?? "").trim();
  if (!v || !/^\d+(b|kb|mb|gb)?$/i.test(v)) return null;
  const flag = String(help).includes("--reserved-space") ? "--reserved-space" : "--keep-storage";
  return ["builder", "prune", "-f", flag, v];
};
/** Opt-in (BETA_SERIAL_BUILD=1): one `[cmd, args]` per image service, built one at a time with the same env local:up uses (`--build-sha`, profile app). [] when unset; any other value is refused and logged. */
export const serialBuildCommands = (value, log = console.error) => {
  const v = String(value ?? "").trim();
  if (!v) return [];
  if (v !== "1") {
    log(`beta: BETA_SERIAL_BUILD="${v}" is not 1: no serial build`);
    return [];
  }
  return ["api", "migrate", "web"].map((svc) => [
    "node",
    ["scripts/local-env.mjs", "--build-sha", "--", `docker compose --profile app build ${svc}`],
  ]);
};

/** W-2570: after e2e-seed, a platformAdmin row also needs the local-only super-admin (scripts/local-super-admin.mjs). */
export const platformAdminSeed = (rows) =>
  rows.some((r) => r.login === "platformAdmin") ? [["npm", ["run", "local:sa"]]] : [];

// The judge is `claude`, which is the npm shim claude.cmd on Windows; Node refuses a .cmd without a shell.
// Fixed tokens only (the prompt goes on stdin), so the shell cannot mangle them. gh and git never use this.
export const judgeCommand = (platform, model) => ({
  cmd: "claude",
  args: ["-p", "--model", model, "--allowedTools", "Read"],
  shell: platform === "win32",
});
