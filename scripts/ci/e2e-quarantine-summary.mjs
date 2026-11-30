#!/usr/bin/env node
// e2e-quarantine-summary.mjs (C5): the nightly's quarantined-tests step writes its pass/fail list to the run summary.
//
//   node scripts/ci/e2e-quarantine-summary.mjs <apps/web/e2e/quarantine.json> <playwright json report> >> "$GITHUB_STEP_SUMMARY"
//
// The step runs `playwright test --grep @quarantine` with E2E_INCLUDE_QUARANTINE=1 and does not decide the nightly's
// result (continue-on-error), so this list is where a quarantined test's state is read: an owner sees whether the
// test now passes (remove the tag and the entry) or still fails (fix it before the entry expires). Only titles that
// carry @quarantine are listed, so a stale report from another run cannot pose as this one. Always exits 0.
// Pinned by scripts/ci/e2e-quarantine-wiring.test.mjs.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "@quarantine";

/** [{ title, file, status }] for every tagged test in a Playwright JSON report (describe titles included). */
export function quarantinedResults(report) {
  const out = [];
  const walk = (suite, trail) => {
    const here = suite?.title ? [...trail, suite.title] : trail;
    for (const spec of suite?.specs ?? []) {
      const title = [...here, spec.title].join(" › ");
      if (!title.includes(TAG)) continue;
      const statuses = (spec.tests ?? []).map((t) => t.status);
      let status = "skipped";
      if (statuses.includes("unexpected")) status = "failed";
      else if (statuses.includes("flaky")) status = "flaky";
      else if (statuses.includes("expected")) status = "passed";
      out.push({ title, file: spec.file ?? suite.file ?? "", status });
    }
    for (const child of suite?.suites ?? []) walk(child, here);
  };
  // Top-level suites are files: their title is the file name, not part of the test title.
  for (const file of report?.suites ?? []) {
    for (const spec of file.specs ?? []) walk({ specs: [spec], file: file.file }, []);
    for (const child of file.suites ?? []) walk({ ...child, file: child.file ?? file.file }, []);
  }
  return out;
}

/** The markdown block for the run summary. */
export function summaryMarkdown({ entries, results }) {
  const lines = ["### Quarantined E2E tests (nightly, non-blocking)", ""];
  if (entries === 0) {
    lines.push("The register (apps/web/e2e/quarantine.json) is empty, so no quarantined test ran.");
    return lines.join("\n") + "\n";
  }
  if (results === null) {
    lines.push(
      `The register lists ${entries}, but no Playwright report was written: the run did not start.`,
    );
    return lines.join("\n") + "\n";
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  lines.push(
    `Register: ${entries}. Ran: ${results.length}. Passed ${count("passed")}, flaky ${count("flaky")}, ` +
      `failed ${count("failed")}, skipped ${count("skipped")}.`,
    "",
  );
  if (results.length > 0) {
    lines.push("| Result | Test | File |", "| --- | --- | --- |");
    for (const r of results)
      lines.push(`| ${r.status} | ${r.title.replace(/\|/g, "\\|")} | ${r.file} |`);
  }
  return lines.join("\n") + "\n";
}

export function main([registerPath, reportPath], { log = console.log } = {}) {
  let entries = 0;
  try {
    entries = JSON.parse(readFileSync(registerPath, "utf8")).entries?.length ?? 0;
  } catch {
    entries = 0;
  }
  let results = null;
  if (entries > 0) {
    try {
      results = quarantinedResults(JSON.parse(readFileSync(reportPath, "utf8")));
    } catch {
      results = null;
    }
  }
  log(summaryMarkdown({ entries, results }).trimEnd());
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
