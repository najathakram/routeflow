// path-filters.test.mjs: a path-filtered workflow starts whenever a file its tests read changes
// (OPPORTUNITIES row 5, 2026-11-30; the #4617 -> #4625 break). Plain node --test, no install.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  DECLARED_READS,
  JEST_READS_WF,
  TEST_SETS,
  evidenceProblems,
  hiddenJestReads,
  prFilter,
  repoReadsOf,
  trackedExists,
  transitiveReads,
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
    env: scrubbedGitEnv(),
  })
    .split(/\r?\n/)
    .filter(Boolean);
const exists = trackedExists(root);
const readFile = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const scan = (workflows) => uncoveredReads({ workflows, listFiles, readFile, root, exists });
const HOOKS_SYNC = "tools/ops-monitor/test/hooks-sync.test.mjs";

test("every file a path-filtered test reads starts a workflow that runs that test", () => {
  const bad = scan(realWorkflows()).map(
    (u) =>
      `${u.test} reads ${u.read}${u.via === u.test ? "" : ` (through ${u.via})`}, which no paths: of ${u.workflows.join(" / ")} matches`,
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

test("the read scan does not count a read under node_modules (an installed package never starts a workflow)", () => {
  const text = [
    'const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");',
    'const BIN = join(REPO, "node_modules", "jscpd", "run-jscpd.js");',
    'readFileSync("apps/web/node_modules/jscpd/package.json", "utf8");',
    'readFileSync("docs/a.md", "utf8");',
  ].join("\n");
  const reads = repoReadsOf(text, "scripts/ci/t.test.mjs", { root: "/r", exists: () => true });
  assert.deepEqual(reads, ["docs/a.md"]);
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

test("the scan follows imported repo modules transitively and names the module holding the read", () => {
  const files = {
    "scripts/fleet/a.test.mjs": 'import { d } from "./desk.mjs";',
    "scripts/fleet/desk.mjs": 'import { r } from "../lib/root.mjs";',
    "scripts/lib/root.mjs":
      'const HERE = dirname(fileURLToPath(import.meta.url));\nconst J = readFileSync(join(HERE, "src.json"), "utf8");',
    "scripts/lib/src.json": "{}",
  };
  const reads = transitiveReads("scripts/fleet/a.test.mjs", {
    readFile: (f) => files[f],
    root: "/r",
    exists: (f) => f in files || f === "scripts/lib",
  });
  const by = Object.fromEntries(reads.map((r) => [r.read, r.via]));
  assert.equal(by["scripts/lib/root.mjs"], "scripts/fleet/desk.mjs");
  assert.equal(by["scripts/lib/src.json"], "scripts/lib/root.mjs");
  const wf =
    'on:\n  pull_request:\n    paths:\n      - "scripts/fleet/**"\n      - "scripts/lib/root.mjs"\n';
  const uncovered = uncoveredReads({
    workflows: { "tool-tests.yml": wf, "light-check.yml": wf },
    listFiles: (globs) =>
      globs.includes("scripts/fleet/*.test.mjs") ? ["scripts/fleet/a.test.mjs"] : [],
    readFile: (f) => files[f],
    root: "/r",
    exists: (f) => f in files || f === "scripts/lib",
  }).map((u) => u.read);
  assert.ok(uncovered.includes("scripts/lib/src.json"), `two hops deep: ${uncovered.join(", ")}`);
  assert.ok(!uncovered.includes("scripts/lib/root.mjs"));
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
  // R-442: one matching ignore glob is enough to skip the run (`some`, never `every`)
  assert.equal(triggers(ign, "docs/a.txt"), false);
  assert.equal(triggers(ign, "README.md"), false);
  assert.equal(triggers(null, "x"), false);
});

test("B1628: every jest spec read that ci.yml's paths-ignore hides starts jest-reads.yml, which runs that spec", () => {
  const bad = hiddenJestReads({ workflows: realWorkflows(), listFiles, readFile, root, exists });
  assert.deepEqual(bad, [], `fix .github/workflows/jest-reads.yml:\n${bad.join("\n")}`);
});

test("B1628: the hidden-read scan sees the known reads (an empty scan cannot pass)", () => {
  const { [JEST_READS_WF]: _, ...without } = realWorkflows();
  const bad = hiddenJestReads({ workflows: without, listFiles, readFile, root, exists });
  for (const known of [
    "apps/api/src/common/fixture-git-env-scrub.spec.ts reads .claude/hooks/stop.mjs",
    "apps/api/src/common/docs-truth.spec.ts reads .claude/lessons/_meta.json",
  ])
    assert.ok(
      bad.some((l) => l.startsWith(known) && l.includes(": not in")),
      `not found: ${known}\n${bad.join("\n")}`,
    );
});

test("trackedExists counts only git-tracked files and their directories (W-1858)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracked-exists-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe", env: scrubbedGitEnv() });
    const put = (rel, body) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    };
    git("init", "-q");
    git("config", "user.name", "Tracked Test");
    git("config", "user.email", "tracked@example.invalid");
    git("config", "commit.gpgsign", "false");
    put("a/tracked.txt", "t");
    put(".gitignore", "ignored/\n");
    git("add", "a/tracked.txt", ".gitignore");
    git("commit", "-q", "-m", "init");
    put("b/untracked.txt", "u");
    put("ignored/secret.env", "i");
    const has = trackedExists(dir);
    assert.equal(has("a/tracked.txt"), true);
    assert.equal(has("a"), true);
    assert.equal(has("a/"), true);
    assert.equal(has("b/untracked.txt"), false);
    assert.equal(has("b"), false);
    assert.equal(has("ignored/secret.env"), false);
    assert.equal(has("missing/nope.txt"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
