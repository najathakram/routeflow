#!/usr/bin/env node
// graph-job.mjs: the fleet job that keeps the graph host fresh (routine R7, turned on 2026-12-01).
// usage: graph-job.mjs [--host <dir>] [--min-behind 1] [--min-gap-min 120] [--full-every-h 24] [--slot-dir <d>] [--dry-run]
//        graph-job.mjs child --host <dir> --mode incremental|full     (the detached runner; never by hand)
//
// Every run is quick (the scheduler's whole run stops at 270 s): it decides, and when a refresh is due it
// starts scripts/graph-refresh.mjs DETACHED and returns. Near-realtime (owner ask 2026-12-01: keep the graph
// almost realtime at no token cost): the job runs every 5 min and there are two kinds of refresh.
//   INCREMENTAL (graph-refresh --incremental: only the files changed since BUILT_AT, AST, no LLM, no heavy
//     slot QUEUE) whenever origin/master is >= --min-behind (1) commits past BUILT_AT's sha. It still obeys the
//     heavy slot's machine caps (~/.routeflow/heavy-slot/max-cpu, max-mem): over one, it waits for the next tick.
//   FULL (graph-refresh in the heavy slot) when the last full rebuild is >= --full-every-h old (nightly), the
//     last incremental's canary did not pass, or the last run failed; and only when the last full start was
//     >= --min-gap-min ago and the heavy-slot queue is empty with a slot free (never delays a verify or push).
//     A due full that must wait still lets a healthy incremental run meanwhile.
// No refresh starts while one is running (state pid alive).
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
import {
  inspectMaxCpuFile,
  inspectMaxMemFile,
  loadOverReason,
  parseLoadPct,
  sampleMachineLoad,
} from "../lib/heavy-slot.mjs";
import { staleRunMin } from "../lib/graph-limits.mjs";
import { HERE, fleetDir, writeAtomic } from "./lib.mjs";

export const DEFAULT_HOST = "C:/ClaudeCode/rf-mobile-release";
export const DEFAULT_MIN_BEHIND = 1;
export const DEFAULT_MIN_GAP_MIN = 120;
export const DEFAULT_FULL_EVERY_H = 24;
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

/**
 * How long a run may stay "running" before it is treated as lost, per mode. A full run includes its wait
 * in the heavy-slot queue (often 40+ min) plus the build; an incremental measured 175-273 s on 12-01 but may
 * run its whole hour, so both limits derive from the build timeouts (graph-limits.mjs staleRunMin).
 * Past the limit a live pid is most likely a recycled Windows pid, so the run is never trusted again.
 */
export const STALE_RUN_MIN = staleRunMin();

/**
 * Why the recorded run is lost, or null. Lost = no result was recorded and either its pid is gone (killed,
 * e.g. by a reboot) or it has been "running" past STALE_RUN_MIN (stale, or a recycled pid that kept
 * pidAlive true forever). A lost run is never left looking healthy (R-649, 12-01).
 */
export function staleReason(state, now, alive) {
  if (!state?.pid || state.finishedAt) return null;
  const mode = state.mode === "full" ? "full" : "incremental";
  const who = `run pid ${state.pid} (${mode}, started ${state.startedAt ?? "?"})`;
  if (!alive) return `${who} ended without recording a result`;
  const startMs = Date.parse(state.startedAt ?? "");
  const ageMin = Number.isFinite(startMs) ? Math.floor((now - startMs) / 60_000) : Infinity;
  if (ageMin <= STALE_RUN_MIN[mode]) return null;
  return `${who} still marked running after ${Number.isFinite(ageMin) ? ageMin : "?"} min (limit ${STALE_RUN_MIN[mode]}): stale, or a recycled pid`;
}

/**
 * Close a lost run: an alert (kept if graph-refresh left a more specific one) turns ops-health red, and
 * exit -1 makes the next decide treat it as a failed run, so only a full rebuild retries. Never kills the
 * pid: it may belong to another process now.
 */
export function recordLostRun({ host, dir = fleetDir(), reason, now = Date.now() }) {
  const at = new Date(now).toISOString();
  if (!fs.existsSync(alertFile(host))) {
    fs.mkdirSync(path.dirname(alertFile(host)), { recursive: true });
    fs.writeFileSync(alertFile(host), `${at} graph-job: ${reason}; see ${logFile(dir)}\n`);
  }
  const state = readJson(stateFile(dir)) ?? {};
  writeAtomic(stateFile(dir), { ...state, finishedAt: at, exitCode: -1, lost: reason });
}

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
 * The pure verdict. Inputs are facts; returns {launch, mode, ok, line}.
 * ok=false only for what needs a human look: an alert on file, an unreadable host, or a run that
 * stopped without saying so.
 */
export function decide({
  behind,
  builtSha,
  builtMode = null,
  builtCanary = null,
  lastFullAtMs = null,
  lastExitCode = null,
  lastFullStartMs = null,
  alert,
  running,
  now,
  minBehind = DEFAULT_MIN_BEHIND,
  minGapMin = DEFAULT_MIN_GAP_MIN,
  fullEveryH = DEFAULT_FULL_EVERY_H,
  slot,
  loadOver = null,
  lost = null,
}) {
  const where = `graph@${builtSha ? builtSha.slice(0, 9) : "none"} ${behind ?? "?"} behind`;
  const alertNote = alert ? `; REFRESH-ALERT: ${alert.trim().split("\n")[0].slice(0, 160)}` : "";
  const lostNote = lost ? `; LOST RUN: ${lost}` : "";
  const out = (launch, mode, ok, why) => ({
    launch,
    mode,
    ok: ok && !alert && !lost,
    line: `${where}: ${why}${alertNote}${lostNote}`,
  });
  if (running)
    return out(
      false,
      null,
      true,
      `${running.mode || "refresh"} running (pid ${running.pid}, since ${running.startedAt})`,
    );
  if (behind === null && builtSha)
    return out(false, null, false, "cannot count commits behind (bad sha?)");
  const fullAgeH = lastFullAtMs ? (now - lastFullAtMs) / 3_600_000 : Infinity;
  const lastFailed = Number.isInteger(lastExitCode) && lastExitCode !== 0;
  const fullWhy = !builtSha
    ? "no graph yet"
    : lastFailed
      ? `last run exited ${lastExitCode}`
      : builtMode === "incremental" && builtCanary && builtCanary !== "pass"
        ? `incremental canary ${builtCanary}`
        : fullAgeH >= fullEveryH
          ? `last full rebuild ${Number.isFinite(fullAgeH) ? `${fullAgeH.toFixed(0)} h` : "never"} ago`
          : null;
  const moved = !builtSha || behind >= minBehind;
  if (fullWhy) {
    const gapMin = lastFullStartMs ? (now - lastFullStartMs) / 60_000 : Infinity;
    const wait =
      gapMin < minGapMin
        ? `last full start ${gapMin.toFixed(0)} min ago (gap ${minGapMin})`
        : slot.queued > 0 || slot.held >= slot.slots
          ? `waiting for an idle heavy slot (${slot.queued} queued, ${slot.held}/${slot.slots} held)`
          : null;
    if (!wait) return out(true, "full", true, `full rebuild due (${fullWhy}), starting`);
    // a healthy graph keeps moving incrementally while the full rebuild waits; a failing one does not retry
    if (moved && builtSha && !lastFailed)
      return incremental(`full due (${fullWhy}) but ${wait}`, "incremental now");
    return out(false, null, true, `full rebuild due (${fullWhy}), ${wait}`);
  }
  if (!moved) return out(false, null, true, `fresh (incremental at >= ${minBehind})`);
  return incremental("master moved", "starting incremental refresh");

  // an incremental run (~3 min, one python process) skips the heavy-slot QUEUE but still obeys the slot's
  // machine caps (max-cpu / max-mem): over a cap it waits for the next 5-min tick instead of adding load
  function incremental(why, go) {
    return loadOver
      ? out(false, null, true, `${why}; incremental waits: machine ${loadOver}`)
      : out(true, "incremental", true, `${why}, ${go}`);
  }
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
  const open = Boolean(state.pid && !state.finishedAt);
  const lost = open ? staleReason(state, now, pidAlive(state.pid)) : null;
  const running =
    open && !lost ? { pid: state.pid, startedAt: state.startedAt, mode: state.mode } : null;
  // records written before 2026-12-01 have no mode: they were full builds
  const lastFull = built?.lastFullAt ?? (built && !built.mode ? built.builtAt : null);
  return {
    builtSha,
    behind,
    builtMode: built?.mode ?? null,
    builtCanary: built?.canary ?? null,
    lastFullAtMs: lastFull ? Date.parse(lastFull) : null,
    lastExitCode: state.finishedAt && Number.isInteger(state.exitCode) ? state.exitCode : null,
    lastFullStartMs: state.lastFullStartedAt ? Date.parse(state.lastFullStartedAt) : null,
    alert: readText(alertFile(host)),
    running,
    lost,
    now,
    slot: slotState(slotDir),
    state,
  };
}

/** Start the detached child, record its pid. */
export function launchChild({ host, mode, dir = fleetDir(), spawnFn = spawn, now = Date.now() }) {
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(logFile(dir), "a");
  const child = spawnFn(
    process.execPath,
    [fileURLToPath(import.meta.url), "child", "--host", host, "--mode", mode],
    { cwd: REPO_ROOT, detached: true, stdio: ["ignore", fd, fd], windowsHide: true },
  );
  child.unref?.();
  fs.closeSync(fd);
  const prev = readJson(stateFile(dir)) ?? {};
  const startedAt = new Date(now).toISOString();
  writeAtomic(stateFile(dir), {
    pid: child.pid,
    startedAt,
    host,
    mode,
    lastFullStartedAt: mode === "full" ? startedAt : (prev.lastFullStartedAt ?? null),
  });
  return child.pid;
}

/** The detached runner: graph-refresh, then record the result; a silent failure becomes an alert. */
export function runChild({
  host,
  mode = "incremental",
  dir = fleetDir(),
  run = spawnSync,
  log = (s) => process.stdout.write(s),
}) {
  const started = readJson(stateFile(dir)) ?? {};
  // incremental: changed files only, no heavy slot; full: --min-behind 0 so a nightly rebuild runs even when
  // master has not moved, inside the heavy slot graph-refresh takes itself
  const args = mode === "full" ? ["--min-behind", "0"] : ["--incremental", "--min-behind", "1"];
  log(`\n=== ${new Date().toISOString()} graph-refresh --host ${host} ${args.join(" ")}\n`);
  const t0 = Date.now();
  const r = run(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "graph-refresh.mjs"), "--host", host, ...args],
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
    mode,
    finishedAt: new Date().toISOString(),
    exitCode: code,
    durationMs: Date.now() - t0,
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

/** The heavy slot's machine caps (max-cpu / max-mem files, else its env defaults) vs one load sample. */
export async function machineOver(slotDir, sample = sampleMachineLoad) {
  const cap = (f, env) => (f.state === "ok" ? f.value : parseLoadPct(env));
  const caps = {
    maxCpuPct: cap(inspectMaxCpuFile(slotDir), process.env.RF_HEAVY_SLOT_MAX_CPU_PCT),
    maxMemPct: cap(inspectMaxMemFile(slotDir), process.env.RF_HEAVY_SLOT_MAX_MEM_PCT),
  };
  try {
    return loadOverReason(await sample(), caps);
  } catch {
    return null; // an unreadable sample never blocks the graph
  }
}

export async function main(argv = process.argv.slice(2), { sample = sampleMachineLoad } = {}) {
  const child = argv[0] === "child";
  const o = flags(child ? argv.slice(1) : argv);
  const host = path.resolve(o.host || process.env.GRAPHIFY_HOST || DEFAULT_HOST);
  if (child) return runChild({ host, mode: o.mode === "full" ? "full" : "incremental" });
  if (!fs.existsSync(path.join(host, ".git"))) {
    console.log(`graph host ${host} is not a checkout`);
    return 1;
  }
  const slotDir = o["slot-dir"] || path.join(os.homedir(), ".routeflow", "heavy-slot");
  let facts = gather({ host, slotDir });
  // a lost run (killed, stale, recycled pid) is closed as a failure before deciding: red now, full next
  if (facts.lost && !o["dry-run"]) {
    recordLostRun({ host, reason: facts.lost });
    console.error(`graph-job: closed a lost run: ${facts.lost}`);
    facts = gather({ host, slotDir });
  }
  const opts = {
    ...facts,
    minBehind: Number(o["min-behind"] ?? DEFAULT_MIN_BEHIND),
    minGapMin: Number(o["min-gap-min"] ?? DEFAULT_MIN_GAP_MIN),
    fullEveryH: Number(o["full-every-h"] ?? DEFAULT_FULL_EVERY_H),
  };
  let d = decide(opts);
  // only an incremental start pays the ~3 s machine sample (a full one waits in the slot's own admission)
  if (d.launch && d.mode === "incremental")
    d = decide({ ...opts, loadOver: await machineOver(slotDir, sample) });
  if (facts.state.finishedAt && facts.state.exitCode && !facts.alert)
    d.line += `; last run exited ${facts.state.exitCode}`;
  if (d.launch && !o["dry-run"])
    d.line += ` ${d.mode} (pid ${launchChild({ host, mode: d.mode })})`;
  else if (d.launch) d.line += " (dry run: not started)";
  console.log(d.line);
  return d.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
