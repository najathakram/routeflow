// One API type check at a time, per machine, and never below a free-RAM floor (fix/one-api-typecheck-at-a-time).
//
// Why: apps/api/scripts/lib/check-types-worker.mjs peaks near 12 GB. The heavy slot does not stop two of them: a
// pre-push verify that already holds a slot exports RF_HEAVY_SLOT_TOKEN, and its ratchet then runs with no further
// gate, so two verifies in two slots ran two workers (11.8 GB each) plus jest and left the PC 0.5 GB free
// (2026-11-30 09:13Z).
//
// The gate, entered by apps/api/scripts/check-types-ratchet.mjs right before it spawns the worker:
//   1. Lock: the lockdir <~/.routeflow/locks>/api-typecheck.lock (scripts/lib/mkdir-lock.mjs: owner.json holds the
//      pid, a start stamp and a boot stamp; a lockdir whose pid is gone, or predates this boot, is broken). A second
//      type check WAITS, printing one line every 30 s, instead of starting.
//   2. Free-RAM floor: with the lock held, it waits until the machine's floor is free, printing one line every 30 s.
//      The floor (R-466: a fixed 12 GB could never be met on the 16 GB Mac mini or an 8 GB machine), first that is
//      valid: RF_TYPECHECK_MIN_FREE_GB; `typecheckMinFreeGb` in <heavy-slot dir>/limits.json (machine-local); else
//      min(12 GB, 0.4 x total RAM): 12 on 64 GB, 6.4 on 16 GB, 3.2 on 8 GB. A bad value is noted and skipped.
//   3. The caller runs the worker and releases (the lock is also released on exit or a signal).
// Not in CI (one job per runner) and not with RF_API_TYPECHECK_GATE=off. RF_LOCKS_DIR moves the lock (tests). Past RF_API_TYPECHECK_MAX_WAIT_MIN (default 180) the check FAILS with
// exit 75; it never skips.
// The RAM wait in step 2 is bounded on its own: RF_API_TYPECHECK_RAM_WAIT_MIN (default 10). The gate runs inside a heavy slot, so an
// unbounded RAM wait held the slot and starved every queued job (Mac 12-02: 39 min, 4.4 GB free under a 6.4 GB floor, 7 jobs
// queued, 2 pushes). Past the bound it FAILS loud with exit 75. A ratchet that takes its own slot first runs
// waitBeforeSlot: holding nothing, it waits until no live process holds the step 1 lock (never taking it: a verify that
// holds a slot could then wait on a lock whose holder waits for a slot), then for the RAM floor, both up to the max wait
// (W-2633, 12-22: three of four slots held checks that only waited). Several waiters see the lock free at once, so the
// child in that slot (marked RF_API_TYPECHECK_OWN_SLOT) tries the lock ONCE: busy means exit 77, the slot is given back
// and the wait starts again outside, all under one max wait (R-4455). While queued for its slot it leaves the line as soon
// as another check runs, and every return to the line is at the place of its first start (W-3563). A check inside a slot
// it did not take for itself (a verify) keeps the step 1 wait.
import os from "node:os";
import path from "node:path";
import {
  GB,
  LIMITS_FILE,
  freeBytes,
  freeFloorFrom,
  gbText as gb,
  limitsPathFor,
} from "./machine-limits.mjs";
import { acquireLock, ownerPath, pidAlive, releaseLock } from "./mkdir-lock.mjs";
import { readFileSync } from "node:fs";

export const LOCK_NAME = "api-typecheck.lock";
export const MAX_DEFAULT_FLOOR_GB = 12;
export const FLOOR_SHARE_OF_TOTAL = 0.4;
export const FLOOR_ENV = "RF_TYPECHECK_MIN_FREE_GB";
export const LIMITS_KEY = "typecheckMinFreeGb";
export const WAIT_LINE_MS = 30_000;
export const POLL_MS = 2_000;
export const DEFAULT_MAX_WAIT_MIN = 180;
export const DEFAULT_RAM_WAIT_MIN = 10;
export const RAM_WAIT_ENV = "RF_API_TYPECHECK_RAM_WAIT_MIN";
export const GATE_TIMEOUT_EXIT_CODE = 75;
export const LOCK_BUSY_EXIT_CODE = 77; // own-slot child only: never the check's result, runInOwnSlot retries
export const OWN_SLOT_ENV = "RF_API_TYPECHECK_OWN_SLOT";
export const GATE_LABEL = Object.freeze({
  prefix: "api-typecheck",
  holder: "another API type check",
});
export { LIMITS_FILE, freeBytes };

/** True when the gate applies: not CI, not switched off. */
export const needsGate = (env = process.env) => !env.CI && env.RF_API_TYPECHECK_GATE !== "off";

/** The machine-wide lock directory: RF_LOCKS_DIR, else ~/.routeflow/locks. */
export const locksDir = (env = process.env, home = os.homedir()) =>
  env.RF_LOCKS_DIR || path.join(home, ".routeflow", "locks");

/**
 * This machine's free-RAM floor: { bytes, source, notes }. First valid of: the env var, the machine-local
 * limits.json, then min(12 GB, 0.4 x total). A present but bad value adds a note and falls through, never blocks.
 * The reader is shared with the verify seats (scripts/lib/machine-limits.mjs).
 */
export function freeFloor({
  env = process.env,
  totalBytes = os.totalmem(),
  limitsPath = limitsPathFor(env),
  readFile,
} = {}) {
  return freeFloorFrom({
    env,
    envName: FLOOR_ENV,
    key: LIMITS_KEY,
    maxGb: MAX_DEFAULT_FLOOR_GB,
    share: FLOOR_SHARE_OF_TOTAL,
    totalBytes,
    limitsPath,
    ...(readFile ? { readFile } : {}),
  });
}

/** The longest the gate waits, in ms: RF_API_TYPECHECK_MAX_WAIT_MIN when a positive number, else 180 min. */
export function maxWaitMs(env = process.env) {
  const n = Number(env.RF_API_TYPECHECK_MAX_WAIT_MIN);
  return (Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_WAIT_MIN) * 60_000;
}

/** The longest the gate waits for free RAM once it holds the lock: RF_API_TYPECHECK_RAM_WAIT_MIN when a positive number, else 10 min. */
export function ramWaitMs(env = process.env) {
  const n = Number(env[RAM_WAIT_ENV]);
  return (Number.isFinite(n) && n > 0 ? n : DEFAULT_RAM_WAIT_MIN) * 60_000;
}

/**
 * Polls until free RAM reaches `floor` or `deadline` passes. Resolves { ok: true } or the loud exit-75 failure.
 * `what` names the wait in its progress line; `knob` names the env var that bounds it.
 */
async function waitForFloor({
  floor,
  floorSource,
  deadline,
  start,
  now,
  sleep,
  log,
  free,
  pollMs,
  waitLineMs,
  what,
  knob,
}) {
  let lastLine = -Infinity;
  const waited = () => Math.round((now() - start) / 1000);
  for (let f = free(); f < floor; f = free()) {
    if (now() >= deadline)
      return {
        ok: false,
        code: GATE_TIMEOUT_EXIT_CODE,
        reason:
          `api-typecheck: not enough free RAM for api check-types: ${gb(f)} GB < floor ${gb(floor)} GB (${floorSource}) ` +
          `after ${waited()} s; the type check did NOT run (exit ${GATE_TIMEOUT_EXIT_CODE}). Free some RAM and re-run; ` +
          `the wait bound is ${knob}, the floor ${FLOOR_ENV} or "${LIMITS_KEY}" in ${LIMITS_FILE}.`,
      };
    if (now() - lastLine >= waitLineMs) {
      log(
        `api-typecheck: waiting for free RAM${what}: ${gb(f)} GB free, the floor is ${gb(floor)} GB (${floorSource}). Waited ${waited()} s.`,
      );
      lastLine = now();
    }
    await sleep(pollMs);
  }
  return { ok: true };
}

/**
 * Before a heavy slot is taken (apps/api/scripts/check-types-ratchet.mjs, outside any slot): wait while holding nothing
 * for the lock to have no live holder, then for the RAM floor, up to the gate's max wait. Resolves { ok: true } (also
 * when the gate does not apply) or the exit-75 failure.
 */
export async function waitBeforeSlot({
  env = process.env,
  dir = locksDir(env),
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (line) => console.error(line),
  free = () => freeBytes(),
  floorInfo = () => freeFloor({ env }),
  pollMs = POLL_MS,
  waitLineMs = WAIT_LINE_MS,
  start = now(),
} = {}) {
  if (!needsGate(env)) return { ok: true };
  const { bytes: floor, source: floorSource } = floorInfo();
  const deadline = start + maxWaitMs(env);
  const lockPath = path.join(dir, LOCK_NAME);
  const waited = () => Math.round((now() - start) / 1000);
  let lastLine = -Infinity;
  // `start` is the first call's: after a give-back the same max wait goes on.
  if (now() >= deadline) return lockTimedOut(waited(), "the API type-check lock");
  for (let o; (o = liveOwner(lockPath));) {
    if (now() >= deadline) return lockTimedOut(waited(), "the API type-check lock");
    if (now() - lastLine >= waitLineMs) {
      log(lockWaitLine(o, waited(), lockPath, " before taking a heavy slot"));
      lastLine = now();
    }
    await sleep(pollMs);
  }
  return waitForFloor({
    floor,
    floorSource,
    deadline,
    start,
    now,
    sleep,
    log,
    free,
    pollMs,
    waitLineMs,
    what: " before taking a heavy slot",
    knob: "RF_API_TYPECHECK_MAX_WAIT_MIN",
  });
}

function readOwner(lockPath) {
  try {
    return JSON.parse(readFileSync(ownerPath(lockPath), "utf8"));
  } catch {
    return null;
  }
}

/** The lock's owner, or null. A dead holder or an earlier boot's does not count: the gate in the slot breaks that lock. */
function liveOwner(lockPath) {
  const o = readOwner(lockPath);
  return o && pidAlive(o.pid, o.bootAt) ? o : null;
}

/** True while another API type check holds the lock (never when the gate does not apply). */
export const typecheckLockHeld = (env = process.env) =>
  needsGate(env) && Boolean(liveOwner(path.join(locksDir(env), LOCK_NAME)));

const lockWaitLine = (o, waitedS, lockPath, what = "") => {
  const who = o?.pid
    ? `pid ${o.pid}, started ${new Date(o.at).toISOString()}`
    : "a holder with no owner stamp yet";
  return `api-typecheck: waiting for the API type check already running (${who})${what}; one runs at a time per machine. Waited ${waitedS} s. Lock: ${lockPath}`;
};

const lockTimedOut = (waitedS, what) => ({
  ok: false,
  code: GATE_TIMEOUT_EXIT_CODE,
  reason: `api-typecheck: gave up after ${waitedS} s waiting for ${what}; the type check did NOT run (exit ${GATE_TIMEOUT_EXIT_CODE}).`,
});

/** One attempt at the lock (breaking a dead holder's); true when this process now holds it. */
function tryLockOnce(lockPath) {
  try {
    acquireLock(
      lockPath,
      LOCK_NAME,
      lockPath,
      (m) => {
        throw Object.assign(new Error(m), { code: "EGATEBUSY" });
      },
      0,
      GATE_LABEL,
    );
    return true;
  } catch (e) {
    if (e.code === "EGATEBUSY") return false;
    throw e;
  }
}

/**
 * Wait for the lock, then for the RAM floor. Resolves { ok: true, release } (or { ok: true, skipped } when the
 * gate does not apply), or { ok: false, code: 75, reason } past the max wait: the caller exits non-zero, never
 * skips the check. Every dependency is injectable for the self-test.
 */
export async function enterApiTypecheckGate({
  env = process.env,
  dir = locksDir(env),
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (line) => console.error(line),
  free = () => freeBytes(),
  floorInfo = () => freeFloor({ env }),
  tryLock = tryLockOnce,
  pollMs = POLL_MS,
  waitLineMs = WAIT_LINE_MS,
} = {}) {
  if (!needsGate(env))
    return { ok: true, skipped: env.CI ? "CI" : "RF_API_TYPECHECK_GATE=off", release: () => {} };
  const lockPath = path.join(dir, LOCK_NAME);
  const { bytes: floor, source: floorSource, notes } = floorInfo();
  for (const n of notes) log(`api-typecheck: note: ${n}; the floor comes from the next source.`);
  const start = now();
  const deadline = start + maxWaitMs(env);
  let lastLine = -Infinity;
  const due = () => now() - lastLine >= waitLineMs;
  const waited = () => Math.round((now() - start) / 1000);

  while (!tryLock(lockPath)) {
    if (env[OWN_SLOT_ENV])
      return {
        ok: false,
        code: LOCK_BUSY_EXIT_CODE,
        reason:
          "api-typecheck: another API type check took the lock first; giving the heavy slot back.",
      };
    if (now() >= deadline) return lockTimedOut(waited(), "the API type-check lock");
    if (due()) {
      log(lockWaitLine(readOwner(lockPath), waited(), lockPath));
      lastLine = now();
    }
    await sleep(pollMs);
  }
  const release = () => releaseLock(lockPath, undefined, GATE_LABEL);

  // Bounded on its own: this runs inside a heavy slot, and every queued job waits while it does.
  let ram;
  try {
    ram = await waitForFloor({
      floor,
      floorSource,
      deadline: Math.min(deadline, now() + ramWaitMs(env)),
      start,
      now,
      sleep,
      log,
      free,
      pollMs,
      waitLineMs,
      what: "",
      knob: RAM_WAIT_ENV,
    });
  } catch (e) {
    release();
    throw e;
  }
  if (!ram.ok) {
    release();
    return ram;
  }
  return { ok: true, release };
}
