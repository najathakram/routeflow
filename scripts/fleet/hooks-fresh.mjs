#!/usr/bin/env node
// Fleet job `hooks-fresh`: is each silent-when-healthy hook still firing? (owner 11-29: every routine needs an enforcer
// or a visible freshness number.) A hook is STALE when sessions were active inside its window but it never fired there.
//
// Reads the fire log (scripts/lib/hook-fired.mjs: ~/.routeflow/hooks/fired.jsonl and its .1) and the per-session
// status files (~/.routeflow/ops/status/*.json, `lastActiveAt`, written by the ops-status hook). A fire from a temp
// folder (a hook test run) does not count. A session whose tree has no scripts/lib/hook-fired.mjs (an older checkout:
// its hooks cannot record) is not counted either; the line names those trees (R-841). One line out. Exit 0 = every hook fresh or idle, 1 = at least one STALE:
// then <alert> holds the line and ops-health turns red on it (probe.mjs ops --alerts); a fresh run removes it.
//
//   node scripts/fleet/hooks-fresh.mjs [--log <fired.jsonl>] [--status-dir <dir>] [--alert <file>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { firedLogPath } from "../lib/hook-fired.mjs";

/** Each hook's window in minutes: how long active sessions may go without one fire before it is STALE. */
export const HOOK_WINDOWS_MIN = Object.freeze({
  stop: 60, // every turn end
  "ops-stop": 60, // every turn end
  post_tool_use: 360, // every Write/Edit
  "check-git-hooks": 1440, // every session start
  "orders-expiry": 1440, // every session start
  "start-load": 1440, // every session start
  "assign-guard": 1440, // every SendMessage
  "start-gate": 1440, // every Agent / start_session
});

const HOME = os.homedir();
const DEFAULT_STATUS_DIR = path.join(HOME, ".routeflow", "ops", "status");
const DEFAULT_ALERT = path.join(HOME, ".routeflow", "fleet", "hooks-stale-alert.txt");

/** Fire lines from <log>.1 then <log>; unreadable files and bad lines are skipped. */
export function readFires(log) {
  const out = [];
  for (const f of [`${log}.1`, log]) {
    let text = "";
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      try {
        const o = JSON.parse(line);
        if (o && typeof o.hook === "string" && typeof o.at === "string") out.push(o);
      } catch {
        /* partial or bad line */
      }
    }
  }
  return out;
}

/** True when <tree> has the fire log helper, i.e. its hooks can record a fire (R-841). */
export const treeCanRecord = (tree) =>
  !!tree && fs.existsSync(path.join(tree, "scripts", "lib", "hook-fired.mjs"));

/**
 * Every session status file (*.json; writers' temp files ignored): { lastActiveAt, tree, canRecord }. A session whose
 * tree (worktree, else cwd) lacks the fire log helper runs hooks that cannot record, so it must not make a hook STALE.
 */
export function readSessions(dir, canRecord = treeCanRecord) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (typeof o?.lastActiveAt !== "string") continue;
      const tree = String(o.worktree || o.cwd || "").replace(/\\/g, "/") || null;
      out.push({ lastActiveAt: o.lastActiveAt, tree, canRecord: canRecord(tree) });
    } catch {
      /* mid-write */
    }
  }
  return out;
}

const norm = (p) =>
  String(p ?? "")
    .replace(/\\/g, "/")
    .toLowerCase();

/**
 * Per hook: { hook, state: fresh | STALE | idle, windowMin, active, uncounted, fires }. `active` counts only sessions
 * whose tree can record (canRecord !== false); `uncounted` the active ones that cannot (R-841: no false STALE).
 */
export function evaluate({
  windows = HOOK_WINDOWS_MIN,
  now = Date.now(),
  fires,
  sessions,
  tmpRoot = os.tmpdir(),
}) {
  const tmp = norm(tmpRoot);
  const real = fires.filter((f) => !norm(f.cwd).startsWith(tmp));
  return Object.entries(windows).map(([hook, windowMin]) => {
    const since = now - windowMin * 60_000;
    const inWindow = (iso) => {
      const t = Date.parse(iso);
      return t >= since && t <= now + 60_000;
    };
    const live = sessions.filter((s) => inWindow(s.lastActiveAt));
    const active = live.filter((s) => s.canRecord !== false).length;
    const n = real.filter((f) => f.hook === hook && inWindow(f.at)).length;
    const state = n > 0 ? "fresh" : active > 0 ? "STALE" : "idle";
    return { hook, state, windowMin, active, uncounted: live.length - active, fires: n };
  });
}

/** "; N active session(s) on tree(s) without the fire log (not counted): <trees>" over the longest window, or "". */
function uncountedNote(sessions, windows, now) {
  const since = now - Math.max(0, ...Object.values(windows)) * 60_000;
  const cannot = sessions.filter((s) => {
    const t = Date.parse(s.lastActiveAt);
    return s.canRecord === false && t >= since && t <= now + 60_000;
  });
  if (!cannot.length) return "";
  const trees = [...new Set(cannot.map((s) => s.tree || "unknown tree"))];
  const shown =
    trees.slice(0, 5).join(", ") + (trees.length > 5 ? `, +${trees.length - 5} more` : "");
  const one = cannot.length === 1;
  return `; ${cannot.length} active session${one ? "" : "s"} on ${trees.length === 1 ? "a tree" : "trees"} without the fire log (not counted): ${shown}`;
}

/** The job: one line, the alert file kept in step, exit 0 / 1. */
export function runHooksFresh({
  log = firedLogPath(),
  statusDir = DEFAULT_STATUS_DIR,
  alert = DEFAULT_ALERT,
  now = Date.now(),
  windows = HOOK_WINDOWS_MIN,
  print = console.log,
} = {}) {
  const sessions = readSessions(statusDir);
  const rows = evaluate({ windows, now, fires: readFires(log), sessions });
  const count = (s) => rows.filter((r) => r.state === s).length;
  const stale = rows.filter((r) => r.state === "STALE");
  const tail = `${count("fresh")} fresh, ${count("idle")} idle${uncountedNote(sessions, windows, now)}`;
  if (!stale.length) {
    try {
      fs.rmSync(alert, { force: true });
    } catch {
      /* leave it; the next run retries */
    }
    print(`hooks-fresh: ${tail}`);
    return 0;
  }
  const what = stale
    .map(
      (r) =>
        `${r.hook} (0 fires in ${r.windowMin} min, ${r.active} session${r.active === 1 ? "" : "s"} active)`,
    )
    .join(", ");
  const line = `hooks-fresh: STALE ${what}; ${tail}; fire log ${log}`;
  try {
    fs.mkdirSync(path.dirname(alert), { recursive: true });
    fs.writeFileSync(alert, `${line}\n`);
  } catch {
    /* the exit code still says it */
  }
  print(line);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  process.exit(
    runHooksFresh({
      ...(opt("--log") ? { log: opt("--log") } : {}),
      ...(opt("--status-dir") ? { statusDir: opt("--status-dir") } : {}),
      ...(opt("--alert") ? { alert: opt("--alert") } : {}),
    }),
  );
}
