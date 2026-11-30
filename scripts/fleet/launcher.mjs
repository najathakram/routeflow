#!/usr/bin/env node
// Self-contained scheduler launcher. install-scheduler.mjs copies this file to ~/.routeflow/fleet/launcher.mjs
// and the scheduled entry runs: node launcher.mjs <checkout>. It imports nothing from the repo, so a removed
// or moved checkout still leaves a visible, red heartbeat instead of a silent failure.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HARD_TIMEOUT_MS = 285_000;

export function launch({
  checkout,
  home = os.homedir(),
  now = () => Date.now(),
  exists = fs.existsSync,
  write = (f, c) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, c)),
  spawn = spawnSync,
  node = process.execPath,
}) {
  const hb = path.join(home, ".routeflow", "fleet", "scheduler-heartbeat.json");
  const jobs = checkout ? path.join(checkout, "scripts", "fleet", "jobs.mjs") : "";
  if (!checkout || !exists(jobs)) {
    write(
      hb,
      JSON.stringify({
        at: new Date(now()).toISOString(),
        ok: false,
        overall: "RED",
        reason: `jobs.mjs missing at ${checkout || "(no checkout given)"}`,
        checkout: checkout || null,
      }),
    );
    return 1;
  }
  const r = spawn(node, [jobs, "run"], {
    cwd: checkout,
    timeout: HARD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
    stdio: "ignore",
  });
  if (r.error || r.status !== 0) {
    write(
      hb,
      JSON.stringify({
        at: new Date(now()).toISOString(),
        ok: false,
        overall: "RED",
        reason: `jobs.mjs run failed: ${r.error?.message ?? `exit ${r.status} ${r.signal ?? ""}`.trim()}`,
        checkout,
      }),
    );
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = launch({ checkout: process.argv[2] });
}
