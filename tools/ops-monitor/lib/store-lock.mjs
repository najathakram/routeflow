// A git process killed mid-commit (a hard kill, a crash) leaves <store>/.git/index.lock behind.
// Every later git write in the specs store then fails with "index.lock: File exists", so the
// board's specs source stays RED until someone deletes the file by hand.
//
// The writer supervisor clears it, but only when BOTH hold:
//   - the lock is older than STALE_LOCK_MS (a live commit holds it for seconds, not minutes), and
//   - no git process alive now started before the lock was written (so none can be its owner).
// Every decision is written, dated, to a note file that ops-health quotes.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const STALE_LOCK_MS = 10 * 60_000;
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

/** Start times (ms) of every running git process; null when they cannot be listed. */
export function gitProcessStarts() {
  const opts = { encoding: "utf8", timeout: 20_000, windowsHide: true };
  if (process.platform === "win32") {
    const r = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='git.exe'\" | " +
          "ForEach-Object { $_.CreationDate.ToUniversalTime().ToString('o') }",
      ],
      opts,
    );
    if (r.status !== 0) return null;
    return r.stdout.split(/\r?\n/).filter(Boolean).map(Date.parse).filter(Number.isFinite);
  }
  const r = spawnSync("ps", ["-A", "-o", "etimes=,comm="], opts);
  if (r.status !== 0) return null;
  const now = Date.now();
  return r.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter(([, comm]) => comm === "git" || comm?.endsWith("/git"))
    .map(([secs]) => now - Number(secs) * 1000);
}

/** One check of <dir>/.git/index.lock; returns the line to report, or null when there is no lock. */
export function clearStaleStoreLock({ dir, note, now = Date.now(), gitStarts = gitProcessStarts }) {
  const lock = join(dir, ".git", "index.lock");
  let first;
  try {
    first = statSync(lock);
  } catch {
    return null; // no lock: the normal case
  }
  const v = staleLockVerdict({ lockMtimeMs: first.mtimeMs, now, gitStarts: gitStarts() });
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
        rmSync(lock);
      } catch (e) {
        line = `store index.lock stale but could not be removed: ${e.code ?? e.message}`;
      }
    }
  }
  try {
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, `${new Date(now).toISOString()} ${line}\n`);
  } catch {
    // the note is a courtesy; the pass line still carries it
  }
  return line;
}
