#!/usr/bin/env node
// The verify mode for this push, decided by the ALWAYS-CURRENT master copy of scripts/verify-mode.mjs.
// One word on stdout (`static`, `fast` or `full`), exit 0.
//
// WHY (owner 12-03 ~02:35Z, "Always, run only the required tests. Full tests can always run on GIT"):
// B1 (#4730) made the pre-push default `static` (types + lint, no Jest), but every tree runs its OWN
// committed hook and scripts. A tree cut before B1 kept running the full suite, and on 12-03 that queued
// 28 pushes behind 6 verify seats at ~43 min each. The policy now lives in ONE place that stays current.
//
// Where the current copy is: the ops tree, chosen exactly as the ops hooks choose it (#4725,
// `.claude/hooks/ops-run.mjs` chooseTree): RF_OPS_TREE=<path>, else the scheduler heartbeat's checkout,
// which the runner-refresh job keeps on master. The tree must be clean with HEAD on origin/master.
// That copy is asked about THIS tree (`--root`), with git's pre-push lines on stdin, so a detached tree
// is judged by the refs it pushes.
//
// Fail-safe: no ops tree, a refused one, or no answer from it gives `static`, never `full`. CI and
// FULL_VERIFY=1 still give `full`. RF_OPS_TREE=local asks this tree's own copy (a builder testing a
// verify-mode change), with the same fallback.
//
// usage: <pre-push lines> | node scripts/verify-mode-current.mjs [--branch <name>]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chooseTree } from "../.claude/hooks/ops-run.mjs";

const OWN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODES = new Set(["static", "fast", "full"]);
const ASK_TIMEOUT_MS = 60_000;

/** The answer when the current copy cannot be asked: static, unless CI or FULL_VERIFY=1 asked for all. */
export function fallbackMode(env = process.env) {
  return env.CI || env.FULL_VERIFY === "1" ? "full" : "static";
}

/** Ask one copy of verify-mode.mjs about OWN_ROOT. The mode word, or null. */
function ask(script, branch, refs) {
  const args = [script, "--root", OWN_ROOT, "--refs-stdin"];
  if (branch) args.push("--branch", branch);
  const r = spawnSync(process.execPath, args, {
    cwd: OWN_ROOT,
    encoding: "utf8",
    input: refs,
    timeout: ASK_TIMEOUT_MS,
    windowsHide: true,
  });
  const word = (r.stdout ?? "").trim().split(/\s+/).pop();
  return r.status === 0 && MODES.has(word) ? word : null;
}

function main() {
  const i = process.argv.indexOf("--branch");
  const branch = i !== -1 ? process.argv[i + 1] : null;
  const refs = process.stdin.isTTY ? "" : readFileSync(0, "utf8");

  let script = null;
  let why = null;
  if (process.env.RF_OPS_TREE?.trim() === "local") {
    script = join(OWN_ROOT, "scripts", "verify-mode.mjs");
  } else {
    const chosen = chooseTree();
    if (chosen.tree) script = join(chosen.tree, "scripts", "verify-mode.mjs");
    else
      why =
        chosen.problem ??
        (chosen.unknown ? "git did not answer in time" : "no ops tree is recorded");
  }
  if (script && !existsSync(script)) {
    why = `${script} is missing`;
    script = null;
  }
  let mode = script ? ask(script, branch, refs) : null;
  if (script && !mode) why = `${script} gave no answer`;
  if (!mode) {
    mode = fallbackMode();
    console.error(`verify-mode: the current copy could not decide (${why}); using ${mode}.`);
  }
  console.log(mode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
