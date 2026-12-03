// disk-reservations.mjs — a machine-wide ledger of disk space that running installs are about to write.
//
// Why: the 20 GB floor was a point-in-time check. On 12-02 nine tree installs each passed it at 22 GB within minutes
// of each other, and C: fell from 22.5 GB to 14.2 GB, because no install could see what the others were about to
// write. Each install now writes ~/.routeflow/disk-reservations/<pid>.json ({pid, gb, startedAt, tree}, created with
// the wx flag) BEFORE its first floor check, and every floor check subtracts the live reservations of OTHER pids.
// Reserve-then-check means two starts racing at the floor both see each other: the worst case is that both refuse,
// never that both pass.
//
// A reservation is live while its pid runs and for at most RESERVATION_MAX_AGE_MS; anything else (a dead pid, an
// older entry, an unreadable file) is swept on read, so a crashed install never holds space for long.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const RESERVATION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** RF_DISK_RESERVATIONS moves the ledger (tests); else ~/.routeflow/disk-reservations. */
export const reservationDir = (env = process.env) =>
  env.RF_DISK_RESERVATIONS || path.join(os.homedir(), ".routeflow", "disk-reservations");

/** signal 0 probes without signalling; EPERM means the pid exists but belongs to someone else. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

const fileFor = (dir, pid) => path.join(dir, `${pid}.json`);
const readEntry = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
const unlinkQuiet = (p) => {
  try {
    fs.unlinkSync(p);
  } catch {} // another sweeper got there first
};

/**
 * Record `gb` for this pid. Returns { file, release }. release() removes the entry only if it is still this
 * reservation (same pid and startedAt), so a late release never drops someone else's.
 * The same pid can only be this process or a dead one whose pid was reused, so an existing <pid>.json is replaced.
 */
export function reserve(gb, { dir, tree = "", pid = process.pid, now = Date.now } = {}) {
  if (!(gb > 0)) throw new Error(`disk reservation needs a positive size, got ${gb}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = fileFor(dir, pid);
  const entry = { pid, gb, startedAt: new Date(now()).toISOString(), tree };
  const body = JSON.stringify(entry);
  try {
    fs.writeFileSync(file, body, { flag: "wx" });
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    fs.writeFileSync(file, body); // our own pid: a leftover of this process or of a dead one
  }
  const release = () => {
    const cur = readEntry(file);
    if (cur && cur.pid === pid && cur.startedAt === entry.startedAt) unlinkQuiet(file);
  };
  return { file, entry, release };
}

/**
 * Live reservations of OTHER pids (not `pid`, not `owner`, the install that spawned this step). Sweeps stale ones.
 * Returns { gb, live: [{pid, gb, tree, startedAt}] }.
 */
export function reservedByOthers({
  dir,
  pid = process.pid,
  owner = null,
  now = Date.now,
  isAlive = pidAlive,
} = {}) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { gb: 0, live: [] }; // no ledger yet
  }
  const live = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const p = path.join(dir, name);
    const e = readEntry(p);
    const filePid = Number(name.slice(0, -5));
    const started = Date.parse(e?.startedAt ?? "");
    const ok =
      e &&
      e.pid === filePid &&
      e.gb > 0 &&
      Number.isFinite(started) &&
      now() - started < RESERVATION_MAX_AGE_MS &&
      isAlive(filePid);
    if (!ok) {
      // A half-written entry (created, not yet filled) is young: leave it to its writer for a minute.
      const young =
        !e && now() - (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 60_000;
      if (!young) unlinkQuiet(p);
      continue;
    }
    if (filePid === pid || filePid === owner) continue;
    live.push({ pid: filePid, gb: e.gb, tree: e.tree ?? "", startedAt: e.startedAt });
  }
  return { gb: live.reduce((s, r) => s + r.gb, 0), live };
}

/**
 * Wrap a raw free-space probe: free minus other installs' live reservations. The returned function keeps a short
 * note of what it subtracted (`.note`), for refusal messages.
 */
export function freeAfterReservations(rawFreeGb, opts) {
  const f = (dir) => {
    const raw = rawFreeGb(dir);
    const { gb, live } = reservedByOthers(opts);
    f.note = gb
      ? ` (${raw.toFixed(1)} GB on disk minus ${gb.toFixed(1)} GB reserved by ${live.length} other install${live.length === 1 ? "" : "s"}: pid ${live.map((r) => r.pid).join(", ")})`
      : "";
    return raw - gb;
  };
  f.note = "";
  return f;
}
