#!/usr/bin/env node
// W-2208: one after-deploy E2E run per merge commit. Railway posts a `success` status for each service
// (api, web, mobile, root) and echoes, so one sha produces several `deployment_status` runs of ci.yml.
// This decides, in the e2e-gate job, whether THIS run is the one that tests the sha: it is unless an
// EARLIER run (lower run id) of the same sha is queued, in progress, or finished success/failure/timed_out.
// Cancelled and skipped runs do not count, so a cancelled run never leaves the sha untested; a failed run
// counts, so a red sha is not re-run by every echo (re-run it by hand). Lowest id wins, so two runs that
// start together cannot both skip. An API error fails OPEN (run=true), like ci-freshness-guard.mjs.
//
//   GITHUB_OUTPUT=... DEPLOY_SHA=... GITHUB_REPOSITORY=... GH_TOKEN=... GITHUB_RUN_ID=... node scripts/ci/e2e-once-per-sha.mjs
// Test-only: ONCE_PER_SHA_RUNS_JSON replaces the API read with that JSON (a workflow_runs array).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const COUNTS = new Set(["success", "failure", "timed_out"]);
const PENDING = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

/** The earlier run that already covers this sha, or null. */
export function coveringRun(runs, selfId) {
  const me = Number(selfId);
  return (
    runs.find(
      (r) =>
        r &&
        Number(r.id) < me &&
        (PENDING.has(r.status) || (r.status === "completed" && COUNTS.has(r.conclusion))),
    ) ?? null
  );
}

function main() {
  const {
    DEPLOY_SHA: sha,
    GITHUB_REPOSITORY: repo,
    GITHUB_RUN_ID: self,
    GITHUB_OUTPUT: out,
  } = process.env;
  if (!out) {
    console.error("::error::GITHUB_OUTPUT is not set; refusing to exit 0 without publishing `run`");
    return 2;
  }
  const publish = (v) => fs.appendFileSync(out, `run=${v}\n`);
  let runs;
  try {
    if (process.env.ONCE_PER_SHA_RUNS_JSON) runs = JSON.parse(process.env.ONCE_PER_SHA_RUNS_JSON);
    else {
      if (!sha || !repo || !self)
        throw new Error("DEPLOY_SHA, GITHUB_REPOSITORY or GITHUB_RUN_ID unset");
      const r = spawnSync(
        "gh",
        [
          "api",
          `repos/${repo}/actions/workflows/ci.yml/runs?event=deployment_status&head_sha=${sha}&per_page=100`,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      if (r.status !== 0)
        throw new Error(
          `gh api exit ${r.status}: ${(r.stderr || r.error || "").toString().slice(0, 200)}`,
        );
      runs = JSON.parse(r.stdout).workflow_runs;
    }
    if (!Array.isArray(runs)) throw new Error("workflow_runs was not an array");
  } catch (e) {
    console.log(
      `::warning::once-per-sha could not read the runs (${e.message}); proceeding rather than skipping`,
    );
    publish("true");
    return 0;
  }
  const cover = coveringRun(runs, self);
  if (cover) {
    console.log(
      `::notice::Skipping: run ${cover.id} (${cover.status}/${cover.conclusion ?? "-"}) already tests ${sha}`,
    );
    publish("false");
  } else {
    console.log(`::notice::No earlier run covers ${sha}; this run tests it`);
    publish("true");
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
