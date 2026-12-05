#!/usr/bin/env node
// `npm run verify` runs this between its fixed bookends (package.json): the steps live in scripts/verify-chain.txt,
// one per line; this runs them in order and prints a per-step timing table. A local run stops at the first failure
// with that step's exit code; under CI every step runs and the last line lists ALL failed steps (exit = the first's).
//
//   node scripts/verify-chain.mjs              run the chain
//   node scripts/verify-chain.mjs --list       print what WOULD run and why, run nothing
//   node scripts/verify-chain.mjs --list --files a,b   pretend the diff is these files (only with --list)
//   --chain <file>                              read another chain file (test seam)
//
// CI / FULL_VERIFY=1 / RF_VERIFY_ALL=1, master and an uncomputable diff run every step. See the chain file header.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { changedFilesSince, currentBranch, resolveVerifyBranch } from "./lib/verify-scope.mjs";
import { SEAT_HELD_ENV, enterVerifySeat } from "./lib/verify-seats.mjs";
import {
  classifyChange,
  keepGoingFor,
  parseChain,
  runChain,
  runsAll,
  selectSteps,
  widenPaths,
} from "./lib/verify-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CHAIN_FILE = join(ROOT, "scripts", "verify-chain.txt");

export const readChain = (file = CHAIN_FILE) => parseChain(readFileSync(file, "utf8"));

/** node_modules folders (root, apps/*, packages/*) that are a link (junction or symlink) to another folder. */
export function linkedNodeModules(
  root,
  fs = { lstat: lstatSync, list: readdirSync, exists: existsSync },
) {
  const dirs = [root];
  for (const g of ["apps", "packages"]) {
    try {
      for (const d of fs.list(join(root, g))) dirs.push(join(root, g, d));
    } catch {
      /* no such group */
    }
  }
  return dirs
    .map((d) => join(d, "node_modules"))
    .filter((p) => fs.exists(p) && fs.lstat(p).isSymbolicLink());
}

export function linkRefusal(links) {
  return links.length === 0
    ? null
    : `verify: refused. node_modules is a link to another folder here (${links.join(", ")}). ` +
        "A linked node_modules runs this tree's tests against another tree's packages. " +
        "Remove the link, run `npm ci` in this folder, then retry.";
}

/**
 * Changed files for the selection; null (= run everything) on master/main/detached or an uncomputable diff. A detached
 * tree is judged by the branch the hook says it pushes (`resolveVerifyBranch`, R-1410).
 */
export function diffFiles(root, { branch = currentBranch(root), files, env = process.env } = {}) {
  branch = resolveVerifyBranch(branch, env);
  if (!branch || branch === "master" || branch === "main" || branch === "HEAD") return null;
  return files === undefined ? changedFilesSince(root) : files;
}

/**
 * Every step id that came from the old 65-step package.json line (the four bookends excepted). The chain file may
 * add steps; it may never lose one of these, and an empty or cut-short file must fail, not pass.
 */
export const REQUIRED_IDS = Object.freeze([
  "check-git-hooks",
  "validate-lock-edges",
  "validate-lessons",
  "validate-code-map",
  "scan-signatures-self-test",
  "scan-signatures",
  "plan-check-all",
  "verify-turbo-self-test",
  "ci-lanes-self-test",
  "ci-budget-self-test",
  "bugs-self-test",
  "registry-root-self-test",
  "registry-clone-self-test",
  "registry-land-self-test",
  "registry-write-self-test",
  "google-signin-check-self-test",
  "plane-sync-self-test",
  "plane-intake-self-test",
  "plane-triage-self-test",
  "plane-apply-self-test",
  "plane-docs-self-test",
  "plane-learning-self-test",
  "plane-doctor-self-test",
  "plane-bridge-self-test",
  "plane-golden-self-test",
  "validate-lessons-digest-self-test",
  "validate-code-map-stamp-self-test",
  "render-self-test",
  "from-git-self-test",
  "plane-release-sync-self-test",
  "lead-status-self-test",
  "fix-revert-probe-self-test",
  "skills-drift-self-test",
  "test-tamper-check-self-test",
  "factory-eval-self-test",
  "pr-size-self-test",
  "site-speed-run-self-test",
  "review-tier-self-test",
  "review-delta-self-test",
  "review-test-edits-test",
  "plan-self-test",
  "plane-doctor-offline",
  "stop-gate5-spec",
  "stop-gate4-spec",
  "stop-gate6-spec",
  "check-git-hooks-self-test",
  "size-ratchet-gate-self-test",
  "no-fable-routing-self-test",
  "fact-check-self-test",
  "entitlement-sweep-self-test",
  "fact-check-spec",
  "agent-log-spec",
  "landing-telemetry-self-test",
  "factory-scoreboard-self-test",
  "train-facts-self-test",
  "lead-relay-self-test",
  "merged-prs-self-test",
  "lane-idle-self-test",
  "link-node-modules-self-test",
  "verify-gate-self-test",
  "launch-once-self-test",
]);

/** Pure. null when the chain is whole; otherwise the refusal message. */
export function chainProblem(steps, required = REQUIRED_IDS) {
  if (steps.length === 0) return "verify-chain: refused. The chain file has no steps.";
  const have = new Set(steps.map((s) => s.id));
  const missing = required.filter((id) => !have.has(id));
  return missing.length
    ? `verify-chain: refused. Required step(s) missing from the chain file: ${missing.join(", ")}`
    : null;
}

const fsForImports = {
  read: (rel) => readFileSync(join(ROOT, rel), "utf8"),
  exists: (rel) => existsSync(join(ROOT, rel)),
  isFile: (rel) => {
    try {
      return lstatSync(join(ROOT, rel)).isFile();
    } catch {
      return false;
    }
  },
  isDir: (rel) => {
    try {
      return lstatSync(join(ROOT, rel)).isDirectory();
    } catch {
      return false;
    }
  },
};

function main() {
  const args = process.argv.slice(2);
  const list = args.includes("--list");
  const fi = args.indexOf("--files");
  if (fi !== -1 && !list) {
    console.error("verify-chain: --files is accepted only with --list.");
    process.exit(1);
  }
  const ci = args.indexOf("--chain"); // test seam: another chain file
  const chainFile = ci !== -1 ? args[ci + 1] : CHAIN_FILE;
  let steps;
  try {
    steps = readChain(chainFile);
  } catch (e) {
    console.error(`verify-chain: refused. ${e.message}`);
    process.exit(1);
  }
  const problem = chainProblem(steps);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  steps = widenPaths(steps, fsForImports);
  const files = fi !== -1 ? (args[fi + 1] ?? "").split(",").filter(Boolean) : diffFiles(ROOT);
  if (!list && !process.env.CI) {
    const refusal = linkRefusal(linkedNodeModules(ROOT));
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
  }
  if (!list) {
    // The verify cap: a 4th concurrent `npm run verify` on this machine waits, then is refused (exit 75). The seat
    // belongs to the npm script shell (our parent), so it covers every later step of this verify.
    const seat = enterVerifySeat({
      holder: { pid: process.ppid, branch: currentBranch(ROOT), cwd: ROOT },
    });
    if (!seat.ok) {
      console.error(seat.reason);
      process.exit(seat.code);
    }
    if (!seat.skipped) {
      console.log(
        `verify-chain: verify seat ${seat.index + 1} of ${seat.cap} (${seat.capSource})${seat.reentrant ? ", already held by this verify" : ""}`,
      );
      process.env[SEAT_HELD_ENV] = seat.marker; // "<seat>:<pid>:<token>": counts only while that seat is held
    }
  }
  const selection = selectSteps(steps, { files, env: process.env });
  console.log(
    `verify-chain: change class ${runsAll(process.env) ? "all" : classifyChange(files)}; ` +
      `${selection.filter((s) => s.run).length} of ${steps.length} steps will run`,
  );
  if (list) {
    for (const { step, run, why } of selection)
      console.log(`${run ? "RUN " : "skip"} ${step.id}${why ? "  -- " + why : ""}`);
    return;
  }
  const { code } = runChain(selection, {
    keepGoing: keepGoingFor(process.env),
    spawn: (step) =>
      spawnSync(step.cmd, {
        cwd: ROOT,
        shell: true,
        stdio: "inherit",
        env: { ...process.env, ...step.env },
      }).status,
  });
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
