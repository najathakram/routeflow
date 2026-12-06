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
//   2. Cap: RF_VERIFY_CAP; `verifyCap` in <heavy-slot dir>/limits.json; else 3. A 4th verify WAITS in the FIFO seat
//      queue, printing a line every 30 s naming the running ones. Once its queue place has not improved for
//      RF_VERIFY_CAP_MAX_WAIT_MIN (default 60; 0 = at once) it is REFUSED with exit 75; a waiter still moving up keeps
//      waiting (12-02). It never runs alongside.
//   3. Floor: with the seat held, it waits for RF_VERIFY_MIN_FREE_GB / `verifyMinFreeGb`, else
//      min(8 GB, 0.25 x total RAM). A bad value is a note and falls through (scripts/lib/machine-limits.mjs).
// Applies only to `npm run verify` (npm_lifecycle_event=verify), and is off in CI.
// Entered by the FIRST step, `campaign-check --freshness-only` (it runs turbo's dry-run), and again by verify-chain
// (re-entrant, same shell), so no step of a verify runs before its seat (R-492 LOW 2; the package.json verify string
// itself is pinned by app specs and stays as it is).
// Opt-outs are LOUD (R-492 LOW 1): RF_VERIFY_CAP_GATE=off prints one stderr line and appends one line to
// <git dir>/skip-verify.log (the SKIP_VERIFY audit log, same shape), once per verify. RF_VERIFY_SEAT_HELD, which
// verify-chain hands its steps so a verify-chain they spawn (its own tests) takes no second seat, is
// "<seat>:<pid>:<token>" and counts only while that seat is held by that live pid with that token; any other value
// (one inherited from a long-lived shell) is ignored out loud and the run takes its own seat.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
import { listProcesses, pushGone, pushWatchFor } from "./push-watch.mjs";
import { PRIORITY_AGE_CAP_MS, heldSlotFor } from "./heavy-slot.mjs";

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

/** The SKIP_VERIFY audit log in the git dir (.husky/pre-push, scripts/skip-verify-audit.mjs); the opt-out goes there. */
export const AUDIT_LOG_NAME = "skip-verify.log";

/** True when this run takes a seat: an `npm run verify`, not CI, not switched off. */
export const needsSeat = (env = process.env) =>
  !env.CI && env.RF_VERIFY_CAP_GATE !== "off" && env.npm_lifecycle_event === "verify";

/** RF_VERIFY_SEAT_HELD's value for a held seat: "<seat>:<pid>:<token>" (seat is 1-based). */
export const seatMarker = (index, pid, token) => `${index + 1}:${pid}:${token}`;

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

/**
 * The longest a verify waits WITHOUT PROGRESS, in ms: RF_VERIFY_CAP_MAX_WAIT_MIN (>= 0), else 60 min. The seat wait
 * restarts each time this waiter moves up the queue; the RAM-floor wait gets the same span once seated.
 */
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

// FIFO seat queue (lead 2026-12-01: a re-push waited 105 min while later waiters took seats). A waiter writes a ticket
// <dir>/verify-seat-queue/<zero-padded enqueue ms>-<pid>-<rand>.json and takes a free seat only when its rank among the
// live tickets is below the number of free seats. Grant order: priority tickets (RF_HEAVY_SLOT_PRIORITY=high, the same
// switch as the heavy-slot queue) first, then the rest, FIFO within each; a normal ticket queued over
// PRIORITY_AGE_CAP_MS ago joins the priority group. A ticket whose pid exited, that predates this boot, or whose
// heartbeat is over TICKET_STALE_MS old is reaped. Only waiters running this code write tickets.
export const SEAT_QUEUE_DIR = "verify-seat-queue";

// Seat-lock race (lead 2026-12-01 ~10:05Z: five pushes refused at once with "EPERM ... verify-seat-2.lock" after a
// dead holder's seat was freed). On Windows a directory that another process is deleting or creating answers
// mkdir/rm/write with EPERM or EBUSY (and ENOTEMPTY / ENOENT mid-delete). Those mean "someone else is on that seat
// right now": try the next seat or wait. They are never a verify failure. EACCES is NOT one (R-661): libuv maps the
// Windows sharing and delete-pending races to EBUSY / EPERM, so EACCES is a real permission fault and fails at once.
export const SEAT_RACE_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "ENOENT"]);
export const isSeatRace = (e) => SEAT_RACE_CODES.has(e?.code);
/** rm that loses a race quietly (true when the path is gone afterwards or someone else holds it). */
function quietRm(p, opts = { force: true }) {
  try {
    rmSync(p, opts);
  } catch (e) {
    if (!isSeatRace(e)) throw e;
  }
}
export const TICKET_STALE_MS = 120_000;
const queueDirOf = (dir) => path.join(dir, SEAT_QUEUE_DIR);

/** Ticket file name: sorts lexicographically == by enqueue time. */
export const seatTicketName = (ms, pid, rand) =>
  `${String(ms).padStart(15, "0")}-${pid}-${rand}.json`;

/** Live tickets in grant order ([{ name, pid, branch, at, priority }]); dead or stale ones are removed on the way. */
export function readSeatQueue(
  dir,
  { now = Date.now(), alive = pidAlive, boot = bootStamp() } = {},
) {
  let names = [];
  try {
    names = readdirSync(queueDirOf(dir));
  } catch {
    return [];
  }
  const live = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const file = path.join(queueDirOf(dir), name);
    let t = null;
    try {
      t = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // Being written, or broken: not counted. A crash or reboot mid-write leaves a ticket of NUL bytes that never
      // parses (B1606), so one last written before this boot or over TICKET_STALE_MS ago is reaped; a live writer
      // rewrites its ticket every 30 s, so its mtime is always fresh.
      let mtimeMs = null;
      try {
        mtimeMs = statSync(file).mtimeMs;
      } catch {
        continue; // gone already
      }
      if (mtimeMs < boot - 5000 || now - mtimeMs > TICKET_STALE_MS) quietRm(file);
      continue;
    }
    const stale =
      !t ||
      typeof t.pid !== "number" ||
      (typeof t.bootAt === "number" && Math.abs(t.bootAt - boot) > 5000) ||
      alive(t.pid, t.bootAt) === false ||
      // An orphan's own pid (its npm script shell) lives on after its push is stopped (push-watch.mjs).
      pushGone(t.watch, (pid) => alive(pid, t.bootAt)) ||
      now - (t.heartbeatAt ?? t.at ?? 0) > TICKET_STALE_MS;
    if (stale) quietRm(file);
    else live.push({ ...t, name });
  }
  const first = (t) => grantsFirst(t, now);
  return [...live.filter(first), ...live.filter((t) => !first(t))];
}

/** A ticket in the priority group: RF_HEAVY_SLOT_PRIORITY=high, or queued over PRIORITY_AGE_CAP_MS ago. */
const grantsFirst = (t, now) => t.priority === "high" || now - t.at > PRIORITY_AGE_CAP_MS;

// Seat-jump log (lead 2026-12-01, F-SEAT-3 (c)): a tree without this FIFO code (pre-#4734) takes a free seat without
// queueing, ahead of every waiter. Seats taken through the gate carry their queue `ticket` in owner.json. A waiter that
// sees a seat taken AFTER it queued, by a holder with no `ticket` whose pid it never saw in the queue (so a #4734-era
// tree, which queues but records no ticket field, is not counted), writes one record per seat:
// <dir>/verify-seat-jumps/<15-digit at>-<token8>.json = { at, pid, branch, cwd, jumpedHead, observedBy }. The name is
// fixed by the seat, so an exclusive create records each jump once however many waiters see it. Records older than
// JUMP_KEEP_MS are pruned when a new one is written. `heavy-slot status` prints the count.
export const SEAT_JUMP_DIR = "verify-seat-jumps";
export const JUMP_KEEP_MS = 7 * 86_400_000;
const jumpDirOf = (dir) => path.join(dir, SEAT_JUMP_DIR);

/** Every jump record, oldest first ([{ name, at, pid, branch, cwd, jumpedHead, observedBy }]). */
export function readSeatJumps(dir) {
  let names = [];
  try {
    names = readdirSync(jumpDirOf(dir));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    try {
      const j = JSON.parse(readFileSync(path.join(jumpDirOf(dir), name), "utf8"));
      if (j && typeof j.at === "number") out.push({ ...j, name });
    } catch {
      /* being written, or broken: not counted */
    }
  }
  return out;
}

/** Record one jump; true only for the call that created the record. Never throws (a log must not fail a verify). */
function recordSeatJump(dir, jump, now) {
  const jd = jumpDirOf(dir);
  const name = `${String(jump.at).padStart(15, "0")}-${String(jump.token ?? jump.pid).slice(0, 8)}.json`;
  const { token: _token, ...record } = jump;
  try {
    mkdirSync(jd, { recursive: true });
    writeFileSync(path.join(jd, name), JSON.stringify(record), { flag: "wx" });
  } catch {
    return false; // EEXIST: another waiter recorded it first
  }
  for (const old of readSeatJumps(dir))
    if (now - old.at > JUMP_KEEP_MS) quietRm(path.join(jd, old.name));
  return true;
}

const describeJump = (j) =>
  `pid ${j.pid}${j.branch ? ` on ${j.branch}` : ""}${j.cwd ? ` (${j.cwd})` : ""} at ` +
  `${new Date(j.at).toISOString().slice(11, 19)}Z` +
  (j.jumpedHead
    ? `, ahead of pid ${j.jumpedHead.pid}${j.jumpedHead.branch ? ` on ${j.jumpedHead.branch}` : ""}`
    : "");

/** `heavy-slot status` seat section: live holders, then the queue in grant order with each waiter's position. */
export function formatSeatStatus({ dir, cap, capSource, now = Date.now(), alive = pidAlive }) {
  const boot = bootStamp();
  const held = readSeats(dir).filter((s) => {
    let mtimeMs = null;
    try {
      mtimeMs = statSync(s.path).mtimeMs;
    } catch {
      return false;
    }
    return !seatBreakReason(s, { now, alive, boot, mtimeMs });
  });
  const lines = [`verify seats: ${held.length} of ${cap} held (${capSource}); seats: ${dir}`];
  for (const s of held)
    lines.push(`  seat ${s.index + 1}: ${s.owner ? describe(s.owner) : "owner unreadable"}`);
  const q = readSeatQueue(dir, { now, alive, boot });
  q.forEach((t, i) =>
    lines.push(
      `seat queue ${i + 1} of ${q.length}: pid ${t.pid}${t.branch ? ` on ${t.branch}` : ""}, ` +
        `waiting ${((now - t.at) / 60_000).toFixed(1)} min${grantsFirst(t, now) ? " (priority)" : ""}`,
    ),
  );
  const jumps = readSeatJumps(dir);
  const label = "verify seat jumps (holders with no queue ticket)";
  if (!jumps.length) lines.push(`${label}: none`);
  else {
    const day = jumps.filter((j) => now - j.at <= 86_400_000).length;
    lines.push(
      `${label}: ${day} in the last 24 h, ${jumps.length} total; last: ${describeJump(jumps.at(-1))}; ` +
        `records: ${jumpDirOf(dir)}`,
    );
  }
  return lines.join("\n");
}

/**
 * One attempt: { index, reentrant } when `holder` holds (or now takes) a seat; { busy: [owners] } when `cap` live
 * seats are held by others, or when `admit(freeSeats)` says waiters ahead in the queue get the free ones first
 * ({ busy, queued: true }). Dead seats are broken on the way (only if the owner is still the one judged dead).
 */
export function trySeat({
  dir,
  cap,
  holder,
  now = Date.now,
  alive = pidAlive,
  boot = bootStamp(),
  log = () => {},
  admit = () => true,
  fs = SEAT_FS,
}) {
  mkdirSync(dir, { recursive: true });
  const live = [];
  for (const seat of readSeats(dir)) {
    if (
      seat.owner &&
      seat.owner.pid === holder.pid &&
      Math.abs((seat.owner.bootAt ?? boot) - boot) <= 5000
    )
      return { index: seat.index, reentrant: true, token: seat.owner.token };
    let mtimeMs = null;
    try {
      mtimeMs = statSync(seat.path).mtimeMs;
    } catch {
      continue; // gone already
    }
    const why = seatBreakReason(seat, { now: now(), alive, boot, mtimeMs });
    if (why) {
      if (breakSeat(seat, { fs })) log(`verify-cap: freed verify seat ${seat.index + 1}: ${why}.`);
      continue;
    }
    live.push(seat);
  }
  if (live.length >= cap) return { busy: live.map((s) => s.owner).filter(Boolean) };
  if (!admit(cap - live.length))
    return { busy: live.map((s) => s.owner).filter(Boolean), queued: true };
  const taken = new Set(live.map((s) => s.index));
  for (let i = 0; i < cap; i++) {
    if (taken.has(i)) continue;
    const p = seatPath(dir, i);
    try {
      fs.mkdir(p);
    } catch (e) {
      if (e.code === "EEXIST" || isSeatRace(e)) continue; // taken, or mid-delete by another waiter
      throw e;
    }
    const token = randomUUID();
    try {
      fs.writeFile(ownerFile(p), JSON.stringify({ ...holder, token, at: now(), bootAt: boot }));
    } catch (e) {
      quietRm(p, { recursive: true, force: true });
      if (isSeatRace(e)) continue;
      throw e;
    }
    return { index: i, reentrant: false, path: p, token };
  }
  return { busy: live.map((s) => s.owner).filter(Boolean) };
}

/** The fs calls a seat attempt makes; tests swap one to force the Windows race codes. */
export const SEAT_FS = Object.freeze({
  mkdir: (p) => mkdirSync(p),
  writeFile: (p, text) => writeFileSync(p, text),
  rename: (a, b) => renameSync(a, b),
});

/**
 * Break a dead seat atomically: rename it to a unique tombstone (only one waiter can win the rename), check the
 * tombstone still holds the owner judged dead, then delete it. If a fresh holder took the seat in between, it is
 * renamed back. True when this call freed the seat; a lost race is false, never an error.
 */
function breakSeat(seat, { fs = SEAT_FS } = {}) {
  const tomb = `${seat.path}.broken-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.rename(seat.path, tomb);
  } catch (e) {
    if (isSeatRace(e) || e.code === "EEXIST") return false; // another waiter is breaking it
    throw e;
  }
  const got = readOwner(tomb);
  const same = seat.owner ? got?.token === seat.owner.token : got === null;
  if (!same) {
    try {
      fs.rename(tomb, seat.path); // a fresh holder's seat: give it back
    } catch {
      /* the slot was re-taken meanwhile; the fresh holder's release is a token-checked no-op */
    }
    return false;
  }
  quietRm(tomb, { recursive: true, force: true });
  return true;
}

/**
 * The seat a parent verify holds, from RF_VERIFY_SEAT_HELD: null when unset; { held: true, seat } when that seat is
 * held by that live pid with that token; else { held: false, note } (an inherited or stale value: ignored, loudly).
 */
export function heldSeatFromEnv(env, dir, { alive = pidAlive } = {}) {
  const raw = env[SEAT_HELD_ENV];
  if (!raw) return null;
  const ignored = (why) => ({
    held: false,
    note: `verify-cap: ${SEAT_HELD_ENV}="${raw}" ${why}; ignored, this verify takes its own seat.`,
  });
  const m = /^(\d+):(\d+):(\S+)$/.exec(raw);
  if (!m) return ignored("is not <seat>:<pid>:<token>");
  const [seat, pid, token] = [Number(m[1]), Number(m[2]), m[3]];
  const o = seat >= 1 ? readOwner(seatPath(dir, seat - 1)) : null;
  if (!o) return ignored(`names seat ${seat}, which nobody holds`);
  if (o.pid !== pid || o.token !== token)
    return ignored(`does not match seat ${seat}'s holder (pid ${o.pid})`);
  if (alive(pid, o.bootAt) === false) return ignored(`names pid ${pid}, which has exited`);
  return { held: true, seat };
}

const gitOut = (cwd, args) => {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
};

/** <git dir>/skip-verify.log for `cwd` (per worktree, as the pre-push hook resolves it), or null outside git. */
export function auditLogFor(cwd = process.cwd()) {
  const gitDir = gitOut(cwd, ["rev-parse", "--absolute-git-dir"]);
  return gitDir ? path.join(gitDir, AUDIT_LOG_NAME) : null;
}

/** RF_VERIFY_CAP_GATE=off: one stderr line and one audit line per verify (keyed on the holder pid, within 4 h). */
function recordOptOut({ holder, auditLog, gitHead, now, log }) {
  const reason = `verify-cap: RF_VERIFY_CAP_GATE=off, no seat and no RAM floor (holder pid ${holder.pid})`;
  let text = "";
  try {
    text = auditLog ? readFileSync(auditLog, "utf8") : "";
  } catch {
    /* no log yet */
  }
  const seen = text.split("\n").some((l) => {
    if (!l.endsWith(reason)) return false;
    const at = Date.parse(l.split(" | ")[0]);
    return Number.isFinite(at) && now() - at < MAX_SEAT_AGE_MS;
  });
  if (seen) return; // an earlier step of this same verify already said it
  let where = "NOT logged: no git dir here";
  if (auditLog) {
    try {
      mkdirSync(path.dirname(auditLog), { recursive: true });
      const stamp = new Date(now()).toISOString();
      appendFileSync(
        auditLog,
        `${stamp} | ${holder.branch || "?"} | ${gitHead(holder.cwd) || "?"} | docs-only=no | ${reason}\n`,
      );
      where = `logged to ${auditLog}`;
    } catch (e) {
      where = `NOT logged (${e.message})`;
    }
  }
  log(
    `verify-cap: RF_VERIFY_CAP_GATE=off: this verify runs with NO seat and NO RAM floor (holder pid ${holder.pid}); ${where}.`,
  );
}

const describe = (o) =>
  `pid ${o.pid}${o.branch ? ` on ${o.branch}` : ""}, since ${new Date(o.at).toISOString().slice(11, 19)}Z`;

/**
 * Take a verify seat, then wait for the RAM floor. Synchronous (verify-chain's main is). Returns
 * { ok: true, index, cap, capSource, reentrant, marker, release } or { ok: true, skipped } or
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
  auditLog, // default: <git dir of holder.cwd>/skip-verify.log, resolved only when the gate is off
  gitHead = (cwd) => gitOut(cwd ?? process.cwd(), ["rev-parse", "--short", "HEAD"]),
  // A6: the live heavy-slot hold this verify was started inside (RF_HEAVY_SLOT_TOKEN), or null.
  outerSlot = () => heldSlotFor(env),
  fs = SEAT_FS,
  // Waiters woken by the same freed seat must not retry in lockstep (the 10:05Z EPERM burst): up to half a poll.
  jitter = () => Math.floor(Math.random() * (pollMs / 2)),
  // The `git push` that started this verify ({ watch, how }, push-watch.mjs). Read once, at the first wait.
  pushWatch = () => pushWatchFor({ startPid: holder.pid, processes: listProcesses() }),
} = {}) {
  if (!needsSeat(env)) {
    const skipped = env.CI
      ? "CI"
      : env.RF_VERIFY_CAP_GATE === "off"
        ? "RF_VERIFY_CAP_GATE=off"
        : "not an `npm run verify`";
    if (skipped === "RF_VERIFY_CAP_GATE=off" && env.npm_lifecycle_event === "verify")
      recordOptOut({
        holder,
        auditLog: auditLog === undefined ? auditLogFor(holder.cwd) : auditLog,
        gitHead,
        now,
        log,
      });
    return { ok: true, skipped, release: () => {} };
  }
  const parent = heldSeatFromEnv(env, dir, { alive });
  if (parent?.held)
    return {
      ok: true,
      skipped: `inside a seated verify (seat ${parent.seat})`,
      marker: env[SEAT_HELD_ENV],
      release: () => {},
    };
  if (parent) log(parent.note);
  // The cap is read again on every pass of the wait (below): a waiter that read it once kept the old cap for its
  // whole wait. 12-02: limits.json went from 4 to 6 seats while the queue head waited; it saw "4 of 4" and never
  // took seat 5 or 6, and every later waiter stood behind it.
  const firstCap = capInfo();
  let { cap, source: capSource } = firstCap;
  for (const n of firstCap.notes)
    log(`verify-cap: note: ${n}; the cap comes from the next source.`);
  const start = now();
  // The seat wait is a NO-PROGRESS timeout (lead 2026-12-02): it ends only when this waiter's place in the queue
  // has not improved for the whole wait. A fixed deadline from enqueue refused every waiter past about position 5
  // of a 15-deep queue (4 seats held 20-60 min each), and the retry started again at the back.
  const maxWait = maxWaitMs(env);
  let movedAt = start;
  // Progress is ONLY a move past a waiter that queued BEFORE this one (R-879): the fewest FIFO-earlier tickets ahead
  // seen so far. A ticket that joins ahead later (priority) and leaves again restores the place without a move, so
  // it never restarts the wait, and a steady priority stream cannot keep a waiter queued without bound.
  let fewestEarlier = Infinity;
  const waited = () => Math.round((now() - start) / 1000);
  let lastLine = -Infinity;
  const due = () => now() - lastLine >= waitLineMs;

  // FIFO ticket, written before the first try so two arrivals at once are ordered by enqueue time.
  const boot = bootStamp();
  const qdir = queueDirOf(dir);
  const enqueuedAt = now();
  const ticketName = seatTicketName(enqueuedAt, holder.pid, randomUUID().slice(0, 8));
  const ticketPath = path.join(qdir, ticketName);
  const priority = env.RF_HEAVY_SLOT_PRIORITY === "high" ? { priority: "high" } : {};
  // Filled at the first wait (a seat free at once never reads the process table): the push this verify serves.
  let watch = [];
  let watchRead = false;
  const beat = () =>
    writeFileSync(
      ticketPath,
      JSON.stringify({
        pid: holder.pid,
        branch: holder.branch,
        at: enqueuedAt,
        heartbeatAt: now(),
        bootAt: boot,
        ...priority,
        ...(watch.length ? { watch } : {}),
      }),
    );
  mkdirSync(qdir, { recursive: true });
  beat();
  const dropTicket = () => {
    quietRm(ticketPath);
    process.off("exit", dropTicket);
  };
  process.on("exit", dropTicket);
  const queuedPids = new Set(); // every pid this waiter has seen in the queue (seat-jump log)
  const readQueue = () => {
    const q = readSeatQueue(dir, { now: now(), alive, boot });
    for (const t of q) queuedPids.add(t.pid);
    return q;
  };
  const position = () => {
    const q = readQueue();
    const rank = q.findIndex((t) => t.name === ticketName);
    // Ticket names sort by enqueue time, so `name < ticketName` is "queued before this waiter".
    const earlierAhead =
      rank === -1 ? -1 : q.slice(0, rank).filter((t) => t.name < ticketName).length;
    return { rank, total: q.length, earlierAhead };
  };
  // A seat taken after this waiter queued, by a holder with no ticket that never queued: a jump (SEAT_JUMP_DIR).
  const noteJumps = (owners) => {
    const q = readQueue();
    for (const o of owners) {
      if (o.ticket || typeof o.at !== "number" || o.at <= enqueuedAt || queuedPids.has(o.pid))
        continue;
      const head = q[0] ? { pid: q[0].pid, branch: q[0].branch, name: q[0].name } : null;
      const jump = {
        at: o.at,
        pid: o.pid,
        branch: o.branch,
        cwd: o.cwd,
        token: o.token,
        jumpedHead: head,
      };
      if (recordSeatJump(dir, { ...jump, observedBy: holder.pid }, now()))
        log(
          `verify-cap: seat jump: ${describeJump(jump)}${head ? " (the queue head)" : ""}: it took a verify seat with no queue ticket. ` +
            `Its tree predates the FIFO seat queue (#4734); merge master into it. Logged to ${jumpDirOf(dir)}.`,
        );
    }
  };
  // Admitted only when fewer live waiters are ahead than there are free seats.
  const admit = (freeSeats) => {
    const { rank, total } = position();
    if (rank !== -1) return rank < freeSeats;
    beat(); // our ticket was reaped (a long sleep): re-enter at the back
    return total < freeSeats;
  };

  let got;
  const rereadCap = () => {
    const next = capInfo();
    if (next.cap !== cap)
      log(`verify-cap: cap changed while waiting: ${cap} -> ${next.cap} (${next.source}).`);
    ({ cap, source: capSource } = next);
  };
  for (let pass = 0; ; pass++) {
    if (pass) rereadCap();
    try {
      // The seat records its queue ticket, so a waiter can tell a FIFO holder from one that never queued.
      got = trySeat({
        dir,
        cap,
        holder: { ...holder, ticket: ticketName },
        now,
        alive,
        log,
        admit,
        fs,
      });
    } catch (e) {
      dropTicket(); // every seat race is handled inside trySeat; anything else is a real failure
      throw e;
    }
    if (!got.busy) break;
    noteJumps(got.busy);
    const running = got.busy.map(describe).join("; ") || "none";
    const ahead = got.queued ? "; waiters ahead in the seat queue get the free seat(s) first" : "";
    // A6 lock order is seat, then heavy slot. A verify started inside a heavy-slot hold must not wait for a seat:
    // the seat holders queue for that same slot, so the wait idles it until the cap (60 min, seen 12-01).
    const outer = outerSlot();
    if (outer) {
      dropTicket();
      return {
        ok: false,
        code: SEAT_TIMEOUT_EXIT_CODE,
        reason:
          `verify-cap: REFUSED (lock order): this verify runs inside the heavy-slot hold "${outer.label}" ` +
          `(pid ${outer.pid}) and no verify seat is free for it (cap ${cap}, ${capSource}): ${running}${ahead}. Waiting would ` +
          "keep that slot idle while the seat holders queue for it. Push with a bare `git push` (the pre-push " +
          `verify takes its own seat, then its own slot). Exit ${SEAT_TIMEOUT_EXIT_CODE}.`,
      };
    }
    if (!watchRead) {
      watchRead = true;
      try {
        watch = pushWatch().watch ?? [];
      } catch {
        watch = []; // never block a verify on the process table
      }
      if (watch.length) beat();
    }
    if (pushGone(watch, (pid) => alive(pid, boot))) {
      dropTicket();
      return {
        ok: false,
        code: SEAT_TIMEOUT_EXIT_CODE,
        reason:
          `verify-cap: STOPPED: the git push this verify was started for is gone (pid ${watch.map((w) => w.pid).join(", ")}), ` +
          `so its queue ticket is dropped after ${waited()} s. Nothing was pushed. Exit ${SEAT_TIMEOUT_EXIT_CODE}.`,
      };
    }
    const { rank, total, earlierAhead } = position();
    if (earlierAhead !== -1 && earlierAhead < fewestEarlier) {
      if (fewestEarlier !== Infinity) movedAt = now(); // moved past an earlier waiter: the wait starts again
      fewestEarlier = earlierAhead;
    }
    if (now() - movedAt >= maxWait) {
      dropTicket();
      return {
        ok: false,
        code: SEAT_TIMEOUT_EXIT_CODE,
        reason:
          `verify-cap: REFUSED: ${got.busy.length} verifies are already running on this machine (cap ${cap}, ${capSource}): ` +
          `${running}${ahead}. Waited ${waited()} s, no move in the seat queue for ${Math.round((now() - movedAt) / 1000)} s` +
          `${rank === -1 ? "" : ` (position ${rank + 1} of ${total})`}. Retry when one finishes ` +
          `(RF_VERIFY_CAP_MAX_WAIT_MIN sets the wait without progress). Exit ${SEAT_TIMEOUT_EXIT_CODE}.`,
      };
    }
    if (due()) {
      beat(); // heartbeat every wait line (30 s), well inside TICKET_STALE_MS
      const where = rank === -1 ? "" : `; queue position ${rank + 1} of ${total}`;
      log(
        `verify-cap: waiting for a verify seat: ${got.busy.length} of ${cap} in use (${capSource}): ${running}${where}. Waited ${waited()} s. Seats: ${dir}`,
      );
      lastLine = now();
    }
    sleep(pollMs + jitter());
  }
  dropTicket(); // seated (or re-entrant): out of the queue before the RAM-floor wait
  const release = () => {
    if (!got.path) return; // re-entrant: the first step of this verify owns the seat
    const o = readOwner(got.path);
    if (o?.token === got.token) quietRm(got.path, { recursive: true, force: true });
  };
  const marker = seatMarker(got.index, holder.pid, got.token);
  if (got.reentrant)
    return { ok: true, index: got.index, cap, capSource, reentrant: true, marker, release };

  const { bytes: floor, source: floorSource, notes: floorNotes } = floorInfo();
  for (const n of floorNotes) log(`verify-cap: note: ${n}; the floor comes from the next source.`);
  lastLine = -Infinity;
  const floorDeadline = now() + maxWait; // the RAM-floor wait gets its own full wait once seated
  for (let f = free(); f < floor; f = free()) {
    if (now() >= floorDeadline) {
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
  return { ok: true, index: got.index, cap, capSource, reentrant: false, marker, release };
}
