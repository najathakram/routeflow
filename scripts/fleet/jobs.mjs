#!/usr/bin/env node
// One scheduler entry runs everything: reads jobs.json, runs what is due, never overlaps a job with itself,
// writes a heartbeat and a per-job last-result file under ~/.routeflow/fleet/.
// usage: jobs.mjs [run] | status | list      (run is what the scheduler calls)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HERE, fleetDir } from "./lib.mjs";

const REPO_ROOT = path.resolve(HERE, "..", "..");
const jobFile = (dir, id) => path.join(dir, "jobs", `${id}.json`);
const runFile = (dir, id) => path.join(dir, "jobs", `${id}.running`);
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
}) {
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "heartbeat.json"),
    JSON.stringify({ at: new Date(now()).toISOString() }),
  );
  const ran = [];
  await Promise.all(
    forMachine(jobs, platform).map(async (job) => {
      const last = readJson(jobFile(dir, job.id));
      if (last && now() - Date.parse(last.startedAt) < job.everyMinutes * 60_000 - 30_000) return;
      const running = readJson(runFile(dir, job.id));
      if (running && now() - running.at < job.timeoutSec * 2000) return; // never overlap itself
      fs.writeFileSync(runFile(dir, job.id), JSON.stringify({ at: now(), pid: process.pid }));
      const startedAt = now();
      let r;
      try {
        r = await exec(job);
      } catch (e) {
        r = { code: 1, out: String(e.message), timedOut: false };
      }
      fs.writeFileSync(
        jobFile(dir, job.id),
        JSON.stringify({
          id: job.id,
          startedAt: new Date(startedAt).toISOString(),
          finishedAt: new Date(now()).toISOString(),
          exitCode: r.code,
          ok: r.code === 0 && !r.timedOut,
          timedOut: r.timedOut,
          tail: r.out.trim().split("\n").slice(-3).join(" | ").slice(0, 300),
        }),
      );
      fs.rmSync(runFile(dir, job.id), { force: true });
      ran.push(job.id);
    }),
  );
  return ran;
}

/** One line per job and one overall light: RED when a job is late by more than 2x its interval. */
export function status({
  jobs,
  dir = fleetDir(),
  now = () => Date.now(),
  platform = process.platform,
}) {
  const lines = [];
  let red = false;
  let amber = false;
  const hb = readJson(path.join(dir, "heartbeat.json"));
  const hbAge = hb ? (now() - Date.parse(hb.at)) / 60_000 : null;
  const hbLate = hbAge === null || hbAge > 10;
  if (hbLate) red = true;
  lines.push(
    `scheduler heartbeat: ${hbAge === null ? "NEVER" : hbAge.toFixed(0) + " min ago"}${hbLate ? " LATE" : ""}`,
  );
  for (const job of forMachine(jobs, platform)) {
    const last = readJson(jobFile(dir, job.id));
    if (!last) {
      lines.push(`${job.id.padEnd(18)} never run`);
      amber = true;
      continue;
    }
    const age = (now() - Date.parse(last.finishedAt)) / 60_000;
    const late = age > 2 * job.everyMinutes;
    if (late) red = true;
    if (!last.ok) amber = true;
    const mark = late ? "LATE " : last.ok ? "ok   " : "FAIL ";
    lines.push(
      `${job.id.padEnd(18)} ${mark} age ${age.toFixed(0)} min (every ${job.everyMinutes}) ${last.tail}`,
    );
  }
  const light = red ? "RED" : amber ? "AMBER" : "GREEN";
  lines.push(`overall: ${light}`);
  return { lines, light };
}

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
        .map((j) => `${j.id} every ${j.everyMinutes} min`)
        .join("\n"),
    );
  } else {
    console.log(`ran: ${(await runDue({ jobs })).join(", ") || "nothing due"}`);
  }
}
