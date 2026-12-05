// graph-limits.mjs: how long graph-refresh lets one graphify build run, and the limits that must cover it.
// Its own file so scripts/fleet/graph-job.test.mjs can test it without importing graph-refresh (the CI path
// filter follows imports).
import { spawnSync } from "node:child_process";
import { PATIENT } from "./graph-python.mjs";

const HOUR_MS = 3600 * 1000;
const MIN_MS = 60_000;
/** Hard timeout of each git call and of the canary in graph-refresh (imported there, so the two cannot drift). */
export const STEP_TIMEOUT_MS = 10 * MIN_MS;
/** Timeout of one MCP call when graph-refresh warms the server after a build. */
export const MCP_CALL_MS = 2 * MIN_MS;
/** The steps around a build that can each run to STEP_TIMEOUT_MS: git fetch, git checkout, the canary. */
const LONG_STEPS = 3;
/** Server restart after a build: a 3 s pause, up to 60 one-second port probes, then 3 warm-up MCP calls. */
const RESTART_MS = 3000 + 60 * 1000 + 3 * MCP_CALL_MS;
/** The quick reads (git status / rev-parse / rev-list), the overlay, BUILT_AT and backup pruning. */
const QUICK_STEPS_MS = 2 * MIN_MS;

/**
 * Everything one refresh does around the build itself, at each step's own limit. Derived rather than a fixed
 * guess: the old fixed 15 min was below fetch + checkout + canary at their 10 min timeouts (R-1353 addendum),
 * so a slow canary could be killed at the slot cap before BUILT_AT was written.
 */
export function aroundBuildMs() {
  return LONG_STEPS * STEP_TIMEOUT_MS + RESTART_MS + QUICK_STEPS_MS;
}

/**
 * An incremental update (a few dozen files) gets one hour: past that something is wrong. A full rebuild
 * (10,740 files) gets three: under a loaded box the 12-02 full ran its whole hour, finished extracting at the
 * last second and was killed before the graph was written, so the hour of work was thrown away.
 */
export function buildTimeoutMs(incremental) {
  return incremental ? HOUR_MS : 3 * HOUR_MS;
}

/** The longest the refresh job's patient python probe can take before the build starts. */
export function patientProbeMs(p = PATIENT) {
  return p.tries * p.timeoutMs + (p.tries - 1) * p.napMs;
}

/** The longest one refresh can run once it starts: probe + build + the steps around it. */
export function refreshRunMs(incremental) {
  return patientProbeMs() + buildTimeoutMs(incremental) + aroundBuildMs();
}

/**
 * The heavy-slot hold cap for a full refresh, in whole minutes. The slot's default cap is 90 min and the
 * holder ends its job at the cap (exit 76), so without this a 3 h build is killed at 90 min (R-1353).
 */
export function slotHoldMin() {
  return Math.ceil(refreshRunMs(false) / MIN_MS);
}

/**
 * The env for the full refresh's `heavy-slot.mjs run` spawn: RF_HEAVY_SLOT_MAX_HOLD_MIN covers the whole run.
 * A larger cap already in the env (an operator's own) is kept.
 */
export function slotEnv(env = process.env) {
  const own = Number(env.RF_HEAVY_SLOT_MAX_HOLD_MIN);
  const need = slotHoldMin();
  return {
    ...env,
    RF_HEAVY_SLOT_MAX_HOLD_MIN: String(Number.isFinite(own) && own > need ? own : need),
  };
}

/**
 * Run a full refresh inside `heavy-slot.mjs run` with the hold cap from slotEnv. Without that env the slot's
 * 90 min default applies and the holder ends the 3 h build at the cap (exit 76). `spawn` is injectable so the
 * test can see the call without starting a slot.
 */
export function slotRun({ heavySlot, self, argv, env = process.env, spawn = spawnSync }) {
  return spawn(
    process.execPath,
    [
      heavySlot,
      "run",
      "--label",
      "graph-refresh",
      "--",
      process.execPath,
      self,
      ...argv,
      "--in-slot",
    ],
    { stdio: "inherit", env: slotEnv(env) },
  );
}

/**
 * How long a run may stay "running" before graph-job treats it as lost, per mode, in minutes. An
 * incremental can run its whole hour plus the probe (12-03: the old 30 min could close a live incremental
 * as lost). A full includes its wait in the heavy-slot queue (often 40+ min, allowed 2 h here) plus the run.
 */
export function staleRunMin() {
  return {
    incremental: Math.ceil(refreshRunMs(true) / MIN_MS),
    full: Math.max(360, Math.ceil((refreshRunMs(false) + 2 * HOUR_MS) / MIN_MS)),
  };
}
