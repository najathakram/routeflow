// The verify cap (lead order 2026-11-30, after #4634): at most N whole `npm run verify` runs at once per machine,
// pre-push or manual. The heavy slot caps only verify-turbo's turbo step; the chain before it, the campaign checks
// and the type ratchet ran in every concurrent verify, and the PC went to 0.5 GB free.
//
// The same lock-and-floor design as scripts/lib/api-typecheck-gate.mjs:
//   1. Seat: one of N lockdirs <~/.routeflow/locks>/verify-seat-<i>.lock, taken at the start of verify-chain.mjs.
//      The OWNER is the npm script shell (process.ppid of every chained step: one pid for the whole verify, checked),
//      so the seat covers the whole run and frees itself when that shell exits. A seat whose pid is gone, that
//      predates this boot, or is older than MAX_SEAT_AGE_MS is broken. A second step of the same verify finds its
//      own seat (re-entrant).
//   2. Cap: RF_VERIFY_CAP; `verifyCap` in <heavy-slot dir>/limits.json; else 3. A 4th verify WAITS, printing a line
//      every 30 s naming the running ones, and past RF_VERIFY_CAP_MAX_WAIT_MIN (default 60; 0 = at once) it is
//      REFUSED with exit 75. It never runs alongside.
//   3. Floor: with the seat held, it waits for RF_VERIFY_MIN_FREE_GB / `verifyMinFreeGb`, else
//      min(8 GB, 0.25 x total RAM). A bad value is a note and falls through (scripts/lib/machine-limits.mjs).
// Applies only to `npm run verify` (npm_lifecycle_event=verify); off in CI and with RF_VERIFY_CAP_GATE=off. A
// verify-chain started by a step of a seated verify (a test of verify-chain itself) sees RF_VERIFY_SEAT_HELD and
// takes no second seat.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  freeBytes,
  freeFloorFrom,
  gbText,
  limitsPathFor,
  readMachineLimit,
  wholeIn,
} from "./machine-limits.mjs";
import { bootStamp, pidAlive, sleepSync } from "./mkdir-lock.mjs";

export const SEAT_PREFIX = "verify-seat-";
export const DEFAULT_CAP = 3;
export const MAX_CAP = 16;
export const CAP_ENV = "RF_VERIFY_CAP";
export const CAP_KEY = "verifyCap";
export const FLOOR_ENV = "RF_VERIFY_MIN_FREE_GB";
export const FLOOR_KEY = "verifyMinFreeGb";
export const MAX_DEFAULT_FLOOR_GB = 8;
export const FLOOR_SHARE_OF_TOTAL = 0.25;
export const DEFAULT_MAX_WAIT_MIN = 60;
export const MAX_SEAT_AGE_MS = 4 * 60 * 60_000; // no verify runs this long; a reused pid must not hold a seat forever
export const NO_OWNER_GRACE_MS = 120_000; // a seat with no readable owner (crash mid-write) is broken after this
export const WAIT_LINE_MS = 30_000;
export const POLL_MS = 2_000;
export const SEAT_TIMEOUT_EXIT_CODE = 75;
/** Set by verify-chain for its steps once it holds a seat: a verify-chain a step spawns (its own tests) takes none. */
export const SEAT_HELD_ENV = "RF_VERIFY_SEAT_HELD";

/** True when this run takes a seat: an `npm run verify`, not CI, not switched off, not inside a seated verify. */
export const needsSeat = (env = process.env) =>
  !env.CI &&
  env.RF_VERIFY_CAP_GATE !== "off" &&
  env.npm_lifecycle_event === "verify" &&
  !env[SEAT_HELD_ENV];

/** The machine-wide lock directory: RF_LOCKS_DIR, else ~/.routeflow/locks (shared with the API type-check gate). */
export const locksDir = (env = process.env, home = os.homedir()) =>
  env.RF_LOCKS_DIR || path.join(home, ".routeflow", "locks");

/** The cap: { cap, source, notes }. RF_VERIFY_CAP, limits.json verifyCap, else 3. */
export function verifyCap({ env = process.env, limitsPath = limitsPathFor(env), readFile } = {}) {
  const got = readMachineLimit({
    env,
    envName: CAP_ENV,
    key: CAP_KEY,
    parse: wholeIn(1, MAX_CAP),
    limitsPath,
    ...(readFile ? { readFile } : {}),
  });
  return got.value !== null
    ? { cap: got.value, source: got.source, notes: got.notes }
    : { cap: DEFAULT_CAP, source: `default ${DEFAULT_CAP}`, notes: got.notes };
}

/** The free-RAM floor before a seat runs: { bytes, source, notes }. */
export function verifyFloor({
  env = process.env,
  totalBytes = os.totalmem(),
  limitsPath = limitsPathFor(env),
  readFile,
} = {}) {
  return freeFloorFrom({
    env,
    envName: FLOOR_ENV,
    key: FLOOR_KEY,
    maxGb: MAX_DEFAULT_FLOOR_GB,
    share: FLOOR_SHARE_OF_TOTAL,
    totalBytes,
    limitsPath,
    ...(readFile ? { readFile } : {}),
  });
}

/** The longest a verify waits for a seat or the floor, in ms: RF_VERIFY_CAP_MAX_WAIT_MIN (>= 0), else 60 min. */
export function maxWaitMs(env = process.env) {
  const raw = env.RF_VERIFY_CAP_MAX_WAIT_MIN;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return (Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_WAIT_MIN) * 60_000;
}

const seatPath = (dir, i) => path.join(dir, `${SEAT_PREFIX}${i}.lock`);
const ownerFile = (p) => path.join(p, "owner.json");

function readOwner(p) {
  try {
    const o = JSON.parse(readFileSync(ownerFile(p), "utf8"));
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}

/** Every seat lockdir in `dir`: [{ index, path, owner }]. */
export function readSeats(dir) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = new RegExp(`^${SEAT_PREFIX}(\\d+)\\.lock$`).exec(name);
    if (m)
      out.push({
        index: Number(m[1]),
        path: path.join(dir, name),
        owner: readOwner(path.join(dir, name)),
      });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Why a seat is free to break, or null when it is held. Pure apart from the injected probes. */
export function seatBreakReason(seat, { now, alive, boot, mtimeMs }) {
  const o = seat.owner;
  if (!o) {
    const age = mtimeMs === null ? null : now - mtimeMs;
    return age !== null && age > NO_OWNER_GRACE_MS
      ? "it has no readable owner and is over 2 min old"
      : null;
  }
  if (typeof o.bootAt === "number" && Math.abs(o.bootAt - boot) > 5000)
    return `its holder (pid ${o.pid}) predates this boot`;
  if (alive(o.pid, o.bootAt) === false) return `its holder (pid ${o.pid}) has exited`;
  if (typeof o.at === "number" && now - o.at > MAX_SEAT_AGE_MS)
    return `it is over ${MAX_SEAT_AGE_MS / 3_600_000} h old (no verify runs that long)`;
  return null;
}

/**
 * One attempt: { index, reentrant } when `holder` holds (or now takes) a seat; { busy: [owners] } when `cap` live
 * seats are held by others. Dead seats are broken on the way (only if the owner is still the one judged dead).
 */
export function trySeat({
  dir,
  cap,
  holder,
  now = Date.now,
  alive = pidAlive,
  boot = bootStamp(),
  log = () => {},
}) {
  mkdirSync(dir, { recursive: true });
  const live = [];
  for (const seat of readSeats(dir)) {
    if (
      seat.owner &&
      seat.owner.pid === holder.pid &&
      Math.abs((seat.owner.bootAt ?? boot) - boot) <= 5000
    )
      return { index: seat.index, reentrant: true };
    let mtimeMs = null;
    try {
      mtimeMs = statSync(seat.path).mtimeMs;
    } catch {
      continue; // gone already
    }
    const why = seatBreakReason(seat, { now: now(), alive, boot, mtimeMs });
    if (why) {
      const again = readOwner(seat.path);
      if (seat.owner ? again?.token === seat.owner.token : again === null) {
        rmSync(seat.path, { recursive: true, force: true });
        log(`verify-cap: freed verify seat ${seat.index + 1}: ${why}.`);
      }
      continue;
    }
    live.push(seat);
  }
  if (live.length >= cap) return { busy: live.map((s) => s.owner).filter(Boolean) };
  const taken = new Set(live.map((s) => s.index));
  for (let i = 0; i < cap; i++) {
    if (taken.has(i)) continue;
    const p = seatPath(dir, i);
    try {
      mkdirSync(p);
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    const token = randomUUID();
    try {
      writeFileSync(ownerFile(p), JSON.stringify({ ...holder, token, at: now(), bootAt: boot }));
    } catch (e) {
      rmSync(p, { recursive: true, force: true });
      throw e;
    }
    return { index: i, reentrant: false, path: p, token };
  }
  return { busy: live.map((s) => s.owner).filter(Boolean) };
}

const describe = (o) =>
  `pid ${o.pid}${o.branch ? ` on ${o.branch}` : ""}, since ${new Date(o.at).toISOString().slice(11, 19)}Z`;

/**
 * Take a verify seat, then wait for the RAM floor. Synchronous (verify-chain's main is). Returns
 * { ok: true, index, cap, capSource, reentrant, release } or { ok: true, skipped } or
 * { ok: false, code: 75, reason } (the caller exits with `code`: refused, never skipped).
 */
export function enterVerifySeat({
  env = process.env,
  dir = locksDir(env),
  holder = { pid: process.ppid, cwd: process.cwd() },
  now = Date.now,
  sleep = sleepSync,
  log = (line) => console.error(line),
  free = () => freeBytes(),
  capInfo = () => verifyCap({ env }),
  floorInfo = () => verifyFloor({ env }),
  alive = pidAlive,
  pollMs = POLL_MS,
  waitLineMs = WAIT_LINE_MS,
} = {}) {
  if (!needsSeat(env)) {
    const skipped = env.CI
      ? "CI"
      : env.RF_VERIFY_CAP_GATE === "off"
        ? "RF_VERIFY_CAP_GATE=off"
        : env[SEAT_HELD_ENV]
          ? `inside a seated verify (${SEAT_HELD_ENV}=${env[SEAT_HELD_ENV]})`
          : "not an `npm run verify`";
    return { ok: true, skipped, release: () => {} };
  }
  const { cap, source: capSource, notes: capNotes } = capInfo();
  for (const n of capNotes) log(`verify-cap: note: ${n}; the cap comes from the next source.`);
  const start = now();
  const deadline = start + maxWaitMs(env);
  const waited = () => Math.round((now() - start) / 1000);
  let lastLine = -Infinity;
  const due = () => now() - lastLine >= waitLineMs;

  let got;
  for (;;) {
    got = trySeat({ dir, cap, holder, now, alive, log });
    if (!got.busy) break;
    const running = got.busy.map(describe).join("; ");
    if (now() >= deadline)
      return {
        ok: false,
        code: SEAT_TIMEOUT_EXIT_CODE,
        reason:
          `verify-cap: REFUSED: ${got.busy.length} verifies are already running on this machine (cap ${cap}, ${capSource}): ` +
          `${running}. Waited ${waited()} s. Retry when one finishes (RF_VERIFY_CAP_MAX_WAIT_MIN sets the wait). Exit ${SEAT_TIMEOUT_EXIT_CODE}.`,
      };
    if (due()) {
      log(
        `verify-cap: waiting for a verify seat: ${got.busy.length} of ${cap} in use (${capSource}): ${running}. Waited ${waited()} s. Seats: ${dir}`,
      );
      lastLine = now();
    }
    sleep(pollMs);
  }
  const release = () => {
    if (!got.path) return; // re-entrant: the first step of this verify owns the seat
    const o = readOwner(got.path);
    if (o?.token === got.token) rmSync(got.path, { recursive: true, force: true });
  };
  if (got.reentrant)
    return { ok: true, index: got.index, cap, capSource, reentrant: true, release };

  const { bytes: floor, source: floorSource, notes: floorNotes } = floorInfo();
  for (const n of floorNotes) log(`verify-cap: note: ${n}; the floor comes from the next source.`);
  lastLine = -Infinity;
  for (let f = free(); f < floor; f = free()) {
    if (now() >= deadline) {
      release();
      return {
        ok: false,
        code: SEAT_TIMEOUT_EXIT_CODE,
        reason: `verify-cap: REFUSED: waited ${waited()} s for ${gbText(floor)} GB of free RAM (${floorSource}); ${gbText(f)} GB free. Exit ${SEAT_TIMEOUT_EXIT_CODE}.`,
      };
    }
    if (due()) {
      log(
        `verify-cap: waiting for free RAM: ${gbText(f)} GB free, the floor is ${gbText(floor)} GB (${floorSource}). Waited ${waited()} s.`,
      );
      lastLine = now();
    }
    sleep(pollMs);
  }
  return { ok: true, index: got.index, cap, capSource, reentrant: false, release };
}
