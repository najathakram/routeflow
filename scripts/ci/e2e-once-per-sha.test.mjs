// W-2208: one after-deploy E2E run per sha (scripts/ci/e2e-once-per-sha.mjs), and the smoke wiring in ci.yml.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { coveringRun } from "./e2e-once-per-sha.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "e2e-once-per-sha.mjs");
const ci = fs
  .readFileSync(path.join(here, "..", "..", ".github", "workflows", "ci.yml"), "utf8")
  .replace(/\r\n/g, "\n");

const run = (id, status, conclusion = null) => ({ id, status, conclusion });

test("the first of four service events tests the sha; the later three skip", () => {
  const runs = [run(1, "in_progress"), run(2, "queued"), run(3, "queued"), run(4, "queued")];
  assert.equal(coveringRun(runs, 1), null);
  for (const id of [2, 3, 4]) assert.equal(coveringRun(runs, id)?.id, 1);
});

test("a finished earlier run covers the sha, red or green", () => {
  assert.equal(coveringRun([run(1, "completed", "failure")], 5)?.id, 1);
  assert.equal(coveringRun([run(1, "completed", "success")], 5)?.id, 1);
  assert.equal(coveringRun([run(1, "completed", "timed_out")], 5)?.id, 1);
});

test("cancelled and skipped earlier runs do not cover it; later ids never do", () => {
  assert.equal(
    coveringRun([run(1, "completed", "cancelled"), run(2, "completed", "skipped")], 5),
    null,
  );
  assert.equal(coveringRun([run(9, "in_progress")], 5), null);
});

function runScript(env) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "once-")), "out");
  fs.writeFileSync(out, "");
  const r = spawnSync("node", [script], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env },
    encoding: "utf8",
  });
  return { status: r.status, output: fs.readFileSync(out, "utf8").trim(), stdout: r.stdout };
}

test("script: publishes run=false when covered, run=true when not", () => {
  const runs = JSON.stringify([run(10, "in_progress")]);
  assert.equal(
    runScript({ ONCE_PER_SHA_RUNS_JSON: runs, GITHUB_RUN_ID: "11", DEPLOY_SHA: "abc" }).output,
    "run=false",
  );
  assert.equal(
    runScript({ ONCE_PER_SHA_RUNS_JSON: runs, GITHUB_RUN_ID: "10", DEPLOY_SHA: "abc" }).output,
    "run=true",
  );
});

test("script: a bad read fails open, a missing GITHUB_OUTPUT exits 2", () => {
  const r = runScript({ ONCE_PER_SHA_RUNS_JSON: "{not json", GITHUB_RUN_ID: "11" });
  assert.equal(r.output, "run=true");
  const none = spawnSync("node", [script], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(none.status, 2);
});

test("ci.yml: the gate runs the once-per-sha step and e2e runs @smoke unless a manual full run", () => {
  assert.match(ci, /run: node scripts\/ci\/e2e-once-per-sha\.mjs/);
  assert.match(
    ci,
    /\n {6}run: \$\{\{ steps\.once\.outputs\.run \|\| steps\.freshness\.outputs\.run \}\}/,
  );
  assert.match(ci, /run: npx playwright test \$E2E_GREP --global-timeout=/);
  assert.match(
    ci,
    /E2E_GREP: \$\{\{ \(github\.event_name != 'workflow_dispatch' \|\| !inputs\.full\) && '--grep @smoke' \|\| '' \}\}/,
  );
  assert.match(ci, /^ {6}full:\n {8}description:.*\n {8}type: boolean\n {8}default: false/m);
});
