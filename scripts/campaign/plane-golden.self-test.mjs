#!/usr/bin/env node
// plane-golden.self-test.mjs — SA-AIOS-01 golden-output guard (spec 2026-11-14-plane-bridge R12, R16;
// SA-AIOS-22: committed fixture, fail closed, no-key cases).
//
// Every existing scripts/campaign/plane-* command must keep a byte-identical CLI surface (lanes and
// hooks parse it). The BASE output (GOLDEN_BASE) is captured once into plane-golden.fixture.json by
// `--update-golden`, the ONLY mode that writes the fixture (it needs the base commit and runs
// `git archive`). A normal run needs no git history: it builds a HEAD tree from this worktree's
// scripts/campaign and scripts/lib plus the base's non-script repo files (stored in the fixture),
// runs every case against a fresh plane-fake-server.mjs started from the same seed, with identical
// argv/env and an identical copy of one fixture registry, and compares stdout, stderr, the exit code
// and the write requests byte for byte with the fixture (after the NORMALISE list, nothing else).
// The throwaway HEAD tree is still a fresh local `git init` on `master`: the scripts read their branch.
//
// T0: fail closed. A missing, unreadable or stale fixture prints a `FAIL golden:` line and exits 1;
// a copy of this test with no fixture is run to prove it.
// T12 (R12): plane-sync against a target plane-bridge.json claims makes zero writes at HEAD; the
// fixture records how many the same call made at base, which must be > 0 (the guard is red on base).
// T16 (R16): the probe proves the comparison itself can fail on a one-byte change
// (PLANE_GOLDEN_SELF_PROBE=1 appends one space to every HEAD stdout, so every case must FAIL).
// No-key cases run with PLANE_API_KEY unset and must reach their script's no-key line.
//
//   node scripts/campaign/plane-golden.self-test.mjs                  compare HEAD to the fixture
//   node scripts/campaign/plane-golden.self-test.mjs --update-golden  re-capture base (SA ruling only)
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { EXTERNAL_SOURCE, gitEnv } from "./plane-client.mjs";
import { startFakePlane, DEFAULT_STATES } from "./plane-fake-server.mjs";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";

// Bump ONLY with an SA ruling that allows a plane-* output change (SA-AIOS-01), then re-capture.
const GOLDEN_BASE = "a587d034e76364d4d01fc24f0ab06bcb100caa8a";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..", "..");
const FIXTURE = join(HERE, "plane-golden.fixture.json");
const REFRESH = `node scripts/campaign/plane-golden.self-test.mjs --update-golden (needs base ${GOLDEN_BASE.slice(0, 10)}; SA ruling only)`;
const UPDATE = process.argv.slice(2).includes("--update-golden");
const CLI_BUDGET_MS = Number(process.env.PLANE_SELF_TEST_CLI_BUDGET_MS) || 90_000;
// Repo files the scripts read besides themselves (plane-doctor's offline checks). Stored from the
// base in the fixture and used for the HEAD tree, so a package.json edit never reads as a script
// output change.
const BASE_ROOT_FILES = [
  "package.json",
  ".gitignore",
  ".claude/settings.json",
  ".claude/hooks/stop.mjs",
  ".claude/skills/plane/SKILL.md",
];

// NORMALISE: the ONLY edits applied to child output before comparing. Each carries its reason.
// The regex entries also run over the fixture's stored rows on load (normaliseStored), so a new
// entry takes effect against an existing fixture without a re-capture.
// (Paths are added per run: tree root and machine root -> <ROOT>, registry dir -> <REG>,
// doctor home -> <HOME>, ops-file dir -> <OPS>; each in raw, forward-slash and JSON-escaped form.)
const NORMALISE = [
  {
    name: "port",
    re: /127\.0\.0\.1:\d+/g,
    to: "127.0.0.1:PORT",
    why: "fake server port is ephemeral",
  },
  {
    name: "iso-timestamp",
    re: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g,
    to: "<TS>",
    why: "plane-triage --brief and plane-retro --json print the wall-clock time of the run",
  },
  {
    name: "retro-date",
    re: /"date": "\d{4}-\d{2}-\d{2}"/g,
    to: '"date": "<DAY>"',
    why: "plane-retro --json prints the calendar day of the run",
  },
  {
    name: "path-separators",
    re: /\\+/g,
    to: "/",
    why: "the fixture is captured on one OS and compared on another (Windows vs POSIX separators)",
  },
];

let failures = 0;
const pass = (name) => console.log(`PASS ${name}`);
const fail = (name, why) => {
  failures++;
  console.log(`FAIL ${name}: ${why}`);
};

const TEMP_DIRS = [];
const makeTmp = (label) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `plane-golden-${label}-`)));
  TEMP_DIRS.push(d);
  return d;
};
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, env: scrubbedGitEnv(), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r;
}

// ── trees ────────────────────────────────────────────────────────────────────
function baseShaPresent() {
  const r = spawnSync("git", ["cat-file", "-e", `${GOLDEN_BASE}^{commit}`], {
    cwd: REPO,
    env: scrubbedGitEnv(),
  });
  return r.status === 0;
}

function initTree(dir) {
  git(dir, ["init", "-q", "-b", "master"]);
  git(dir, ["add", "-A"]);
  git(dir, [
    "-c",
    "user.email=golden@example.com",
    "-c",
    "user.name=golden",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "golden tree",
  ]);
}

// --update-golden only: git archive of GOLDEN_BASE.
function buildBaseTree() {
  const baseDir = makeTmp("base");
  const arc = spawnSync(
    "git",
    ["archive", "--format=tar", GOLDEN_BASE, "scripts/campaign", "scripts/lib", ...BASE_ROOT_FILES],
    { cwd: REPO, env: scrubbedGitEnv(), maxBuffer: 512 * 1024 * 1024 },
  );
  if (arc.status !== 0) throw new Error(`git archive failed: ${arc.stderr}`);
  const tar = spawnSync("tar", ["-x"], { cwd: baseDir, input: arc.stdout, encoding: "utf8" });
  if (tar.status !== 0) throw new Error(`tar -x failed: ${tar.stderr}`);
  initTree(baseDir);
  return baseDir;
}

// Normal run: this worktree's scripts/campaign and scripts/lib (uncommitted work included) plus the
// base's root files from the fixture.
function buildHeadTree(rootFiles) {
  const headDir = makeTmp("head");
  for (const [rel, buf] of rootFiles) {
    mkdirSync(dirname(join(headDir, rel)), { recursive: true });
    writeFileSync(join(headDir, rel), buf);
  }
  for (const sub of ["scripts/campaign", "scripts/lib"]) {
    cpSync(join(REPO, sub), join(headDir, sub), { recursive: true });
  }
  initTree(headDir);
  return headDir;
}

// ── fixture (registry + fake Plane seed) ─────────────────────────────────────
const catRow = (n, title) => ({
  id: `B${n}`,
  title,
  location: "apps/web/src/acme.tsx",
  severity: n === 2 ? "high" : "low",
  batch: "F01",
  source: "plane-golden-self-test",
  filedAt: "2026-11-14",
  sensitive: false,
  sensitiveFor: [],
});
const statusRow = (n, state) => ({
  id: `B${n}`,
  batch: "F01",
  tier: "T1",
  state,
  pr: null,
  proof: null,
  evidence: null,
});

function writeRegistry(dir) {
  mkdirSync(join(dir, "status"), { recursive: true });
  const cat = [
    catRow(1, "Widget crashes on save"),
    catRow(2, "Acme export is slow"),
    catRow(3, "Tooltip clipped"),
  ];
  writeFileSync(join(dir, "bugs.jsonl"), cat.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const led = [statusRow(1, "queued"), statusRow(2, "in-flight"), statusRow(3, "done")];
  writeFileSync(
    join(dir, "status", "F01.jsonl"),
    led.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  writeFileSync(join(dir, "board.json"), JSON.stringify({ batches: { F01: 532 } }));
}

function fakeSeed() {
  return {
    workItems: {
      // B1 mirrored but stale (update); B2 mirrored in the wrong state (update); B3 absent (create);
      // one human item (intake candidate); an orphan mirror row.
      BUGS: [
        {
          name: "B1 · Widget crashes on save",
          priority: "low",
          state: "state-backlog",
          external_source: EXTERNAL_SOURCE,
          external_id: "B1",
          description_html: "<p>stale</p>",
          description_stripped: "stale",
        },
        {
          name: "B2 · Acme export is slow",
          priority: "high",
          state: "state-backlog",
          external_source: EXTERNAL_SOURCE,
          external_id: "B2",
          description_html: "<p>stale</p>",
          description_stripped: "stale",
        },
        { name: "Scanner crashes on iOS", priority: "urgent", external_id: null },
        {
          name: "B99 · gone",
          priority: "low",
          state: "state-backlog",
          external_source: EXTERNAL_SOURCE,
          external_id: "B99",
        },
      ],
      OPS: [{ name: "Ops item", sequence_id: 23, state: "state-backlog" }],
      ROAD: [{ name: "Road item", sequence_id: 15, state: "state-inprogress" }],
    },
    states: { BUGS: DEFAULT_STATES, OPS: DEFAULT_STATES, ROAD: DEFAULT_STATES },
    intake: { BUGS: [{ status: -2, issue: "item-999" }] },
  };
}

// ── cases ────────────────────────────────────────────────────────────────────
let OPS_FILE = null;
const NO_KEY = { PLANE_API_KEY: null }; // null = unset in the child env
const CASES = () => [
  { name: "plane-sync --help", steps: [["plane-sync.mjs", "--help"]] },
  { name: "plane-sync --dry-run", steps: [["plane-sync.mjs", "--dry-run"]] },
  { name: "plane-sync --check", steps: [["plane-sync.mjs", "--check"]] },
  {
    name: "plane-sync --allow-branch then --check",
    steps: [
      ["plane-sync.mjs", "--allow-branch"],
      ["plane-sync.mjs", "--allow-branch", "--check"],
    ],
  },
  { name: "plane-sync (master, no flag)", steps: [["plane-sync.mjs"]] },
  { name: "plane-intake --help", steps: [["plane-intake.mjs", "--help"]] },
  { name: "plane-intake list", steps: [["plane-intake.mjs"]] },
  { name: "plane-intake --json", steps: [["plane-intake.mjs", "--json"]] },
  { name: "plane-triage --help", steps: [["plane-triage.mjs", "--help"]] },
  { name: "plane-triage --brief", steps: [["plane-triage.mjs", "--brief"]] },
  { name: "plane-triage --json", steps: [["plane-triage.mjs", "--json"]] },
  { name: "plane-apply --help", steps: [["plane-apply.mjs", "--help"]] },
  { name: "plane-apply ops --dry-run", steps: [["plane-apply.mjs", OPS_FILE, "--dry-run"]] },
  { name: "plane-apply ops", steps: [["plane-apply.mjs", OPS_FILE]] },
  { name: "plane-doctor --help", steps: [["plane-doctor.mjs", "--help"]] },
  { name: "plane-doctor --offline", steps: [["plane-doctor.mjs", "--offline"]] },
  { name: "plane-doctor --offline --json", steps: [["plane-doctor.mjs", "--offline", "--json"]] },
  { name: "plane-retro --help", steps: [["plane-retro.mjs", "--help"]] },
  { name: "plane-retro --json", steps: [["plane-retro.mjs", "--json"]] },
  { name: "plane-sync unknown flag", steps: [["plane-sync.mjs", "--bogus"]] },
  // No-key paths (review SHOULD on #4328): each script's "no PLANE_API_KEY" branch.
  { name: "plane-sync (master) no key", steps: [["plane-sync.mjs"]], env: NO_KEY },
  { name: "plane-sync --dry-run no key", steps: [["plane-sync.mjs", "--dry-run"]], env: NO_KEY },
  { name: "plane-intake list no key", steps: [["plane-intake.mjs"]], env: NO_KEY },
  { name: "plane-triage --brief no key", steps: [["plane-triage.mjs", "--brief"]], env: NO_KEY },
  { name: "plane-apply ops no key", steps: [["plane-apply.mjs", OPS_FILE]], env: NO_KEY },
  { name: "plane-doctor no key", steps: [["plane-doctor.mjs"]], env: NO_KEY },
];
const NO_KEY_LINE = /no PLANE_API_KEY|missing PLANE_API_KEY/;

// The case as stored in the fixture: the ops-file path is per run, so it is a token.
const caseKey = (c) =>
  JSON.stringify({
    steps: c.steps.map((s) => s.map((a) => (a === OPS_FILE ? "<OPS>" : a))),
    env: c.env ?? {},
  });

// ── running ──────────────────────────────────────────────────────────────────
const variants = (p) => [p, p.replace(/\\/g, "/"), p.replace(/\\/g, "\\\\")];

function normaliser(pairs) {
  return (text) => {
    let out = String(text);
    for (const [path, token] of pairs) {
      for (const v of variants(path)) out = out.split(v).join(token);
    }
    for (const n of NORMALISE) out = out.replace(n.re, n.to);
    return out;
  };
}

function runChild(cwd, script, argv, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(cwd, "scripts", "campaign", script), ...argv], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, CLI_BUDGET_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}[spawn error ${e}]`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(PLANE_|BUGS_|GIT_|REGISTRY_)/.test(k)) continue;
    env[k] = v;
  }
  const out = { ...gitEnv(env), PLANE_SYNC_SELF_TEST: "1", PLANE_API_KEY: "k", ...extra };
  for (const [k, v] of Object.entries(out)) if (v === null) delete out[k];
  return out;
}

// One case on one tree: fresh fake server, fresh registry copy, fresh machine root.
async function runCase(treeDir, steps, { extraEnv = {}, probe = false } = {}) {
  const fake = await startFakePlane(fakeSeed());
  const registry = makeTmp("reg");
  writeRegistry(registry);
  const machine = makeTmp("machine");
  const home = makeTmp("home");
  const env = childEnv({
    PLANE_BASE_URL: fake.url,
    PLANE_SYNC_REGISTRY_DIR: registry,
    BUGS_ROOT: registry,
    PLANE_MACHINE_ROOT: machine,
    PLANE_DOCTOR_HOME: home,
    ...extraEnv,
  });
  const results = [];
  try {
    for (const [script, ...argv] of steps) {
      results.push(await runChild(treeDir, script, argv, env));
    }
  } finally {
    await fake.close();
  }
  const norm = normaliser([
    [treeDir, "<ROOT>"],
    [machine, "<ROOT>"],
    [registry, "<REG>"],
    [home, "<HOME>"],
    [dirname(OPS_FILE), "<OPS>"],
  ]);
  const writes = fake.requests
    .filter((r) => r.method !== "GET")
    .map((r) => norm(`${r.method} ${r.path} ${JSON.stringify(r.body ?? null)}`));
  const rows = results.map((r, i) => ({
    step: norm(steps[i].join(" ")),
    code: r.code,
    stdout: norm(r.stdout) + (probe ? " " : ""),
    stderr: norm(r.stderr),
    timedOut: r.timedOut,
  }));
  return { rows, writes };
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  const cut = (s) => JSON.stringify(s.slice(Math.max(0, i - 25), i + 40));
  return `at byte ${i}: base ${cut(a)} vs head ${cut(b)}`;
}

// Returns null when equal, else a one-line reason. Byte-for-byte on stdout, stderr, exit code,
// and the write requests (method, path, body).
function compareRuns(a, b) {
  for (let i = 0; i < Math.max(a.rows.length, b.rows.length); i++) {
    const x = a.rows[i];
    const y = b.rows[i];
    if (!x || !y) return "step count differs";
    if (x.timedOut || y.timedOut) return `step "${x.step}" timed out`;
    if (x.code !== y.code) return `step "${x.step}" exit ${x.code} vs ${y.code}`;
    if (x.stdout !== y.stdout)
      return `step "${x.step}" stdout differs ${firstDiff(x.stdout, y.stdout)}`;
    if (x.stderr !== y.stderr)
      return `step "${x.step}" stderr differs ${firstDiff(x.stderr, y.stderr)}`;
  }
  const wa = a.writes.join("\n");
  const wb = b.writes.join("\n");
  if (wa !== wb) return `write requests differ ${firstDiff(wa, wb)}`;
  return null;
}

const outputOf = (run) => run.rows.map((r) => `${r.stdout}${r.stderr}`).join("");

// ── the fixture file ─────────────────────────────────────────────────────────
// Throws (with the reason) on anything that would let a comparison run against the wrong oracle.
function loadFixture() {
  if (!existsSync(FIXTURE)) throw new Error(`fixture missing: ${FIXTURE}`);
  let fx;
  try {
    fx = JSON.parse(readFileSync(FIXTURE, "utf8"));
  } catch (e) {
    throw new Error(`fixture unreadable: ${e.message}`);
  }
  if (fx?.base !== GOLDEN_BASE)
    throw new Error(`fixture base ${fx?.base} is not the pinned base ${GOLDEN_BASE}`);
  const rootFiles = new Map();
  for (const rel of BASE_ROOT_FILES) {
    const e = fx.rootFiles?.[rel];
    if (!e?.gz || !e?.sha256) throw new Error(`fixture lacks root file ${rel}`);
    const buf = gunzipSync(Buffer.from(e.gz, "base64"));
    if (sha256(buf) !== e.sha256) throw new Error(`fixture root file ${rel} fails its sha256`);
    rootFiles.set(rel, buf);
  }
  const want = CASES();
  const have = new Map((fx.cases ?? []).map((c) => [c.name, c]));
  for (const c of want) {
    const f = have.get(c.name);
    if (!f) throw new Error(`fixture lacks case "${c.name}"`);
    if (caseKey(f) !== caseKey(c)) throw new Error(`fixture case "${c.name}" is stale (argv/env)`);
    if (!Array.isArray(f.rows) || !Array.isArray(f.writes))
      throw new Error(`fixture case "${c.name}" is malformed`);
  }
  if (have.size !== want.length)
    throw new Error(`fixture has ${have.size} cases, test ${want.length}`);
  if (!(Number.isInteger(fx.t12?.baseWrites) && fx.t12.baseWrites > 0))
    throw new Error("fixture t12.baseWrites must be a positive integer (the red-on-base oracle)");
  for (const f of have.values()) normaliseStored(f);
  return { fx, have, rootFiles };
}

// The fixture holds output normalised by the NORMALISE list of its capture day. Re-apply today's
// regex entries (idempotent: every `to` is outside its own `re`) so both sides of a compare are
// normalised by the same list.
function normaliseStored(fixtureCase) {
  const apply = (text) => {
    let out = String(text);
    for (const n of NORMALISE) out = out.replace(n.re, n.to);
    return out;
  };
  for (const r of fixtureCase.rows) {
    r.stdout = apply(r.stdout);
    r.stderr = apply(r.stderr);
  }
}

// ── T12 ──────────────────────────────────────────────────────────────────────
async function t12Run(treeDir, argv = ["--allow-branch"]) {
  const cfgPath = join(makeTmp("cfg"), "plane-bridge.json");
  const fake = await startFakePlane(fakeSeed());
  const cfg = JSON.parse(
    readFileSync(join(REPO, "scripts", "campaign", "plane-bridge.json"), "utf8"),
  );
  cfg.target.baseUrl = fake.url;
  cfg.target.workspace = "routeflow";
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const registry = makeTmp("reg");
  writeRegistry(registry);
  const env = childEnv({
    PLANE_BASE_URL: fake.url,
    PLANE_WORKSPACE_SLUG: "routeflow",
    PLANE_SYNC_REGISTRY_DIR: registry,
    BUGS_ROOT: registry,
    PLANE_MACHINE_ROOT: makeTmp("machine"),
    PLANE_BRIDGE_CONFIG: cfgPath,
  });
  let res;
  try {
    res = await runChild(treeDir, "plane-sync.mjs", argv, env);
  } finally {
    await fake.close();
  }
  const writes = fake.requests.filter((r) => r.method === "POST" || r.method === "PATCH").length;
  return { res, writes };
}

async function t12(headDir, baseWrites) {
  const head = await t12Run(headDir);
  const headNoFlag = await t12Run(headDir, []);
  console.log(`INFO T12 writes: base ${baseWrites} (fixture) · head ${head.writes}`);
  if (head.writes === 0) pass("T12 head: bridge-claimed target gets 0 POST/PATCH");
  else fail("T12 head", `${head.writes} writes to a claimed target`);
  if (/Plane mirror warn: target is owned by plane-bridge — no writes/.test(head.res.stderr))
    pass("T12 head: warn line present");
  else fail("T12 head warn", `stderr: ${JSON.stringify(head.res.stderr.slice(0, 200))}`);
  if (head.res.code === 0) pass("T12 head: exit 0");
  else fail("T12 head exit", String(head.res.code));
  const claimedLine = /^Plane mirror: skipped \(target owned by plane-bridge\)\r?\n$/;
  for (const [label, r] of [
    ["with --allow-branch", head],
    ["without --allow-branch", headNoFlag],
  ]) {
    if (r.writes === 0 && r.res.code === 0 && claimedLine.test(r.res.stdout))
      pass(`T12 head ${label} (master tree): 0 writes, claimed-target stdout line`);
    else
      fail(
        `T12 head ${label}`,
        `writes ${r.writes} exit ${r.res.code} stdout ${JSON.stringify(r.res.stdout.slice(0, 160))}`,
      );
  }
  if (baseWrites > 0)
    pass(`T12 base (fixture): same call wrote ${baseWrites} (guard is red on base)`);
  else fail("T12 base", "base made no writes, so the oracle cannot tell the guard from a no-op");
}

// ── T0: fail closed ──────────────────────────────────────────────────────────
// A copy of this test (no git repo, so no base either) with a missing, corrupt or stale fixture must
// exit non-zero with a `FAIL golden:` line and never print a PASS.
function t0() {
  const variants = [
    ["missing fixture", () => {}],
    ["corrupt fixture", (p) => writeFileSync(p, "{")],
    [
      "stale fixture (other base)",
      (p) =>
        writeFileSync(
          p,
          JSON.stringify({ ...JSON.parse(readFileSync(FIXTURE, "utf8")), base: "0".repeat(40) }),
        ),
    ],
  ];
  for (const [label, mutate] of variants) {
    const root = makeTmp("t0");
    for (const sub of ["scripts/campaign", "scripts/lib"]) {
      cpSync(join(REPO, sub), join(root, sub), { recursive: true });
    }
    const copyFixture = join(root, "scripts", "campaign", "plane-golden.fixture.json");
    rmSync(copyFixture, { force: true });
    mutate(copyFixture);
    const r = spawnSync(
      process.execPath,
      [join(root, "scripts", "campaign", "plane-golden.self-test.mjs")],
      { cwd: root, env: childEnv({}), encoding: "utf8" },
    );
    const out = `${r.stdout}${r.stderr}`;
    if (r.status !== 0 && /^FAIL golden: /m.test(out) && !/^PASS/m.test(out))
      pass(`T0 ${label}: fails closed (exit ${r.status}, FAIL golden: line, no PASS)`);
    else fail(`T0 ${label}`, `exit ${r.status} output ${JSON.stringify(out.slice(0, 200))}`);
  }
}

// ── --update-golden ──────────────────────────────────────────────────────────
async function updateGolden() {
  if (!baseShaPresent()) {
    fail("golden", `--update-golden needs base ${GOLDEN_BASE} in this clone (git fetch it first)`);
    return;
  }
  const baseDir = buildBaseTree();
  const rootFiles = {};
  for (const rel of BASE_ROOT_FILES) {
    const buf = readFileSync(join(baseDir, rel));
    rootFiles[rel] = { sha256: sha256(buf), gz: gzipSync(buf, { level: 9 }).toString("base64") };
  }
  const cases = [];
  for (const c of CASES()) {
    const a = await runCase(baseDir, c.steps, { extraEnv: c.env });
    const b = await runCase(baseDir, c.steps, { extraEnv: c.env });
    const control = compareRuns(a, b);
    if (control) {
      fail(`golden ${c.name}`, `base is not deterministic (${control}); add a NORMALISE entry`);
      return;
    }
    if (c.env === NO_KEY && !NO_KEY_LINE.test(outputOf(a))) {
      fail(`golden ${c.name}`, "base never reached its no-key line");
      return;
    }
    const { steps, env } = JSON.parse(caseKey(c));
    cases.push({
      name: c.name,
      steps,
      env,
      rows: a.rows.map(({ timedOut, ...row }) => row),
      writes: a.writes,
    });
  }
  const t = await t12Run(baseDir);
  if (t.writes === 0) {
    fail("golden T12 base", "base made no writes; the red-on-base oracle would be empty");
    return;
  }
  const fx = {
    base: GOLDEN_BASE,
    refresh: "node scripts/campaign/plane-golden.self-test.mjs --update-golden",
    note: "Base output of every plane-* golden case (SA-AIOS-01, SA-AIOS-22). Never hand-edit.",
    rootFiles,
    t12: { baseWrites: t.writes },
    cases,
  };
  writeFileSync(FIXTURE, `${JSON.stringify(fx, null, 2)}\n`);
  pass(
    `golden fixture captured from base ${GOLDEN_BASE.slice(0, 10)}: ${cases.length} cases, T12 base writes ${t.writes}`,
  );
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  OPS_FILE = join(makeTmp("ops"), "ops.json");
  writeFileSync(
    OPS_FILE,
    JSON.stringify({ ops: [{ op: "update", ref: "OPS-23", set: { state: "In progress" } }] }),
  );
  if (UPDATE) return updateGolden();
  let loaded;
  try {
    loaded = loadFixture();
  } catch (e) {
    fail("golden", `${e.message} — refresh: ${REFRESH}`);
    return;
  }
  t0();
  const headDir = buildHeadTree(loaded.rootFiles);
  const globalProbe = process.env.PLANE_GOLDEN_SELF_PROBE === "1";
  for (const c of CASES()) {
    const head = await runCase(headDir, c.steps, { extraEnv: c.env, probe: globalProbe });
    const diff = compareRuns(loaded.have.get(c.name), head);
    if (diff) fail(`golden ${c.name}`, diff);
    else pass(`golden ${c.name}`);
    if (c.env === NO_KEY) {
      if (NO_KEY_LINE.test(outputOf(head))) pass(`golden ${c.name}: reached the no-key line`);
      else fail(`golden ${c.name}`, "never reached the no-key line (is PLANE_API_KEY still set?)");
    }
  }
  // T16: the comparison itself must be able to fail. One appended space on HEAD stdout.
  const probeCase = CASES().find((c) => c.name === "plane-triage --json");
  const pr = await runCase(headDir, probeCase.steps, { probe: true });
  const pd = compareRuns(loaded.have.get(probeCase.name), pr);
  if (pd && /stdout differs/.test(pd)) pass("golden probe caught a 1-byte change");
  else fail("golden probe", `a 1-byte HEAD stdout change was not caught (${pd})`);
  await t12(headDir, loaded.fx.t12.baseWrites);
}

try {
  await main();
} catch (err) {
  fail(
    "golden harness",
    String(err?.stack ?? err)
      .split("\n")
      .slice(0, 3)
      .join(" | "),
  );
} finally {
  for (const d of TEMP_DIRS) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // a handle still open on Windows must not turn a green run red
    }
  }
}
process.exit(failures ? 1 : 0);
