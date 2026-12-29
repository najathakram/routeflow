#!/usr/bin/env node
// `npm run test:db -w apps/api` (#2183 / B592): the DB lane, always serial. A CLI worker-count
// override (`--maxWorkers`, `-w`) would beat jest.db.config.js's `maxWorkers: 1` and run the
// shared-database specs in parallel, so this runner drops it, says so, and passes `--maxWorkers=1`
// itself. `--runInBand` / `-i` are dropped too: they are serial already, and jest refuses them
// alongside `--maxWorkers`. JEST_MAX_WORKERS is not read by jest at all — it is the fleet's knob,
// which scripts/verify-turbo.mjs turns into `--maxWorkers` for the unit lanes — so it is only
// cleared from this lane's environment, where nothing downstream can forward it. Every other
// argument (a path, `-t`, `--ci`, ...) passes through. test/db-lane-serial.cjs refuses a parallel
// run that reaches jest some other way.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Splits the args into what jest gets and the worker-count flags that were dropped. */
export function serialDbArgs(args) {
  const kept = [];
  const dropped = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^--maxWorkers=/.test(a) || /^-w=?\d/.test(a) || a === "--runInBand" || a === "-i") {
      dropped.push(a);
    } else if (a === "--maxWorkers" || a === "-w") {
      dropped.push(i + 1 < args.length ? `${a} ${args[++i]}` : a);
    } else {
      kept.push(a);
    }
  }
  return { kept, dropped };
}

/**
 * Item 726: `--passWithNoTests` is dropped, so a pattern that matches no spec fails the lane (jest
 * exits 1 on "No tests found") instead of reading as a green DB run.
 */
export function dropPassWithNoTests(args) {
  const kept = [];
  const dropped = [];
  for (const a of args) (/^--passWithNoTests(=|$)/.test(a) ? dropped : kept).push(a);
  return { kept, dropped };
}

/**
 * W-699: the hard ceiling on one DB-lane run. A run that never exits (an open handle after
 * "Tests:") holds the machine's heavy slot for every other lane, so the runner kills it. 60 min by
 * default; RF_DB_LANE_TIMEOUT_MIN (a positive integer up to MAX_DB_LANE_TIMEOUT_MIN) overrides
 * it. Anything else throws.
 */
// setTimeout takes at most 2^31-1 ms; a larger delay overflows and fires at once (40000 min fired
// after 72 ms), so the ceiling is the largest whole minute below it.
export const MAX_DB_LANE_TIMEOUT_MIN = Math.floor((2 ** 31 - 1) / 60_000);

export function dbLaneTimeoutMs(env) {
  const raw = env.RF_DB_LANE_TIMEOUT_MIN;
  if (raw === undefined || raw === "") return 60 * 60_000;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > MAX_DB_LANE_TIMEOUT_MIN) {
    throw new Error(
      `RF_DB_LANE_TIMEOUT_MIN must be a positive whole number of minutes up to ` +
        `${MAX_DB_LANE_TIMEOUT_MIN}, got "${raw}"`,
    );
  }
  return Number(raw) * 60_000;
}

/**
 * W-2205: CI splits the lane into jest shards. The workflow line stays exactly `npm run test:db -w apps/api`
 * (scripts/ci-lanes.mjs pins it), so the shard arrives as RF_DB_LANE_SHARD="<i>/<n>". An explicit --shard
 * argument wins; a malformed value throws (a typo must not silently run the whole lane).
 */
export function dbLaneShardArgs(env, args) {
  const raw = env.RF_DB_LANE_SHARD;
  if (raw === undefined || raw === "" || args.some((a) => /^--shard(=|$)/.test(a))) return [];
  const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw);
  if (!m || Number(m[1]) > Number(m[2])) {
    throw new Error(`RF_DB_LANE_SHARD must look like "1/2" (index <= count), got "${raw}"`);
  }
  return [`--shard=${raw}`];
}

/** True while any process in POSIX process group `pgid` is still alive. */
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Kills `pid` and every process it started. Best-effort: a tree that is already gone is fine. */
function killTree(pid, platform) {
  try {
    if (platform === "win32") {
      // Node already ends a killed child's own children on Windows (job object); /T also reaches
      // a detached one.
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    /* already gone */
  }
}

/**
 * W-723: runs `command` and kills its WHOLE process tree after `timeoutMs`. spawnSync's `timeout`
 * kills only the direct child, so on Linux/macOS a CLI that a spec spawned (a script under test, a
 * prisma CLI) outlived jest and kept its connection to the throwaway database and the heavy slot.
 * On POSIX the child leads its own process group (and session), so a terminal's or ssh's signals
 * no longer reach it directly: SIGINT, SIGTERM and SIGHUP sent to this runner are forwarded to the
 * group (without SIGHUP, a closed terminal killed the runner and its timer and left jest running
 * with no ceiling). Once the child exits, for any reason, whatever is left of the group is killed
 * and awaited, so nothing still holds the database when local-db-specs.mjs drops it.
 * Resolves `{ status, signal, timedOut }`.
 */
export function runWithHardTimeout(command, args, opts = {}) {
  const { timeoutMs, platform = process.platform, ...spawnOpts } = opts;
  const posix = platform !== "win32";
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", ...spawnOpts, detached: posix });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, platform);
    }, timeoutMs);
    const forward = (sig) => {
      try {
        if (posix) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        /* already gone */
      }
    };
    const signals = posix ? ["SIGINT", "SIGTERM", "SIGHUP"] : [];
    for (const s of signals) process.on(s, forward);
    child.on("error", (error) => {
      clearTimeout(timer);
      for (const s of signals) process.off(s, forward);
      resolve({ status: null, signal: null, timedOut, error });
    });
    child.on("exit", async (status, signal) => {
      clearTimeout(timer);
      for (const s of signals) process.off(s, forward);
      if (posix && groupAlive(child.pid)) {
        killTree(child.pid, platform);
        // Capped: where no init reaps orphans (this runner as PID 1 in a bare container), SIGKILLed
        // members linger as zombies that still answer kill(0) although they hold nothing.
        const deadline = Date.now() + 10_000;
        while (groupAlive(child.pid) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      resolve({ status, signal, timedOut });
    });
  });
}

/**
 * B1614: where jest writes its `--json` summary. The caller's own `--outputFile` is honoured (and
 * `--json` added if missing); otherwise a temp file. Returns the args and the file to read.
 */
export function withJsonSummary(args, tmpDir) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let file;
    if (a.startsWith("--outputFile=")) file = a.slice("--outputFile=".length);
    else if (a === "--outputFile" && i + 1 < args.length) file = args[i + 1];
    if (file !== undefined) {
      return { args: args.includes("--json") ? args : [...args, "--json"], file };
    }
  }
  const file = path.join(tmpDir, "jest-summary.json");
  return { args: [...args, "--json", `--outputFile=${file}`], file };
}

/**
 * B1614: one DB-lane run, as a function so a spec can drive it with a fake `run` (no jest, no database).
 * `run` has runWithHardTimeout's shape; `cwd` is where jest runs (apps/api). Resolves the exit code.
 */
export async function runDbTests({
  argv,
  env: baseEnv = process.env,
  cwd = apiDir,
  run = runWithHardTimeout,
  jestBin = createRequire(import.meta.url).resolve("jest/bin/jest"),
}) {
  const serial = serialDbArgs(argv);
  const dropped = serial.dropped;
  const noPass = dropPassWithNoTests(serial.kept);
  const kept = noPass.kept;
  if (noPass.dropped.length) {
    console.warn(
      `run-db-tests: ignoring ${noPass.dropped.join(", ")}: a DB run that matches no spec must fail.`,
    );
  }
  let timeoutMs;
  try {
    timeoutMs = dbLaneTimeoutMs(baseEnv);
  } catch (e) {
    console.error(`run-db-tests: ${e.message}`);
    return 2;
  }
  let shardArgs;
  try {
    shardArgs = dbLaneShardArgs(baseEnv, kept);
  } catch (e) {
    console.error(`run-db-tests: ${e.message}`);
    return 2;
  }
  const env = { ...baseEnv };
  if (dropped.length) {
    console.warn(
      `run-db-tests: ignoring ${dropped.join(", ")}: the DB lane always runs serially ` +
        `with --maxWorkers=1 (one shared database; B592, #2183).`,
    );
  }
  // Not a jest variable (see the header): cleared so nothing this lane spawns can forward it.
  delete env.JEST_MAX_WORKERS;

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rf-db-tests-"));
  try {
    const summary = withJsonSummary([...kept, ...shardArgs], tmpDir);
    const res = await run(
      process.execPath,
      [jestBin, "-c", "jest.db.config.js", "--maxWorkers=1", ...summary.args],
      { cwd, env, timeoutMs },
    );
    if (res.timedOut) {
      console.error(
        `run-db-tests: killed jest after ${timeoutMs / 60_000} min (W-699 hard timeout). If "Tests:" ` +
          `had printed, a spec left an open handle; RF_DB_LANE_TIMEOUT_MIN raises the ceiling.`,
      );
      return 124;
    }
    if (res.error) console.error(`run-db-tests: could not start jest: ${res.error.message}`);
    const status = res.status ?? 1;
    // B1614: a run that collected 0 tests or 0 suites ran no DB spec; it never reads as green.
    let counts;
    try {
      const json = JSON.parse(readFileSync(summary.file, "utf8"));
      const tests = json.numTotalTests ?? 0;
      // B1616: a collected test that was skipped (pending, e.g. a `-t` that matches nothing) or
      // left todo never ran.
      const ran = tests - (json.numPendingTests ?? 0) - (json.numTodoTests ?? 0);
      counts = { tests, suites: json.numTotalTestSuites ?? 0, ran };
    } catch {
      counts = undefined;
    }
    if (baseEnv.RF_DB_LANE_REPORT && counts) {
      writeFileSync(baseEnv.RF_DB_LANE_REPORT, JSON.stringify({ ...counts, cwd }));
    }
    if (status !== 0) return status;
    if (counts && counts.tests > 0 && counts.suites > 0 && counts.ran <= 0) {
      console.error(
        `run-db-tests: apps/api/scripts/run-db-tests.mjs skipped all ${counts.tests} collected ` +
          `tests (cwd ${cwd}); none ran. A DB run where nothing ran is not a pass: check the -t ` +
          `pattern and any .skip / .todo.`,
      );
      return 1;
    }
    if (!counts || counts.tests === 0 || counts.suites === 0) {
      console.error(
        `run-db-tests: apps/api/scripts/run-db-tests.mjs collected ` +
          `${counts ? `${counts.tests} tests in ${counts.suites} suites` : "no jest summary"} ` +
          `(cwd ${cwd}). A DB run with nothing collected is not a pass: check the spec paths ` +
          `match *.db.spec.ts under apps/api.`,
      );
      return 1;
    }
    return 0;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * W-3450: RF_DB_LANE_PROCS=<p> (CI) runs p jest processes side by side. The lane is serial because its specs share ONE
 * database (B592), so each process stays serial and gets its own, `rf_dbspec_<k>`, created by the caller. Process k of
 * shard i/n runs shard ((i-1)*p+k)/(n*p). Each output is printed whole when its process ends.
 */
export async function runDbLane({ argv, env = process.env, run = runWithHardTimeout, ...rest }) {
  const procs = Number(env.RF_DB_LANE_PROCS || 1);
  if (procs === 1) return runDbTests({ argv, env, run, ...rest });
  const shard = /^([1-9]\d*)\/([1-9]\d*)$/.exec(env.RF_DB_LANE_SHARD ?? "");
  if (!shard || !(procs > 1 && procs < 10 && Number.isInteger(procs))) {
    console.error("run-db-tests: RF_DB_LANE_PROCS must be 1 to 9 and needs RF_DB_LANE_SHARD=i/n");
    return 2;
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rf-db-lane-"));
  const one = async (k) => {
    const url = new URL(env.DATABASE_URL);
    url.pathname = `/rf_dbspec_${k}`;
    const slice = `${(shard[1] - 1) * procs + k}/${shard[2] * procs}`;
    const log = path.join(tmpDir, `${k}.log`);
    const fd = openSync(log, "w");
    const code = await runDbTests({
      ...rest,
      argv,
      env: { ...env, DATABASE_URL: url.href, RF_DB_LANE_SHARD: slice },
      run: (cmd, args, opts) => run(cmd, args, { ...opts, stdio: ["ignore", fd, fd] }),
    });
    closeSync(fd);
    const text = `${readFileSync(log, "utf8")}\nrun-db-tests: slice ${slice}, exit ${code}\n`;
    // Awaited: under npm the pipe can be non-blocking, and process.exit would cut off what is still queued.
    await new Promise((resolve) => process.stdout.write(text, resolve));
    return code;
  };
  try {
    const codes = await Promise.all(Array.from({ length: procs }, (_, i) => one(i + 1)));
    return codes.find((c) => c !== 0) ?? 0;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runDbLane({ argv: process.argv.slice(2) }));
}
