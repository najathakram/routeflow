#!/usr/bin/env node
/**
 * Self-test for scripts/ci-lanes.mjs (SA-1250, PR-1 + PR-2): the lane table, the parity rule, the exclusion list,
 * the ci.yml lanes matrix and its final Verify job (pinned to LANES), and the parity job.
 * Pure: no jest, no network (the parity input is injected).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LANES,
  turboLaneArgs,
  LANE_WORKFLOWS,
  NOT_IN_VERIFY,
  OUT_OF_VERIFY_LANES,
  TURBO_TEST,
  expectedMatrix,
  lockfilePathProblems,
  matrixCheck,
  matrixFromWorkflow,
  mergeCampaignReports,
  outOfVerifyCiProblems,
  outOfVerifyCoverage,
  parityCheck,
  repoTruthCoverage,
} from "./ci-lanes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const ci = readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
const ciCode = ci.split(/\r?\n/).filter((l) => !/^\s*#/.test(l));
let total = 0;
let failures = 0;
const check = (name, got, want) => {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
  );
};
const has = (r, s) => r.problems.join("|").includes(s);

// -- parity: a spec file must be in exactly one lane (T4, P3) ------------------------------------
const expected = ["a.spec.ts", "b.spec.ts", "c.spec.ts", "d.spec.ts"];
const lanes = { u1: ["a.spec.ts", "b.spec.ts"], u2: ["c.spec.ts", "d.spec.ts"] };
check("PA1 every file in exactly one lane is green", parityCheck({ expected, lanes }).ok, true);
const lost = parityCheck({ expected: [...expected, "x.check.ts"], lanes });
check(
  "PA2 T4: a file no lane lists is red and named",
  [lost.ok, has(lost, "x.check.ts")],
  [false, true],
);
const dropShard = parityCheck({ expected, lanes: { u1: lanes.u1 } });
check(
  "PA3 P3: a removed shard leaves its files in zero lanes, named",
  [dropShard.ok, has(dropShard, "c.spec.ts"), has(dropShard, "d.spec.ts")],
  [false, true, true],
);
const twice = parityCheck({
  expected,
  lanes: { u1: ["a.spec.ts", "b.spec.ts", "c.spec.ts"], u2: ["c.spec.ts", "d.spec.ts"] },
});
check(
  "PA4 a file in two lanes is red and names both lanes",
  [twice.ok, has(twice, "c.spec.ts"), has(twice, "u1"), has(twice, "u2")],
  [false, true, true, true],
);
check(
  "PA5 a lane file that nothing expects is red (stale config)",
  parityCheck({ expected, lanes: { ...lanes, u3: ["zz.spec.ts"] } }).ok,
  false,
);

// -- M1 (R-24): a file the exclusion matches may not be expected or run by any lane ------------------
const widened = [new RegExp(".*\.(db|service)\.spec\.ts$")]; // a db config widened to eat service specs
const probe = ["a.spec.ts", "orders.service.spec.ts"];
const wide = parityCheck({ expected: probe, lanes: { u1: probe }, excluded: widened });
check(
  "EX1 a widened exclusion that also matches a lane's file is red and names the file",
  [wide.ok, has(wide, "orders.service.spec.ts")],
  [false, true],
);
check(
  "EX2 a widened exclusion that matches a file only expected (no lane runs it) is red too",
  parityCheck({ expected: probe, lanes: { u1: ["a.spec.ts"] }, excluded: widened }).ok,
  false,
);
check(
  "EX3 the real exclusion regexes leave a clean lane set green",
  parityCheck({ expected: ["a.spec.ts"], lanes: { u1: ["a.spec.ts"] }, excluded: NOT_IN_VERIFY })
    .ok,
  true,
);

// -- the lane table --------------------------------------------------------------------------------
check("LT1 nine lanes, ids unique", [LANES.length, new Set(LANES.map((l) => l.id)).size], [9, 9]);
// B4 (infra review 2026-12-01): web was the longest lane (14-19 min on green runs; the next is chain at 11-15), so
// it runs as two jest shards. Each shard lane runs web's test and test:repo-truth with --shard=k/2; both write
// web.json, so the final Verify unions them and calls it whole only when both uploaded (MC1/MC2 rules).
const webLanes = LANES.filter((l) => l.turbo?.includes("@routeflow/web"));
check(
  "WS1 web runs as two shard lanes, each passing its own --shard to jest after the worker cap",
  [
    webLanes.map((l) => l.id),
    webLanes.map((l) => turboLaneArgs(l).slice(-3).join(" ")),
    webLanes.every((l) => l.campaign?.includes("web")),
  ],
  [
    ["web-1/2", "web-2/2"],
    ["-- --maxWorkers=2 --shard=1/2", "-- --maxWorkers=2 --shard=2/2"],
    true,
  ],
);
check(
  "WS2 an unsharded turbo lane's argv is unchanged (mobile+packages)",
  turboLaneArgs(LANES.find((l) => l.id === "mobile+packages")).slice(-2),
  ["--", "--maxWorkers=2"],
);
check(
  "LT2 one chain lane, three api-unit shards of 3",
  [
    LANES.filter((l) => l.id === "chain").length,
    LANES.filter((l) => /^api-unit-\d\/3$/.test(l.id)).length,
  ],
  [1, 3],
);

// -- NOT_IN_VERIFY is derived from the db and smtp configs, never typed (A1-3 a) -------------------
const cfgRegex = (f) => require(path.join(ROOT, "apps", "api", f)).testRegex;
check(
  "ND1 the exclusion regexes are the db and smtp configs' own testRegex, in that order",
  NOT_IN_VERIFY.map((r) => r.source),
  [cfgRegex("jest.db.config.js"), cfgRegex("jest.smtp.config.js")],
);
const tracked = spawnSync("git", ["ls-files", "apps/api/src"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 1 << 26,
})
  .stdout.split(/\r?\n/)
  .filter(Boolean);
const excludedCount = tracked.filter((f) => NOT_IN_VERIFY.some((r) => r.test(f))).length;
check(
  "ND2 the derived exclusion matches the suffix rule's files (no derived-only or typed-only file)",
  excludedCount,
  tracked.filter((f) => /\.(db|smtp)\.spec\.ts$/.test(f)).length,
);
// ND3 (C1): coverage, not a count. Every out-of-Verify spec is run by exactly one out-of-Verify lane and no
// lane matches nothing, so a dropped spec still goes red but adding one needs no edit here. (It replaced
// a count pin that every PR adding a .db.spec had to bump, and that made those PRs conflict.)
const apiTracked = spawnSync("git", ["ls-files", "apps/api"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 1 << 26,
})
  .stdout.split(/\r?\n/)
  .filter(Boolean);
const cov = outOfVerifyCoverage(apiTracked);
check("ND3 every tracked db/smtp spec is in exactly one out-of-Verify lane", cov.problems, []);
check(
  "ND3a a NEW db spec under src is covered with no edit to this file",
  outOfVerifyCoverage([...apiTracked, "apps/api/src/zz-new/brand-new.db.spec.ts"]).ok,
  true,
);
const strayDb = outOfVerifyCoverage([...apiTracked, "apps/api/test/stray.db.spec.ts"]);
check(
  "ND3b a db spec no lane runs (outside the jest root) is red",
  [strayDb.ok, has(strayDb, "in NO out-of-Verify lane: apps/api/test/stray.db.spec.ts")],
  [false, true],
);
const dbTwoLanes = outOfVerifyCoverage(apiTracked, [
  ...OUT_OF_VERIFY_LANES,
  { id: "db-copy", root: "apps/api/src/", regex: /\.db\.spec\.ts$/, ci: null },
]);
check(
  "ND3c a db spec two lanes run is red",
  [dbTwoLanes.ok, has(dbTwoLanes, "in 2 out-of-Verify lanes (db, db-copy)")],
  [false, true],
);
const ghostLane = outOfVerifyCoverage(apiTracked, [
  ...OUT_OF_VERIFY_LANES,
  { id: "ghost", root: "apps/api/src/", regex: /\.ghost\.spec\.ts$/, ci: null },
]);
check(
  "ND3d a lane whose pattern matches no file is red",
  [ghostLane.ok, has(ghostLane, "lane ghost matches no file")],
  [false, true],
);
check(
  "ND3e the lanes are the db and smtp configs' own regexes (derived, not typed)",
  OUT_OF_VERIFY_LANES.map((l) => [l.id, l.regex.source]),
  [
    ["db", cfgRegex("jest.db.config.js")],
    ["smtp", cfgRegex("jest.smtp.config.js")],
  ],
);
const dbLane = OUT_OF_VERIFY_LANES.find((l) => l.id === "db");
const dbWorkflow = readFileSync(path.join(ROOT, dbLane.ci.workflow), "utf8")
  .split(/\r?\n/)
  .filter((l) => !/^\s*#/.test(l));
check(
  "ND3f the db lane is a real CI step: its workflow runs its command",
  dbWorkflow.some((l) => l.trim() === `run: ${dbLane.ci.run}`),
  true,
);
// W-1561: the smtp lane had `ci: null`, so its spec counted as covered (ND3) yet never ran in CI. Every
// out-of-Verify lane now runs in a workflow that runs its command, or says why not (`noCi`).
check(
  "ND3g every out-of-Verify lane runs in CI (its workflow runs its command) or names why not",
  outOfVerifyCiProblems(),
  [],
);
const wf = (text) => () => text;
check(
  "ND3h probes: ci null with no reason, a blank reason, a workflow without the command, a missing workflow, are red",
  [
    outOfVerifyCiProblems([{ id: "x", ci: null }]),
    outOfVerifyCiProblems([{ id: "x", ci: null, noCi: "  " }]),
    outOfVerifyCiProblems([
      { id: "x", ci: null, noCi: "needs a GPU; runs on the lab box nightly" },
    ]),
    outOfVerifyCiProblems(
      [{ id: "x", ci: { workflow: "w.yml", run: "npm run t" } }],
      wf("      - run: npm run other\n      # run: npm run t\n"),
    ),
    outOfVerifyCiProblems([{ id: "x", ci: { workflow: "w.yml", run: "npm run t" } }], () => {
      throw new Error("ENOENT");
    }),
  ],
  [
    ["lane x has ci: null and no noCi reason"],
    ["lane x has ci: null and no noCi reason"],
    [],
    ['lane x: w.yml does not run "npm run t"'],
    ["lane x: workflow w.yml not found"],
  ],
);
// W-1561 follow-up (R-538): a lane workflow with a `paths:` filter must list package-lock.json, or a
// dependency-only bump that changes behaviour (nodemailer, prisma, pg) runs none of its specs.
check(
  "ND3i every lane workflow is listed (each out-of-Verify lane's, plus control.yml), and each path-filtered one lists package-lock.json",
  [
    OUT_OF_VERIFY_LANES.every((l) => l.ci == null || LANE_WORKFLOWS.includes(l.ci.workflow)),
    LANE_WORKFLOWS.includes(".github/workflows/control.yml"),
    lockfilePathProblems(),
  ],
  [true, true, []],
);
const filtered = (...entries) =>
  wf(
    `on:\n  pull_request:\n    paths:\n${entries.map((e) => `      - ${e}\n`).join("")}  workflow_dispatch:\n`,
  );
check(
  "ND3j probes: a paths filter without the lockfile (or with it only in a comment, or in one of two blocks) is red; no filter, or the lockfile quoted either way, is green",
  [
    lockfilePathProblems(["w.yml"], filtered('"apps/api/**"')),
    lockfilePathProblems(["w.yml"], filtered('"apps/api/**"', '# "package-lock.json"')),
    lockfilePathProblems(
      ["w.yml"],
      wf(
        'on:\n  push:\n    paths:\n      - "package-lock.json"\n  pull_request:\n    paths:\n      - "apps/**"\n',
      ),
    ),
    lockfilePathProblems(["w.yml"], wf("on:\n  pull_request:\n  workflow_dispatch:\n")),
    lockfilePathProblems(["w.yml"], filtered('"apps/api/**"', '"package-lock.json"')),
    lockfilePathProblems(["w.yml"], filtered("'package-lock.json'")),
    lockfilePathProblems(["w.yml"], filtered("package-lock.json")),
    lockfilePathProblems(["w.yml"], () => {
      throw new Error("ENOENT");
    }),
  ],
  [
    [
      "w.yml: its paths filter does not list package-lock.json (a dependency-only bump would skip it)",
    ],
    [
      "w.yml: its paths filter does not list package-lock.json (a dependency-only bump would skip it)",
    ],
    [
      "w.yml: its paths filter does not list package-lock.json (a dependency-only bump would skip it)",
    ],
    [],
    [],
    [],
    [],
    ["workflow w.yml not found"],
  ],
);
// The real two lane workflows were red before this change (the class, not one file).
check(
  "ND3k probe: the smtp and db workflows with their lockfile line removed are red, by name",
  ["smtp-specs.yml", "db-migrations.yml"].map(
    (f) =>
      lockfilePathProblems([f], () =>
        readFileSync(path.join(ROOT, ".github", "workflows", f), "utf8").replace(
          /^ +- "package-lock\.json"\r?\n/m,
          "",
        ),
      ).length,
  ),
  [1, 1],
);

// -- ci.yml wiring: a parity job BESIDE today's single Verify, nothing else moved ------------------
const job = (name) => {
  const s = ciCode.findIndex((l) => new RegExp(`^  ${name}:\\s*$`).test(l));
  if (s < 0) return "";
  let e = s + 1;
  while (e < ciCode.length && (ciCode[e].trim() === "" || /^ {3,}/.test(ciCode[e]))) e++;
  return ciCode.slice(s, e).join("\n");
};
check(
  "WI1 parity installs and runs --parity",
  [/npm ci/.test(job("parity")), /ci-lanes\.mjs --parity/.test(job("parity"))],
  [true, true],
);
// PR-2 (2026-11-30): the final `Verify` job is the desk's gate. It needs the lanes, runs even when one
// failed (!cancelled(): a run cancelled as superseded drops its Verify, 12-03), and is green only on
// a lanes result of exactly "success".
const verifyJob = job("verify");
check(
  "WI2 the final job is `verify:` named exactly Verify, needs lanes, !cancelled(), red unless success",
  [
    /^\s{4}name: Verify\s*$/m.test(verifyJob),
    /^\s{4}needs: lanes\s*$/m.test(verifyJob),
    /^\s{6}!cancelled\(\) && \(/m.test(verifyJob) &&
      !/always\(\)/.test(verifyJob.replace(/^\s*#.*$/gm, "")),
    /LANES_RESULT: \$\{\{ needs\.lanes\.result \}\}/.test(verifyJob),
    /if \[ "\$LANES_RESULT" != "success" \]; then/.test(verifyJob) && /exit 1/.test(verifyJob),
    /npm (ci|run verify)/.test(verifyJob),
  ],
  [true, true, true, true, true, false],
);
check(
  "WI2b exactly one job is named Verify (a renamed or duplicated gate is red)",
  ciCode.filter((l) => /^\s{4}name: Verify\s*$/.test(l)).length,
  1,
);
check(
  "WI3 the PR trigger keeps its paths-ignore; the master push has none (rule 3)",
  [
    ciCode.filter((l) => /^\s+paths-ignore:/.test(l)).length,
    /^ {2}push:\n {4}branches: \[master\]$/m.test(ciCode.join("\n")),
  ],
  [1, true],
);

// -- the lanes matrix (PR-2) ---------------------------------------------------------------------------
const lanesJob = job("lanes");
check("MX1 the real ci.yml matrix lists exactly LANES (all three lists)", matrixCheck(ci), []);
check(
  "MX2 the matrix reads as self-hosted [full], push = masterPush rows, PR = every row in order",
  matrixFromWorkflow(ci),
  expectedMatrix(),
);
check("MX3 master push runs the cross-cutting lanes only", expectedMatrix().push, [
  "chain",
  "api-repo-truth",
  "mobile+packages",
]);
const dropped = ci.replace(`"api-unit-2/3",`, "");
check(
  "MX4 probe: a lane dropped from the PR list is red and named",
  [dropped !== ci, matrixCheck(dropped).join("|").includes("(pr)")],
  [true, true],
);
check(
  "MX5 probe: a matrix line that cannot be read is red, never a silent pass",
  matrixCheck(ci.replace(/^ {8}lane: /m, "        lanes: ")).length,
  1,
);
check(
  "MX6 fail-fast: false (one round names every failing lane)",
  /^\s{6}fail-fast: false\s*$/m.test(lanesJob),
  true,
);
check(
  "MX7 chain/full run npm run verify (chain with RF_VERIFY_LANE=static); the rest run ci-lanes --run",
  [
    /bash scripts\/ci-budget\.sh \d+m 60 npm run verify/.test(lanesJob),
    /bash scripts\/ci-budget\.sh \d+m 60 node scripts\/ci-lanes\.mjs --run "\$LANE"/.test(lanesJob),
    /RF_VERIFY_LANE: \$\{\{ matrix\.lane == 'chain' && 'static' \|\| '' \}\}/.test(lanesJob),
  ],
  [true, true, true],
);
check(
  "MX8 prettier --check on changed files runs in the chain lane (row 3)",
  /if: matrix\.lane == 'chain'[^\n]*\n(?:.*\n){0,12}.*npx prettier --check --ignore-unknown/.test(
    lanesJob,
  ),
  true,
);
check(
  "MX9 the jest transform cache is api lanes only, on apps/api/.jest-cache (row 15)",
  [
    /if: startsWith\(matrix\.lane, 'api-'\)\n\s+uses: actions\/cache@[0-9a-f]{40} # v[\d.]+/.test(
      lanesJob,
    ),
    /path: apps\/api\/\.jest-cache/.test(lanesJob),
  ],
  [true, true],
);
check(
  "MX10 every test lane fetches the base ref before its run (train-precheck reads origin/master, #4628)",
  /- name: Fetch base ref \(test lanes\)\n\s+if: matrix\.lane != 'chain'\n(?:.*\n){0,3}.*git fetch [^\n]*refs\/remotes\/origin\/\$\{BASE_REF\}[\s\S]*- name: Verify lane/.test(
    lanesJob,
  ),
  true,
);
// -- campaign reports: the final Verify merges the jest lanes' reports and runs report coverage (R-442) ---------
const rep = (head, n, extra = {}) => ({
  numTotalTests: n,
  numPassedTests: n,
  numFailedTests: 0,
  generatedAt: `2026-11-30T08:0${n}:00.000Z`,
  gitHead: head,
  partial: true,
  partialPatterns: ["--shard"],
  testResults: [{ name: `s${n}`, assertionResults: [] }],
  ...extra,
});
const apiWriters = LANES.filter((l) => l.campaign?.includes("api")).map((l) => l.id);
check("MC0 api's campaign report has four writers: three shards and the scripts lane", apiWriters, [
  "api-unit-1/3",
  "api-unit-2/3",
  "api-unit-3/3",
  "api-scripts",
]);
const allApi = Object.fromEntries(
  apiWriters.map((id, i) => [id, { "api.json": rep("abc", i + 1) }]),
);
const whole = mergeCampaignReports({
  ...allApi,
  "web-1/2": { "web.json": rep("abc", 7, { partial: false }) },
  "web-2/2": { "web.json": rep("abc", 9, { partial: false }) },
});
check(
  "MC1 every api writer uploaded: one whole api.json (union of suites, oldest generatedAt); both web shards: one web.json",
  [
    whole.problems,
    whole.files["api.json"].partial,
    whole.files["api.json"].testResults.length,
    whole.files["api.json"].numTotalTests,
    whole.files["api.json"].generatedAt,
    whole.files["web.json"].generatedAt,
    whole.files["web.json"].partial,
  ],
  [[], false, 4, 10, "2026-11-30T08:01:00.000Z", "2026-11-30T08:07:00.000Z", false],
);
const noShard = { ...allApi };
delete noShard["api-unit-2/3"];
const lostShard = mergeCampaignReports(noShard);
check(
  "MC2 probe: a missing api writer is a problem naming it, and no api.json is written",
  [lostShard.problems.join("|").includes("api-unit-2/3"), "api.json" in lostShard.files],
  [true, false],
);
check(
  "MC3 a one-writer report keeps its own partial flag (never laundered)",
  mergeCampaignReports({ "mobile+packages": { "mobile.json": rep("abc", 7) } }).files["mobile.json"]
    .partial,
  true,
);
check(
  "MC4 an unknown lane, a report its lane does not list, and lanes on different commits are problems",
  [
    mergeCampaignReports({ nope: {} }).problems.length,
    mergeCampaignReports({ "web-1/2": { "api.json": rep("abc", 1) } }).problems.length > 0,
    mergeCampaignReports({ ...allApi, "api-scripts": { "api.json": rep("zzz", 4) } })
      .problems.join("|")
      .includes("different commits"),
  ],
  [1, true, true],
);
const verifyText = job("verify");
check(
  "MX11 jest lanes upload their reports; the final Verify merges them and runs full campaign-check",
  [
    /- name: Upload campaign reports \(jest lanes\)\n\s+if: matrix\.lane != 'chain' && matrix\.lane != 'full' && github\.event_name != 'push'/.test(
      lanesJob,
    ),
    /name: campaign-\$\{\{ strategy\.job-index \}\}/.test(lanesJob),
    /uses: actions\/download-artifact@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+pattern: campaign-\*/.test(
      verifyText,
    ),
    /node scripts\/ci-lanes\.mjs --merge-campaign "\$RUNNER_TEMP\/campaign" && node scripts\/campaign-check\.mjs/.test(
      verifyText,
    ),
    /RF_VERIFY_LANE/.test(verifyText),
  ],
  [true, true, true, true, false],
);
// -- runner switch: dispatch runner=self-hosted-lanes runs the 9 PR lanes on the laptop pool ----------
// The pool's runners carry [self-hosted, Linux, X64, routeflow-lane, laptop] (#4608); a job lands on a
// runner holding every label it asks for, so the lanes ask for the four the whole pool shares.
/**
 * The lanes job's runs-on, read as { <runner input>: labels, default: label }; null if unreadable. An arm
 * that keeps one lane off its runner (`&& matrix.lane != 'chain'`, R-556) is listed in `offRunner`.
 */
const runsOnMap = (text) => {
  const line = /^ {4}runs-on: \$\{\{ (.+) \}\}\s*$/m.exec(text)?.[1];
  if (!line) return null;
  const out = {};
  const offRunner = {};
  const arms = line.split(" || ");
  for (const arm of arms.slice(0, -1)) {
    const m =
      /^inputs\.runner == '([\w-]+)'(?: && matrix\.lane != '([\w+/-]+)')? && fromJSON\('(\[[^']*\])'\)$/.exec(
        arm,
      );
    if (!m) return null;
    out[m[1]] = JSON.parse(m[3]);
    if (m[2]) offRunner[m[1]] = m[2];
  }
  if (Object.keys(offRunner).length) Object.defineProperty(out, "offRunner", { value: offRunner });
  const d = /^'([\w-]+)'$/.exec(arms.at(-1));
  if (!d) return null;
  out.default = d[1];
  return out;
};
const runnerOptions = (text) =>
  /^ {8}options: \[([^\]]*)\]\s*$/m
    .exec(text)?.[1]
    .split(",")
    .map((s) => s.trim()) ?? null;
const lanesOf = (text) =>
  text
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
check(
  "MX12 runs-on: self-hosted = the ephemeral runner, self-hosted-lanes = the routeflow-lane pool",
  runsOnMap(lanesJob),
  {
    "self-hosted": ["self-hosted", "routeflow-ephemeral"],
    "self-hosted-lanes": ["self-hosted", "Linux", "X64", "routeflow-lane"],
    default: "ubuntu-latest",
  },
);
check(
  "MX12b the dispatch input offers exactly hosted + every runs-on runner; self-hosted-lanes gets the PR list (9 lanes)",
  [
    runnerOptions(ciCode.join("\n")),
    // the matrix keys `full` on the exact value, so self-hosted-lanes falls through to the 9 PR lanes
    /^ {8}lane: \$\{\{ fromJSON\(inputs\.runner == 'self-hosted' && '\["full"\]' \|\|/m.test(
      lanesJob,
    ),
    matrixFromWorkflow(ci).pr.length,
  ],
  [["hosted", ...Object.keys(runsOnMap(lanesJob) ?? {}).filter((k) => k !== "default")], true, 9],
);
check(
  "MX12c no token persisted on either self-hosted runner; neither self-hosted dispatch starts E2E",
  [
    /persist-credentials: \$\{\{ !startsWith\(inputs\.runner, 'self-hosted'\) \}\}/.test(lanesJob),
    /\(github\.event_name == 'workflow_dispatch' && !startsWith\(inputs\.runner, 'self-hosted'\)\)/.test(
      job("e2e-gate"),
    ),
  ],
  [true, true],
);
const noLaneLabel = lanesOf(ci).replace(`"X64","routeflow-lane"]`, `"X64"]`);
const lanesToHosted = lanesOf(ci).replace(
  `inputs.runner == 'self-hosted-lanes' && matrix.lane != 'chain' && fromJSON('["self-hosted","Linux","X64","routeflow-lane"]') || `,
  "",
);
check(
  "MX12d probes: a pool label dropped, or the switch removed, is red; an unreadable runs-on is null",
  [
    noLaneLabel !== lanesOf(ci) &&
      JSON.stringify(runsOnMap(noLaneLabel)) !== JSON.stringify(runsOnMap(lanesJob)),
    lanesToHosted !== lanesOf(ci) && runsOnMap(lanesToHosted)["self-hosted-lanes"] === undefined,
    runsOnMap("    runs-on: ${{ inputs.runner == self-hosted-lanes || 'ubuntu-latest' }}"),
  ],
  [true, true, null],
);
// R-556: the chain lane's api type check peaks at about 12.3 GB (W-1570) and the pool runners are 9 GB
// containers, so a self-hosted-lanes dispatch keeps chain on ubuntu-latest; only the 7 other lanes go
// to the pool. The ephemeral self-hosted runner (16 GB, runs `full`) keeps every lane.
const chainOnPool = lanesOf(ci).replace(" && matrix.lane != 'chain'", "");
check(
  "MX12e a self-hosted-lanes dispatch keeps the chain lane off the pool (it falls through to ubuntu-latest)",
  [
    runsOnMap(lanesJob)?.offRunner,
    runsOnMap(lanesJob)?.default,
    matrixFromWorkflow(ci).pr.includes("chain"),
    // probe: the exception removed sends chain to the pool again, and is red
    chainOnPool !== lanesOf(ci) && runsOnMap(chainOnPool)?.offRunner,
  ],
  [{ "self-hosted-lanes": "chain" }, "ubuntu-latest", true, undefined],
);
// -- W-1570: the chain lane runs turbo serially, with a named step timeout ----------------------------
// The api type check (a 12 GB heap) beside api's type-aware lint and web tsc/lint starved the 16 GB
// runner: five chain runs were lost at about 53 min on 2026-11-30, with no log.
/** A step's code lines, from its `- name:` line to the next step. */
const stepOf = (jobText, name) => {
  const lines = jobText.split("\n");
  const s = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (s < 0) return "";
  let e = s + 1;
  while (e < lines.length && !/^ {6}- /.test(lines[e])) e++;
  return lines.slice(s, e).join("\n");
};
/** { chain, other } minutes from `timeout-minutes: ${{ matrix.lane == 'chain' && N || M }}`; null if unreadable. */
const stepTimeout = (step) => {
  const m =
    /^ {8}timeout-minutes: \$\{\{ matrix\.lane == 'chain' && (\d+) \|\| (\d+) \}\}\s*$/m.exec(step);
  return m ? { chain: Number(m[1]), other: Number(m[2]) } : null;
};
const serialChain = (step) =>
  /^ {10}VERIFY_CONCURRENCY: \$\{\{ matrix\.lane == 'chain' && '1' \|\| '' \}\}\s*$/m.test(step);
/** [chain timeout, wraps, chain timeout under every budget, other timeout over every budget + grace]. */
const timeoutFacts = (step) => {
  const budgets = [...step.matchAll(/bash scripts\/ci-budget\.sh (\d+)m (\d+) /g)].map((m) => [
    Number(m[1]),
    Math.ceil(Number(m[2]) / 60),
  ]);
  const t = stepTimeout(step);
  return [
    t?.chain ?? null,
    budgets.length,
    !!t && budgets.every(([b]) => t.chain < b),
    !!t && budgets.every(([b, g]) => t.other >= b + g),
  ];
};
const verifyLane = stepOf(lanesJob, "Verify lane");
check(
  "MX13 the chain lane runs turbo one task at a time; every other lane keeps the CI default (empty = unset)",
  serialChain(verifyLane),
  true,
);
check(
  "MX13b the chain's step timeout (30) fires before its 56-minute budget; other lanes' timeout clears budget + grace",
  timeoutFacts(verifyLane),
  [30, 2, true, true],
);
check(
  "MX13c probes: the serial line removed, a chain timeout past the budget, an unreadable timeout, are red",
  [
    serialChain(verifyLane.replace(/^ {10}VERIFY_CONCURRENCY:.*\n/m, "")),
    timeoutFacts(verifyLane.replace("&& 30 ||", "&& 57 ||"))[2],
    timeoutFacts(verifyLane.replace(/^ {8}timeout-minutes:.*\n/m, "")),
  ],
  [false, false, [null, 2, false, false]],
);
// -- W-1570 follow-up (R-501): the chain's api type-check heap follows the runner's free memory -------
// check-types-ratchet.mjs adds its own --max-old-space-size after NODE_OPTIONS, so NODE_OPTIONS cannot
// lower it; CHECK_TYPES_HEAP_MB can (turbo.json passes it). scripts/ci/type-check-heap.mjs prints
// MemAvailable - 2048, capped at 12288: unchanged on the 16 GB runner, a named OOM on a smaller one.
// The chain runs no jest (verify-turbo's static plan; verify-turbo.self-test pins it), and the step's
// JEST_MAX_WORKERS "2" covers every lane anyway.
/** [heap set in a chain-only block, before the first budget call, JEST_MAX_WORKERS "2" on the step]. */
const heapFacts = (step) => {
  const lines = step.split("\n");
  const set = lines.findIndex((l) =>
    /^ {12}CHECK_TYPES_HEAP_MB=\$\(node scripts\/ci\/type-check-heap\.mjs\)$/.test(l),
  );
  const exp = lines.findIndex((l) => /^ {12}export CHECK_TYPES_HEAP_MB$/.test(l));
  const open = lines.findIndex((l) => /^ {10}if \[ "\$LANE" = chain \]; then$/.test(l));
  const close = lines.findIndex((l, i) => i > open && /^ {10}fi$/.test(l));
  const budget = lines.findIndex((l) => /bash scripts\/ci-budget\.sh /.test(l));
  return [
    open >= 0 && open < set && set < exp && exp < close,
    set >= 0 && budget > set,
    /^ {10}JEST_MAX_WORKERS: "2"$/m.test(step),
  ];
};
check(
  "MX14 the chain lane sets the api type-check heap from the runner (chain only, before verify); jest workers stay 2",
  heapFacts(verifyLane),
  [true, true, true],
);
check(
  "MX14b probes: the heap line removed, set after the verify call, the jest cap removed, are red",
  [
    heapFacts(verifyLane.replace(/^ {12}CHECK_TYPES_HEAP_MB=.*\n/m, ""))[0],
    heapFacts(
      verifyLane.replace(
        /^( {12}CHECK_TYPES_HEAP_MB=.*\n)((?:.*\n)*?)( {12}bash scripts\/ci-budget\.sh 56m 60 npm run verify\n)/m,
        "$2$3$1",
      ),
    )[1],
    heapFacts(verifyLane.replace(/^ {10}JEST_MAX_WORKERS:.*\n/m, ""))[2],
  ],
  [false, false, false],
);
// A5 (infra review 2026-12-01): web's `tsc --noEmit` has no heap flag of its own and died at node's ~2 GB default
// (exit 134, "heap out of memory") in the chain lane: 4 chain runs in 12 h, 2 of them on master. The chain lane
// exports a default heap of min(CHECK_TYPES_HEAP_MB, 4096) for every other node in its (serial) verify; the api
// type check still passes its own flag after NODE_OPTIONS, so its heap is unchanged.
const nodeHeapFacts = (step) => {
  const lines = step.split("\n");
  const open = lines.findIndex((l) => /^ {10}if \[ "\$LANE" = chain \]; then$/.test(l));
  const close = lines.findIndex((l, i) => i > open && /^ {10}fi$/.test(l));
  const exp = lines.findIndex((l) => /^ {12}export CHECK_TYPES_HEAP_MB$/.test(l));
  const node = lines.findIndex((l) =>
    /^ {12}export NODE_OPTIONS="--max-old-space-size=\$\(\( CHECK_TYPES_HEAP_MB < 4096 \? CHECK_TYPES_HEAP_MB : 4096 \)\)"$/.test(
      l,
    ),
  );
  return open >= 0 && exp > open && node > exp && node < close;
};
check(
  "MX14c the chain lane exports a node default heap of min(api heap, 4096) MB inside its chain block (web tsc OOM)",
  [
    nodeHeapFacts(verifyLane),
    nodeHeapFacts(verifyLane.replace(/^ {12}export NODE_OPTIONS=.*\n/m, "")),
  ],
  [true, false],
);
check(
  "RT1 turbo lanes run test:repo-truth as well as test (web/mobile/scanning cross-workspace specs)",
  TURBO_TEST.slice(0, 4),
  ["turbo", "run", "test", "test:repo-truth"],
);
check(
  "RT2 every workspace with test:repo-truth today is run by a lane",
  repoTruthCoverage([
    "@routeflow/api",
    "@routeflow/web",
    "@routeflow/mobile",
    "@routeflow/scanning",
  ]),
  [],
);
check(
  "RT3 probe: without test:repo-truth in the turbo task list, web's specs have no lane (named)",
  repoTruthCoverage(["@routeflow/web"], LANES, ["turbo", "run", "test"]),
  ["workspace @routeflow/web has a test:repo-truth script that no lane runs"],
);
check(
  "WI4 parity carries the same drafts-and-dependabot skip as Verify",
  [/draft != true/.test(job("parity")), /dependabot\[bot\]/.test(job("parity"))],
  [true, true],
);

// REG-CISCOPE-7 (CI-SCOPE-1): the gates name jobs that exist. fleet requiredChecks are ci.yml jobs; master-green's
// REQUIRED names are jobs in some workflow (light-check and tool-tests have their own). Red if Parity is ever folded.
{
  const jobNames = (text) => [...text.matchAll(/^ {4}name: (.+?)\s*$/gm)].map((m) => m[1]);
  const wfDir = path.join(ROOT, ".github", "workflows");
  const anyWorkflow = readdirSync(wfDir)
    .filter((f) => /\.ya?ml$/.test(f))
    .flatMap((f) => jobNames(readFileSync(path.join(wfDir, f), "utf8")));
  const fleet = JSON.parse(
    readFileSync(path.join(ROOT, "scripts", "fleet", "config.json"), "utf8"),
  );
  const { REQUIRED } = await import("./ci/master-green.mjs");
  check(
    "REG-CISCOPE-7 required check names exist as jobs (requiredChecks in ci.yml, master-green REQUIRED in a workflow)",
    [
      fleet.requiredChecks.filter((n) => !jobNames(ci).includes(n)),
      REQUIRED.filter((n) => !anyWorkflow.includes(n)),
      fleet.requiredChecks.length > 0 && REQUIRED.includes("Parity"),
    ],
    [[], [], true],
  );
}

console.log(`ci-lanes self-test: ${total - failures} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
