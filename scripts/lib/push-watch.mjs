// Which `git push` started this pre-push verify, so a seat waiter can tell when that push is gone (lead 12-02).
//
// WHY: stopping a backgrounded `git push` (TaskStop, a killed terminal) left its pre-push verify running, still
// holding a seat-queue ticket. infra-install found 3 such orphans on 12-02. The ticket's own pid (the npm
// script shell) stays alive in an orphan, so the dead-pid reap never fired.
//
// HOW the orphan happens (probed 12-02 on the PC): a tree kill follows Windows parent links. A plain sh hook is
// linked to its git.exe and dies with it. Husky's `.husky/pre-push` sh is started through an MSYS hop whose
// Windows parent pid is already gone, so every husky hook's chain ends at a dead pid. That is true of HEALTHY
// pushes too (13 of 13 live tickets at 13:5xZ). The tree kill takes bash and git and misses everything under
// the hop. So "my parent is gone" cannot be the signal; "my git push is gone" is.
//
// `pushWatchFor` names the push to watch:
//   - "parent": walking up from the verify reaches a `git ... push` process (POSIX, a plain hook). Exact.
//   - "window": the walk breaks first at a pre-push hook sh. Every live `git push` created within
//     WINDOW_MS before that sh started could be ours, so all of them are watched. The ticket is dropped only
//     when every one is gone: two pushes started together delay the drop, never cause a wrong one.
//   - "none": no push found (a hand-run `npm run verify`, or the process list failed). Nothing is watched.
//
// `listProcesses` reads the process table ONCE (one CIM query on Windows, one `ps` on POSIX). Each poll after
// that is a kill-0 per watched pid.
import { spawnSync } from "node:child_process";

export const WINDOW_MS = 30_000; // git start -> hook sh start took 4 s under load (13:04:37 -> 13:04:41)
const LIST_TIMEOUT_MS = 20_000;

const isGitPush = (p) => /^git(\.exe)?$/i.test(p.name ?? "") && /\bpush\b/.test(p.cmd ?? "");
const isPrePushHook = (p) => /pre-push/.test(p.cmd ?? "");

/**
 * { watch: [{ pid, createdMs }], how: "parent" | "window" | "none" } for the verify whose holder pid is
 * `startPid`. `processes`: [{ pid, ppid, name, cmd, createdMs }].
 */
export function pushWatchFor({ startPid, processes }) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  let p = byPid.get(startPid);
  let top = null;
  for (let hops = 0; p && hops < 64; hops++) {
    if (isGitPush(p)) return { watch: [{ pid: p.pid, createdMs: p.createdMs }], how: "parent" };
    top = p;
    p = p.ppid === p.pid ? undefined : byPid.get(p.ppid);
  }
  if (!top || !isPrePushHook(top) || typeof top.createdMs !== "number")
    return { watch: [], how: "none" };
  const from = top.createdMs - WINDOW_MS;
  const watch = processes
    .filter((q) => isGitPush(q) && q.createdMs >= from && q.createdMs <= top.createdMs)
    .map((q) => ({ pid: q.pid, createdMs: q.createdMs }));
  return watch.length ? { watch, how: "window" } : { watch: [], how: "none" };
}

/** True when there is something to watch and every watched pid is gone. */
export const pushGone = (watch, alive) =>
  Array.isArray(watch) &&
  watch.length > 0 &&
  watch.every((w) => alive(typeof w === "number" ? w : w.pid) === false);

/** Parse the Windows CIM JSON (one object or an array). */
export function parseCimProcesses(json) {
  const rows = JSON.parse(json);
  return (Array.isArray(rows) ? rows : [rows]).map((r) => ({
    pid: r.ProcessId,
    ppid: r.ParentProcessId,
    name: r.Name ?? "",
    cmd: r.CommandLine ?? "",
    createdMs: typeof r.c === "number" ? r.c : undefined,
  }));
}

/** Parse `ps -axo pid=,ppid=,etime=,ucomm=,args=` lines; etime is [[dd-]hh:]mm:ss. */
export function parsePsProcesses(text, nowMs = Date.now()) {
  const secs = (e) => {
    const [d, rest] = e.includes("-") ? e.split("-") : ["0", e];
    const hms = rest
      .split(":")
      .map(Number)
      .reduce((s, n) => s * 60 + n, 0);
    return Number(d) * 86400 + hms;
  };
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      name: m[4].split("/").pop(),
      cmd: m[5],
      createdMs: nowMs - secs(m[3]) * 1000,
    });
  }
  return out;
}

const CIM =
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine," +
  "@{n='c';e={[int64]($_.CreationDate.ToUniversalTime()-[datetime]'1970-01-01').TotalMilliseconds}} | " +
  "ConvertTo-Json -Compress";

/** The process table, or [] when it cannot be read (the caller then watches nothing). */
export function listProcesses({ platform = process.platform, run = spawnSync } = {}) {
  const r =
    platform === "win32"
      ? run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", CIM], {
          encoding: "utf8",
          timeout: LIST_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
        })
      : run("ps", ["-axo", "pid=,ppid=,etime=,ucomm=,args="], {
          encoding: "utf8",
          timeout: LIST_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
        });
  if (r.error || r.status !== 0 || !r.stdout) return [];
  try {
    return platform === "win32" ? parseCimProcesses(r.stdout) : parsePsProcesses(r.stdout);
  } catch {
    return [];
  }
}
