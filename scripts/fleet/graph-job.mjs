#!/usr/bin/env node
// graph-job.mjs: the fleet job that keeps the graph host fresh (routine R7, turned on 2026-12-01).
// usage: graph-job.mjs [--host <dir>] [--min-behind 10] [--min-gap-min 120] [--slot-dir <d>] [--dry-run]
//        graph-job.mjs child --host <dir> --min-behind <n>     (the detached runner; never by hand)
//
// Every run is quick (the scheduler's whole run stops at 270 s, a graph build takes minutes): it decides,
// and when a build is due it starts scripts/graph-refresh.mjs DETACHED and returns. A build is due when
//   origin/master is >= --min-behind commits past BUILT_AT's sha, AND
//   the last start was >= --min-gap-min ago (failed or not, so a broken build retries at most every 2 h), AND
//   no refresh is still running (state pid alive), AND
//   the heavy-slot queue is empty with a slot free (a graph build never delays a verify or a push check).
// It never fetches: runner-refresh (the "first" job, same .git) fetches every 5 min.
// The child runs graph-refresh.mjs (which takes the heavy slot itself) and, when it exits non-zero without
// leaving an alert, writes graphify-out/REFRESH-ALERT.txt so the failure is never silent. ops-health shows
// that file (probe.mjs ops --alerts) and this job exits 1 while it exists.
// One line out, exit 0 = ok, 1 = needs a look.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HERE, fleetDir, writeAtomic } from "./lib.mjs";

export const DEFAULT_HOST = "C:/ClaudeCode/rf-mobile-release";
export const DEFAULT_MIN_BEHIND = 10;
export const DEFAULT_MIN_GAP_MIN = 120;
const REPO_ROOT = path.resolve(HERE, "..", "..");
export const stateFile = (dir = fleetDir()) => path.join(dir, "graph-refresh-state.json");
export const logFile = (dir = fleetDir()) => path.join(dir, "graph-refresh.log");
export const alertFile = (host) => path.join(host, "graphify-out", "REFRESH-ALERT.txt");

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
const readText = (f) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

export function pidAlive(pid, kill = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Heavy-slot occupancy from its directory: queued tickets and held slots vs the slots file. */
export function slotState(dir, { list = (d) => fs.readdirSync(d), read = readText } = {}) {
  let names = [];
  try {
    names = list(dir);
  } catch {
    return { queued: 0, held: 0, slots: 1 };
  }
  let queued = 0;
  try {
    queued = list(path.join(dir, "queue")).filter((n) => n.endsWith(".json")).length;
  } catch {
    // no queue folder: nobody waits
  }
  const held = names.filter((n) => /^slot-\d+\.lock$/.test(n)).length;
  const slots = Number.parseInt(String(read(path.join(dir, "slots")) ?? "").trim(), 10);
  return { queued, held, slots: Number.isInteger(slots) && slots > 0 ? slots : 1 };
}

/**
 * The pure verdict. Inputs are facts; returns {launch, ok, line}.
 * ok=false only for what needs a human look: an alert on file, an unreadable host, or a run that
 * stopped without saying so.
 */
export function decide({
  behind,
  builtSha,
  alert,
  running,
  lastStartMs,
  now,
  minBehind = DEFAULT_MIN_BEHIND,
  minGapMin = DEFAULT_MIN_GAP_MIN,
  slot,
}) {
  const where = `graph@${builtSha ? builtSha.slice(0, 9) : "none"} ${behind ?? "?"} behind`;
  const alertNote = alert ? `; REFRESH-ALERT: ${alert.trim().split("\n")[0].slice(0, 160)}` : "";
  const out = (launch, ok, why) => ({
    launch,
    ok: ok && !alert,
    line: `${where}: ${why}${alertNote}`,
  });
  if (running)
    return out(false, true, `refresh running (pid ${running.pid}, since ${running.startedAt})`);
  if (behind === null && builtSha)
    return out(false, false, "cannot count commits behind (bad sha?)");
  if (builtSha && behind < minBehind) return out(false, true, `fresh (refresh at >= ${minBehind})`);
  const gapMin = lastStartMs ? (now - lastStartMs) / 60_000 : Infinity;
  if (gapMin < minGapMin)
    return out(false, true, `due, but last start ${gapMin.toFixed(0)} min ago (gap ${minGapMin})`);
  if (slot.queued > 0 || slot.held >= slot.slots)
    return out(
      false,
      true,
      `due, waiting for an idle heavy slot (${slot.queued} queued, ${slot.held}/${slot.slots} held)`,
    );
  return out(true, true, "due, starting graph-refresh");
}

function gitOut(host, ...args) {
  try {
    return execFileSync("git", ["-C", host, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    }).trim();
  } catch {
    return null;
  }
}

/** Facts from disk and git. */
export function gather({ host, dir = fleetDir(), slotDir, now = Date.now() }) {
  const built = readJson(path.join(host, "graphify-out", "BUILT_AT"));
  const builtSha = typeof built?.sha === "string" ? built.sha : null;
  let behind = null;
  if (builtSha) {
    const n = gitOut(host, "rev-list", "--count", `${builtSha}..origin/master`);
    if (n && /^\d+$/.test(n)) behind = Number(n);
  }
  const state = readJson(stateFile(dir)) ?? {};
  const running =
    state.pid && !state.finishedAt && pidAlive(state.pid)
      ? { pid: state.pid, startedAt: state.startedAt }
      : null;
  return {
    builtSha,
    behind,
    alert: readText(alertFile(host)),
    running,
    lastStartMs: state.startedAt ? Date.parse(state.startedAt) : null,
    now,
    slot: slotState(slotDir),
    state,
  };
}

/** Start the detached child, record its pid. */
export function launchChild({
  host,
  minBehind,
  dir = fleetDir(),
  spawnFn = spawn,
  now = Date.now(),
}) {
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(logFile(dir), "a");
  const child = spawnFn(
    process.execPath,
    [fileURLToPath(import.meta.url), "child", "--host", host, "--min-behind", String(minBehind)],
    { cwd: REPO_ROOT, detached: true, stdio: ["ignore", fd, fd], windowsHide: true },
  );
  child.unref?.();
  fs.closeSync(fd);
  writeAtomic(stateFile(dir), { pid: child.pid, startedAt: new Date(now).toISOString(), host });
  return child.pid;
}

/** The detached runner: graph-refresh, then record the result; a silent failure becomes an alert. */
export function runChild({
  host,
  minBehind,
  dir = fleetDir(),
  run = spawnSync,
  log = (s) => process.stdout.write(s),
}) {
  const started = readJson(stateFile(dir)) ?? {};
  log(`\n=== ${new Date().toISOString()} graph-refresh --host ${host} --min-behind ${minBehind}\n`);
  const r = run(
    process.execPath,
    [
      path.join(REPO_ROOT, "scripts", "graph-refresh.mjs"),
      "--host",
      host,
      "--min-behind",
      String(minBehind),
    ],
    { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true },
  );
  const code = r.status ?? 1;
  if (code !== 0 && !fs.existsSync(alertFile(host))) {
    fs.mkdirSync(path.dirname(alertFile(host)), { recursive: true });
    fs.writeFileSync(
      alertFile(host),
      `${new Date().toISOString()} graph-refresh exited ${code}${r.error ? ` (${r.error.message})` : ""}; see ${logFile(dir)}\n`,
    );
  }
  writeAtomic(stateFile(dir), {
    ...started,
    pid: started.pid ?? process.pid,
    finishedAt: new Date().toISOString(),
    exitCode: code,
  });
  return code;
}

const flags = (argv) => {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") o["dry-run"] = true;
    else if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[++i];
  }
  return o;
};

export function main(argv = process.argv.slice(2)) {
  const child = argv[0] === "child";
  const o = flags(child ? argv.slice(1) : argv);
  const host = path.resolve(o.host || process.env.GRAPHIFY_HOST || DEFAULT_HOST);
  const minBehind = Number(o["min-behind"] ?? DEFAULT_MIN_BEHIND);
  if (child) return runChild({ host, minBehind });
  if (!fs.existsSync(path.join(host, ".git"))) {
    console.log(`graph host ${host} is not a checkout`);
    return 1;
  }
  const slotDir = o["slot-dir"] || path.join(os.homedir(), ".routeflow", "heavy-slot");
  const facts = gather({ host, slotDir });
  const d = decide({
    ...facts,
    minBehind,
    minGapMin: Number(o["min-gap-min"] ?? DEFAULT_MIN_GAP_MIN),
  });
  if (facts.state.finishedAt && facts.state.exitCode && !facts.alert)
    d.line += `; last run exited ${facts.state.exitCode}`;
  if (facts.state.pid && !facts.state.finishedAt && !facts.running)
    d.line += `; last run (pid ${facts.state.pid}) ended without recording a result`;
  if (d.launch && !o["dry-run"]) d.line += ` (pid ${launchChild({ host, minBehind })})`;
  else if (d.launch) d.line += " (dry run: not started)";
  console.log(d.line);
  return d.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
