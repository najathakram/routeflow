// "Could a live git hold this index.lock?" without trusting a command line: a git started with `cwd:` and no path
// argument names no tree. Any git that started before the lock was last written may hold it; one that started after
// cannot have created it (it would have failed on the lock). Pure over the process listing, so it is tested on samples.
// win: one ISO UTC creation time per line (Get-CimInstance ... CreationDate). posix: `ps -eo lstart=,args=`.
export const LOCK_SLACK_MS = 5000;

/** True when a git process started at or before cutoffMs, or a git line cannot be read (unknown counts as running). */
export function gitStartedBefore(stdout, win, cutoffMs) {
  const lines = stdout
    .split(String.fromCharCode(10))
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.some((l) => {
    if (win) {
      const t = Date.parse(l);
      return !Number.isFinite(t) || t <= cutoffMs;
    }
    const m = /^(\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}) +(\S+)/.exec(l);
    if (!m) return /(^|[ /])git( |$)/.test(l); // a git line we cannot parse: assume it may hold the lock
    if (!/(^|\/)git$/.test(m[2])) return false; // another program
    const t = Date.parse(m[1]);
    return !Number.isFinite(t) || t <= cutoffMs;
  });
}
