#!/usr/bin/env node
// Self-contained scheduler launcher. install-scheduler.mjs copies this file to ~/.routeflow/fleet/launcher.mjs
// and the scheduled entry runs: node launcher.mjs <checkout>. It imports nothing from the repo, so a removed
// or moved checkout still leaves a visible, red heartbeat instead of a silent failure.
// A red heartbeat keeps the LAST GOOD `at` (null when there never was one) and puts the failure time in
// `failedAt`, so a page that judges only by age never shows a dead checkout as fresh.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HARD_TIMEOUT_MS = 285_000;

/** Same contract as lib.mjs writeAtomic (temp file in the same dir, then rename); kept inline on purpose. */
export function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`,
  );
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function launch({
  checkout,
  home = os.homedir(),
  now = () => Date.now(),
  exists = fs.existsSync,
  write = writeAtomic,
  read = (f) => fs.readFileSync(f, "utf8"),
  spawn = spawnSync,
  node = process.execPath,
}) {
  const hb = path.join(home, ".routeflow", "fleet", "scheduler-heartbeat.json");
  const red = (reason) => {
    let lastGood = null;
    try {
      const prev = JSON.parse(read(hb));
      if (typeof prev.at === "string" && Number.isFinite(Date.parse(prev.at))) lastGood = prev.at;
    } catch {
      // no previous heartbeat
    }
    write(
      hb,
      JSON.stringify({
        at: lastGood,
        failedAt: new Date(now()).toISOString(),
        ok: false,
        overall: "RED",
        reason,
        checkout: checkout || null,
      }),
    );
    return 1;
  };
  const jobs = checkout ? path.join(checkout, "scripts", "fleet", "jobs.mjs") : "";
  if (!checkout || !exists(jobs))
    return red(`jobs.mjs missing at ${checkout || "(no checkout given)"}`);
  const r = spawn(node, [jobs, "run"], {
    cwd: checkout,
    timeout: HARD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
    stdio: "ignore",
  });
  if (r.error || r.status !== 0)
    return red(
      `jobs.mjs run failed: ${r.error?.message ?? `exit ${r.status} ${r.signal ?? ""}`.trim()}`,
    );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = launch({ checkout: process.argv[2] });
}
