// e2e-quarantine-wiring.test.mjs (C5): the flaky-test quarantine (LT-5) is wired, so a quarantined test is never
// skipped silently:
//   1. ci.yml's after-deploy Playwright step runs with E2E_RETRIES=1 (the config default is 2);
//   2. the verify chain runs the register check (apps/web/scripts/e2e-quarantine.mjs) and its tests, and CI runs
//      every chain step, so an expired or unregistered quarantine turns CI red;
//   3. no after-deploy run sets E2E_INCLUDE_QUARANTINE (the gate keeps skipping @quarantine titles);
//   4. the scheduled marketing nightly runs the quarantined app tests (--grep @quarantine, E2E_INCLUDE_QUARANTINE=1),
//      signed in but never seeding, non-blocking, with their pass/fail list in the run summary (lead ruling (a)).
// Pure text checks, no YAML package: plain `node --test`, no install.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { quarantinedResults, summaryMarkdown } from "./e2e-quarantine-summary.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8").replace(/\r\n/g, "\n");
const workflow = (f) => read(path.join(".github", "workflows", f));

/** Every step whose `run:` line matches `runRe`, with the KEY: value pairs of its own `env:` block. */
export function stepEnvs(text, runRe) {
  const lines = text.split("\n");
  const out = [];
  lines.forEach((l, i) => {
    if (!/^\s*run:\s/.test(l) || !runRe.test(l)) return;
    const indent = l.search(/\S/);
    const env = {};
    let inEnv = false;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j];
      if (t.trim() === "" || t.trim().startsWith("#")) continue;
      const ti = t.search(/\S/);
      if (ti < indent || (ti === indent && /^\s*-\s/.test(t))) break;
      if (ti === indent) {
        inEnv = /^\s*env:\s*$/.test(t);
        continue;
      }
      const m = inEnv && /^\s*([A-Z0-9_]+):\s*(.*?)\s*$/.exec(t);
      if (m) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
    out.push({ line: i + 1, env });
  });
  return out;
}

/** verify-chain.txt rows as { id, tags, paths, command }. */
function chainRows() {
  return read("scripts/verify-chain.txt")
    .split("\n")
    .filter((l) => l.trim() && !l.trimStart().startsWith("#"))
    .map((l) => {
      const [id, tags, paths, ...rest] = l.split(" | ");
      return {
        id: id.trim(),
        tags: tags.trim(),
        paths: paths.trim(),
        command: rest.join(" | ").trim(),
      };
    });
}

test("the after-deploy E2E step runs with one retry", () => {
  const steps = stepEnvs(workflow("ci.yml"), /\bplaywright test\b/);
  assert.equal(steps.length, 1, "ci.yml has one Playwright step (the after-deploy e2e job)");
  assert.equal(steps[0].env.E2E_SUITE, "app");
  assert.equal(steps[0].env.E2E_RETRIES, "1");
});

test("the verify chain runs the quarantine register check and its tests", () => {
  const rows = chainRows();
  const check = rows.find((r) => r.command === "node apps/web/scripts/e2e-quarantine.mjs");
  assert.ok(check, "a chain step runs the register check");
  assert.ok(check.paths.split(";").includes("apps/web/e2e/"), "it runs when any e2e spec changes");
  const tests = rows.find(
    (r) => r.command === "node --test apps/web/scripts/e2e-quarantine.test.mjs",
  );
  assert.ok(tests, "a chain step runs the checker's tests");
  for (const r of [check, tests]) {
    assert.doesNotMatch(r.tags, /\blocal-only\b/, `${r.id} must also run in CI`);
  }
});

test("no after-deploy run includes quarantined tests", () => {
  for (const f of ["ci.yml", "post-deploy.yml"]) {
    for (const s of stepEnvs(workflow(f), /\bplaywright test\b/)) {
      assert.equal(
        s.env.E2E_INCLUDE_QUARANTINE,
        undefined,
        `${f}:${s.line} sets E2E_INCLUDE_QUARANTINE`,
      );
    }
  }
});

/** The step block (its own lines) whose `run:` line matches `runRe`. */
function stepBlock(text, runRe) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*run:\s/.test(l) && runRe.test(l));
  if (at < 0) return null;
  let start = at;
  while (start > 0 && !/^\s*-\s/.test(lines[start])) start--;
  const indent = lines[start].search(/\S/);
  let end = at + 1;
  while (end < lines.length && !(lines[end].trim() && lines[end].search(/\S/) <= indent)) end++;
  return lines.slice(start, end).join("\n");
}

test("the scheduled nightly runs the quarantined app tests, signed in, never seeding, non-blocking", () => {
  const text = workflow("e2e-marketing-nightly.yml");
  const runRe = /\bplaywright test\b.*--grep @quarantine/;
  const [step] = stepEnvs(text, runRe);
  assert.ok(step, "a nightly step runs `playwright test --grep @quarantine`");
  assert.equal(step.env.E2E_SUITE, "app");
  assert.equal(step.env.E2E_INCLUDE_QUARANTINE, "1");
  assert.equal(step.env.SKIP_E2E_SEED, "true", "the nightly never seeds a database");
  assert.equal(step.env.E2E_SEED_DATABASE_URL, undefined, "no database secret in the nightly");
  assert.match(step.env.PLAYWRIGHT_TENANT_SLUG ?? "", /secrets\.PLAYWRIGHT_TENANT_SLUG/);
  const block = stepBlock(text, runRe);
  assert.match(
    block,
    /^\s*continue-on-error:\s*true\s*$/m,
    "it never decides the nightly's result",
  );
  assert.match(block, /--pass-with-no-tests/);
  // Its results reach the run summary.
  assert.match(text, /node scripts\/ci\/e2e-quarantine-summary\.mjs .*>> "\$GITHUB_STEP_SUMMARY"/);
  assert.match(text, /^\s{2}schedule:\n\s{4}- cron:/m);
});

test("the summary lists each tagged test with its result, and only tagged ones", () => {
  const report = {
    suites: [
      {
        title: "02-operator.spec.ts",
        file: "02-operator.spec.ts",
        specs: [
          {
            title: "top-level @quarantine",
            file: "02-operator.spec.ts",
            tests: [{ status: "expected" }],
          },
        ],
        suites: [
          {
            title: "Operator @quarantine",
            specs: [
              {
                title: "inside a tagged describe",
                file: "02-operator.spec.ts",
                tests: [{ status: "unexpected" }],
              },
            ],
          },
          {
            title: "Operator",
            specs: [
              {
                title: "flaky one @quarantine",
                file: "02-operator.spec.ts",
                tests: [{ status: "flaky" }],
              },
              {
                title: "not quarantined",
                file: "02-operator.spec.ts",
                tests: [{ status: "unexpected" }],
              },
            ],
          },
        ],
      },
    ],
  };
  const results = quarantinedResults(report);
  assert.deepEqual(
    results.map((r) => [r.status, r.title]),
    [
      ["passed", "top-level @quarantine"],
      ["failed", "Operator @quarantine › inside a tagged describe"],
      ["flaky", "Operator › flaky one @quarantine"],
    ],
  );
  const md = summaryMarkdown({ entries: 3, results });
  assert.match(md, /Register: 3\. Ran: 3\. Passed 1, flaky 1, failed 1, skipped 0\./);
  assert.match(
    md,
    /\| failed \| Operator @quarantine › inside a tagged describe \| 02-operator\.spec\.ts \|/,
  );
  assert.doesNotMatch(md, /not quarantined/);
});

test("the summary says so when the register is empty or no report was written", () => {
  assert.match(summaryMarkdown({ entries: 0, results: null }), /register .* is empty/);
  assert.match(summaryMarkdown({ entries: 2, results: null }), /no Playwright report was written/);
});

test("probe: stepEnvs reads only its own step's env block", () => {
  const yml = [
    "      - name: a",
    "        run: npx playwright test",
    "        env:",
    "          # note",
    '          E2E_RETRIES: "1"',
    "          E2E_SUITE: app",
    "      - name: b",
    "        run: npx playwright test --x",
    "        with:",
    "          E2E_RETRIES: 3",
    "      - name: c",
    "        run: echo hi",
    "        env:",
    "          E2E_RETRIES: 2",
  ].join("\n");
  assert.deepEqual(
    stepEnvs(yml, /\bplaywright test\b/).map((s) => s.env),
    [{ E2E_RETRIES: "1", E2E_SUITE: "app" }, {}],
  );
});
