#!/usr/bin/env node
// `npm test -w apps/api` (#2192): the parallel unit pool first, then the spawn-heavy script specs
// (`*-script.spec.ts`) serially, so their child processes never compete with the pool's workers
// for CPU (#2146, #2176). Both lanes always run; the exit code is the first non-zero one.
//
// Arguments pass through to BOTH jest runs (a path or `-t` filter narrows each lane), except the
// worker-count flags (`--maxWorkers`, `-w`, `--runInBand`, `-i`), which only the parallel lane
// takes — the script lane is serial by config (jest.scripts.config.js).
//
// RF_CAMPAIGN_RUN_ID ties the two runs' campaign artifact together: the parallel run stamps it
// on .campaign/runs/api.json and the script lane's reporter merges into that file only when the
// stamp matches (scripts/jest-campaign-reporter.cjs). A caller-provided id is kept.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jestBin = createRequire(import.meta.url).resolve("jest/bin/jest");

/** The args the serial lane keeps: everything except the worker-count flags (and their value). */
export function scriptLaneArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^--maxWorkers(=|$)/.test(a) || a === "-w" || /^-w=?\d/.test(a)) {
      if ((a === "--maxWorkers" || a === "-w") && i + 1 < args.length) i++;
      continue;
    }
    if (a === "--runInBand" || a === "-i") continue;
    out.push(a);
  }
  return out;
}

/** True when the args narrow which tests run: a positional path pattern or a name filter. */
export function isFiltered(args) {
  return args.some(
    (a) =>
      !a.startsWith("-") ||
      a === "-t" ||
      /^--(testNamePattern|testPathPatterns?|findRelatedTests|onlyChanged|changedSince)(=|$)/.test(
        a,
      ),
  );
}

function spawnJest(args, env) {
  const res = spawnSync(process.execPath, [jestBin, ...args], {
    cwd: apiDir,
    stdio: "inherit",
    env,
  });
  if (res.error) {
    console.error(`run-unit-tests: could not start jest: ${res.error.message}`);
    return 1;
  }
  return res.status ?? 1;
}

/** True when the caller passed --passWithNoTests itself: an empty run is then theirs to allow. */
export function callerAllowsNoTests(args) {
  return args.some((a) => /^--passWithNoTests(=true)?$/.test(a));
}

/** Tests that ran, from jest's --json summary: total minus skipped (pending) and todo. */
function ranCount(file) {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return (j.numTotalTests ?? 0) - (j.numPendingTests ?? 0) - (j.numTodoTests ?? 0);
  } catch {
    return null;
  }
}

/**
 * B1619: one `npm test -w apps/api` run, both lanes, as a function so a spec can drive it with a fake
 * `run(args, env)` (jest's argv after the binary; returns the exit code). Returns the exit code.
 */
export function runUnitTests({ argv, env, run = spawnJest }) {
  // A filtered run (a path or `-t`) may match files in only one lane; the other lane must not
  // fail on "No tests found". An unfiltered run keeps jest's default, so an empty lane stays red.
  const filtered = isFiltered(scriptLaneArgs(argv)) ? ["--passWithNoTests"] : [];
  // B1619: that flag is for ONE empty lane. When neither lane ran a test, the run fails, unless the
  // caller passed --passWithNoTests itself (pre-push fast verify does: scripts/verify-turbo.mjs, a
  // workspace with no test related to the diff must pass). Each lane's --json summary is read
  // right after it runs (a caller's own --outputFile is reused, so it is never read stale).
  const check = !callerAllowsNoTests(argv);
  const own = argv.some((a) => /^--outputFile(=|$)/.test(a));
  const tmpDir = check && !own ? mkdtempSync(path.join(os.tmpdir(), "rf-unit-tests-")) : null;
  const summary = (lane) =>
    !check || own
      ? []
      : [
          ...(argv.includes("--json") ? [] : ["--json"]),
          `--outputFile=${path.join(tmpDir, `${lane}.json`)}`,
        ];
  const outFile = (lane, args) => {
    if (!own) return path.join(tmpDir, `${lane}.json`);
    const i = args.findIndex((a) => /^--outputFile(=|$)/.test(a));
    return args[i].includes("=") ? args[i].slice(args[i].indexOf("=") + 1) : args[i + 1];
  };
  try {
    const poolArgs = [...argv, ...filtered, ...summary("pool")];
    if (check && own && !argv.includes("--json")) poolArgs.push("--json");
    const pool = run(poolArgs, env);
    const poolRan = check ? ranCount(outFile("pool", poolArgs)) : null;
    console.log("\nrun-unit-tests: script specs (serial lane, jest.scripts.config.js)\n");
    const laneArgs = scriptLaneArgs(argv);
    const scriptArgs = [
      "-c",
      "jest.scripts.config.js",
      ...laneArgs,
      ...filtered,
      ...summary("scripts"),
    ];
    if (check && own && !laneArgs.includes("--json")) scriptArgs.push("--json");
    const scripts = run(scriptArgs, env);
    const scriptsRan = check ? ranCount(outFile("scripts", scriptArgs)) : null;
    const code = pool || scripts;
    if (code !== 0 || !check) return code;
    if ((poolRan ?? 0) + (scriptsRan ?? 0) <= 0) {
      console.error(
        `run-unit-tests: no test ran in either lane (pool ${poolRan ?? "no summary"}, script lane ` +
          `${scriptsRan ?? "no summary"}; cwd ${apiDir}). A run where nothing ran is not a pass: ` +
          `check the path and -t pattern, or pass --passWithNoTests yourself to allow an empty run.`,
      );
      return 1;
    }
    return 0;
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = {
    ...process.env,
    RF_CAMPAIGN_RUN_ID: process.env.RF_CAMPAIGN_RUN_ID || randomUUID(),
  };
  process.exit(runUnitTests({ argv: process.argv.slice(2), env }));
}
