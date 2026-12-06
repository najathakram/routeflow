#!/usr/bin/env node
// Small read-only probes for the job runner. One line out, exit 0 = ok, 1 = red.
// usage: probe.mjs watchdog --lock <file> [--repo owner/name] | disk --path <p> --min-gb <n>
//        | queue --dir <d> --max-min <n> | ops --url <u> [--alerts <f>,<f>] [--notes <f>,<f>] [--max-age-sec <n>]
//        | canary | refresh [--max-behind <n>]
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fleetDir, ghRun, loadConfig, writeAtomic } from "./lib.mjs";
import { LOCK_SLACK_MS, gitStartedBefore } from "./git-held.mjs";

const res = (ok, line, extra = {}) => ({ ok, line, ...extra });

export const RUNNER_BRANCH = "fleet/runner";
const gitRun = (args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 90_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

const LOCK_MAX_MIN = 30;
/** The index.lock a dead git leaves behind (it froze the scheduler checkout for 37 h). Every effect is injectable. */
const defaultLock = {
  info(cwd) {
    try {
      const rel = gitRun(["-C", cwd, "rev-parse", "--git-path", "index.lock"]).trim();
      const p = path.resolve(cwd, rel);
      const mtimeMs = fs.statSync(p).mtimeMs;
      return { path: p, mtimeMs, ageMin: (Date.now() - mtimeMs) / 60_000 };
    } catch {
      return null;
    }
  },
  // Any git that started before the lock's mtime may hold it, whatever its cwd or arguments (see git-held.mjs).
  // Unknown (the query failed) counts as running: never guess a lock free.
  gitRunning(cwd, lockMtimeMs) {
    const win = process.platform === "win32";
    const r = win
      ? spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"Name='git.exe'\" | ForEach-Object { $_.CreationDate.ToUniversalTime().ToString('o') }",
          ],
          { encoding: "utf8", timeout: 20_000, windowsHide: true },
        )
      : spawnSync("ps", ["-eo", "lstart=,args="], { encoding: "utf8", timeout: 20_000 });
    if (r.status !== 0) return true;
    return gitStartedBefore(r.stdout || "", win, lockMtimeMs + LOCK_SLACK_MS);
  },
  remove: (p) => fs.rmSync(p, { force: true }),
};

/**
 * runner-refresh: in the scheduler checkout (cwd), `git fetch origin`, then `git merge --ff-only origin/master`
 * when on branch fleet/runner. Never checkout, reset or switch. RED when the fetch or the fast-forward fails,
 * when the checkout is on any other branch, or when it is more than maxBehind commits behind origin/master.
 */
export function refreshProbe({ cwd = ".", maxBehind = 20, git = gitRun, lock = defaultLock }) {
  const g = (...a) => git(["-C", cwd, ...a]).trim();
  const why = (e) =>
    String(e.stderr || e.message)
      .trim()
      .split("\n")[0]
      .slice(0, 200);
  try {
    g("fetch", "origin");
  } catch (e) {
    return res(false, `git fetch origin failed: ${why(e)}`);
  }
  let branch;
  try {
    branch = g("rev-parse", "--abbrev-ref", "HEAD");
  } catch (e) {
    return res(false, `git rev-parse failed: ${why(e)}`);
  }
  if (branch === RUNNER_BRANCH) {
    try {
      g("merge", "--ff-only", "origin/master");
    } catch (e) {
      // A lock older than 30 min with no git in this tree is a dead git's: remove it and retry once.
      const l = /index\.lock/.test(String(e.stderr || e.message)) ? lock.info(cwd) : null;
      if (!l || l.ageMin <= LOCK_MAX_MIN || lock.gitRunning(cwd, l.mtimeMs))
        return res(false, `fast-forward to origin/master failed: ${why(e)}`);
      try {
        lock.remove(l.path);
      } catch (e3) {
        return res(false, `could not remove a stale index.lock: ${why(e3)}`);
      }
      try {
        g("merge", "--ff-only", "origin/master");
      } catch (e2) {
        return res(false, `fast-forward failed after clearing a stale index.lock: ${why(e2)}`);
      }
    }
  } else if (branch !== "HEAD") {
    return res(false, `checkout is on ${branch}, not ${RUNNER_BRANCH}; not refreshed`);
  }
  let behind;
  let head;
  try {
    behind = Number(g("rev-list", "--count", "HEAD..origin/master"));
    head = g("rev-parse", "HEAD");
  } catch (e) {
    return res(false, `git rev-list failed: ${why(e)}`);
  }
  const where = branch === "HEAD" ? "detached (not fast-forwarded)" : RUNNER_BRANCH;
  return res(
    Number.isFinite(behind) && behind <= maxBehind,
    `${where} @ ${head.slice(0, 10)}, ${behind} behind origin/master (max ${maxBehind})`,
  );
}

/** Does `pid` exist? Signal 0 checks without touching it; EPERM means it exists but is not ours. */
export function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** A process started within this of the lock's startedAt is the one that wrote the lock. */
export const START_MATCH_MS = 10_000;

/**
 * Is `pid` really the visibility watchdog? "watchdog" | "other" | "gone" | "unverified" (alive, but
 * neither its command line nor its start time could be read); never "unknown" (12-02). Same approach
 * as scripts/visibility-watchdog.mjs identify(). On Windows the command line comes from CIM. From the
 * hidden scheduler that query can fail or come back empty; then the pid itself settles gone, and the
 * process's start time against the lock's `startedAt` settles which: a match is the watchdog, any
 * other start is a reused pid (a live pid alone proves nothing: R-768).
 */
export function identify(
  pid,
  { platform = process.platform, spawn = spawnSync, alive = pidAlive, startedAt } = {},
) {
  const opts = { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", windowsHide: true };
  if (platform === "win32") {
    const r = spawn(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`,
      ],
      opts,
    );
    const cmd = !r.error && r.status === 0 ? (r.stdout || "").trim() : "";
    if (cmd) return /visibility-watchdog/.test(cmd) ? "watchdog" : "other";
    if (!alive(pid)) return "gone";
    const lockStart = Date.parse(startedAt ?? "");
    if (!Number.isFinite(lockStart)) return "unverified";
    const t = spawn(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`,
      ],
      opts,
    );
    const start = !t.error && t.status === 0 ? Date.parse((t.stdout || "").trim()) : NaN;
    if (!Number.isFinite(start)) return "unverified";
    return Math.abs(start - lockStart) <= START_MATCH_MS ? "watchdog" : "other";
  }
  const r = spawn("ps", ["-o", "command=", "-p", String(pid)], opts);
  if (r.error) return alive(pid) ? "unverified" : "gone";
  if (r.status !== 0) return "gone";
  return /visibility-watchdog/.test(r.stdout || "") ? "watchdog" : "other";
}

export function watchdogProbe({
  lock,
  repo = "najathakram/routeflow",
  now = () => Date.now(),
  who = identify,
  readFile = (f) => fs.readFileSync(f, "utf8"),
  gh = ghRun,
}) {
  let l = null;
  try {
    l = JSON.parse(readFile(lock));
  } catch {
    // no lock file
  }
  let vis = "unknown";
  try {
    vis = JSON.parse(gh(["repo", "view", repo, "--json", "visibility"])).visibility;
  } catch {
    // offline: unknown, which is RED below
  }
  if (vis !== "PUBLIC" && vis !== "PRIVATE") return res(false, `repo visibility unknown (${vis})`);
  if (!l)
    return vis === "PUBLIC"
      ? res(false, "repo PUBLIC and no watchdog lock")
      : res(true, "no watchdog needed (PRIVATE)");
  const left = (Date.parse(l.deadline) - now()) / 3_600_000;
  if (left > 0) {
    const id = who(l.pid, { startedAt: l.startedAt });
    if (id === "unverified")
      return res(
        false,
        `watchdog pid ${l.pid} is UNVERIFIED (alive, but neither its command line nor its start time could be read) with ${left.toFixed(1)} h to deadline`,
      );
    return id === "watchdog"
      ? res(true, `watchdog pid ${l.pid} alive, ${left.toFixed(1)} h to deadline (repo ${vis})`)
      : res(
          false,
          `watchdog pid ${l.pid} is ${id.toUpperCase()} with ${left.toFixed(1)} h to deadline`,
        );
  }
  return vis === "PUBLIC"
    ? res(false, `deadline passed ${(-left).toFixed(1)} h ago and repo is PUBLIC`)
    : res(true, "deadline passed, repo PRIVATE");
}

/** Machine name for disk-<machine>.json: config.machine.hosts[hostname] or config.machine.default. */
export const machineName = (config, host = os.hostname()) =>
  config.machine?.hosts?.[host] ?? config.machine?.default ?? "pc";

export function diskProbe({
  p,
  minGb,
  statfs = fs.statfsSync,
  dir = fleetDir(),
  machine = machineName(loadConfig()),
  now = () => Date.now(),
}) {
  const s = statfs(p);
  const freeGb = Math.round(((Number(s.bavail) * Number(s.bsize)) / 1024 ** 3) * 10) / 10;
  writeAtomic(path.join(dir, `disk-${machine}.json`), {
    machine,
    freeGb,
    at: new Date(now()).toISOString(),
  });
  return res(freeGb >= minGb, `${freeGb.toFixed(1)} GB free on ${p} (floor ${minGb})`);
}

/** Enqueue time of a heavy-slot ticket from its zero-padded ms name prefix (the JSON is rewritten every 30 s). */
export const ticketMs = (name) => {
  const m = /^(\d{13,15})-/.exec(name);
  return m ? Number(m[1]) : null;
};

export function queueProbe({
  dir,
  maxMin,
  now = () => Date.now(),
  list = (d) => fs.readdirSync(d),
}) {
  let names;
  try {
    names = list(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return res(true, "no queue directory (nothing waiting)");
  }
  const times = names.map(ticketMs).filter((t) => t !== null);
  if (!times.length) return res(true, "queue empty");
  const age = (now() - Math.min(...times)) / 60_000;
  return res(
    age <= maxMin,
    `oldest push-check wait ${age.toFixed(0)} min of ${times.length} queued (limit ${maxMin})`,
  );
}

/**
 * Alert files the routines leave when they fail (graph REFRESH-ALERT.txt, code-map-alert.txt): the first
 * line of each one that exists, so ops-health shows a failed refresh instead of it sitting in a folder.
 */
export function alertLines(files = [], read = (f) => fs.readFileSync(f, "utf8")) {
  const out = [];
  for (const f of files) {
    let text;
    try {
      text = read(f);
    } catch {
      continue; // no alert file = no alert
    }
    const first = String(text).trim().split("\n")[0].slice(0, 200);
    out.push(`ALERT ${path.basename(f)}: ${first || "(empty)"}`);
  }
  return out;
}

/**
 * Dated notes (a first line starting with an ISO time, e.g. the writer's store-lock.txt): quoted for
 * 24 h, never red. A missing or undated file says nothing.
 */
export function noteLines(files = [], read = (f) => fs.readFileSync(f, "utf8"), now = Date.now) {
  const out = [];
  for (const f of files) {
    let text;
    try {
      text = read(f);
    } catch {
      continue;
    }
    const first = String(text).trim().split("\n")[0].slice(0, 200);
    const at = Date.parse(first.split(" ")[0]);
    if (Number.isFinite(at) && now() - at < 86_400_000)
      out.push(`NOTE ${path.basename(f)}: ${first}`);
  }
  return out;
}

/**
 * ops-health: the monitor answers AND its snapshot is younger than maxAgeSec AND every source is ok
 * AND no routine alert file is present. /api/health always says ok:true while the process lives, so
 * "up" alone cannot see a stale board.
 */
export async function opsProbe({
  url,
  alerts = [],
  notes = [],
  fetchFn = fetch,
  read,
  now = Date.now,
  maxAgeSec = 180,
}) {
  const extra = alertLines(alerts, read);
  const said = [...extra, ...noteLines(notes, read, now)];
  const tail = said.length ? ` | ${said.join(" | ")}` : "";
  let j;
  try {
    j = await (await fetchFn(url, { signal: AbortSignal.timeout(5000) })).json();
  } catch (e) {
    return res(false, `ops monitor unreachable: ${e.message}${tail}`);
  }
  if (j?.ok !== true) return res(false, `ops monitor ok=${j?.ok}${tail}`);
  const gen = Date.parse(j.generatedAt ?? "");
  if (!Number.isFinite(gen)) return res(false, `ops monitor up but has no snapshot yet${tail}`);
  const ageSec = (now() - gen) / 1000;
  if (ageSec > maxAgeSec)
    return res(false, `ops monitor up but its snapshot ${(ageSec / 60).toFixed(0)} min old${tail}`);
  const down = Object.entries(j.sources ?? {})
    .filter(([, ok]) => ok !== true)
    .map(([k]) => k);
  if (down.length) return res(false, `ops monitor up but source down: ${down.join(", ")}${tail}`);
  return res(!extra.length, `ops monitor ok, snapshot ${ageSec.toFixed(0)} s old${tail}`);
}

const flags = (rest) => {
  const o = {};
  for (let i = 0; i < rest.length; i++)
    if (rest[i].startsWith("--")) o[rest[i].slice(2)] = rest[i + 1];
  return o;
};

export async function main(argv, deps = {}) {
  const [kind, ...rest] = argv;
  const o = flags(rest);
  let r;
  if (kind === "watchdog") r = watchdogProbe({ lock: o.lock, repo: o.repo, ...deps });
  else if (kind === "disk") r = diskProbe({ p: o.path, minGb: Number(o["min-gb"]), ...deps });
  else if (kind === "queue") r = queueProbe({ dir: o.dir, maxMin: Number(o["max-min"]), ...deps });
  else if (kind === "ops")
    r = await opsProbe({
      url: o.url,
      alerts: o.alerts ? o.alerts.split(",") : [],
      notes: o.notes ? o.notes.split(",") : [],
      maxAgeSec: Number(o["max-age-sec"] ?? 180),
      ...deps,
    });
  else if (kind === "refresh")
    r = refreshProbe({ maxBehind: Number(o["max-behind"] ?? 20), ...deps });
  else if (kind === "canary") r = res(true, `canary alive ${new Date().toISOString()}`);
  else r = res(false, `unknown probe ${kind}`);
  console.log(`${r.ok ? "OK" : "RED"} ${kind}: ${r.line}`);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
