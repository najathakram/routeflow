#!/usr/bin/env node
// One scheduler entry runs everything: reads jobs.json, runs what is due, never overlaps a job with itself,
// writes jobs/<id>.json per job and scheduler-heartbeat.json under ~/.routeflow/fleet/ (Ops page reads `at`).
// usage: jobs.mjs [run] | status | list      (run is what the scheduler's launcher calls)
// Jobs marked "first": true (runner-refresh) run one by one before the rest start, so a config change the
// refresh fast-forwards in reaches this cycle's other jobs.
// Pause one job: create ~/.routeflow/fleet/jobs/<id>.paused (its first line, if any, is the reason); delete
// it to resume. A paused job is skipped and logged, status shows it PAUSED (AMBER, never late or RED), the
// heartbeat lists it, and the Ops board shows it "paused".
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEDULER_GIT_TIMEOUT_MS, treeProblem } from "../../.claude/hooks/ops-run.mjs";
import { HERE, fleetDir, writeAtomic } from "./lib.mjs";

export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const RUN_HARD_STOP_MS = 270_000;
const jobFile = (dir, id) => path.join(dir, "jobs", `${id}.json`);
const runFile = (dir, id) => path.join(dir, "jobs", `${id}.running`);
export const pauseFile = (dir, id) => path.join(dir, "jobs", `${id}.paused`);

/** { since, reason } when jobs/<id>.paused exists (reason: its first line, or null), else null. */
export function readPause(dir, id) {
  try {
    const f = pauseFile(dir, id);
    const since = fs.statSync(f).mtime.toISOString();
    const first = fs.readFileSync(f, "utf8").split(/\r?\n/)[0].trim().slice(0, 200);
    return { since, reason: first || null };
  } catch {
    return null;
  }
}
export const heartbeatFile = (dir) => path.join(dir, "scheduler-heartbeat.json");
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

export const loadJobs = (file = path.join(HERE, "jobs.json")) =>
  JSON.parse(fs.readFileSync(file, "utf8")).jobs;
export const forMachine = (jobs, platform = process.platform) =>
  jobs.filter((j) => j.machine === "any" || j.machine === platform);

export function execJob(job, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    const [first, ...args] = job.command;
    const cmd = first === "node" ? process.execPath : first; // the scheduler's PATH may lack node
    const p = spawn(cmd, args, {
      cwd,
      timeout: job.timeoutSec * 1000,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    let out = "";
    const take = (b) => {
      out = (out + b).slice(-2000);
    };
    p.stdout.on("data", take);
    p.stderr.on("data", take);
    p.on("error", (e) => resolve({ code: 127, out: e.message, timedOut: false }));
    p.on("close", (code, sig) => resolve({ code: code ?? 1, out, timedOut: sig === "SIGKILL" }));
  });
}

export async function runDue({
  jobs,
  dir = fleetDir(),
  now = () => Date.now(),
  exec = execJob,
  platform = process.platform,
  log = (line) => console.log(line),
}) {
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  const ran = [];
  const one = async (job) => {
    const paused = readPause(dir, job.id);
    if (paused) {
      log(
        `paused: ${job.id}${paused.reason ? ` (${paused.reason})` : ""} since ${paused.since}; skipped`,
      );
      return;
    }
    const last = readJson(jobFile(dir, job.id));
    if (last && now() - Date.parse(last.startedAt) < job.everyMinutes * 60_000 - 30_000) return;
    const running = readJson(runFile(dir, job.id));
    if (running && now() - running.at < job.timeoutSec * 2000) return; // never overlap itself
    writeAtomic(runFile(dir, job.id), { at: now(), pid: process.pid });
    const startedAt = now();
    let r;
    try {
      r = await exec(job);
    } catch (e) {
      r = { code: 1, out: String(e.message), timedOut: false };
    }
    const finished = new Date(now()).toISOString();
    writeAtomic(jobFile(dir, job.id), {
      id: job.id,
      at: finished,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: finished,
      exitCode: r.code,
      ok: r.code === 0 && !r.timedOut,
      timedOut: r.timedOut,
      tail: r.out.trim().split("\n").slice(-3).join(" | ").slice(0, 300),
    });
    fs.rmSync(runFile(dir, job.id), { force: true });
    ran.push(job.id);
  };
  const mine = forMachine(jobs, platform);
  for (const job of mine.filter((j) => j.first)) await one(job);
  await Promise.all(mine.filter((j) => !j.first).map(one));
  return ran;
}

/**
 * One line per job and one overall light. RED: the scheduler heartbeat is missing, late (> 10 min) or not ok;
 * a job late by more than 2x its interval; or a failed job marked redOnFail. AMBER: other failures, never run.
 */
export function status({
  jobs,
  dir = fleetDir(),
  now = () => Date.now(),
  platform = process.platform,
}) {
  const lines = [];
  let red = false;
  let amber = false;
  const hb = readJson(heartbeatFile(dir));
  // A launcher failure keeps the last good `at` (null when none) and records failedAt, so the age stays honest.
  const hbAt = hb ? Date.parse(hb.at) : NaN;
  const hbAge = Number.isFinite(hbAt) ? (now() - hbAt) / 60_000 : null;
  const hbBad = hbAge === null || hbAge > 10 || hb.ok === false;
  if (hbBad) red = true;
  lines.push(
    `scheduler heartbeat: ${hbAge === null ? "NEVER" : hbAge.toFixed(0) + " min ago"}${hbAge > 10 ? " LATE" : ""}${hb && hb.ok === false ? ` NOT OK (${hb.reason ?? hb.overall}${hb.failedAt ? ` at ${hb.failedAt}` : ""})` : ""}${hb?.checkout ? ` checkout ${hb.checkout} @ ${String(hb.head).slice(0, 10)}` : ""}`,
  );
  for (const job of forMachine(jobs, platform)) {
    const paused = readPause(dir, job.id);
    if (paused) {
      // deliberate, so never a page; AMBER so a forgotten pause cannot hide behind GREEN
      amber = true;
      lines.push(
        `${job.id.padEnd(18)} PAUSED since ${paused.since}${paused.reason ? ` (${paused.reason})` : ""}; delete jobs/${job.id}.paused to resume`,
      );
      continue;
    }
    const last = readJson(jobFile(dir, job.id));
    if (!last) {
      lines.push(`${job.id.padEnd(18)} never run`);
      amber = true;
      continue;
    }
    const age = (now() - Date.parse(last.finishedAt)) / 60_000;
    const late = age > 2 * job.everyMinutes;
    if (late) red = true;
    // amberExitCodes: exits that mean "could not check right now" (a drained rate limit): AMBER even on a redOnFail
    // job. A timeout, or any other exit, is still a failure.
    const softFail =
      !last.ok && !last.timedOut && (job.amberExitCodes ?? []).includes(last.exitCode);
    if (!last.ok) {
      if (job.redOnFail && !softFail) red = true;
      else amber = true;
    }
    const mark = late
      ? "LATE "
      : last.ok
        ? "ok   "
        : softFail
          ? "AMBER"
          : job.redOnFail
            ? "RED  "
            : "FAIL ";
    lines.push(
      `${job.id.padEnd(18)} ${mark} age ${age.toFixed(0)} min (every ${job.everyMinutes}) ${last.tail}`,
    );
  }
  const light = red ? "RED" : amber ? "AMBER" : "GREEN";
  lines.push(`overall: ${light}`);
  return { lines, light };
}

/** After a run: the heartbeat the Ops page and status() read. */
export function writeHeartbeat({
  dir,
  jobs,
  now = () => Date.now(),
  platform,
  checkout,
  head,
  check = (tree) => treeProblem(tree, { timeoutMs: SCHEDULER_GIT_TIMEOUT_MS }),
}) {
  const hb = { at: new Date(now()).toISOString(), ok: true, overall: "?", checkout, head };
  // Only a clean tree on origin/master is published as the ops tree (R-708); ops-run.mjs runs the
  // same check on its side.
  const refused = checkout ? check(checkout) : null;
  if (refused) {
    hb.checkout = null;
    hb.checkoutRefused = `${checkout}: ${refused}`;
  }
  // Write a fresh heartbeat first so status() judges the jobs, not this run's own previous heartbeat.
  writeAtomic(heartbeatFile(dir), hb);
  const s = status({ jobs, dir, now, platform });
  const paused = forMachine(jobs, platform)
    .map((j) => ({ id: j.id, ...readPause(dir, j.id) }))
    .filter((p) => p.since);
  if (paused.length) hb.paused = paused;
  hb.overall = s.light;
  hb.ok = s.light !== "RED";
  writeAtomic(heartbeatFile(dir), hb);
  return hb;
}

const gitHead = (cwd) => {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] ?? "run";
  const jobs = loadJobs();
  if (cmd === "status") {
    const s = status({ jobs });
    console.log(s.lines.join("\n"));
    process.exitCode = { GREEN: 0, AMBER: 1, RED: 2 }[s.light];
  } else if (cmd === "list") {
    console.log(
      forMachine(jobs)
        .map((j) => `${j.id} every ${j.everyMinutes} min${j.redOnFail ? " (red on fail)" : ""}`)
        .join("\n"),
    );
  } else {
    setTimeout(() => process.exit(3), RUN_HARD_STOP_MS).unref(); // whole-run hard stop
    const ran = await runDue({ jobs });
    const hb = writeHeartbeat({
      dir: fleetDir(),
      jobs,
      checkout: REPO_ROOT,
      head: gitHead(REPO_ROOT),
    });
    console.log(`ran: ${ran.join(", ") || "nothing due"}; overall ${hb.overall}`);
  }
}
