#!/usr/bin/env node
/**
 * CI lanes (SA-1250). The ONE home of how ci.yml's Verify is split into parallel lanes.
 *
 *   node scripts/ci-lanes.mjs --list <id>     the spec files (or workspaces) the lane runs
 *   node scripts/ci-lanes.mjs --run <id>      run one lane (what ci.yml's `lanes` matrix calls)
 *   node scripts/ci-lanes.mjs --merge-campaign <dir>   merge the jest lanes' campaign reports (ci.yml's final Verify)
 *   node scripts/ci-lanes.mjs --parity        every spec the single Verify ran is in exactly ONE lane, every
 *                                             workspace with a test or test:repo-truth script has a lane, and
 *                                             ci.yml's matrix lists exactly these lanes (expectedMatrix)
 *
 * ci.yml's `lanes` job is a matrix over these ids (SA-1250 PR-2, 2026-11-30); its final `Verify` job is green only
 * when every lane is. `chain` is the old single job's static half: `npm run verify` with RF_VERIFY_LANE=static (CI
 * only; scripts/verify-turbo.mjs plans only check-types + lint). Rows with `masterPush` are the cross-cutting lanes
 * that also run on every master push. A new lane is one row here plus its id in ci.yml's matrix lists.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "@routeflow/api";
// test:repo-truth too: web, mobile and scanning run their cross-workspace specs there, and the single Verify ran
// `test test:repo-truth` together, so a lane running only `test` would drop them (parity checks it).
export const TURBO_TEST = [
  "turbo",
  "run",
  "test",
  "test:repo-truth",
  "--concurrency=2",
  "--continue=dependencies-successful",
];

/** `jest` = a jest config of apps/api (null = package.json's), `shard` = k/n; `turbo` = filters of a turbo `test`
 *  (with an optional lane-level `shard` = k/n passed to every jest it runs).
 *  `campaign` = the .campaign/runs/<name>.json reports the lane's jest runs write (scripts/jest-campaign-reporter.cjs);
 *  the final Verify merges them, and a report several lanes write is whole only when every one of them uploaded it. */
export const LANES = [
  { id: "chain", workspaces: [], masterPush: true },
  ...[1, 2, 3].map((k) => ({
    id: `api-unit-${k}/3`,
    workspaces: [API],
    jest: { config: null, shard: `${k}/3` },
    campaign: ["api"],
  })),
  {
    id: "api-scripts",
    workspaces: [API],
    jest: { config: "jest.scripts.config.js" },
    campaign: ["api"],
  },
  {
    id: "api-repo-truth",
    workspaces: [API],
    jest: { config: "jest.repo-truth.config.js" },
    masterPush: true,
  },
  // B4 (infra review 2026-12-01): web was the longest lane (14-19 min), so it runs as two jest shards.
  ...[1, 2].map((k) => ({
    id: `web-${k}/2`,
    workspaces: ["@routeflow/web"],
    turbo: ["@routeflow/web"],
    shard: `${k}/2`,
    campaign: ["web"],
  })),
  {
    id: "mobile+packages",
    workspaces: [
      "@routeflow/mobile",
      "@routeflow/pricing",
      "@routeflow/returns",
      "@routeflow/scanning",
    ],
    turbo: ["@routeflow/mobile", "@routeflow/pricing", "@routeflow/returns", "@routeflow/scanning"],
    campaign: ["mobile", "pricing", "returns"],
    masterPush: true,
  },
];

// -- the ci.yml matrix -----------------------------------------------------------------------------
/** A self-hosted dispatch runs one `full` job: that runner takes one job and exits (tools/ci-runner/launch-once.mjs). */
export const SELF_HOSTED_LANES = ["full"];

/** The three lane lists ci.yml's matrix must carry, in its order: self-hosted dispatch, master push, PR/dispatch. */
export function expectedMatrix(lanes = LANES) {
  return {
    selfHosted: SELF_HOSTED_LANES,
    push: lanes.filter((l) => l.masterPush).map((l) => l.id),
    pr: lanes.map((l) => l.id),
  };
}

/** The `lane:` lists of ci.yml's `lanes` job, read as text (no YAML package). null when not found. */
export function matrixFromWorkflow(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {2}lanes:\s*$/.test(l));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length && !/^ {2}\S/.test(lines[i]); i++) {
    const m = /^ {8}lane: \$\{\{ fromJSON\((.*)\) \}\}\s*$/.exec(lines[i]);
    if (!m) continue;
    const lists = [...m[1].matchAll(/'(\[[^']*\])'/g)].map((x) => JSON.parse(x[1]));
    if (lists.length !== 3) return null;
    const [selfHosted, push, pr] = lists;
    return { selfHosted, push, pr };
  }
  return null;
}

/** Problems with ci.yml's matrix against LANES ([] = in step). */
export function matrixCheck(text, lanes = LANES) {
  const got = matrixFromWorkflow(text);
  if (!got) return ["ci.yml: no `lanes` job with a three-list `lane: ${{ fromJSON(...) }}` line"];
  const want = expectedMatrix(lanes);
  const problems = [];
  for (const k of Object.keys(want))
    if (JSON.stringify(got[k]) !== JSON.stringify(want[k]))
      problems.push(
        `ci.yml matrix (${k}) lists ${JSON.stringify(got[k])}; LANES wants ${JSON.stringify(want[k])}`,
      );
  return problems;
}

// -- campaign reports (R-442) -----------------------------------------------------------------------
/**
 * Merge the jest lanes' campaign reports into the one-per-workspace files campaign-check reads.
 * `byLane` = { laneId: { "<name>.json": report } }, the reports each lane uploaded. A report written by ONE lane
 * passes through unchanged (its own partial flag stands). A report written by SEVERAL lanes (api: three shards and
 * the scripts lane) is the union of their suites, and whole (partial: false) only when EVERY lane LANES says writes
 * it uploaded it: Parity proves those lanes partition the spec files, so their union is the full suite the single
 * Verify ran. A missing writer, an unknown lane, an unexpected report or a lane on another commit is a problem,
 * never a silent pass. Returns { files: { "<name>.json": report }, problems: [] }.
 */
export function mergeCampaignReports(byLane, lanes = LANES) {
  const problems = [];
  const files = {};
  const writers = {};
  for (const l of lanes) for (const n of l.campaign ?? []) (writers[`${n}.json`] ??= []).push(l.id);
  for (const id of Object.keys(byLane)) {
    if (!lanes.some((l) => l.id === id)) problems.push(`campaign reports from unknown lane ${id}`);
    for (const name of Object.keys(byLane[id]))
      if (!writers[name]?.includes(id))
        problems.push(
          `lane ${id} uploaded ${name}, which LANES does not list for it (add it to the lane's campaign)`,
        );
  }
  for (const [name, ids] of Object.entries(writers)) {
    const have = ids.filter((id) => byLane[id]?.[name]);
    if (have.length === 0) continue; // campaign-check names a missing report itself (and forces a real run)
    const missing = ids.filter((id) => !have.includes(id));
    if (missing.length) {
      problems.push(
        `${name}: lane(s) ${missing.join(", ")} uploaded no report, so the merged suite is not whole`,
      );
      continue;
    }
    const parts = have.map((id) => byLane[id][name]);
    if (parts.length === 1) {
      files[name] = parts[0];
      continue;
    }
    const heads = [...new Set(parts.map((p) => p.gitHead ?? null))];
    if (heads.length > 1)
      problems.push(`${name}: lanes ran on different commits (${heads.join(", ")})`);
    const sum = (k) => parts.reduce((a, p) => a + (Number(p[k]) || 0), 0);
    files[name] = {
      numTotalTests: sum("numTotalTests"),
      numPassedTests: sum("numPassedTests"),
      numFailedTests: sum("numFailedTests"),
      generatedAt: parts.map((p) => p.generatedAt).sort()[0] ?? null, // the oldest part decides freshness
      gitHead: heads[0],
      partial: false,
      partialPatterns: [],
      mergedFrom: have,
      testResults: parts.flatMap((p) => p.testResults ?? []),
    };
  }
  return { files, problems };
}

/** CLI: <dir>/<artifact>/lane.txt names the lane, <dir>/<artifact>/*.json are its reports; writes .campaign/runs. */
function runMergeCampaign(dir) {
  const byLane = {};
  const problems = [];
  for (const art of readdirSync(dir)) {
    const base = path.join(dir, art);
    const laneFile = path.join(base, "lane.txt");
    if (!existsSync(laneFile)) {
      problems.push(`artifact ${art} has no lane.txt`);
      continue;
    }
    const id = readFileSync(laneFile, "utf8").trim();
    if (byLane[id]) problems.push(`two artifacts claim lane ${id}`);
    byLane[id] = {};
    for (const f of readdirSync(base).filter((n) => n.endsWith(".json")))
      byLane[id][f] = JSON.parse(readFileSync(path.join(base, f), "utf8"));
  }
  const merged = mergeCampaignReports(byLane);
  problems.push(...merged.problems);
  const out = path.join(ROOT, ".campaign", "runs");
  mkdirSync(out, { recursive: true });
  for (const [name, report] of Object.entries(merged.files))
    writeFileSync(path.join(out, name), JSON.stringify(report));
  console.log(
    `ci-lanes merge-campaign: ${Object.keys(byLane).length} lane(s) -> ${Object.keys(merged.files).join(", ") || "no reports"}`,
  );
  for (const p of problems) console.error(`::error title=campaign reports::${p}`);
  return problems.length ? 1 : 0;
}

/** Every workspace with a test:repo-truth script runs it in a lane: api's own lane, or a turbo lane naming it. */
export function repoTruthCoverage(workspaces, lanes = LANES, turboTasks = TURBO_TEST) {
  const apiLane = lanes.some((l) => l.jest?.config === "jest.repo-truth.config.js");
  const runs = (w) =>
    w === API
      ? apiLane
      : turboTasks.includes("test:repo-truth") && lanes.some((l) => l.turbo?.includes(w));
  return workspaces
    .filter((w) => !runs(w))
    .map((w) => `workspace ${w} has a test:repo-truth script that no lane runs`);
}

/** Workspaces whose `test` the single Verify skips (their own workflow, control.yml). */
const OWN_WORKFLOW = ["@routeflow/control"];

/**
 * api spec files that exist but are NOT in today's Verify on purpose (run by test:db / test:smtp). Derived from
 * those two configs' own `testRegex`, never typed, so the list moves only with the configs (SA-1250 A1-3 a).
 */
const requireCfg = createRequire(import.meta.url);
// Literal paths, so a script scanner can follow the load (a computed require reads as a hidden DB client).
export const NOT_IN_VERIFY = [
  requireCfg("../apps/api/jest.db.config.js"),
  requireCfg("../apps/api/jest.smtp.config.js"),
].map((cfg) => new RegExp(cfg.testRegex));

/**
 * The lanes that run the NOT_IN_VERIFY specs (C1). Each runs the files under `root` (the api jest rootDir) that
 * its config's testRegex matches; `ci` names the workflow step that runs it in CI. `ci: null` is allowed only with a
 * `noCi` reason (outOfVerifyCiProblems, pinned by ci-lanes.self-test ND3g); today no lane uses it.
 */
export const OUT_OF_VERIFY_LANES = [
  {
    id: "db",
    root: "apps/api/src/",
    regex: NOT_IN_VERIFY[0],
    ci: { workflow: ".github/workflows/db-migrations.yml", run: "npm run test:db -w apps/api" },
  },
  {
    id: "smtp",
    root: "apps/api/src/",
    regex: NOT_IN_VERIFY[1],
    ci: { workflow: ".github/workflows/smtp-specs.yml", run: "npm run test:smtp -w apps/api" },
  },
];

/**
 * W-1561: covered is not run. outOfVerifyCoverage proves each db/smtp spec has a lane; this proves each lane runs in
 * CI. A lane with `ci` needs that workflow to run `ci.run` on a code line (comments do not count). A lane with
 * `ci: null` needs a non-blank `noCi`: why it cannot run in CI and where it runs instead. Returns named problems.
 */
export function outOfVerifyCiProblems(
  lanes = OUT_OF_VERIFY_LANES,
  readWorkflow = (f) => readFileSync(path.join(ROOT, f), "utf8"),
) {
  const problems = [];
  for (const l of lanes) {
    if (l.ci == null) {
      if (!(typeof l.noCi === "string" && l.noCi.trim()))
        problems.push(`lane ${l.id} has ci: null and no noCi reason`);
      continue;
    }
    let text;
    try {
      text = readWorkflow(l.ci.workflow);
    } catch {
      problems.push(`lane ${l.id}: workflow ${l.ci.workflow} not found`);
      continue;
    }
    const code = text.split(/\r?\n/).filter((x) => !/^\s*#/.test(x));
    if (!code.some((x) => x.trim().replace(/^- /, "") === `run: ${l.ci.run}`))
      problems.push(`lane ${l.id}: ${l.ci.workflow} does not run "${l.ci.run}"`);
  }
  return problems;
}

/** Every workflow that is a lane's CI home: each out-of-Verify lane's, plus control.yml (OWN_WORKFLOW). */
export const LANE_WORKFLOWS = [
  ...new Set([
    ...OUT_OF_VERIFY_LANES.filter((l) => l.ci).map((l) => l.ci.workflow),
    ".github/workflows/control.yml",
  ]),
];

/**
 * W-1561 follow-up (R-538): a lane workflow with a `paths:` filter must list `package-lock.json` in EVERY such block,
 * or a dependency-only bump that changes behaviour (a mail, ORM or driver package) runs none of its specs. A workflow
 * with no filter runs on every PR and passes. Comment lines do not count. Returns named problems.
 */
export function lockfilePathProblems(
  workflows = LANE_WORKFLOWS,
  readWorkflow = (f) => readFileSync(path.join(ROOT, f), "utf8"),
) {
  const problems = [];
  for (const f of workflows) {
    let text;
    try {
      text = readWorkflow(f);
    } catch {
      problems.push(`workflow ${f} not found`);
      continue;
    }
    const code = text.split(/\r?\n/).filter((x) => !/^\s*#/.test(x));
    const blocks = [];
    code.forEach((x, i) => {
      const m = /^( *)paths:\s*$/.exec(x);
      if (!m) return;
      const entries = [];
      for (let j = i + 1; j < code.length; j++) {
        const e = /^( *)- *(.+?)\s*$/.exec(code[j]);
        if (!e || e[1].length <= m[1].length) break;
        entries.push(e[2].replace(/^(["'])(.*)\1$/, "$2"));
      }
      blocks.push(entries);
    });
    if (blocks.some((b) => !b.includes("package-lock.json")))
      problems.push(
        `${f}: its paths filter does not list package-lock.json (a dependency-only bump would skip it)`,
      );
  }
  return problems;
}

/**
 * Coverage, not a count (C1): every tracked `*.db.spec.ts` / `*.smtp.spec.ts` under apps/api is run by exactly
 * one out-of-Verify lane, and every lane matches at least one file. A dropped or stranded spec is red; adding
 * a spec needs no edit anywhere. `files` are repo-relative paths (git ls-files apps/api).
 */
export function outOfVerifyCoverage(files, lanes = OUT_OF_VERIFY_LANES) {
  const runs = (lane, f) => f.startsWith(lane.root) && lane.regex.test(f);
  const problems = [];
  for (const f of files.filter((x) => /\.(db|smtp)\.spec\.ts$/.test(x))) {
    const ids = lanes.filter((l) => runs(l, f)).map((l) => l.id);
    if (ids.length === 0) problems.push(`in NO out-of-Verify lane: ${f}`);
    else if (ids.length > 1)
      problems.push(`in ${ids.length} out-of-Verify lanes (${ids.join(", ")}): ${f}`);
  }
  for (const l of lanes)
    if (!files.some((f) => runs(l, f))) problems.push(`lane ${l.id} matches no file`);
  return { ok: problems.length === 0, problems };
}

// -- parity ----------------------------------------------------------------------------------------
/** expected: [file]; lanes: { id: [file] }. Red when a file is in zero lanes, two lanes, or a lane lists an unexpected one. */
export function parityCheck({ expected, lanes, excluded = [] }) {
  const where = new Map();
  for (const [id, files] of Object.entries(lanes))
    for (const f of new Set(files)) where.set(f, [...(where.get(f) ?? []), id]);
  const want = new Set(expected);
  const problems = [];
  for (const f of want) if (!where.has(f)) problems.push(`in NO lane: ${f}`);
  for (const [f, ids] of where) {
    if (ids.length > 1) problems.push(`in ${ids.length} lanes (${ids.join(", ")}): ${f}`);
    if (!want.has(f))
      problems.push(`lane ${ids.join(", ")} lists a file Verify does not expect: ${f}`);
  }
  // R-24 M1: a file the db/smtp exclusion matches is outside Verify by definition. If a lane runs it, or the expected
  // set lists it, a config was widened and the exclusion now hides real specs: fail, naming the file.
  for (const f of new Set([...want, ...where.keys()]))
    if (excluded.some((r) => r.test(f)))
      problems.push(
        `matched by NOT_IN_VERIFY yet expected or run by a lane (widened db/smtp config?): ${f}`,
      );
  return { ok: problems.length === 0, problems };
}

// -- jest / turbo plumbing (CLI only) --------------------------------------------------------------
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const apiDir = path.join(ROOT, "apps", "api");
const jestBin = () => createRequire(path.join(apiDir, "package.json")).resolve("jest/bin/jest");

function jestArgs(lane, extra = []) {
  const { config, shard } = lane.jest;
  return [...(config ? ["-c", config] : []), ...(shard ? [`--shard=${shard}`] : []), ...extra];
}
function listApi(jest) {
  const r = spawnSync(process.execPath, [jestBin(), ...jestArgs({ jest }, ["--listTests"])], {
    cwd: apiDir,
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  if (r.status !== 0)
    throw new Error(`jest --listTests failed (${JSON.stringify(jest)}): ${r.stderr}`);
  return r.stdout.split(/\r?\n/).filter(Boolean).map(rel).sort();
}
const base = { config: null };

/** Each api lane's files. api-repo-truth lists only what the shards do not already run (they overlap by design). */
function apiLaneFiles() {
  const lanes = {};
  for (const l of LANES.filter((x) => x.jest)) lanes[l.id] = listApi(l.jest);
  const inShards = new Set(
    Object.entries(lanes)
      .filter(([id]) => id.startsWith("api-unit"))
      .flatMap(([, f]) => f),
  );
  lanes["api-repo-truth"] = lanes["api-repo-truth"].filter((f) => !inShards.has(f));
  return lanes;
}

function runParity() {
  const git = spawnSync("git", ["ls-files", "apps/api/src"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  const specFiles = git.stdout.split(/\r?\n/).filter((f) => /\.(spec|test)\.[cm]?[tj]sx?$/.test(f));
  const census = specFiles.filter((f) => !NOT_IN_VERIFY.some((r) => r.test(f)));
  const excludedCount = specFiles.length - census.length;
  const expected = [
    ...new Set([
      ...listApi(base),
      ...listApi({ config: "jest.scripts.config.js" }),
      ...listApi({ config: "jest.repo-truth.config.js" }),
      ...census,
    ]),
  ];
  const lanes = apiLaneFiles();
  const res = parityCheck({ expected, lanes, excluded: NOT_IN_VERIFY });
  const covered = new Set(LANES.flatMap((l) => l.workspaces));
  const tested = [];
  const repoTruth = [];
  for (const dir of ["apps", "packages"])
    for (const p of spawnSync("git", ["ls-files", `${dir}/*/package.json`], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .stdout.split(/\r?\n/)
      .filter(Boolean)) {
      const pkg = JSON.parse(readFileSync(path.join(ROOT, p), "utf8"));
      if (OWN_WORKFLOW.includes(pkg.name)) continue;
      if (pkg.scripts?.test) tested.push(pkg.name);
      if (pkg.scripts?.["test:repo-truth"]) repoTruth.push(pkg.name);
    }
  for (const w of tested)
    if (!covered.has(w)) res.problems.push(`workspace ${w} has a test script and no lane`);
  res.problems.push(...repoTruthCoverage(repoTruth));
  const ciYml = readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  res.problems.push(...matrixCheck(ciYml));
  const ok = res.problems.length === 0;
  console.log(
    `ci-lanes parity: ${expected.length} api spec files, ${Object.keys(lanes).length} api lanes, ${tested.length} workspaces with tests; ${excludedCount} spec files outside Verify by the db/smtp configs`,
  );
  for (const [id, f] of Object.entries(lanes)) console.log(`  ${id}: ${f.length} files`);
  for (const p of res.problems) console.error(`PARITY FAIL: ${p}`);
  return ok ? 0 : 1;
}

/** The argv after `npx` for a turbo lane: test + test:repo-truth on its filters, jest's worker cap and its shard. */
export function turboLaneArgs(lane) {
  const filters = lane.turbo.map((w) => `--filter=${w}`);
  const shard = lane.shard ? [`--shard=${lane.shard}`] : [];
  return [...TURBO_TEST, ...filters, "--", "--maxWorkers=2", ...shard];
}

function spawnLane(cmd, args, cwd, env = {}) {
  console.log(`ci-lanes: ${cmd} ${args.join(" ")} (cwd ${rel(cwd) || "."})`);
  const shell = process.platform === "win32";
  return (
    spawnSync(cmd, args, { cwd, stdio: "inherit", shell, env: { ...process.env, ...env } })
      .status ?? 1
  );
}

function runLane(id) {
  const lane = LANES.find((l) => l.id === id);
  if (!lane) throw new Error(`unknown lane ${id}; known: ${LANES.map((l) => l.id).join(", ")}`);
  if (id === "chain" || SELF_HOSTED_LANES.includes(id))
    throw new Error(`${id} runs \`npm run verify\` in ci.yml's lane step, not ci-lanes --run`);
  if (lane.turbo) return spawnLane("npx", turboLaneArgs(lane), ROOT);
  // api lanes call jest directly: turbo's `test` would also run the other api lane. Build its deps first, as turbo does.
  const built = spawnLane("npx", ["turbo", "run", "build", `--filter=${API}^...`], ROOT);
  if (built !== 0) return built;
  const args = [jestBin(), ...jestArgs(lane, ["--maxWorkers=2"])];
  if (id === "api-repo-truth") {
    const files = apiLaneFiles()["api-repo-truth"].map((f) => path.join(ROOT, f));
    if (!files.length) return 0;
    args.push("--runTestsByPath", ...files);
  }
  return spawnLane(process.execPath, args, apiDir, {
    RF_CAMPAIGN_RUN_ID: process.env.RF_CAMPAIGN_RUN_ID || randomUUID(),
  });
}

function main() {
  const [flag, arg] = process.argv.slice(2);
  if (flag === "--parity") process.exit(runParity());
  if (flag === "--run") process.exit(runLane(arg));
  if (flag === "--merge-campaign") process.exit(runMergeCampaign(arg));
  if (flag === "--list") {
    const lane = LANES.find((l) => l.id === arg);
    if (!lane) throw new Error(`unknown lane ${arg}`);
    const out = lane.jest ? apiLaneFiles()[arg] : lane.workspaces;
    console.log(out.join("\n"));
    return;
  }
  console.error("usage: ci-lanes.mjs --list <id> | --run <id> | --merge-campaign <dir> | --parity");
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
