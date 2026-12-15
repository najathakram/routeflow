// e2e-suites.test.mjs (P6): the marketing-site Playwright projects run nightly, not after a deploy.
//   1. ci.yml's after-deploy e2e step and post-deploy.yml's Playwright step run E2E_SUITE=app;
//   2. e2e-marketing-nightly.yml is scheduled and runs E2E_SUITE=marketing, then (C5) the quarantined app tests
//      with E2E_SUITE=app (pinned in e2e-quarantine-wiring.test.mjs);
//   3. no other workflow step runs `playwright test` without an E2E_SUITE; nightly.yml (W-2208, scheduled)
//      runs the full app suite with E2E_SUITE=app. ci.yml's after-deploy run adds `--grep @smoke` via E2E_GREP.
// Which spec files each suite holds is pinned in apps/web/lib/e2e-suites.test.ts (it loads the real
// playwright.config.ts). Pure text checks, no YAML package: plain `node --test`, no install.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const wfDir = path.join(repoRoot, ".github", "workflows");
const read = (f) => fs.readFileSync(path.join(wfDir, f), "utf8").replace(/\r\n/g, "\n");

/** Every step that runs `playwright test`, with the E2E_SUITE its env sets (null = none). */
export function playwrightSteps(text) {
  const lines = text.split("\n");
  const out = [];
  lines.forEach((l, i) => {
    if (!/\brun:\s.*\bplaywright test\b/.test(l)) return;
    const indent = l.search(/\S/);
    let suite = null;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j];
      if (t.trim() === "" || t.trim().startsWith("#")) continue;
      if (t.search(/\S/) < indent) break;
      if (t.search(/\S/) === indent && /^\s*-\s/.test(t)) break;
      const m = /^\s*E2E_SUITE:\s*["']?([a-z]+)["']?\s*$/.exec(t);
      if (m) suite = m[1];
    }
    out.push({ line: i + 1, suite });
  });
  return out;
}

const suites = (file) => playwrightSteps(read(file)).map((s) => s.suite);

test("the after-deploy runs are app-only: ci.yml e2e and post-deploy.yml set E2E_SUITE=app", () => {
  assert.deepEqual(suites("ci.yml"), ["app"]);
  assert.deepEqual(suites("post-deploy.yml"), ["app"]);
});

test("the marketing nightly is scheduled and runs E2E_SUITE=marketing (then C5's quarantined app tests)", () => {
  const text = read("e2e-marketing-nightly.yml");
  assert.deepEqual(suites("e2e-marketing-nightly.yml"), ["marketing", "app"]);
  assert.match(text, /^on:\n(?:.*\n)*?\s{2}schedule:\n\s{4}- cron: "[^"]+"/m);
  assert.doesNotMatch(text, /^\s*#\s*schedule:/m, "the schedule must not be commented out");
});

test("every other `playwright test` step is accounted for (no new unscoped after-deploy run)", () => {
  const known = new Set(["ci.yml", "post-deploy.yml", "e2e-marketing-nightly.yml", "nightly.yml"]);
  const strays = fs
    .readdirSync(wfDir)
    .filter((f) => /\.ya?ml$/.test(f) && !known.has(f))
    .filter((f) => playwrightSteps(read(f)).length > 0);
  assert.deepEqual(strays, []);
  // W-2208: nightly.yml is the scheduled FULL app suite (the marketing projects have their own nightly).
  assert.deepEqual(suites("nightly.yml"), ["app"]);
  assert.match(read("nightly.yml"), /^on:\n\s{2}schedule:\n\s{4}- cron: "[^"]+"/m);
});

test("probe: the step parser reads the env of its own step only", () => {
  const yml = [
    "      - name: a",
    "        run: npx playwright test",
    "        env:",
    "          # note",
    "          E2E_SUITE: app",
    "      - name: b",
    "        run: npx playwright test --global-timeout=1",
    "        env:",
    '          CI: "true"',
    "      - name: c",
    "        env:",
    "          E2E_SUITE: marketing",
  ].join("\n");
  assert.deepEqual(
    playwrightSteps(yml).map((s) => s.suite),
    ["app", null],
  );
});
