// path-filters.test.mjs: a path-filtered workflow starts whenever a file its tests read changes
// (OPPORTUNITIES row 5, 2026-11-30; the #4617 -> #4625 break). Plain node --test, no install.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DECLARED_READS,
  TEST_SETS,
  evidenceProblems,
  prFilter,
  repoReadsOf,
  triggers,
  uncoveredReads,
} from "./path-filters.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const wfDir = path.join(root, ".github", "workflows");
const realWorkflows = () =>
  Object.fromEntries(
    fs
      .readdirSync(wfDir)
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => [f, fs.readFileSync(path.join(wfDir, f), "utf8")]),
  );
const listFiles = (globs) =>
  execFileSync("git", ["ls-files", "--", ...globs.map((g) => `:(glob)${g}`)], {
    cwd: root,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);
const exists = (rel) => fs.existsSync(path.join(root, rel));
const readFile = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const scan = (workflows) => uncoveredReads({ workflows, listFiles, readFile, root, exists });
const HOOKS_SYNC = "tools/ops-monitor/test/hooks-sync.test.mjs";

test("every file a path-filtered test reads starts a workflow that runs that test", () => {
  const bad = scan(realWorkflows()).map(
    (u) => `${u.test} reads ${u.read}, which no paths: of ${u.workflows.join(" / ")} matches`,
  );
  assert.deepEqual(
    bad,
    [],
    `add the file (or its folder) to the workflow's paths:\n${bad.join("\n")}`,
  );
});

test("TEST_SETS still match what each workflow runs (evidence lines), and each is path-filtered", () => {
  assert.deepEqual(evidenceProblems(realWorkflows()), []);
  assert.ok(listFiles(TEST_SETS["tool-tests.yml"][0].tests).includes(HOOKS_SYNC));
});

test("the scan sees tonight's read: hooks-sync reads .claude/settings.json (an empty scan cannot pass)", () => {
  const reads = repoReadsOf(readFile(HOOKS_SYNC), HOOKS_SYNC, { root, exists });
  for (const known of [
    ".claude/settings.json",
    ".claude/hooks/ops-brief.mjs",
    "tools/ops-monitor/lib",
  ])
    assert.ok(
      reads.includes(known),
      `hooks-sync read not found: ${known} (got ${reads.join(", ")})`,
    );
  const all = new Set(
    [
      ...new Set(Object.values(TEST_SETS).flatMap((s) => s.flatMap((x) => listFiles(x.tests)))),
    ].flatMap((t) => repoReadsOf(readFile(t), t, { root, exists })),
  );
  for (const known of [
    ".gitleaks.toml",
    "scripts/lib/heavy-slot.mjs",
    "scripts/campaign/static-claims.mjs",
  ])
    assert.ok(all.has(known), `known read not found by the scan: ${known}`);
});

test("probe: tool-tests without .claude/settings.json is red, naming hooks-sync and the file (#4625)", () => {
  const wfs = realWorkflows();
  const before = wfs["tool-tests.yml"];
  const mutated = before.replace(/^ {6}- "\.claude\/settings\.json"\n/m, "");
  assert.notEqual(mutated, before, "the probe must remove a real line");
  const hits = scan({ ...wfs, "tool-tests.yml": mutated }).filter(
    (u) => u.test === HOOKS_SYNC && u.read === ".claude/settings.json",
  );
  assert.equal(hits.length, 1);
});

test("declared (computed) reads are still proven by their test's own text", () => {
  for (const d of DECLARED_READS) {
    assert.ok(exists(d.read), `${d.read} exists`);
    assert.match(readFile(d.test), d.evidence, `${d.test} still computes ${d.read}`);
  }
});

test("the read scan: consts from the test's location, joins, new URL, relative imports, read-call literals", () => {
  const exists2 = () => true;
  const text = [
    'import { a } from "../lib/a.mjs";',
    "const HERE = dirname(fileURLToPath(import.meta.url));",
    'const REPO = resolve(HERE, "..", "..");',
    'const S = join(REPO, ".claude", "settings.json");',
    'const H = fileURLToPath(new URL("../../.claude/hooks/x.mjs", import.meta.url));',
    'readdirSync(join(REPO, ".claude", "hooks", name));',
    'assert.ok(!c.includes("scripts/work/"));',
    'const t = readFileSync("docs/a.md", "utf8");',
  ].join("\n");
  const reads = repoReadsOf(text, "tools/x/t.test.mjs", { root: "/r", exists: exists2 }).sort();
  assert.deepEqual(reads, [
    ".claude/hooks",
    ".claude/hooks/x.mjs",
    ".claude/settings.json",
    "docs/a.md",
    "tools/lib/a.mjs",
    "tools/x",
  ]);
});

test("the read scan ignores declarations quoted inside a string (fixture code is not a read)", () => {
  const text = [
    "const fixture = [",
    '  "const HERE = dirname(fileURLToPath(import.meta.url));",',
    "  'const REPO = resolve(HERE, \"..\");',",
    "];",
  ].join("\n");
  const reads = repoReadsOf(text, "scripts/ci/t.test.mjs", { root: "/r", exists: () => true });
  assert.deepEqual(reads, []);
});

test("triggers: paths, paths-ignore, folders, GitHub glob meaning", () => {
  const f = prFilter(
    'on:\n  pull_request:\n    paths:\n      - "tools/**"\n      - ".claude/settings.json"\n  push:\n',
  );
  assert.deepEqual(f, { paths: ["tools/**", ".claude/settings.json"], pathsIgnore: null });
  assert.equal(triggers(f, "tools/a/b.mjs"), true);
  assert.equal(triggers(f, "tools"), true);
  assert.equal(triggers(f, ".claude/settings.json"), true);
  assert.equal(triggers(f, ".claude/hooks/x.mjs"), false);
  const ign = { paths: null, pathsIgnore: ["**.md", "docs/**"] };
  assert.equal(triggers(ign, "docs/a.md"), false);
  assert.equal(triggers(ign, "scripts/a.mjs"), true);
  assert.equal(triggers(null, "x"), false);
});
