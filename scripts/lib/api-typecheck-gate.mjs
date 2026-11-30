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
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseVmStat, resolveDir } from "./heavy-slot.mjs";
import { acquireLock, ownerPath, releaseLock } from "./mkdir-lock.mjs";
import { readFileSync } from "node:fs";

export const LOCK_NAME = "api-typecheck.lock";
export const MAX_DEFAULT_FLOOR_GB = 12;
export const FLOOR_SHARE_OF_TOTAL = 0.4;
export const FLOOR_ENV = "RF_TYPECHECK_MIN_FREE_GB";
export const LIMITS_FILE = "limits.json";
export const LIMITS_KEY = "typecheckMinFreeGb";
export const WAIT_LINE_MS = 30_000;
export const POLL_MS = 2_000;
export const DEFAULT_MAX_WAIT_MIN = 180;
export const GATE_TIMEOUT_EXIT_CODE = 75;
export const GATE_LABEL = Object.freeze({
  prefix: "api-typecheck",
  holder: "another API type check",
});
const GB = 1024 ** 3;

/** True when the gate applies: not CI, not switched off. */
export const needsGate = (env = process.env) => !env.CI && env.RF_API_TYPECHECK_GATE !== "off";

/** The machine-wide lock directory: RF_LOCKS_DIR, else ~/.routeflow/locks. */
export const locksDir = (env = process.env, home = os.homedir()) =>
  env.RF_LOCKS_DIR || path.join(home, ".routeflow", "locks");

const asGb = (raw) => {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * This machine's free-RAM floor: { bytes, source, notes }. First valid of: the env var, the machine-local
 * limits.json, then min(12 GB, 0.4 x total). A present but bad value adds a note and falls through, never blocks.
 */
export function freeFloor({
  env = process.env,
  totalBytes = os.totalmem(),
  limitsPath = path.join(resolveDir(env), LIMITS_FILE),
  readFile = (f) => readFileSync(f, "utf8"),
} = {}) {
  const notes = [];
  const raw = env[FLOOR_ENV];
  if (raw !== undefined && raw !== "") {
    const n = asGb(raw);
    if (n !== null) return { bytes: n * GB, source: `${FLOOR_ENV}=${raw}`, notes };
    notes.push(`${FLOOR_ENV}="${raw}" is not a number of GB >= 0; ignored`);
  }
  let text = null;
  try {
    text = readFile(limitsPath);
  } catch {
    /* no machine-local limits file: the default */
  }
  if (text !== null) {
    let cfg;
    try {
      cfg = JSON.parse(text);
    } catch {
      notes.push(`${limitsPath} is not valid JSON; ignored`);
    }
    if (cfg && typeof cfg === "object" && LIMITS_KEY in cfg) {
      const n = asGb(cfg[LIMITS_KEY]);
      if (n !== null) return { bytes: n * GB, source: `${limitsPath} ${LIMITS_KEY}`, notes };
      notes.push(
        `${limitsPath} ${LIMITS_KEY}=${JSON.stringify(cfg[LIMITS_KEY])} is not a number of GB >= 0; ignored`,
      );
    }
  }
  const share = FLOOR_SHARE_OF_TOTAL * totalBytes;
  const bytes = Math.min(MAX_DEFAULT_FLOOR_GB * GB, share);
  return {
    bytes,
    source: `default min(${MAX_DEFAULT_FLOOR_GB} GB, ${FLOOR_SHARE_OF_TOTAL} x ${gb(totalBytes)} GB total)`,
    notes,
  };
}

/** The longest the gate waits, in ms: RF_API_TYPECHECK_MAX_WAIT_MIN when a positive number, else 180 min. */
export function maxWaitMs(env = process.env) {
  const n = Number(env.RF_API_TYPECHECK_MAX_WAIT_MIN);
  return (Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_WAIT_MIN) * 60_000;
}

/** Free bytes now. On darwin, reclaimable pages count as free (vm_stat), as the heavy slot reads it. */
export function freeBytes({ freemem = os.freemem, platform = process.platform, vmStat } = {}) {
  let free = freemem();
  if (platform === "darwin") {
    try {
      const text = vmStat ? vmStat() : execFileSync("vm_stat", { encoding: "utf8", timeout: 5000 });
      free = parseVmStat(text) ?? free;
    } catch {
      /* keep os.freemem() */
    }
  }
  return free;
}

const gb = (bytes) => (bytes / GB).toFixed(1);

function readOwner(lockPath) {
  try {
    return JSON.parse(readFileSync(ownerPath(lockPath), "utf8"));
  } catch {
    return null;
  }
}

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
  const timedOut = (what) => ({
    ok: false,
    code: GATE_TIMEOUT_EXIT_CODE,
    reason: `api-typecheck: gave up after ${waited()} s waiting for ${what}; the type check did NOT run (exit ${GATE_TIMEOUT_EXIT_CODE}).`,
  });

  while (!tryLock(lockPath)) {
    if (now() >= deadline) return timedOut("the API type-check lock");
    if (due()) {
      const o = readOwner(lockPath);
      const who = o?.pid
        ? `pid ${o.pid}, started ${new Date(o.at).toISOString()}`
        : "a holder with no owner stamp yet";
      log(
        `api-typecheck: waiting for the API type check already running (${who}); one runs at a time per machine. Waited ${waited()} s. Lock: ${lockPath}`,
      );
      lastLine = now();
    }
    await sleep(pollMs);
  }
  const release = () => releaseLock(lockPath, undefined, GATE_LABEL);

  lastLine = -Infinity;
  for (let f = free(); f < floor; f = free()) {
    if (now() >= deadline) {
      release();
      return timedOut(`${gb(floor)} GB of free RAM`);
    }
    if (due()) {
      log(
        `api-typecheck: waiting for free RAM: ${gb(f)} GB free, the floor is ${gb(floor)} GB (${floorSource}). Waited ${waited()} s.`,
      );
      lastLine = now();
    }
    await sleep(pollMs);
  }
  return { ok: true, release };
}
