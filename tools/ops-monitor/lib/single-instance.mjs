// One `server.mjs --views` per ops home. Two writers on one specs clone fight for its lock (12-02:
// ops-writer restarted a hung writer while the old one still lived). The record <opsHome>/
// views-writer.json holds { pid, startedAt }; a live pid whose start time matches it holds the seat.
// A reused pid (start time off) does not; an unreadable start time is not proof of anything, so the
// seat stays held and the line says UNVERIFIED (R-768: a doubt is never read as green).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const START_MATCH_MS = 10_000;

export function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** A process's start time (epoch ms); NaN when it is gone or cannot be read. */
export function processStartMs(pid, { platform = process.platform, spawn = spawnSync } = {}) {
  const opts = { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", windowsHide: true };
  if (platform === "win32") {
    const r = spawn(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
      ],
      opts,
    );
    return !r.error && r.status === 0 ? Date.parse((r.stdout || "").trim()) : NaN;
  }
  const r = spawn("ps", ["-o", "etimes=", "-p", String(Number(pid))], opts);
  const secs = !r.error && r.status === 0 ? Number((r.stdout || "").trim()) : NaN;
  return (r.stdout || "").trim() && Number.isFinite(secs) ? Date.now() - secs * 1000 : NaN;
}

/** Pure: may `self` take the views seat from `record`? { claim, line }. */
export function instanceVerdict({ record, self, alive = pidAlive, startTimeOf = processStartMs }) {
  const free = (why) => ({ claim: true, line: why });
  if (!record?.pid) return free("no views writer recorded");
  if (Number(record.pid) === Number(self.pid)) return free("the record is ours");
  if (!alive(record.pid)) return free(`recorded views writer pid ${record.pid} is gone`);
  const held = Date.parse(record.startedAt ?? "");
  const start = startTimeOf(record.pid);
  if (!Number.isFinite(held) || !Number.isFinite(start))
    return {
      claim: false,
      line: `views writer pid ${record.pid} is alive but UNVERIFIED (its start time could not be compared); not starting a second one`,
    };
  if (Math.abs(start - held) > START_MATCH_MS)
    return free(
      `pid ${record.pid} is another process now (started ${new Date(start).toISOString()})`,
    );
  return {
    claim: false,
    line: `pid ${record.pid} already runs the views writer (since ${record.startedAt}); not starting a second one`,
  };
}

function readRecord(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Takes the views seat or says who holds it. On a claim the record is written (tmp + rename);
 * release() removes it only while it still names this pid. A refused claim's release() is a no-op.
 */
export function claimViewsInstance({
  file,
  pid = process.pid,
  now = Date.now(),
  alive = pidAlive,
  startTimeOf = processStartMs,
}) {
  const v = instanceVerdict({ record: readRecord(file), self: { pid }, alive, startTimeOf });
  if (!v.claim) return { ...v, release: () => {} };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    `${file}.${pid}.tmp`,
    JSON.stringify({ pid, startedAt: new Date(now).toISOString() }),
  );
  renameSync(`${file}.${pid}.tmp`, file);
  return {
    ...v,
    release: () => {
      if (Number(readRecord(file)?.pid) === Number(pid)) rmSync(file, { force: true });
    },
  };
}
