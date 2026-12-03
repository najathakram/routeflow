#!/usr/bin/env node
// The desk's prune queue (hygiene program B2, owner boxes 3 and 4 of 2026-12-02).
//   The merge desk appends one line here after each CONFIRMED squash (merge-desk.mjs). A 15-minute job
//   (jobs.json "tree-prune") runs `node scripts/fleet/prune-queue.mjs run`, which hands the queue to
//   `janitor --from-queue`. The janitor turns each entry into a --paths entry only when the tree on disk is
//   exactly what the queue says, then its own apply-time checks (merged, clean, idle, pushed, no process, no
//   junction) decide. A branch is never deleted by any of this.
//   Report-only for the first 24 h after the first entry; --apply after that (the owner's "report-only for the
//   first day"). One machine only: each entry carries `machine` and the janitor skips another machine's.
// usage: prune-queue.mjs run
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendLog, fleetDir, HERE, writeAtomic } from "./lib.mjs";

export const QUEUE_FILE = "prune-queue.jsonl";
export const START_FILE = "prune-queue.start";
export const REPORT_ONLY_HOURS = 24;
const HEX40 = /^[0-9a-f]{40}$/;

/** This machine's name: RF_MACHINE, else seats.json `machine` under the routeflow home, else "unknown". */
export function machineName({
  home = path.join(os.homedir(), ".routeflow"),
  env = process.env,
} = {}) {
  if (typeof env.RF_MACHINE === "string" && env.RF_MACHINE.trim()) return env.RF_MACHINE.trim();
  try {
    const m = JSON.parse(fs.readFileSync(path.join(home, "seats.json"), "utf8")).machine;
    if (typeof m === "string" && m.trim()) return m.trim();
  } catch {
    /* no seats.json: unknown */
  }
  return "unknown";
}

/** The reason an entry is not a well-formed queue line, or null. Shared by the desk's write and the janitor's read. */
export function entryProblem(e) {
  if (!e || typeof e !== "object") return "not an object";
  if (typeof e.machine !== "string" || !e.machine.trim()) return "machine missing";
  if (!Number.isInteger(e.pr) || e.pr <= 0) return "pr is not a positive integer";
  if (typeof e.headRef !== "string" || !e.headRef.trim()) return "headRef missing";
  if (typeof e.headSha !== "string" || !HEX40.test(e.headSha)) return "headSha is not 40 hex";
  if (typeof e.mergeCommit !== "string" || !HEX40.test(e.mergeCommit))
    return "mergeCommit is not 40 hex";
  return null;
}

/**
 * Queue one confirmed squash. Throws (never half-writes) on a malformed entry. The 24 h clock starts at the
 * first entry that was actually written and never moves.
 */
export function appendPruneEntry({ dir = fleetDir(), entry, now = () => new Date() }) {
  const bad = entryProblem(entry);
  if (bad) throw new Error(`prune queue: ${bad}`);
  appendLog(
    path.join(dir, QUEUE_FILE),
    {
      machine: entry.machine,
      pr: entry.pr,
      headRef: entry.headRef,
      headSha: entry.headSha,
      mergeCommit: entry.mergeCommit,
    },
    now,
  );
  const start = path.join(dir, START_FILE);
  if (!fs.existsSync(start)) {
    try {
      fs.writeFileSync(start, `${now().toISOString()}\n`, { flag: "wx" });
    } catch (e) {
      if (e.code !== "EEXIST") throw e; // another desk run won the race: its time stands
    }
  }
}

/** { apply, why }: --apply only once the first entry is at least 24 h old; anything unreadable stays report-only. */
export function pruneMode({ dir = fleetDir(), now = () => Date.now() }) {
  let startMs = NaN;
  try {
    startMs = Date.parse(fs.readFileSync(path.join(dir, START_FILE), "utf8").trim());
  } catch {
    return { apply: false, why: "no queue entry yet: the 24 h report-only clock has not started" };
  }
  if (!Number.isFinite(startMs))
    return { apply: false, why: "the clock file is unreadable: report-only" };
  const ageH = (+now() - startMs) / 3_600_000;
  if (ageH < 0) return { apply: false, why: "the clock file is in the future: report-only" };
  if (ageH < REPORT_ONLY_HOURS)
    return {
      apply: false,
      why: `report-only: the first entry is ${ageH.toFixed(1)} h old, apply starts at ${REPORT_ONLY_HOURS} h`,
    };
  return { apply: true, why: `the first entry is ${ageH.toFixed(1)} h old: apply` };
}

/** The janitor argv (without the node binary). Never --paths, never --target, never a branch delete. */
export function pruneArgs({ dir = fleetDir(), apply }) {
  return [
    path.join(HERE, "..", "janitor.mjs"),
    ...(apply ? ["--apply"] : []),
    "--from-queue",
    path.join(dir, QUEUE_FILE),
  ];
}

export function runJob({ dir = fleetDir(), now = () => Date.now(), spawn = spawnSync } = {}) {
  if (!fs.existsSync(path.join(dir, QUEUE_FILE))) {
    console.log("tree-prune: nothing queued yet");
    return 0;
  }
  const mode = pruneMode({ dir, now });
  console.log(`tree-prune: ${mode.why}`);
  const r = spawn(process.execPath, pruneArgs({ dir, apply: mode.apply }), {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  const code = r.status ?? 1;
  writeAtomic(path.join(dir, "tree-prune.json"), {
    at: new Date(+now()).toISOString(),
    apply: mode.apply,
    why: mode.why,
    exit: code,
  });
  return code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.argv[2] !== "run") {
    console.error("usage: prune-queue.mjs run");
    process.exit(2);
  }
  process.exitCode = runJob();
}
