// A git process killed mid-commit (a hard kill, a crash) leaves <store>/.git/index.lock behind.
// Every later git write in the specs store then fails with "index.lock: File exists", so the
// board's specs source stays RED until someone deletes the file by hand.
//
// The writer supervisor clears it, but only when BOTH hold:
//   - the lock is older than STALE_LOCK_MS (a live commit holds it for seconds, not minutes), and
//   - no git process the ops monitor started, alive now, started before the lock was written (so
//     none can be its owner). Other git on the machine works in other repos (storeGitStarts).
// Every decision is written, dated, to a note file that ops-health quotes.
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const STALE_LOCK_MS = 10 * 60_000;
// Under the specs lock, for an empty lock: git died before it wrote a byte of the new index.
const EMPTY_LOCK_MS = 2 * 60_000;
const CLOCK_SLACK_MS = 2000; // process start times and file times come from different clocks

/** Pure: null when there is no lock, else { clear, line }. */
export function staleLockVerdict({ lockMtimeMs, now, gitStarts, maxAgeMs = STALE_LOCK_MS }) {
  if (lockMtimeMs == null) return null;
  const ageMin = Math.round((now - lockMtimeMs) / 60_000);
  const left = (why) => ({
    clear: false,
    line: `store index.lock ${ageMin} min old; left (${why})`,
  });
  if (now - lockMtimeMs < maxAgeMs) return left(`younger than ${maxAgeMs / 60_000} min`);
  if (!Array.isArray(gitStarts)) return left("could not list git processes");
  if (gitStarts.some((t) => t <= lockMtimeMs + CLOCK_SLACK_MS))
    return left("a git process that started before it is still running");
  return { clear: true, line: `cleared a stale store index.lock (${ageMin} min old)` };
}

/**
 * Pure: start times of the git processes that could own the store's index.lock: those started by an
 * ops-monitor process (server, rf, ops-writer: every specs git runs from tools/ops-monitor). Any other
 * git on the machine (12-02: pushes queued for an hour in pre-push hooks) works in another repo and
 * must not hold a clear back. null (could not list) stays null. `orphans` also counts a git whose
 * parent is gone: a killed rf can leave its git running.
 */
export function storeGitStarts(rows, { orphans = false } = {}) {
  if (!Array.isArray(rows)) return null;
  return rows
    .filter(
      (r) =>
        /tools[\\/]ops-monitor[\\/]/.test(r?.parentCmd ?? "") || (orphans && r && !r.parentCmd),
    )
    .map((r) => r.startMs)
    .filter(Number.isFinite);
}

/** Start times (ms) of the running git processes the ops monitor started; null when unlistable. */
export function gitProcessStarts(which) {
  const opts = { encoding: "utf8", timeout: 20_000, windowsHide: true };
  if (process.platform === "win32") {
    // One line per git.exe: start time (UTC, ISO), a tab, the parent's command line.
    const r = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[$_.ProcessId] = $_ }; " +
          "$all.Values | Where-Object { $_.Name -eq 'git.exe' } | ForEach-Object { " +
          "$p = $all[$_.ParentProcessId]; " +
          "$_.CreationDate.ToUniversalTime().ToString('o') + [char]9 + $(if ($p) { $p.CommandLine } else { '' }) }",
      ],
      opts,
    );
    if (r.status !== 0) return null;
    return storeGitStarts(
      r.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => {
          const [t, ...rest] = l.split("\t");
          return { startMs: Date.parse(t), parentCmd: rest.join("\t") };
        }),
      which,
    );
  }
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,etimes=,comm=,args="], opts);
  if (r.status !== 0) return null;
  const now = Date.now();
  const procs = r.stdout
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map(([, pid, ppid, secs, comm, args]) => ({ pid, ppid, secs: Number(secs), comm, args }));
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  return storeGitStarts(
    procs
      .filter((p) => p.comm === "git" || p.comm.endsWith("/git"))
      .map((p) => ({
        startMs: now - p.secs * 1000,
        parentCmd: p.ppid === "1" ? "" : (byPid.get(p.ppid)?.args ?? ""), // 1 adopts orphans
      })),
    which,
  );
}

/**
 * One check of <dir>/.git/index.lock; returns the line to report, or null when there is no lock.
 * `aside` (the caller holds the specs lock): only an empty lock, after 2 minutes, and it is renamed.
 */
export function clearStaleStoreLock({
  dir,
  note,
  now = Date.now(),
  gitStarts = gitProcessStarts,
  aside = false,
}) {
  const lock = join(dir, ".git", "index.lock");
  let first;
  try {
    first = statSync(lock);
  } catch {
    return null; // no lock: the normal case
  }
  // Before the process listing, which can take 20 s.
  if (aside && (first.size > 0 || now - first.mtimeMs < EMPTY_LOCK_MS)) return null;
  const v = staleLockVerdict({
    lockMtimeMs: first.mtimeMs,
    now,
    gitStarts: gitStarts({ orphans: aside }),
    maxAgeMs: aside ? EMPTY_LOCK_MS : STALE_LOCK_MS,
  });
  let line = v.line;
  if (v.clear) {
    // Listing git processes can take ~20 s; a git that took the lock again meanwhile rewrote it
    // (or removed and re-created it). Remove only the very file that was judged stale.
    let again = null;
    try {
      again = statSync(lock);
    } catch {
      // gone already
    }
    if (!again || again.mtimeMs !== first.mtimeMs || again.size !== first.size) {
      line = `store index.lock changed while checking; left`;
    } else {
      try {
        if (aside) renameSync(lock, `${lock}.stale-${now}`);
        else rmSync(lock);
      } catch (e) {
        line = `store index.lock stale but could not be removed: ${e.code ?? e.message}`;
      }
    }
  }
  if (!note) return line;
  try {
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, `${new Date(now).toISOString()} ${line}\n`);
  } catch {
    // the note is a courtesy; the pass line still carries it
  }
  return line;
}
