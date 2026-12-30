#!/usr/bin/env node
/**
 * Self-test for the affected-scope pre-push (scripts/lib/verify-scope.mjs + verify-turbo.mjs).
 * Runs against the REAL workspace graph of this repo — not a hand-typed fixture — so a new
 * dependency edge or a renamed package is caught here, not by a false-green push.
 *
 * S1: a change under packages/pricing selects api + web + mobile + scanning (its dependents) + itself.
 * S2: a change confined to apps/api selects only api + the always-run pricing tripwire.
 * S3: a change under packages/ui selects web (its dependent) and not api/mobile.
 * S4: a docs-only / code-map-only diff selects only the pricing tripwire (repo-truth always runs).
 * S5: files that feed every workspace force FULL — root manifest, lockfile, turbo.json, a
 *     workspace manifest, the hooks, the CI workflows, the campaign ledger.
 * S4c/S8: root scripts/hooks select api; a cross-workspace move reports both paths.
 * S9: the S8 fixture is inert against a hijacking GIT_DIR (B420) — proven on a decoy repo.
 * S6: affected scope is the DEFAULT on a feature branch; FULL under FULL_VERIFY=1 (the only
 *     override) / CI / master / main / detached HEAD / an uncomputable diff.
 * S7: the hook wiring — no env var narrows the run, separate verified-tree markers, and
 *     package.json's verify chain goes through verify-turbo.mjs.
 * S10: the tmp-root containment check is portable (POSIX and Windows path shapes, via path.win32).
 * FV: FAST VERIFY (owner 2026-10-10, "fast local check, full in CI") — mode selection, the FAST argv
 *     (jest calls carry --changedSince=<sha>; tsc/eslint never do), the tripwires staying FULL, the
 *     fall-back to the FULL plan without a merge-base, campaign-check's deferral only under the
 *     explicit RF_VERIFY_MODE=fast, and the mode-suffixed verified-tree marker.
 */
import { readEffectiveVerify } from "./lib/verify-chain.mjs";
import { diffFiles as chainDiffFiles } from "./verify-chain.mjs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { scrubbedGitEnv } from "./lib/check-git-hooks.mjs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path, { dirname, join } from "node:path";
import {
  FAST_NOT_PROOF_LINE,
  FAST_VERIFY_BANNER,
  REPO_WIDE_PINS,
  changedFilesSince,
  computeScope,
  currentBranch,
  decideScope,
  fastStampLine,
  prScopeInput,
  isFastMode,
  isStaticMode,
  STATIC_NOT_PROOF_LINE,
  loadScriptSpecs,
  loadWorkspaces,
  mergeBaseSha,
  repoPinsNeeded,
  selectFsReadSpecs,
  SCRIPT_SPEC_PATTERN,
  shortName,
  staleWorkspaces,
  wantsFastVerify,
  withStale,
} from "./lib/verify-scope.mjs";
import { resolveVerifyMode } from "./verify-mode.mjs";
import { describeMissing, importClosure, relativeImports } from "./lib/import-closure.mjs";
import { cleanVerifyEnv, IDENT, stubMain } from "./lib/verify-turbo-fixture.mjs";
// Pure builders only — never `main`, which is side-effecting. Safe to import: verify-turbo.mjs's
// direct-execution guard means importing it does NOT spawn turbo or call process.exit.
import {
  FS_READ_DEFAULT_WORKERS,
  argvForCall,
  buildArgv,
  buildTurboFlags,
  chooseRunMode,
  chooseVerifyDefaults,
  excludedLine,
  pinArgv,
  executePlan,
  finishRun,
  settlesReports,
  jestPassthrough,
  jestWorkerBudget,
  memoryWorkerCap,
  MEM_FLOOR_BYTES,
  WORKER_MEM_BYTES,
  LOW_MEM_THRESHOLD_BYTES,
  VERIFY_EXCLUDE_ALLOWED,
  parseVerifyExclude,
  loadCrossScriptSpecs,
  planFsReadSpecs,
  planPins,
  planTurboCalls,
  planStaticPins,
  listPinSpecs,
  STATIC_SCAN_SPECS,
  PIN_SPEC_PATTERN,
  STATIC_PIN_WORKERS,
  staticPinWorkers,
  staticPinsLine,
  makePinJest,
  laneRefusal,
  localLane,
} from "./verify-turbo.mjs";
import {
  PHASE0_PREBUILD,
  callTasks,
  failFastReport,
  failedTasks,
  failureReport,
  isFailFast,
  notRunLines,
  phase0Call,
  tailLines,
} from "./lib/verify-fail-fast.mjs";
import { isPositiveGreen } from "./lib/verify-result.mjs";
import { createRequire } from "node:module";

const { findSameWorkspaceReaders } = createRequire(import.meta.url)(
  "./lib/cross-workspace-specs.cjs",
);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const workspaces = loadWorkspaces(ROOT);

let failures = 0;
let total = 0;
const check = (name, got, want) => {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
  );
};
// W-939: a hung child used to hang the whole run with nothing said. Every child here has a limit, and running out
// fails by the child's name. On Windows the limit ends the child, not its grandchildren.
const CHILD_TIMEOUT_MS = 5 * 60_000;
function spawnSync(cmd, args, options) {
  const r = nodeSpawnSync(cmd, args, {
    timeout: CHILD_TIMEOUT_MS,
    ...options,
    env: options?.env ?? scrubbedGitEnv(), // a hook's GIT_DIR never reaches a child; the fixtures' own env is scrubbed
  });
  if (r.error?.code !== "ETIMEDOUT") return r;
  const name = [cmd, ...args].join(" ").slice(0, 200);
  throw new Error(`verify-turbo self-test: child did not finish in time: ${name}`);
}
check(
  "W-939: a child over its time limit fails by name",
  (() => {
    try {
      spawnSync(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 500 });
      return "no throw";
    } catch (e) {
      return /did not finish in time: .*setInterval/.test(e.message);
    }
  })(),
  true,
);

const scopedNames = (files) => {
  const s = computeScope(files, workspaces);
  return s.mode === "scoped" ? s.workspaces.map(shortName) : `FULL (${s.reason})`;
};

check(
  "S0 the real graph has the five workspaces the chain depends on",
  ["api", "mobile", "pricing", "web"].every((n) => workspaces.some((w) => shortName(w.name) === n)),
  true,
);

check(
  "S1 packages/pricing change selects api + mobile + pricing + scanning + web",
  scopedNames(["packages/pricing/src/index.ts"]),
  ["api", "mobile", "pricing", "scanning", "web"],
);
check(
  "S2 apps/api-only change selects api + the pricing tripwire",
  scopedNames(["apps/api/src/orders/orders.service.ts"]),
  ["api", "pricing"],
);
check(
  "S3 packages/ui change selects web (+ pricing tripwire)",
  scopedNames(["packages/ui/src/web/Button.tsx"]),
  ["pricing", "ui", "web"],
);
check(
  "S4 docs-only diff selects only the pricing tripwire",
  scopedNames(["CLAUDE.md", ".claude/code-map/INDEX.md"]),
  ["pricing"],
);
check(
  "S4b two apps changed selects both",
  scopedNames(["apps/web/lib/a.ts", "apps/mobile/lib/b.ts"]),
  ["mobile", "pricing", "web"],
);

for (const f of [
  "package.json",
  "package-lock.json",
  "turbo.json",
  "apps/web/package.json",
  "packages/types/package.json",
  ".husky/pre-push",
  ".github/workflows/ci.yml",
  ".claude/campaign/status/F01.jsonl",
]) {
  check(`S5 ${f} forces FULL`, computeScope([f, "apps/api/src/x.ts"], workspaces).mode, "full");
}

check(
  "S4c root scripts/ and .claude/hooks/ pull api in (its plain test lane runs their specs)",
  [scopedNames(["scripts/campaign-check.mjs"]), scopedNames([".claude/hooks/stop.mjs"])],
  [
    ["api", "pricing"],
    ["api", "pricing"],
  ],
);

// S8: a cross-workspace MOVE must report both paths (git's default rename detection would hide
// the source). Runs in a scratch repo under os.tmpdir() — and it must NEVER be able to touch the
// real one: this file runs inside the pre-push hook, which exports GIT_DIR/GIT_INDEX_FILE/
// GIT_WORK_TREE, and those override `cwd` (the B420 hijack: an earlier version of this block
// committed a fixture "base"/"move" onto the real branch and wrote core.bare + user "t" into the
// real .git/config). So: every git spawn below gets a GIT_*-free env, the fixture identity is
// passed as `-c` flags (no `git config` writes at all), and no write happens until
// `git rev-parse --show-toplevel` proves the repo git resolves IS the fixture dir.
/**
 * Is `p` strictly inside `root`? Portable: `path.relative` handles either separator and drive
 * letters, unlike a `startsWith(`${root}/`)` string test (POSIX-only — it threw on every Windows
 * push). `pathImpl` lets the S10 cases below exercise the win32 rules on any host.
 */
function isUnder(root, p, pathImpl = path) {
  const rel = pathImpl.relative(root, p);
  return rel !== "" && !rel.startsWith("..") && !pathImpl.isAbsolute(rel);
}

// The env every spawned verify script (the real main(), verify-mode, campaign-check) starts from.
// AMBIENT_VERIFY_KNOBS / cleanVerifyEnv / IDENT / stubMain: scripts/lib/verify-turbo-fixture.mjs.
// Defined here, not in the shared lib: fixture-git-env-scrub.spec.ts trusts only a scrub it sees in this file.
const fixtureEnv = () => ({
  ...scrubbedGitEnv(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
});

function runMoveFixture() {
  const tmpRoot = realpathSync(tmpdir());
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "verify-scope-")));
  const run = (...args) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8", env: fixtureEnv() });
  const out = { moved: null, unresolvable: undefined, guard: null };
  try {
    if (!isUnder(tmpRoot, dir)) throw new Error(`fixture ${dir} is not under ${tmpRoot}`);
    run("init", "-q", "-b", "master");
    const top = realpathSync(run("rev-parse", "--show-toplevel").stdout.trim());
    out.guard = top === dir;
    if (!out.guard) return out; // git resolved somewhere else — write NOTHING
    mkdirSync(join(dir, "apps/web/lib"), { recursive: true });
    mkdirSync(join(dir, "apps/mobile/lib"), { recursive: true });
    writeFileSync(join(dir, "apps/web/lib/x.ts"), "export const x = 1;\n".repeat(20));
    run("add", "-A");
    run(...IDENT, "commit", "-q", "-m", "base");
    run("update-ref", "refs/remotes/origin/master", "HEAD");
    run("checkout", "-q", "-b", "feat/move");
    run("mv", "apps/web/lib/x.ts", "apps/mobile/lib/x.ts");
    run(...IDENT, "commit", "-q", "-am", "move");
    out.moved = changedFilesSince(dir)?.sort();
    out.unresolvable = changedFilesSince(dir, "origin/does-not-exist");
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const r = runMoveFixture();
  check(
    "S8 the fixture repo git resolves is the fixture dir (guard before any write)",
    r.guard,
    true,
  );
  check("S8 a web->mobile move reports both the old and the new path", r.moved, [
    "apps/mobile/lib/x.ts",
    "apps/web/lib/x.ts",
  ]);
  check(
    "S8b changedFilesSince is null (=> FULL) when origin/master is unresolvable",
    r.unresolvable,
    null,
  );
}

// S9: inertness. With GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE exported (as in a pre-push hook)
// and pointing at a DECOY repo, the fixture run must leave the decoy untouched — no commits, no
// refs, no core.bare, no identity in its config. (A decoy, not the real repo: if the scrub ever
// regressed, this check must fail without damaging anything that matters.)
{
  const decoy = realpathSync(mkdtempSync(join(tmpdir(), "verify-scope-decoy-")));
  const g = (...args) =>
    spawnSync("git", args, { cwd: decoy, encoding: "utf8", env: fixtureEnv() }).stdout.trim();
  const saved = {};
  const hijack = {
    GIT_DIR: join(decoy, ".git"),
    GIT_WORK_TREE: decoy,
    GIT_INDEX_FILE: join(decoy, ".git", "index"),
  };
  try {
    g("init", "-q", "-b", "master");
    const before = readFileSync(join(decoy, ".git", "config"), "utf8");
    for (const [k, v] of Object.entries(hijack)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const r = runMoveFixture();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    check("S9 the fixture still ran correctly under a hijacking GIT_DIR", r.moved, [
      "apps/mobile/lib/x.ts",
      "apps/web/lib/x.ts",
    ]);
    check("S9 decoy repo has no commits", g("rev-list", "--all", "--count"), "0");
    check("S9 decoy repo has no refs", g("for-each-ref"), "");
    check(
      "S9 decoy .git/config is byte-identical (no core.bare, no fixture identity)",
      readFileSync(join(decoy, ".git", "config"), "utf8"),
      before,
    );
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(decoy, { recursive: true, force: true });
  }
}

const gitRoot = ROOT;
const ciYmlText = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
const someFiles = ["apps/web/lib/a.ts"];
check(
  "S6a FULL_VERIFY=1 is the only override -> full",
  decideScope(gitRoot, { FULL_VERIFY: "1" }, { branch: "feat/x", files: someFiles }).reason,
  "FULL_VERIFY=1",
);
check(
  "S6b CI -> full",
  decideScope(gitRoot, { CI: "true" }, { branch: "feat/x", files: someFiles }).reason,
  "CI",
);
for (const b of ["master", "main", "HEAD"]) {
  check(
    `S6c branch ${b} -> full`,
    decideScope(gitRoot, {}, { branch: b, files: someFiles }).mode,
    "full",
  );
}
const dflt = decideScope(gitRoot, {}, { branch: "feat/x", files: someFiles, stale: [] });
check(
  "S6d a feature branch with no env at all is SCOPED (the default)",
  [dflt.mode, dflt.workspaces?.map(shortName)],
  ["scoped", ["pricing", "web"]],
);
check(
  "S6e an uncomputable diff (files=null) -> full",
  decideScope(gitRoot, {}, { branch: "feat/x", files: null }).mode,
  "full",
);
check(
  "S6f a legacy VERIFY_SCOPE variable changes nothing (there is no ambient switch)",
  decideScope(gitRoot, { VERIFY_SCOPE: "full" }, { branch: "feat/x", files: someFiles, stale: [] })
    .mode,
  "scoped",
);

// ---- REG-CISCOPE (CI-SCOPE-1, panel decision 2026-12-03-ci-capacity) --------------------------
// The chain lane's pull_request run passes resolve's base sha as an explicit input: that path skips the CI and
// detached-HEAD full rules and stale widening (the static lane runs no jest), and nothing else ever narrows CI.
const PR_IN = { prBase: "1a2b3c4d5e".repeat(4) };
const ALL_STALE = ["@routeflow/api", "@routeflow/mobile", "@routeflow/pricing", "@routeflow/web"];
const prRun = (files) =>
  decideScope(gitRoot, { CI: "true" }, { branch: "HEAD", files, stale: ALL_STALE }, PR_IN);
const cs1 = prRun(["apps/web/app/x.tsx"]);
check(
  "REG-CISCOPE-1 PR input scopes the tested merge (CI, branch HEAD and stale widening passed)",
  [cs1.mode, cs1.workspaces?.map(shortName), cs1.prBase],
  ["scoped", ["pricing", "web"], PR_IN.prBase],
);
check(
  "REG-CISCOPE-2 no PR input (or an empty one): CI stays full",
  [
    decideScope(gitRoot, { CI: "true" }, { branch: "HEAD", files: someFiles, stale: [] }),
    decideScope(gitRoot, { CI: "true" }, { branch: "HEAD", files: someFiles }, { prBase: "" }),
  ],
  [
    { mode: "full", reason: "CI" },
    { mode: "full", reason: "CI" },
  ],
);
check(
  "REG-CISCOPE-3 push and dispatch never narrow: only the chain lane's pull_request run sets the input, only CI reads it",
  [
    ciYmlText
      .split("\n")
      .filter((l) => l.includes("RF_VERIFY_PR_BASE:"))
      .map((l) => l.trim()),
    prScopeInput({ CI: "true", RF_VERIFY_PR_BASE: PR_IN.prBase }),
    prScopeInput({ CI: "true", RF_VERIFY_PR_BASE: "" }),
    prScopeInput({ CI: "true", RF_VERIFY_PR_BASE: "master" }),
    prScopeInput({ RF_VERIFY_PR_BASE: PR_IN.prBase }),
  ],
  [
    [
      "RF_VERIFY_PR_BASE: ${{ github.event_name == 'pull_request' && matrix.lane == 'chain' && needs.resolve.outputs.base || '' }}",
    ],
    PR_IN,
    {},
    {},
    {},
  ],
);
check(
  "REG-CISCOPE-4 relative-import reverse dependency selects api (api spec imports apps/web/lib/payment-due)",
  prRun(["apps/web/lib/payment-due.ts"]).workspaces?.includes("@routeflow/api"),
  true,
);
check(
  "REG-CISCOPE-5 FULL_PATTERNS beat the PR input",
  [prRun([".github/workflows/ci.yml"]).mode, prRun(["package-lock.json"]).mode],
  ["full", "full"],
);
check(
  "REG-CISCOPE-6 scripts/** selects api under the PR input",
  prRun(["scripts/x.mjs"]).workspaces?.includes("@routeflow/api"),
  true,
);

// ---- SP: stale campaign reports pull their workspace into an AFFECTED-scope run ----------------
// campaign-check refuses a missing/partial/stale report; a scoped push that never touched (say)
// apps/api would be refused for an api.json it had no reason to regenerate. The workspace is added
// so its tests run and rewrite the report — enforcement itself is untouched.
const webOnly = ["apps/web/lib/a.ts"];
const spStale = decideScope(
  gitRoot,
  {},
  { branch: "feat/x", files: webOnly, stale: ["@routeflow/api"] },
);
check(
  "SP1 a STALE api report is pulled into a web-only scoped run",
  [spStale.mode, spStale.workspaces.map(shortName), spStale.stale],
  ["scoped", ["api", "pricing", "web"], ["@routeflow/api"]],
);
const spFresh = decideScope(gitRoot, {}, { branch: "feat/x", files: webOnly, stale: [] });
check(
  "SP2 a FRESH api report is NOT pulled in (same diff, nothing stale)",
  [spFresh.workspaces.map(shortName), spFresh.stale],
  [["pricing", "web"], []],
);
const spInScope = decideScope(
  gitRoot,
  {},
  { branch: "feat/x", files: ["apps/api/src/a.ts"], stale: ["@routeflow/api"] },
);
check(
  "SP3 a stale workspace the diff already reaches is not duplicated or reported as pulled in",
  [spInScope.workspaces.map(shortName), spInScope.stale],
  [["api", "pricing"], []],
);
check(
  "SP4 stale reports never change a FULL decision",
  decideScope(
    gitRoot,
    { FULL_VERIFY: "1" },
    { branch: "feat/x", files: webOnly, stale: ["@routeflow/api"] },
  ),
  { mode: "full", reason: "FULL_VERIFY=1" },
);
check(
  "SP5 staleWorkspaces FAILS OPEN when campaign-check cannot answer (no script -> [])",
  staleWorkspaces(join(ROOT, "apps"), workspaces),
  [],
);
check(
  "SP6 withStale ignores a non-scoped decision and an empty/garbage list",
  [
    withStale({ mode: "full", reason: "x" }, ["@routeflow/api"]).mode,
    withStale({ mode: "scoped", workspaces: ["a"], changed: [] }, [null, ""]).stale,
  ],
  ["full", []],
);

const hook = readFileSync(join(ROOT, ".husky", "pre-push"), "utf8");
check("S7a the pre-push hook exports no scope variable", hook.includes("VERIFY_SCOPE"), false);
check(
  "S7b pre-push keeps a distinct verified-tree marker for scoped passes",
  hook.includes('tree_key="$tree:affected"'),
  true,
);
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
check(
  "S7c verify runs the turbo step through verify-turbo.mjs",
  readEffectiveVerify(ROOT).includes("node scripts/verify-turbo.mjs"),
  true,
);
check(
  "S7d verify no longer calls turbo directly for the test step",
  readEffectiveVerify(ROOT).includes("turbo run check-types lint test"),
  false,
);

// SP7/SP8: the two pins the stale-report addition depends on.
// SP7: `--print-stale` prints turbo PACKAGE names and decideScope keeps only names the workspace
// graph knows — a drift to short names ("api") would silently no-op the whole feature.
check(
  "SP7 the workspace graph carries the exact package names campaign-check --print-stale prints",
  ["@routeflow/api", "@routeflow/mobile", "@routeflow/pricing", "@routeflow/web"].every((n) =>
    workspaces.some((w) => w.name === n),
  ),
  true,
);
// SP8: adding a stale workspace to the filter regenerates its report only on a turbo cache MISS —
// on a HIT turbo replays without running jest. In CI the `--freshness-only` pre-step forces a real
// run on a HIT, so it MUST come before verify-turbo in the verify chain; nothing else enforces the
// order. Locally it defers to `--reports-only`, which verify-turbo runs inside its slot.
{
  const chain = readEffectiveVerify(ROOT);
  const fresh = chain.indexOf("--freshness-only");
  const scoped = chain.indexOf("verify-turbo.mjs");
  check(
    "SP8 verify runs campaign-check --freshness-only BEFORE verify-turbo (in CI it forces a real run on a cache HIT)",
    fresh !== -1 && scoped !== -1 && fresh < scoped,
    true,
  );
}

// ---- WC: the JEST_MAX_WORKERS / VERIFY_CONCURRENCY worker/concurrency caps (2026-09-22 incident:
// an unbounded verify hit the Mac mini's memory kill line; `JEST_MAX_WORKERS` was told to lanes
// as the fix tonight before anything actually read it). Imports the pure builders — never `main`,
// which is side-effecting (spawns real processes, calls process.exit); the direct-execution guard
// at the bottom of verify-turbo.mjs is what makes this import safe at all. ------------------------
check(
  "WC1 buildTurboFlags(unset) is BYTE-IDENTICAL to the original hardcoded default",
  buildTurboFlags(""),
  ["--concurrency=2", "--continue=dependencies-successful"],
);
check(
  "WC2 buildTurboFlags narrows --concurrency when VERIFY_CONCURRENCY is set",
  buildTurboFlags("1"),
  ["--concurrency=1", "--continue=dependencies-successful"],
);
check(
  "WC3-SP-CONTINUE --continue=dependencies-successful is present at every concurrency value " +
    "(the property the full-tree-kill recovery note in verify-turbo.mjs's header depends on — " +
    "see that comment for why a live kill-mid-run respawn test was rejected in favour of this " +
    "static pin)",
  ["", "1", "2", "8"].every((c) =>
    buildTurboFlags(c).includes("--continue=dependencies-successful"),
  ),
  true,
);
check("WC4 jestPassthrough(unset) is [] — no passthrough at all", jestPassthrough(""), []);
check("WC5 jestPassthrough(set) forwards --maxWorkers, `--` first", jestPassthrough("4"), [
  "--",
  "--maxWorkers=4",
]);
check(
  "WC6 buildArgv with no passthrough (the default path) never emits a bare trailing '--'",
  buildArgv(["test"], buildTurboFlags("")),
  ["turbo", "run", "test", "--concurrency=2", "--continue=dependencies-successful"],
);
check(
  "WC7 buildArgv with a passthrough puts '--' + the jest flag AFTER every turbo flag",
  buildArgv(["test", "--filter=@routeflow/api"], buildTurboFlags("3"), jestPassthrough("4")),
  [
    "turbo",
    "run",
    "test",
    "--filter=@routeflow/api",
    "--concurrency=3",
    "--continue=dependencies-successful",
    "--",
    "--maxWorkers=4",
  ],
);
check(
  "WC8 the default (both env vars unset) end-to-end argv is IDENTICAL to the pre-fix hardcoded " +
    "invocation — this is the 'CI is bit-for-bit unchanged' claim, checked, not stated",
  buildArgv(["check-types", "lint", "test"], buildTurboFlags(""), jestPassthrough("")),
  [
    "turbo",
    "run",
    "check-types",
    "lint",
    "test",
    "--concurrency=2",
    "--continue=dependencies-successful",
  ],
);

// ---- WC9-15: chooseVerifyDefaults (B772) — a bare `git push` on the 16 GB Mac mini couldn't
// reach the 2026-09-22 memory-pressure incident line without the inline VERIFY_CONCURRENCY=1
// JEST_MAX_WORKERS=2 throttle, which lanes forgot twice in one night. Below 24 GB, default both
// when unset; an explicit env value always wins per variable independently; a >=24 GB host
// (CI, the PC) is byte-identical to today (both "", no message) when unset. --------------------
const GB = 1024 ** 3;
const MINI_MEM = 16 * GB;
const PC_MEM = 32 * GB;

check(
  "WC9 below 24 GB with no env set: both default, and the explanatory message names the host size",
  chooseVerifyDefaults({ totalMemBytes: MINI_MEM, env: {} }),
  {
    verifyConcurrency: "1",
    jestMaxWorkers: "2",
    message: "verify: low-memory host (16 GB) → concurrency 1, jest workers 2",
  },
);
check(
  "WC10 below 24 GB with VERIFY_CONCURRENCY explicitly set: it wins, jest workers still defaults",
  chooseVerifyDefaults({ totalMemBytes: MINI_MEM, env: { VERIFY_CONCURRENCY: "3" } }),
  {
    verifyConcurrency: "3",
    jestMaxWorkers: "2",
    message: "verify: low-memory host (16 GB) → concurrency 3, jest workers 2",
  },
);
check(
  "WC11 below 24 GB with JEST_MAX_WORKERS explicitly set: it wins, concurrency still defaults",
  chooseVerifyDefaults({ totalMemBytes: MINI_MEM, env: { JEST_MAX_WORKERS: "4" } }),
  {
    verifyConcurrency: "1",
    jestMaxWorkers: "4",
    message: "verify: low-memory host (16 GB) → concurrency 1, jest workers 4",
  },
);
check(
  "WC12 below 24 GB with BOTH explicitly set: nothing defaulted, no message printed",
  chooseVerifyDefaults({
    totalMemBytes: MINI_MEM,
    env: { VERIFY_CONCURRENCY: "3", JEST_MAX_WORKERS: "4" },
  }),
  { verifyConcurrency: "3", jestMaxWorkers: "4", message: null },
);
check(
  "WC12b a SET-BUT-EMPTY VERIFY_CONCURRENCY is an explicit opt-out (checked by presence, " +
    '`"X" in env`, never truthiness) — stays empty, never silently defaulted; the unset ' +
    "JEST_MAX_WORKERS still defaults",
  chooseVerifyDefaults({ totalMemBytes: MINI_MEM, env: { VERIFY_CONCURRENCY: "" } }),
  {
    verifyConcurrency: "",
    jestMaxWorkers: "2",
    message: "verify: low-memory host (16 GB) → concurrency , jest workers 2",
  },
);
check(
  "WC13 at/above 24 GB with no env set (the PC: 14 cpus, 32 GB): concurrency stays unset and jest " +
    "gets the worker budget max(2, floor(cpus*0.75/2)) = 5 per task, with one explanatory line " +
    "(replaces the pre-budget 'nothing is defaulted' expectation — lead ruling 2026-10-10)",
  chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: {}, cpus: 14 }),
  {
    verifyConcurrency: "",
    jestMaxWorkers: "5",
    message: "verify: worker budget → jest workers 5 per task (cpus 14, concurrency 2)",
  },
);
check(
  "WC13b exactly the 24 GB threshold is treated as high-memory (< not <=): a 4-cpu host floors at 2 workers",
  chooseVerifyDefaults({ totalMemBytes: LOW_MEM_THRESHOLD_BYTES, env: {}, cpus: 4 }),
  {
    verifyConcurrency: "",
    jestMaxWorkers: "2",
    message: "verify: worker budget → jest workers 2 per task (cpus 4, concurrency 2)",
  },
);
check(
  "WC13b2 an unknown cpu count (omitted / 0 / NaN) budgets nothing — byte-identical to the old high-memory path",
  [undefined, 0, Number.NaN].map((cpus) =>
    chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: {}, cpus }),
  ),
  Array(3).fill({ verifyConcurrency: "", jestMaxWorkers: "", message: null }),
);
// infra-l1 item 7: free memory caps the worker budget so two verifies started together never take the host under 6 GB.
{
  const GB = 1024 ** 3;
  check(
    "WC13m1 no free-memory reading = the cpu-only budget, unchanged",
    jestWorkerBudget({ cpus: 14, concurrency: 2 }),
    5,
  );
  check(
    "WC13m2 plenty of free memory leaves the cpu budget alone",
    jestWorkerBudget({ cpus: 14, concurrency: 2, freeMemBytes: 64 * GB }),
    5,
  );
  check(
    "WC13m3 a tight host is capped by memory (10 GB free, 2 sharers, 2 tasks: 2 workers)",
    jestWorkerBudget({ cpus: 14, concurrency: 2, freeMemBytes: 14 * GB }),
    2,
  );
  check(
    "WC13m4 below the floor still runs one worker, never zero",
    jestWorkerBudget({ cpus: 14, concurrency: 2, freeMemBytes: 1 * GB }),
    1,
  );
  // The guarantee itself: sharers x tasks x workers x per-worker memory never reaches into the floor.
  const worst = [8, 12, 16, 24, 32, 64].every((g) => {
    const free = g * GB;
    const w = memoryWorkerCap({ freeMemBytes: free, concurrency: 2, sharers: 2 });
    return w === 1 || free - 2 * 2 * w * WORKER_MEM_BYTES >= MEM_FLOOR_BYTES;
  });
  check("WC13m5 two simultaneous starts never plan memory below the 6 GB floor", worst, true);
}
check(
  "WC13b3 jestWorkerBudget: max(2, floor(cpus*0.75/concurrency)) across cpu counts and concurrency",
  [
    [14, 2],
    [4, 2],
    [16, 2],
    [14, 1],
    [32, 3],
    [1, 2],
  ].map(([cpus, concurrency]) => jestWorkerBudget({ cpus, concurrency })),
  [5, 2, 6, 10, 8, 2],
);
check(
  "WC13b4 the budget divides by the RESOLVED VERIFY_CONCURRENCY (3 -> floor(14*0.75/3) = 3); an " +
    "unparsable value falls back to 2",
  [
    chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: { VERIFY_CONCURRENCY: "3" }, cpus: 14 }),
    chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: { VERIFY_CONCURRENCY: "x" }, cpus: 14 })
      .jestMaxWorkers,
  ],
  [
    {
      verifyConcurrency: "3",
      jestMaxWorkers: "3",
      message: "verify: worker budget → jest workers 3 per task (cpus 14, concurrency 3)",
    },
    "5",
  ],
);
check(
  "WC13b5 an explicit JEST_MAX_WORKERS always wins on a roomy host (presence check, so a " +
    "set-but-empty value is an opt-out too): nothing is budgeted, no message",
  [
    chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: { JEST_MAX_WORKERS: "9" }, cpus: 14 }),
    chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: { JEST_MAX_WORKERS: "" }, cpus: 14 }),
  ],
  [
    { verifyConcurrency: "", jestMaxWorkers: "9", message: null },
    { verifyConcurrency: "", jestMaxWorkers: "", message: null },
  ],
);
check(
  "WC13b6 CI never gets the budget and a low-memory host keeps its 1/2 rule, whatever the cpu count",
  [
    chooseVerifyDefaults({ totalMemBytes: PC_MEM, env: { CI: "true" }, cpus: 14 }),
    chooseVerifyDefaults({ totalMemBytes: MINI_MEM, env: {}, cpus: 14 }),
  ],
  [
    { verifyConcurrency: "", jestMaxWorkers: "", message: null },
    {
      verifyConcurrency: "1",
      jestMaxWorkers: "2",
      message: "verify: low-memory host (16 GB) → concurrency 1, jest workers 2",
    },
  ],
);
check(
  "WC13b7 end-to-end on the PC: the budget feeds jestPassthrough exactly like an explicit inline cap",
  (() => {
    const { verifyConcurrency, jestMaxWorkers } = chooseVerifyDefaults({
      totalMemBytes: PC_MEM,
      env: {},
      cpus: 14,
    });
    return buildArgv(["test"], buildTurboFlags(verifyConcurrency), jestPassthrough(jestMaxWorkers));
  })(),
  [
    "turbo",
    "run",
    "test",
    "--concurrency=2",
    "--continue=dependencies-successful",
    "--",
    "--maxWorkers=5",
  ],
);
check(
  "WC13c CI is EXCLUDED from the low-memory default regardless of its own host memory — " +
    "GitHub's ubuntu-latest is ~16 GB public / ~7 GB private, both under the threshold, so " +
    "without this CI would silently get concurrency 1 / --maxWorkers=2 and break the " +
    "'bit-for-bit unchanged' promise",
  chooseVerifyDefaults({ totalMemBytes: MINI_MEM, env: { CI: "true" } }),
  { verifyConcurrency: "", jestMaxWorkers: "", message: null },
);
check(
  "WC13d CI does not block an explicit override — a CI job that DOES set the vars is still honoured",
  chooseVerifyDefaults({
    totalMemBytes: MINI_MEM,
    env: { CI: "true", VERIFY_CONCURRENCY: "2", JEST_MAX_WORKERS: "3" },
  }),
  { verifyConcurrency: "2", jestMaxWorkers: "3", message: null },
);
check(
  "WC14 at/above 24 GB with env explicitly set: explicit values pass through untouched, no message",
  chooseVerifyDefaults({
    totalMemBytes: PC_MEM,
    env: { VERIFY_CONCURRENCY: "8", JEST_MAX_WORKERS: "8" },
  }),
  { verifyConcurrency: "8", jestMaxWorkers: "8", message: null },
);
check(
  "WC15 end-to-end: the low-mem defaults feed buildTurboFlags/jestPassthrough exactly like an " +
    "explicit inline throttle would — buildTurboFlags/jestPassthrough themselves take no new " +
    "branch for this",
  (() => {
    const { verifyConcurrency, jestMaxWorkers } = chooseVerifyDefaults({
      totalMemBytes: MINI_MEM,
      env: {},
    });
    return buildArgv(["test"], buildTurboFlags(verifyConcurrency), jestPassthrough(jestMaxWorkers));
  })(),
  [
    "turbo",
    "run",
    "test",
    "--concurrency=1",
    "--continue=dependencies-successful",
    "--",
    "--maxWorkers=2",
  ],
);

// VX: VERIFY_EXCLUDE — workspaces CI verifies in their OWN job (apps/control, lead ruling
// 2026-10-01), taken out of the shared Verify's turbo scope. Pure builders first, then the real
// `main()` against a stub `npx` so the env var is proven to reach the argv end to end.
const CONTROL = "@routeflow/control";
const KNOWN = workspaces.map((w) => w.name);
check(
  "VX0 the real graph has @routeflow/control (the name ci.yml's VERIFY_EXCLUDE uses)",
  KNOWN.includes(CONTROL),
  true,
);

// parseVerifyExclude: comma list, trimmed, de-duplicated, empties dropped. ONLY the allow-list
// (exactly @routeflow/control) is accepted: anything else is refused LOUDLY, so a later ci.yml edit
// can never silently exclude api/web (lead ruling 2026-10-01).
const thrown = (f) => {
  try {
    f();
    return null;
  } catch (e) {
    return String(e && e.message);
  }
};
check("VX1a the allow-list is EXACTLY @routeflow/control", [...VERIFY_EXCLUDE_ALLOWED], [CONTROL]);
check(
  "VX1 unset / empty / whitespace / only commas parse to []",
  [
    parseVerifyExclude(undefined, KNOWN),
    parseVerifyExclude("", KNOWN),
    parseVerifyExclude("   ", KNOWN),
    parseVerifyExclude(" , ,,", KNOWN),
  ],
  [[], [], [], []],
);
check(
  "VX2 a non-string (null / number / object) parses to []",
  [parseVerifyExclude(null, KNOWN), parseVerifyExclude(5, KNOWN), parseVerifyExclude({}, KNOWN)],
  [[], [], []],
);
check(
  "VX3 one name, and the same name with surrounding whitespace, parse to that name",
  [parseVerifyExclude(CONTROL, KNOWN), parseVerifyExclude(`  ${CONTROL}\t`, KNOWN)],
  [[CONTROL], [CONTROL]],
);
check(
  "VX4 duplicates collapse and empties between names are dropped",
  parseVerifyExclude(` ${CONTROL} ,, ${CONTROL}, `, KNOWN),
  [CONTROL],
);
const REFUSED = [
  "@routeflow/api",
  "@routeflow/web",
  "@routeflow/mobile",
  "@routeflow/pricing",
  "@routeflow/nope",
  "@routeflow/control-x",
  "@routeflow/Control",
  "@ROUTEFLOW/control",
  "control",
  "!@routeflow/control",
  "--force",
  "--filter=!@routeflow/api",
  "@routeflow/*",
  "*",
  "a b",
  "$(x)",
  ";ls",
  `${CONTROL}\n--force`,
  `${CONTROL} @routeflow/web`,
];
for (const bad of REFUSED) {
  const msg = thrown(() => parseVerifyExclude(bad, KNOWN));
  check(
    `VX5 ${JSON.stringify(bad)} is refused loudly, naming the allow-list`,
    [typeof msg === "string", /may only name @routeflow\/control/.test(msg ?? "")],
    [true, true],
  );
}
check(
  "VX6 a refused name next to the allowed one still refuses (no partial exclusion), with or without " +
    "a known list",
  [
    typeof thrown(() => parseVerifyExclude(`${CONTROL},@routeflow/api`, KNOWN)),
    typeof thrown(() => parseVerifyExclude(`@routeflow/api,${CONTROL}`, undefined)),
    typeof thrown(() => parseVerifyExclude(`--help,${CONTROL}`, undefined)),
  ],
  ["string", "string", "string"],
);
check(
  "VX6b the refusal message shows the offending name JSON-quoted and truncated (no raw control chars)",
  [
    /"\\u0007|\\u0007/.test(thrown(() => parseVerifyExclude("x\u0007y", KNOWN)) ?? ""),
    (thrown(() => parseVerifyExclude("z".repeat(500), KNOWN)) ?? "").length < 400,
  ],
  [true, true],
);
check(
  "VX6c an allow-listed name that is absent from the graph is dropped (nothing to exclude)",
  parseVerifyExclude(CONTROL, ["@routeflow/api"]),
  [],
);

const FLAGS = buildTurboFlags("");
const run = (plan, passthrough = []) =>
  plan.calls.map((c) =>
    buildArgv(c.args, FLAGS, c.jest ? passthrough : []).filter((a) => a !== "turbo" && a !== "run"),
  );
const FULL = { mode: "full", reason: "CI" };
const NEG = `--filter=!${CONTROL}`;

// FULL scope: nothing excluded is byte-identical to the pre-change argv.
check(
  "VX7 FULL, nothing excluded, unsplit: the ONE bundled call, byte-identical to before",
  run(planTurboCalls({ scope: FULL, excluded: [], splitJest: false })),
  [
    [
      "check-types",
      "lint",
      "test",
      "test:repo-truth",
      "--concurrency=2",
      "--continue=dependencies-successful",
    ],
  ],
);
check(
  "VX8 FULL, nothing excluded, split (JEST_MAX_WORKERS): ct+lint, then jest tasks with the passthrough",
  run(planTurboCalls({ scope: FULL, excluded: [], splitJest: true }), ["--", "--maxWorkers=2"]),
  [
    ["check-types", "lint", "--concurrency=2", "--continue=dependencies-successful"],
    [
      "test",
      "test:repo-truth",
      "--concurrency=2",
      "--continue=dependencies-successful",
      "--",
      "--maxWorkers=2",
    ],
  ],
);
check(
  "VX9 FULL unsplit: the negative filter rides on the one bundled call",
  run(planTurboCalls({ scope: FULL, excluded: [CONTROL], splitJest: false })),
  [
    [
      "check-types",
      "lint",
      "test",
      "test:repo-truth",
      NEG,
      "--concurrency=2",
      "--continue=dependencies-successful",
    ],
  ],
);
check(
  "VX10 FULL split: the negative filter rides on BOTH calls, and --maxWorkers only on the jest one",
  run(planTurboCalls({ scope: FULL, excluded: [CONTROL], splitJest: true }), [
    "--",
    "--maxWorkers=2",
  ]),
  [
    ["check-types", "lint", NEG, "--concurrency=2", "--continue=dependencies-successful"],
    [
      "test",
      "test:repo-truth",
      NEG,
      "--concurrency=2",
      "--continue=dependencies-successful",
      "--",
      "--maxWorkers=2",
    ],
  ],
);
check(
  "VX11 FULL with two exclusions: one negative filter each, in the given order, no positive filter",
  planTurboCalls({ scope: FULL, excluded: [CONTROL, "@routeflow/web"], splitJest: false }).calls[0]
    .args,
  ["check-types", "lint", "test", "test:repo-truth", NEG, "--filter=!@routeflow/web"],
);

// AFFECTED scope.
const AFF = (workspacesList) => ({ mode: "scoped", workspaces: workspacesList, changed: [] });
const A = ["@routeflow/api", "@routeflow/pricing"];
check(
  "VX12 AFFECTED, nothing excluded, unsplit: the old two calls (positive filters + api repo-truth)",
  run(planTurboCalls({ scope: AFF(A), excluded: [], splitJest: false })),
  [
    [
      "check-types",
      "lint",
      "test",
      "--filter=@routeflow/api",
      "--filter=@routeflow/pricing",
      "--concurrency=2",
      "--continue=dependencies-successful",
    ],
    [
      "test:repo-truth",
      "--filter=@routeflow/api",
      "--concurrency=2",
      "--continue=dependencies-successful",
    ],
  ],
);
check(
  "VX13 AFFECTED, nothing excluded, split: the old three calls, passthrough on the two jest ones",
  run(planTurboCalls({ scope: AFF(A), excluded: [], splitJest: true }), ["--", "--maxWorkers=2"]),
  [
    [
      "check-types",
      "lint",
      "--filter=@routeflow/api",
      "--filter=@routeflow/pricing",
      "--concurrency=2",
      "--continue=dependencies-successful",
    ],
    [
      "test",
      "--filter=@routeflow/api",
      "--filter=@routeflow/pricing",
      "--concurrency=2",
      "--continue=dependencies-successful",
      "--",
      "--maxWorkers=2",
    ],
    [
      "test:repo-truth",
      "--filter=@routeflow/api",
      "--concurrency=2",
      "--continue=dependencies-successful",
      "--",
      "--maxWorkers=2",
    ],
  ],
);
check(
  "VX14 AFFECTED: an excluded workspace is dropped from the positive filters (both paths); others stay",
  [
    planTurboCalls({
      scope: AFF([...A, CONTROL]),
      excluded: [CONTROL],
      splitJest: false,
    }).calls.map((c) => c.args),
    planTurboCalls({ scope: AFF([...A, CONTROL]), excluded: [CONTROL], splitJest: true }).calls.map(
      (c) => c.args,
    ),
  ],
  [
    [
      ["check-types", "lint", "test", "--filter=@routeflow/api", "--filter=@routeflow/pricing"],
      ["test:repo-truth", "--filter=@routeflow/api"],
    ],
    [
      ["check-types", "lint", "--filter=@routeflow/api", "--filter=@routeflow/pricing"],
      ["test", "--filter=@routeflow/api", "--filter=@routeflow/pricing"],
      ["test:repo-truth", "--filter=@routeflow/api"],
    ],
  ],
);
check(
  "VX15 AFFECTED: no negative filter is ever added (they would WIDEN a positive-filtered run)",
  planTurboCalls({ scope: AFF([...A, CONTROL]), excluded: [CONTROL], splitJest: false })
    .calls.flatMap((c) => c.args)
    .some((a) => a.startsWith("--filter=!")),
  false,
);
check(
  "VX16 AFFECTED: nothing left after the exclusion (and api repo-truth excluded too) = no calls + a note",
  (() => {
    const plan = planTurboCalls({
      scope: AFF([CONTROL]),
      excluded: [CONTROL, "@routeflow/api"],
      splitJest: false,
    });
    return [plan.calls, /nothing left to verify/i.test(plan.note ?? "")];
  })(),
  [[], true],
);
check(
  "VX17 AFFECTED: only the control workspace in scope, control excluded: no workspace call, " +
    "but the always-run api repo-truth tripwire still runs",
  planTurboCalls({ scope: AFF([CONTROL]), excluded: [CONTROL], splitJest: false }).calls.map(
    (c) => c.args,
  ),
  [["test:repo-truth", "--filter=@routeflow/api"]],
);
check(
  "VX18 excludedLine: silent when nothing is excluded, one explanatory line otherwise",
  [excludedLine([]), excludedLine([CONTROL]), excludedLine([CONTROL, "@routeflow/web"])],
  [
    null,
    "EXCLUDED FROM THIS RUN (separate CI job): @routeflow/control",
    "EXCLUDED FROM THIS RUN (separate CI job): @routeflow/control, @routeflow/web",
  ],
);

check(
  "RS4 settlesReports: only a green, full-enforcement run off CI",
  [
    settlesReports({ fast: false, status: 0, env: {} }),
    settlesReports({ fast: true, status: 0, env: {} }),
    settlesReports({ fast: false, status: 1, env: {} }),
    settlesReports({ fast: false, status: 0, env: { CI: "1" } }),
  ],
  [true, false, false, false],
);
// VC: the scratch-repo fixture below runs verify-turbo.mjs from a COPY, so the copy list must hold every local file the
// script imports, transitively. It is derived from the script's own imports (scripts/lib/import-closure.mjs), never
// hand-kept, and a file the script imports that is missing fails with a named message. Pure rows run on every OS (the
// fixture itself is POSIX only); a hand-kept list went stale the day verify-turbo.mjs gained an import.
{
  const tree = {
    "s/a.mjs":
      'import x from "./lib/b.mjs";\nimport { createRequire } from "node:module";\nconst c = createRequire(import.meta.url)("./lib/c.cjs");\nawait import("./d.mjs");\nimport pkg from "left-pad";\n',
    "s/lib/b.mjs": '// from "./nope.mjs" is only a comment\nexport * from "../e.mjs";\n',
    "s/lib/c.cjs": 'module.exports = require("./b.mjs"); // cycle\n',
    "s/d.mjs": "export {};\n",
    "s/e.mjs": 'const url = "https://example.com/x.mjs";\nexport {};\n',
  };
  const seams = { exists: (r) => r in tree, read: (r) => tree[r] };
  const cl = importClosure("/", "s/a.mjs", seams);
  check(
    "VC1 closure follows from / dynamic import / createRequire / require, transitively, ignoring comments and bare specifiers",
    [cl.files, cl.missing],
    [["s/d.mjs", "s/e.mjs", "s/lib/b.mjs", "s/lib/c.cjs"], []],
  );
  check(
    "VC2 a relative import of a file that does not exist is reported with its importer",
    importClosure("/", "s/a.mjs", { ...seams, exists: (r) => r in tree && r !== "s/e.mjs" })
      .missing,
    [{ from: "s/lib/b.mjs", spec: "../e.mjs" }],
  );
  check(
    "VC3 the missing-file message names the importer, the specifier and the fix",
    describeMissing([{ from: "scripts/verify-turbo.mjs", spec: "./lib/gone.mjs" }]),
    "fixture copy list: scripts/verify-turbo.mjs imports ./lib/gone.mjs, which does not exist; fix the import or restore the file",
  );
  check(
    "VC4 relativeImports ignores a URL in a string and a commented import",
    relativeImports(
      'const u = "https://a.b/c.mjs"; // import x from "./z.mjs"\n/* from "./y.mjs" */',
    ),
    [],
  );
  check(
    "VC4b a `/*` inside a string or glob does not open a comment that swallows the imports after it",
    relativeImports('const g = "apps/*";\nimport x from "./real.mjs";\n/* later */\n'),
    ["./real.mjs"],
  );
  const real = importClosure(ROOT, "scripts/verify-turbo.mjs");
  check(
    "VC5 the real verify-turbo.mjs closure resolves completely and holds every file the fixture hand-listed",
    [
      real.missing,
      [
        "scripts/lib/check-git-hooks.mjs",
        "scripts/lib/heavy-slot.mjs",
        "scripts/lib/prisma-fresh.mjs",
        "scripts/lib/scrubbed-git-env.cjs",
        "scripts/lib/verify-scope.mjs",
      ].every((f) => real.files.includes(f)),
    ],
    [[], true],
  );
}

// End to end: the REAL main() with a stub `npx` first on PATH (stubMain). CI=1 makes the scope FULL without touching
// git. POSIX only. The AFFECTED cases against a fixture repo live in verify-turbo-affected.self-test.mjs (C2).
if (process.platform !== "win32") {
  const stubDir = mkdtempSync(join(tmpdir(), "verify-turbo-stub-"));
  try {
    const runMain = stubMain(stubDir, ROOT);
    const off = runMain({});
    check(
      "VX19 main(): VERIFY_EXCLUDE unset = one turbo call, no negative filter, no banner",
      [off.status, off.calls, /EXCLUDED FROM THIS RUN/.test(off.out)],
      [
        0,
        [
          "turbo run check-types lint test test:repo-truth --concurrency=2 --continue=dependencies-successful",
        ],
        false,
      ],
    );
    const on = runMain({ VERIFY_EXCLUDE: ` ${CONTROL} ` });
    check(
      "VX20 main(): VERIFY_EXCLUDE reaches the FULL argv and prints the one-line banner",
      [
        on.status,
        on.calls,
        on.out.split("\n").filter((l) => l.startsWith("EXCLUDED FROM THIS RUN")),
      ],
      [
        0,
        [
          `turbo run check-types lint test test:repo-truth ${NEG} --concurrency=2 --continue=dependencies-successful`,
        ],
        ["EXCLUDED FROM THIS RUN (separate CI job): @routeflow/control"],
      ],
    );
    const split = runMain({ VERIFY_EXCLUDE: CONTROL, JEST_MAX_WORKERS: "2" });
    check(
      "VX21 main(): on the split (JEST_MAX_WORKERS) path BOTH calls carry the negative filter",
      [split.status, split.calls],
      [
        0,
        [
          `turbo run check-types lint ${NEG} --concurrency=2 --continue=dependencies-successful`,
          `turbo run test test:repo-truth ${NEG} --concurrency=2 --continue=dependencies-successful -- --maxWorkers=2`,
        ],
      ],
    );
    for (const bad of [
      "nope,--help",
      "@routeflow/api",
      `${CONTROL},@routeflow/web`,
      "@routeflow/*",
    ]) {
      const junk = runMain({ VERIFY_EXCLUDE: bad });
      check(
        `VX22 main(): VERIFY_EXCLUDE=${JSON.stringify(bad)} is refused loudly: exit 1, the allow-list message on stderr, NO turbo call, no banner`,
        [
          junk.status,
          /VERIFY_EXCLUDE may only name @routeflow\/control/.test(junk.err),
          junk.calls,
          /EXCLUDED FROM THIS RUN/.test(junk.out),
        ],
        [1, true, [], false],
      );
    }

    // VX23-26: the exit status is the FIRST non-zero one AND every planned call still runs. The stub
    // above used to exit 0 always, so "exit with the last non-zero status" and "stop after the
    // first failure" both survived this file.
    const fullUnsplit = runMain({ STUB_EXIT_SEQ: "7" });
    check(
      "VX23 main() FULL unsplit: the single call's non-zero status is the exit status",
      [fullUnsplit.status, fullUnsplit.calls.length],
      [7, 1],
    );
    const fullSplit = runMain({ STUB_EXIT_SEQ: "3,5", JEST_MAX_WORKERS: "2" });
    check(
      "VX24 main() FULL split: first non-zero (3, not the last 5) wins and both calls ran",
      [fullSplit.status, fullSplit.calls.length],
      [3, 2],
    );

    // VT1-VT5 (W-1045): the pass token verify-turbo stages for the pre-push gate. A hook run exports the three
    // RF_VERIFY_* names around the whole chain; the real main() runs here with them set explicitly (VT2-VT5) or only
    // in the OUTER process (VT1, the leak the T2 read proved on Linux).
    const stageDir = mkdtempSync(join(tmpdir(), "verify-stage-"));
    try {
      const tokenFile = join(stageDir, "rf-verify-result");
      const stage = `${tokenFile}.turbo`;
      const tokenEnv = {
        RF_VERIFY_RESULT_FILE: tokenFile,
        RF_VERIFY_NONCE: "nonce-under-test",
        RF_VERIFY_TREE_KEY: "tree-under-test",
      };
      const staged = () => (existsSync(stage) ? JSON.parse(readFileSync(stage, "utf8")) : null);

      rmSync(stage, { force: true });
      const savedTok = Object.fromEntries(Object.keys(tokenEnv).map((k) => [k, process.env[k]]));
      Object.assign(process.env, tokenEnv);
      try {
        runMain({});
      } finally {
        for (const [k, v] of Object.entries(savedTok)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      check(
        "VT1 a nested main() does not inherit the gate's nonce: no stage is written from the outer env",
        staged(),
        null,
      );

      rmSync(stage, { force: true });
      runMain({ ...tokenEnv });
      const green = staged();
      check(
        "VT2 a fully green run stages the pass: this run's nonce and tree key, every planned call counted",
        [green?.nonce, green?.treeKey, green?.planned, green?.ran],
        ["nonce-under-test", "tree-under-test", 1, 1],
      );

      rmSync(stage, { force: true });
      runMain({ ...tokenEnv, STUB_EXIT_SEQ: "7" });
      check("VT3 a run whose call exits non-zero stages nothing", staged(), null);

      rmSync(stage, { force: true });
      runMain({ ...tokenEnv, STUB_EXIT_SEQ: "0,3", JEST_MAX_WORKERS: "2" });
      check("VT4 one failed call in a split run stages nothing", staged(), null);

      writeFileSync(
        stage,
        JSON.stringify({ v: 1, nonce: "someone-else", treeKey: "x", planned: 1, ran: 1 }),
      );
      runMain({ ...tokenEnv, STUB_EXIT_SEQ: "7" });
      check(
        "VT5 a stage already on disk is cleared at the start, so a failing run cannot inherit it",
        staged(),
        null,
      );
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
}

// VT0 (W-1045): runs on every platform, unlike the main() cases above. The gate's nonce, result path and tree key are
// ambient verify state: cleanVerifyEnv must drop each, or a nested verify-turbo would stage a pass with the real nonce.
check(
  "VT0 cleanVerifyEnv drops RF_VERIFY_RESULT_FILE, RF_VERIFY_NONCE and RF_VERIFY_TREE_KEY",
  Object.keys(
    cleanVerifyEnv({
      RF_VERIFY_RESULT_FILE: "f",
      RF_VERIFY_NONCE: "n",
      RF_VERIFY_TREE_KEY: "t",
      KEEP_ME: "1",
    }),
  ),
  ["KEEP_ME"],
);
// VT0b (12-03, after CI-SCOPE-1 #4983): the chain lane exports RF_VERIFY_PR_BASE on every pull_request run. A nested
// main() that inherited it took the PR-scoped path, so VX19-VX24 and VT2 saw scoped calls instead of one full call.
check(
  "VT0b cleanVerifyEnv drops RF_VERIFY_PR_BASE (the chain lane's PR input)",
  Object.keys(cleanVerifyEnv({ RF_VERIFY_PR_BASE: "a".repeat(40), KEEP_ME: "1" })),
  ["KEEP_ME"],
);

// HS: every heavy local entry point takes the machine-wide slot INSIDE the script (so root
// package.json, which busts every turbo cache when edited, never changes). A future heavy entry point
// that skips it is caught here: each must import withHeavySlot from the shared lib and call it.
{
  const scripts = ["verify-turbo.mjs", "local-env.mjs", "local-db-specs.mjs"];
  const pins = scripts.map((name) => {
    const src = readFileSync(join(ROOT, "scripts", name), "utf8");
    const imp = /import\s*\{[^}]*\bwithHeavySlot\b[^}]*\}\s*from\s*"\.\/lib\/heavy-slot\.mjs"/.test(
      src,
    );
    // a call, not just the import: drop every import statement, then look for `withHeavySlot(`
    const call = /\bwithHeavySlot\(/.test(
      src.replace(/import\s*\{[^}]*\}\s*from\s*"[^"]*";?/g, ""),
    );
    return [name, imp, call];
  });
  check(
    "HS1 verify-turbo.mjs, local-env.mjs and local-db-specs.mjs each import withHeavySlot from " +
      "./lib/heavy-slot.mjs and call it",
    pins,
    scripts.map((name) => [name, true, true]),
  );
  check(
    "HS2 the lib exists where those imports point",
    readFileSync(join(ROOT, "scripts", "lib", "heavy-slot.mjs"), "utf8").includes(
      "export async function withHeavySlot",
    ),
    true,
  );
}

// S10: portable containment — the POSIX-only startsWith(`${root}/`) threw on every Windows push.
const W = path.win32;
const winTmp = "C:\\Users\\dev\\AppData\\Local\\Temp";
check(
  "S10a win32: a backslash path inside the tmp root is under it",
  isUnder(winTmp, `${winTmp}\\verify-scope-abc123`, W),
  true,
);
check("S10b win32: the root itself is not 'under' itself", isUnder(winTmp, winTmp, W), false);
check(
  "S10c win32: a sibling sharing the prefix (Temp2) is NOT under Temp",
  isUnder(winTmp, "C:\\Users\\dev\\AppData\\Local\\Temp2\\x", W),
  false,
);
check("S10d win32: another drive is not under it", isUnder(winTmp, "D:\\Temp\\x", W), false);
check(
  "S10e win32: a .. escape is not under it",
  isUnder(winTmp, `${winTmp}\\..\\elsewhere`, W),
  false,
);
check(
  "S10f posix: inside / itself / sibling prefix",
  [
    isUnder("/tmp", "/tmp/verify-scope-abc", path.posix),
    isUnder("/tmp", "/tmp", path.posix),
    isUnder("/tmp", "/tmp2/x", path.posix),
  ],
  [true, false, false],
);

// ---- FV: FAST VERIFY (owner ruling 2026-10-10, "Fast local check, full in CI") -------------------
// A feature-branch push runs check-types + lint for the affected scope and ONLY the tests related to
// the diff; CI (and master, FULL_VERIFY=1, a bare `npm run verify`) is the unchanged FULL plan.
const SHA = "0123456789abcdef0123456789abcdef01234567";
const PRICING = "@routeflow/pricing";
const API = "@routeflow/api";
const WEB = "@routeflow/web";

// FV1: mode selection. The policy (wantsFastVerify) and the explicit switch (isFastMode) are separate:
// the hook asks the policy and exports the switch; every consumer reads only the switch.
check(
  "FV1a policy: a feature branch with no env is FAST",
  wantsFastVerify({ env: {}, branch: "feat/x" }),
  true,
);
check(
  "FV1b policy: CI -> not fast",
  wantsFastVerify({ env: { CI: "true" }, branch: "feat/x" }),
  false,
);
check(
  "FV1c policy: FULL_VERIFY=1 -> not fast",
  wantsFastVerify({ env: { FULL_VERIFY: "1" }, branch: "feat/x" }),
  false,
);
check(
  "FV1d policy: master / main / detached HEAD / unknown branch -> not fast",
  ["master", "main", "HEAD", "", null, undefined].map((b) =>
    wantsFastVerify({ env: {}, branch: b }),
  ),
  [false, false, false, false, false, false],
);
check(
  "FV1e the switch: only an exact RF_VERIFY_MODE=fast (and never under CI / FULL_VERIFY=1)",
  [
    isFastMode({}),
    isFastMode({ RF_VERIFY_MODE: "full" }),
    isFastMode({ RF_VERIFY_MODE: "FAST" }),
    isFastMode({ RF_VERIFY_MODE: "fast" }),
    isFastMode({ RF_VERIFY_MODE: "fast", CI: "true" }),
    isFastMode({ RF_VERIFY_MODE: "fast", FULL_VERIFY: "1" }),
  ],
  [false, false, false, true, false, false],
);
check(
  "FV1f verify-mode (B1, owner 2026-12-01): a feature-branch push is STATIC (no Jest); CI / FULL_VERIFY=1 / master are full",
  [
    resolveVerifyMode({ env: {}, branch: "feat/x", mergeBase: SHA }),
    resolveVerifyMode({ env: {}, branch: "feat/x", mergeBase: null }),
    resolveVerifyMode({ env: { CI: "1" }, branch: "feat/x", mergeBase: SHA }),
    resolveVerifyMode({ env: { FULL_VERIFY: "1" }, branch: "feat/x", mergeBase: SHA }),
    resolveVerifyMode({ env: {}, branch: "master", mergeBase: SHA }),
  ],
  ["static", "static", "full", "full", "full"],
);
check(
  "FV1f2 verify-mode: RF_VERIFY_JEST=1 opts back into the related-tests run (fast needs a merge-base; never under CI/FULL)",
  [
    resolveVerifyMode({ env: { RF_VERIFY_JEST: "1" }, branch: "feat/x", mergeBase: SHA }),
    resolveVerifyMode({ env: { RF_VERIFY_JEST: "1" }, branch: "feat/x", mergeBase: null }),
    resolveVerifyMode({ env: { RF_VERIFY_JEST: "1", CI: "1" }, branch: "feat/x", mergeBase: SHA }),
    resolveVerifyMode({
      env: { RF_VERIFY_JEST: "1", FULL_VERIFY: "1" },
      branch: "feat/x",
      mergeBase: SHA,
    }),
    resolveVerifyMode({ env: { RF_VERIFY_JEST: "yes" }, branch: "feat/x", mergeBase: SHA }),
  ],
  ["fast", "full", "full", "full", "static"],
);
{
  // the real CLI, with the ambient switches stripped (this file runs inside the pre-push hook)
  const baseEnv = cleanVerifyEnv();
  const cli = (extraEnv, ...argv) =>
    spawnSync(process.execPath, [join(ROOT, "scripts", "verify-mode.mjs"), ...argv], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...baseEnv, ...extraEnv },
    }).stdout.trim();
  const canFast = mergeBaseSha(ROOT) !== null;
  check(
    "FV1g CLI: feature branch -> static; RF_VERIFY_JEST=1 -> fast (when origin/master resolves); FULL_VERIFY=1 / CI / master -> full",
    [
      cli({}, "--branch", "feat/x"),
      cli({ RF_VERIFY_JEST: "1" }, "--branch", "feat/x"),
      cli({ FULL_VERIFY: "1" }, "--branch", "feat/x"),
      cli({ CI: "true" }, "--branch", "feat/x"),
      cli({}, "--branch", "master"),
    ],
    ["static", canFast ? "fast" : "full", "full", "full", "full"],
  );
  // 12-03: a detached tree (branch "HEAD") is judged by the branch it PUSHES (--refs-stdin).
  const sha = "a".repeat(40);
  const zero = "0".repeat(40);
  const cliRefs = (refs, ...argv) =>
    spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "verify-mode.mjs"), "--refs-stdin", ...argv],
      { cwd: ROOT, encoding: "utf8", input: refs, env: baseEnv },
    ).stdout.trim();
  const cliRefsWith = (extraEnv, refs, ...argv) =>
    spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "verify-mode.mjs"), "--refs-stdin", ...argv],
      {
        cwd: ROOT,
        encoding: "utf8",
        input: refs,
        env: { ...cleanVerifyEnv({ ...process.env, ...extraEnv }) },
      },
    ).stdout.trim();
  check(
    "FV1i CLI: detached + a pushed feature ref -> static; + a pushed master ref -> full; detached with no pushed ref -> full; a delete line is not a push",
    [
      cliRefs(`HEAD ${sha} refs/heads/fix/y ${zero}\n`, "--branch", "HEAD"),
      cliRefs(`HEAD ${sha} refs/heads/master ${zero}\n`, "--branch", "HEAD"),
      cliRefs("", "--branch", "HEAD"),
      cliRefs(`(delete) ${zero} refs/heads/fix/y ${sha}\n`, "--branch", "HEAD"),
      cliRefs(`HEAD ${sha} refs/heads/fix/y ${zero}\n`, "--branch", "feat/named"),
    ],
    ["static", "full", "full", "full", "static"],
  );
  // W-1753: the hook exports RF_VERIFY_BRANCH (the pushed feature branch); a detached CLI sub-case must never inherit it.
  check(
    "FV1i2 (W-1753) cleanVerifyEnv strips the hook's RF_VERIFY_BRANCH, so a detached CLI case is judged by its own refs",
    [
      "RF_VERIFY_BRANCH" in cleanVerifyEnv({ RF_VERIFY_BRANCH: "fix/y", PATH: "p" }),
      cliRefsWith({ RF_VERIFY_BRANCH: "fix/y" }, "", "--branch", "HEAD"),
    ],
    [false, "full"],
  );
}
{
  const m = mergeBaseSha(ROOT);
  const b = currentBranch(ROOT);
  check(
    "FV1h mergeBaseSha is a 40-hex sha or null (null outside a repo); currentBranch a string or null",
    [
      m === null || /^[0-9a-f]{40}$/.test(m),
      b === null || typeof b === "string",
      mergeBaseSha(tmpdir()),
    ],
    [true, true, null],
  );
}

// FV2: the FAST plan for a scoped diff (web only): types+lint call, related-only test call, then both
// tripwires FULL. Real scope decision, nothing hand-typed beyond the diff.
const fvScope = decideScope(
  gitRoot,
  { RF_VERIFY_MODE: "fast" },
  { branch: "feat/x", files: ["apps/web/lib/a.ts"], stale: [] },
);
const fvPlan = planTurboCalls({ scope: fvScope, excluded: [], splitJest: false, fast: true });
check(
  "FV2a scoped FAST plan: types+lint, related tests (non-pricing), pricing FULL, repo-truth FULL",
  fvPlan.calls,
  [
    { jest: false, args: ["check-types", "lint", `--filter=${PRICING}`, `--filter=${WEB}`] },
    { jest: true, changedSince: true, args: ["test", `--filter=${WEB}`] },
    { jest: true, args: ["test", `--filter=${PRICING}`] },
    { jest: true, args: ["test:repo-truth", `--filter=${API}`] },
  ],
);
check(
  "FV2b changedSince is on the related-only `test` call and NOWHERE else (tripwires stay full)",
  fvPlan.calls.filter((c) => c.changedSince).map((c) => c.args),
  [["test", `--filter=${WEB}`]],
);
check(
  "FV2c the related-only call never names @routeflow/pricing",
  fvPlan.calls.filter((c) => c.changedSince).some((c) => c.args.includes(`--filter=${PRICING}`)),
  false,
);
check(
  "FV2d splitJest is irrelevant to the FAST plan (jest is never bundled with tsc/eslint)",
  planTurboCalls({ scope: fvScope, excluded: [], splitJest: true, fast: true }).calls,
  fvPlan.calls,
);
check(
  "FV2e the check-types+lint call is EXACTLY the one the non-fast split plan makes",
  fvPlan.calls[0],
  planTurboCalls({ scope: fvScope, excluded: [], splitJest: true }).calls[0],
);
{
  const fullScope = { mode: "full", reason: "package.json feeds every workspace" };
  const fp = planTurboCalls({
    scope: fullScope,
    excluded: ["@routeflow/control"],
    splitJest: false,
    fast: true,
  });
  check(
    "FV2f a FULL-scope diff in FAST mode: types+lint everywhere, related tests but pricing, tripwires full",
    fp.calls,
    [
      { jest: false, args: ["check-types", "lint", "--filter=!@routeflow/control"] },
      {
        jest: true,
        changedSince: true,
        args: ["test", `--filter=!${PRICING}`, "--filter=!@routeflow/control"],
      },
      { jest: true, args: ["test", `--filter=${PRICING}`] },
      { jest: true, args: ["test:repo-truth", "--filter=!@routeflow/control"] },
    ],
  );
}
check(
  "FV2g fast omitted/false is the unchanged plan (CI / master / FULL_VERIFY=1 byte-identical)",
  [
    planTurboCalls({ scope: { mode: "full", reason: "CI" }, excluded: [], splitJest: false }),
    planTurboCalls({ scope: fvScope, excluded: [], splitJest: false, fast: false }),
  ],
  [
    {
      calls: [{ jest: false, args: ["check-types", "lint", "test", "test:repo-truth"] }],
      note: null,
    },
    planTurboCalls({ scope: fvScope, excluded: [], splitJest: false }),
  ],
);

// FV3: argv. jest calls carry --changedSince=<sha> (+ --passWithNoTests) after `--`; tsc/eslint calls
// never carry a `--` passthrough at all, even with JEST_MAX_WORKERS set.
for (const jestMaxWorkers of ["", "3"]) {
  const argvs = fvPlan.calls.map((c) =>
    argvForCall(c, { turboFlags: FLAGS, jestMaxWorkers, changedSince: SHA }),
  );
  const tag = jestMaxWorkers ? "JEST_MAX_WORKERS=3" : "no worker cap";
  check(
    `FV3a (${tag}) tsc/eslint argv never carries a passthrough or any jest flag`,
    argvs[0].includes("--") ||
      argvs[0].some((a) => /changedSince|maxWorkers|passWithNoTests/.test(a)),
    false,
  );
  check(
    `FV3b (${tag}) related-only test argv: turbo flags first, jest passthrough last`,
    argvs[1],
    [
      "turbo",
      "run",
      "test",
      `--filter=${WEB}`,
      ...FLAGS,
      "--",
      ...(jestMaxWorkers ? [`--maxWorkers=${jestMaxWorkers}`] : []),
      `--changedSince=${SHA}`,
      "--passWithNoTests",
    ],
  );
  check(
    `FV3c (${tag}) the tripwire argvs carry no --changedSince / --passWithNoTests`,
    [argvs[2], argvs[3]].some((a) => a.some((x) => /changedSince|passWithNoTests/.test(x))),
    false,
  );
}
check(
  "FV3d a non-sha changedSince is refused (no argv injection through the base)",
  /refusing a non-sha/.test(thrown(() => jestPassthrough("", "HEAD~1; rm -rf")) ?? ""),
  true,
);
check(
  "FV3e jestPassthrough without changedSince is the pre-FAST value (WC4/WC5 unchanged)",
  [jestPassthrough(""), jestPassthrough("4"), jestPassthrough("4", undefined)],
  [[], ["--", "--maxWorkers=4"], ["--", "--maxWorkers=4"]],
);

// FV4: fall back to the FULL plan, loudly, when the merge-base cannot be computed.
check(
  "FV4a requested + merge-base -> fast, the banner line, changedSince = the sha",
  chooseRunMode({ requested: true, mergeBase: SHA }),
  { fast: true, changedSince: SHA, message: FAST_VERIFY_BANNER },
);
{
  const lost = chooseRunMode({ requested: true, mergeBase: null });
  check(
    "FV4b requested but no merge-base -> NOT fast, no changedSince, a loud message",
    [
      lost.fast,
      lost.changedSince,
      /UNAVAILABLE/.test(lost.message) && /FULL plan/.test(lost.message),
    ],
    [false, null, true],
  );
}
check(
  "FV4c not requested -> not fast and silent (CI / master / FULL_VERIFY=1 print nothing new)",
  chooseRunMode({ requested: false, mergeBase: SHA }),
  { fast: false, changedSince: null, message: null },
);
check(
  "FV4d the banner is the owner's one line",
  FAST_VERIFY_BANNER,
  "FAST VERIFY (owner 2026-10-10): types + lint for affected workspaces, related tests only; the full suite runs in CI. FULL_VERIFY=1 runs everything.",
);

// FV5: stale-report workspaces are NOT pulled in by a FAST run (they only fed campaign-check's report
// coverage, which FAST defers); the same inputs without the switch still pull them in (SP1).
{
  const files = ["apps/web/lib/a.ts"];
  const stale = ["@routeflow/api"];
  const fast = decideScope(gitRoot, { RF_VERIFY_MODE: "fast" }, { branch: "feat/x", files, stale });
  const slow = decideScope(gitRoot, {}, { branch: "feat/x", files, stale });
  check(
    "FV5a FAST: a stale api report does not add api to a web-only run",
    [fast.workspaces.map(shortName), fast.stale],
    [["pricing", "web"], []],
  );
  check(
    "FV5b not FAST: the stale api report is still pulled in (unchanged)",
    [slow.workspaces.map(shortName), slow.stale],
    [["api", "pricing", "web"], ["@routeflow/api"]],
  );
  check(
    "FV5c RF_VERIFY_MODE=fast under CI / FULL_VERIFY=1 is ignored (still full)",
    [
      decideScope(gitRoot, { RF_VERIFY_MODE: "fast", CI: "1" }, { branch: "feat/x", files }).reason,
      decideScope(
        gitRoot,
        { RF_VERIFY_MODE: "fast", FULL_VERIFY: "1" },
        { branch: "feat/x", files },
      ).reason,
    ],
    ["CI", "FULL_VERIFY=1"],
  );
}

// FV6: campaign-check defers ONLY report coverage, ONLY under the explicit switch. Real script, real
// process, fixture ledger. (The "no switch" side is pinned structurally below: running it would make
// campaign-check force a real turbo test run for the missing reports.)
{
  const dir = mkdtempSync(join(tmpdir(), "fast-verify-cc-"));
  try {
    const status = join(dir, "status");
    const runs = join(dir, "runs");
    mkdirSync(status);
    mkdirSync(runs);
    const row = (o) =>
      JSON.stringify({ id: "B1", batch: "F01", tier: "T1", state: "proven", ...o });
    writeFileSync(join(status, "F01.jsonl"), row({}) + "\n");
    const env = { ...cleanVerifyEnv(), CAMPAIGN_CHECK_STATUS_DIR: status };
    const run = (extra, ...argv) =>
      spawnSync(
        process.execPath,
        [join(ROOT, "scripts", "campaign-check.mjs"), "--runs-dir", runs, ...argv],
        { cwd: ROOT, encoding: "utf8", env: { ...env, ...extra } },
      );
    const DEFER = "campaign-check: report coverage deferred to CI (fast verify)";
    const finalRun = run({ RF_VERIFY_MODE: "fast" });
    check(
      "FV6a fast: a T1 claim with NO report passes and says coverage is deferred to CI",
      [finalRun.status, finalRun.stdout.includes(DEFER)],
      [0, true],
    );
    const preStep = run({ RF_VERIFY_MODE: "fast" }, "--freshness-only");
    check(
      "FV6b fast: the --freshness-only pre-step defers too (no forced real test run) and exits 0",
      [preStep.status, preStep.stdout.includes(DEFER)],
      [0, true],
    );
    writeFileSync(join(status, "F01.jsonl"), row({}) + "\n" + "{ not json\n");
    const bad = run({ RF_VERIFY_MODE: "fast" });
    check(
      "FV6c fast: every OTHER check still runs (a malformed ledger line still fails)",
      [bad.status, /malformed JSONL/.test(bad.stderr)],
      [1, true],
    );
    writeFileSync(join(status, "F01.jsonl"), row({ tier: "T9" }) + "\n");
    const badTier = run({ RF_VERIFY_MODE: "fast" });
    check(
      "FV6d fast: an invalid tier still fails",
      [badTier.status, /invalid tier/.test(badTier.stderr)],
      [1, true],
    );
    const ignored = run({ RF_VERIFY_MODE: "fast", CI: "true" }, "--print-stale");
    check(
      "FV6e RF_VERIFY_MODE=fast under CI prints the ignored notice (never silently honoured)",
      /RF_VERIFY_MODE=fast ignored/.test(ignored.stderr),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
{
  const cc = readFileSync(join(ROOT, "scripts", "campaign-check.mjs"), "utf8");
  const at = cc.indexOf("const fastVerify");
  check(
    "FV6f campaign-check reads the switch ONLY through isFastMode (one reader, no report heuristic)",
    [(cc.match(/isFastMode\(/g) ?? []).length, /partial/.test(cc.slice(at, at + 300))],
    [1, false],
  );
  check(
    "FV6g CI (ci.yml) never sets RF_VERIFY_MODE",
    readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8").includes("RF_VERIFY_MODE"),
    false,
  );
}

// FV7: the hook — mode decided once, exported only on `fast`, unset otherwise, and the verified-tree
// marker carries the mode (a fast pass can never satisfy FULL_VERIFY=1, nor the reverse).
{
  const at = (needle) => hook.indexOf(needle);
  const call = at("node scripts/verify-mode-current.mjs");
  check(
    "FV7a hook asks the always-current copy (scripts/verify-mode-current.mjs), before the marker comparison and before `npm run verify`",
    call > -1 && call < at('[ -f "$marker" ]') && call < at("scripts/verify-gate.mjs run"),
    true,
  );
  check(
    "FV7b (owner 12-03) hook pipes the pushed refs, unsets RF_VERIFY_MODE only on an explicit full, and fails to static (never full)",
    [
      /verify_mode="\$\(printf '%s\\n' "\$refs" \| node scripts\/verify-mode-current\.mjs[^\n]*\|\| verify_mode=static/.test(
        hook,
      ),
      hook.includes("  fast) export RF_VERIFY_MODE=fast ;;"),
      hook.includes("  full) unset RF_VERIFY_MODE ;;"),
      hook.includes("  *) verify_mode=static; export RF_VERIFY_MODE=static ;;"),
      /verify_mode=full/.test(hook),
    ],
    [true, true, true, true, false],
  );
  check(
    "FV7c marker keys present: <tree>:fast, <tree>:static (B1), <tree>:affected (S7b), bare <tree> for FULL_VERIFY=1",
    [
      hook.includes('tree_key="$tree:fast"'),
      hook.includes('tree_key="$tree:static"'),
      hook.includes('tree_key="$tree:affected"'),
      hook.includes('else tree_key="$tree"; fi'),
    ],
    [true, true, true, true],
  );
}
{
  // The marker logic itself, run for real: extract the hook's key block and execute it in sh.
  const start = hook.indexOf('if [ "$verify_mode" = "fast" ] && [ "$tree" != "none" ]; then');
  const block = hook.slice(start, hook.indexOf("dirty=", start));
  const keyFor = (verifyMode, fullVerify) => {
    const script = `tree=abc123\nverify_mode=${verifyMode}\n${block}\nprintf '%s' "$tree_key"`;
    const r = spawnSync("sh", ["-c", script], {
      encoding: "utf8",
      env: { ...cleanVerifyEnv(process.env), FULL_VERIFY: fullVerify },
    });
    return r.status === 0 ? r.stdout : `sh failed: ${r.stderr}`;
  };
  check(
    "FV7d the marker block, executed: fast / static / FULL_VERIFY=1 / CI-shaped keys are pairwise distinct",
    [keyFor("fast", ""), keyFor("static", ""), keyFor("full", "1"), keyFor("full", "")],
    ["abc123:fast", "abc123:static", "abc123", "abc123:affected"],
  );
}
// SV: STATIC VERIFY (B1, owner box 2026-12-01 "Yes, move to CI"). A feature-branch push keeps type checks (api's
// check-types IS the spec type ratchet) and lint; Jest runs only in CI, and a merge still needs every CI check green.
{
  check(
    "SV1 the switch: only an exact RF_VERIFY_MODE=static, never under CI / FULL_VERIFY=1",
    [
      isStaticMode({}),
      isStaticMode({ RF_VERIFY_MODE: "fast" }),
      isStaticMode({ RF_VERIFY_MODE: "STATIC" }),
      isStaticMode({ RF_VERIFY_MODE: "static" }),
      isStaticMode({ RF_VERIFY_MODE: "static", CI: "true" }),
      isStaticMode({ RF_VERIFY_MODE: "static", FULL_VERIFY: "1" }),
      isFastMode({ RF_VERIFY_MODE: "static" }),
    ],
    [false, false, false, true, false, false, false],
  );
  check(
    "SV2 localLane: static on a feature branch; CI's RF_VERIFY_LANE wins; master / FULL_VERIFY=1 / no switch plan everything",
    [
      localLane({ RF_VERIFY_MODE: "static" }, "feat/x"),
      localLane({ RF_VERIFY_LANE: "static", CI: "1" }, "feat/x"),
      localLane({ RF_VERIFY_MODE: "static" }, "master"),
      localLane({ RF_VERIFY_MODE: "static", FULL_VERIFY: "1" }, "feat/x"),
      localLane({ RF_VERIFY_MODE: "fast" }, "feat/x"),
      localLane({}, "feat/x"),
    ],
    ["static", "static", "", "", "", ""],
  );
  const svScope = decideScope(
    gitRoot,
    { RF_VERIFY_MODE: "static" },
    { branch: "feat/x", files: ["apps/api/src/a.ts"], stale: [] },
  );
  const sv = planTurboCalls({
    scope: svScope,
    excluded: [],
    splitJest: true,
    lane: localLane({ RF_VERIFY_MODE: "static" }, "feat/x"),
  });
  check(
    "SV3 the static plan: check-types + lint only, no jest call, no test task",
    [
      sv.calls.length > 0,
      sv.calls.every((c) => !c.jest && !c.pins && !c.fsRead),
      sv.calls.every((c) => c.args.includes("check-types") && c.args.includes("lint")),
      sv.calls.some((c) => c.args.includes("test") || c.args.includes("test:repo-truth")),
      sv.calls.some((c) => c.args.includes("--filter=@routeflow/api")),
    ],
    [true, true, true, false, true],
  );
  // R-1410 (#4949): a detached fleet tree reads its branch as "HEAD". The hook exports the branch it PUSHES
  // (RF_VERIFY_BRANCH, from verify-mode-current.mjs), and every reader judges by that, so a detached push of fix/y plans
  // static, not planAll. A pushed trunk name, or no resolved branch, stays full; a named checkout ignores the variable.
  const dEnv = { RF_VERIFY_MODE: "static", RF_VERIFY_BRANCH: "fix/y" };
  const dScope = decideScope(gitRoot, dEnv, {
    branch: "HEAD",
    files: ["apps/api/src/a.ts"],
    stale: [],
  });
  const dPlan = planTurboCalls({
    scope: dScope,
    excluded: [],
    splitJest: true,
    lane: localLane(dEnv, "HEAD"),
  });
  check(
    "SV3b detached + resolved branch fix/y: lane static, scope not full, plan has no jest; HEAD alone / a pushed master stay full",
    [
      localLane(dEnv, "HEAD"),
      dScope.mode === "full",
      dPlan.calls.length > 0 && dPlan.calls.every((c) => !c.jest && !c.pins && !c.fsRead),
      dPlan.calls.some((c) => c.args.includes("test") || c.args.includes("test:repo-truth")),
      localLane({ RF_VERIFY_MODE: "static" }, "HEAD"),
      localLane({ RF_VERIFY_MODE: "static", RF_VERIFY_BRANCH: "master" }, "HEAD"),
      decideScope(gitRoot, { RF_VERIFY_MODE: "static" }, { branch: "HEAD", files: [], stale: [] })
        .mode,
      wantsFastVerify({ env: { RF_VERIFY_BRANCH: "fix/y" }, branch: "HEAD" }),
      wantsFastVerify({ env: { RF_VERIFY_BRANCH: "fix/y", CI: "1" }, branch: "HEAD" }),
      chainDiffFiles(gitRoot, {
        branch: "HEAD",
        files: ["a.ts"],
        env: { RF_VERIFY_BRANCH: "fix/y" },
      }),
      chainDiffFiles(gitRoot, { branch: "HEAD", files: ["a.ts"], env: {} }),
      chainDiffFiles(gitRoot, {
        branch: "HEAD",
        files: ["a.ts"],
        env: { RF_VERIFY_BRANCH: "main" },
      }),
    ],
    ["static", false, true, false, "", "", "full", true, false, ["a.ts"], null, null],
  );
  check(
    "SV4 a static run never settles campaign reports (it ran no jest)",
    [
      settlesReports({ fast: false, staticRun: true, status: 0, env: {} }),
      settlesReports({ fast: false, staticRun: false, status: 0, env: {} }),
    ],
    [false, true],
  );
  const lines = (o) => {
    const out = [];
    finishRun({ ...o, status: 0, log: (l) => out.push(l) });
    return out;
  };
  check(
    "SV5 a static run ends with its own not-proof line; fast keeps its line; full prints nothing new",
    [lines({ fast: false, staticRun: true }), lines({ fast: true }), lines({ fast: false })],
    [[STATIC_NOT_PROOF_LINE], [FAST_NOT_PROOF_LINE], []],
  );
  check(
    "SV5b the static stamp says what was skipped and where it runs",
    // R-662: exactly what runs (*.pin.spec + the named walkers), never "repo-scan pins" (most tripwires are not .pin).
    STATIC_NOT_PROOF_LINE.includes(
      "type checks, lint, *.pin.spec and the named walkers only; every other Jest suite, other repo-scan tripwires included, runs in CI",
    ) && !/repo-scan pins/.test(STATIC_NOT_PROOF_LINE),
    true,
  );
  const files = ["apps/web/lib/a.ts"];
  const stale = ["@routeflow/api"];
  check(
    "SV6 static, like fast, does not widen the scope for stale campaign reports (no jest runs locally)",
    decideScope(gitRoot, { RF_VERIFY_MODE: "static" }, { branch: "feat/x", files, stale })
      .workspaces,
    decideScope(gitRoot, { RF_VERIFY_MODE: "fast" }, { branch: "feat/x", files, stale }).workspaces,
  );
  const vtSrc = readFileSync(join(ROOT, "scripts", "verify-turbo.mjs"), "utf8");
  check(
    "SV7 main() wires the static run: lane from localLane, settle + finish carry staticRun",
    [
      /const lane = localLane\(process\.env, currentBranch\(ROOT\)\)/.test(vtSrc) &&
        /^ {4}lane,$/m.test(vtSrc),
      /settlesReports\(\{ fast: runMode\.fast, staticRun,/.test(vtSrc),
      /finishRun\(\{ fast: runMode\.fast, staticRun,/.test(vtSrc),
      /laneRefusal\(process\.env\.RF_VERIFY_LANE/.test(vtSrc),
    ],
    [true, true, true, true],
  );
  check(
    "SV8 the hook carries the exact static stamp (skip line and after-pass line)",
    hook.includes(`fast_stamp="${STATIC_NOT_PROOF_LINE}"`),
    true,
  );
  const dir = mkdtempSync(join(tmpdir(), "static-verify-cc-"));
  try {
    const status = join(dir, "status");
    const runs = join(dir, "runs");
    mkdirSync(status);
    mkdirSync(runs);
    writeFileSync(
      join(status, "F01.jsonl"),
      JSON.stringify({ id: "B1", batch: "F01", tier: "T1", state: "proven" }) + "\n",
    );
    const env = { ...cleanVerifyEnv(), CAMPAIGN_CHECK_STATUS_DIR: status };
    const run = (extra) =>
      spawnSync(
        process.execPath,
        [join(ROOT, "scripts", "campaign-check.mjs"), "--runs-dir", runs],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: { ...env, ...extra },
        },
      );
    const ok = run({ RF_VERIFY_MODE: "static" });
    check(
      "SV9a campaign-check, static: a T1 claim with NO report passes; coverage deferred to CI (static verify)",
      [
        ok.status,
        ok.stdout.includes("campaign-check: report coverage deferred to CI (static verify)"),
      ],
      [0, true],
    );
    const ignored = run({ RF_VERIFY_MODE: "static", CI: "true" });
    check(
      "SV9b RF_VERIFY_MODE=static under CI prints the ignored notice (never silently honoured)",
      /RF_VERIFY_MODE=static ignored/.test(ignored.stderr),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
{
  // SV10 (lead 2026-12-01): a broken pre-push blocks every push, so the hook's verify section is RUN, not read. Its real
  // text from the marker line to the end, in sh, in a throwaway repo, with `node` stubbed: verify-mode answers
  // `static`, and verify-gate fails the way it does when a static check (tsc / eslint) fails. The hook must exit
  // non-zero, must not print the skip line, and the gate must have seen RF_VERIFY_MODE=static and the :static key.
  const repo = mkdtempSync(join(tmpdir(), "sv10-hook-"));
  try {
    const git = (...a) =>
      spawnSync("git", a, { cwd: repo, encoding: "utf8", env: cleanVerifyEnv(scrubbedGitEnv()) });
    git("init", "-q", "-b", "feat/x");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git("add", "a.txt");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "a");
    const from = hook.indexOf('marker="$(git rev-parse --git-dir)/rf-verified"');
    const section = hook.slice(from);
    const run = (gateExit) => {
      const stub =
        `node() { case "$1" in\n` +
        `  scripts/verify-mode.mjs) echo static ;;\n` +
        `  scripts/verify-gate.mjs) echo "GATE mode=$RF_VERIFY_MODE key=$6"; return ${gateExit} ;;\n` +
        `  *) return 0 ;;\nesac; }\nbranch=feat/x\n`;
      return spawnSync("sh", ["-c", stub + section], {
        cwd: repo,
        encoding: "utf8",
        env: cleanVerifyEnv(scrubbedGitEnv()),
      });
    };
    const red = run(1);
    const green = run(0);
    check(
      "SV10 the hook, executed: a failing static check exits non-zero (push refused); a passing one exits 0 with the static stamp",
      [
        from > -1,
        red.status,
        /GATE mode=static key=[0-9a-f]+:static/.test(red.stdout),
        /already passed/.test(red.stdout),
        green.status,
        green.stdout.includes(STATIC_NOT_PROOF_LINE),
      ],
      [true, 1, true, false, 0, true],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
// SPIN: STATIC PINS (B1 follow-up, lead 2026-12-01). #4724 went red in CI on pricing's no-hand-rolled-money-rounding and
// #4730 on api's fixture-git-env-scrub: both SCAN the repo, so a static push (no Jest) never ran them. Every repo-scan
// spec now runs on a local static push, one call per workspace; CI's chain lane (lane "static", no staticPins) is
// unchanged because its jest lanes run these already.
{
  const workspaces = [
    { name: "@routeflow/api", dir: "apps/api" },
    { name: "@routeflow/pricing", dir: "packages/pricing" },
    { name: "web", dir: "apps/web" },
  ];
  const pinFiles = [
    "packages/pricing/src/no-hand-rolled-money-rounding.pin.spec.ts",
    "apps/api/src/billing/plan-key-writers.pin.spec.ts",
    "apps/api/src/billing/plan-key-writers.pin.spec.ts",
  ];
  const calls = planStaticPins({ pinFiles, workspaces });
  const paths = (c) => c.argv.slice(c.argv.indexOf("--") + 1);
  const flags = (c) => c.argv.slice(0, c.argv.indexOf("--"));
  const serialApi = paths(calls[1]);
  check(
    "SPIN1 per workspace (sorted): pins as ONE pattern in parallel (4 workers); other scan specs by path, in band",
    [
      calls.map((c) => [c.cwd, c.pins, c.staticPins]),
      calls.map(flags),
      calls.map((c) => paths(c).filter((p) => p === PIN_SPEC_PATTERN).length),
      serialApi.includes("src/common/no-bare-cron.spec.ts"),
      REPO_WIDE_PINS.every((p) => serialApi.includes(p.file.replace(/^apps\/api\//, ""))),
      calls.some((c) => paths(c).some((p) => p.includes("plan-key-writers"))),
      [STATIC_SCAN_SPECS, STATIC_PIN_WORKERS],
      // spec FILES per call (a duplicate pin path counts once; the pattern is never counted as a spec)
      calls.map((c) => c.specCount),
    ],
    [
      [
        ["apps/api", true, true],
        ["apps/api", true, true],
        ["packages/pricing", true, true],
      ],
      [
        ["jest", "--testPathIgnorePatterns=/node_modules/", "--maxWorkers=4"],
        ["jest", "--testPathIgnorePatterns=/node_modules/", "--runInBand"],
        ["jest", "--testPathIgnorePatterns=/node_modules/", "--maxWorkers=4"],
      ],
      [1, 0, 1],
      true,
      true,
      false,
      [["apps/api/src/common/no-bare-cron.spec.ts"], 4],
      [1, serialApi.length, 1],
    ],
  );
  check(
    "SPIN2 VERIFY_EXCLUDE drops a workspace's pin call; a file outside every workspace is ignored",
    planStaticPins({
      pinFiles: [...pinFiles, "tools/x/y.pin.spec.ts"],
      workspaces,
      excluded: ["@routeflow/api"],
    }).map((c) => c.cwd),
    ["packages/pricing"],
  );
  const scope = { mode: "scoped", workspaces: ["@routeflow/api"], changed: [] };
  const local = planTurboCalls({ scope, lane: "static", staticPins: calls });
  const ci = planTurboCalls({ scope, lane: "static" });
  check(
    "SPIN3 the LOCAL static plan = tsc/eslint calls + the pin calls; CI's chain lane (no staticPins) has no pin call",
    [
      local.calls.filter((c) => c.staticPins).length,
      local.calls.filter((c) => !c.pins).map((c) => c.args),
      ci.calls.some((c) => c.pins || c.jest),
      planTurboCalls({ scope, staticPins: calls }).calls.some((c) => c.staticPins),
    ],
    [3, ci.calls.map((c) => c.args), false, false],
  );
  const real = listPinSpecs(ROOT);
  check(
    "SPIN4 listPinSpecs reads the real tracked set: only *.pin.spec.ts(x), and it includes the pin #4724 tripped",
    [
      real.length > 0 && real.every((f) => /\.pin\.spec\.tsx?$/.test(f)),
      real.includes("packages/pricing/src/no-hand-rolled-money-rounding.pin.spec.ts"),
      existsSync(join(ROOT, STATIC_SCAN_SPECS[0])),
      // cmd.exe caps a command line at 8191 chars (npx runs through it on Windows): the real plan stays far below.
      planStaticPins({ pinFiles: real, workspaces: loadWorkspaces(ROOT) }).every(
        (c) => c.argv.join(" ").length < 3000,
      ),
      new RegExp(PIN_SPEC_PATTERN).test("C:\\r\\apps\\api\\src\\x\\a.pin.spec.ts") &&
        !new RegExp(PIN_SPEC_PATTERN).test("apps/api/src/x/a.spec.ts"),
    ],
    [true, true, true, true, true],
  );
  const src = readFileSync(join(ROOT, "scripts", "verify-turbo.mjs"), "utf8");
  check(
    "SPIN5 main() plans the pins only for a LOCAL static run and hands them to planTurboCalls",
    [
      /const staticPins = staticRun\s*\?\s*planStaticPins\(\{\s*pinFiles: listPinSpecs\(ROOT\)/.test(
        src,
      ),
      /planTurboCalls\(\{[^}]*\bstaticPins,/.test(src),
    ],
    [true, true],
  );
  // R-662 LOW: the pins honour the low-memory jest cap (chooseVerifyDefaults' JEST_MAX_WORKERS=2 below 24 GB).
  check(
    "SPIN6 pin workers: a numeric JEST_MAX_WORKERS below 4 lowers them (low-memory 2); unset / higher / a percentage keep 4",
    [
      ["", "2", "1", "8", "50%", "0", undefined].map(staticPinWorkers),
      flags(planStaticPins({ pinFiles, workspaces, workers: 2 })[0]),
      chooseVerifyDefaults({ totalMemBytes: 16 * 1024 ** 3, env: {} }).jestMaxWorkers,
      /workers: staticPinWorkers\(JEST_MAX_WORKERS\)/.test(src),
    ],
    [
      [4, 2, 1, 4, 4, 4, 4],
      ["jest", "--testPathIgnorePatterns=/node_modules/", "--maxWorkers=2"],
      "2",
      true,
    ],
  );
  // R-662 LOW: a failing pin call refuses the push. main()'s pin runner is makePinJest; its status goes to executePlan,
  // whose non-zero result writes no pass token (stageRun). A runner that drops the status would let a red pin through.
  const statusOf = async (status) => {
    const seen = [];
    const runPin = makePinJest({
      root: "/r",
      jestMaxWorkers: "",
      spawn: async (cmd, argv, opts) => {
        seen.push([cmd, argv, opts.cwd]);
        return { status: argv.includes(PIN_SPEC_PATTERN) ? status : 0 };
      },
    });
    return {
      st: await executePlan(
        local.calls.filter((c) => c.staticPins),
        runPin,
      ),
      seen,
    };
  };
  const red = await statusOf(1);
  const killed = await statusOf(null);
  const green = await statusOf(0);
  check(
    "SPIN7 a failing pin call refuses the push: the runner's status reaches executePlan (1 -> 1, a signal's null -> 1, 0 -> 0)",
    [
      red.st,
      killed.st,
      green.st,
      red.seen.map(([cmd, , cwd]) => [cmd, cwd.replace(/\\/g, "/")]),
      /const pinJest = makePinJest\(\{ root: ROOT, jestMaxWorkers: JEST_MAX_WORKERS \}\)/.test(src),
    ],
    [
      1,
      1,
      0,
      [
        ["npx", "/r/apps/api"],
        ["npx", "/r/apps/api"],
        ["npx", "/r/packages/pricing"],
      ],
      true,
    ],
  );
  check(
    "SPIN8 the STATIC PINS line counts spec files and names its scope (*.pin.spec + named walkers; the rest in CI)",
    staticPinsLine(calls),
    `+ STATIC PINS: ${2 + serialApi.length} specs (*.pin.spec + named walkers) run in apps/api, packages/pricing; other repo-scan tripwires run in CI.`,
  );
}
// FP: a fast push is not proof (lead ruling 2026-10-28). Every fast run says so, and a diff that can
// break a repo-wide pin (scripts, hooks, manifests, api common) also runs the pins + `-script` specs.
{
  const STAMP =
    "fast: not proof (related tests only; run FULL_VERIFY=1 or CI before a merge-ready claim)";
  check("FP0 the stamp is exactly the ruled line", FAST_NOT_PROOF_LINE, STAMP);
  check(
    "FP1a (a) diffs that can break a pin want the pin run; a docs-only diff does not",
    [
      ["scripts/x.mjs"],
      [".husky/pre-push"],
      [".claude/hooks/stop.mjs"],
      [".claude/skills/bug-hunt/scripts/scan.mjs"],
      ["apps/web/package.json"],
      ["package.json"],
      ["apps/api/src/common/no-bare-cron.spec.ts"],
      ["docs/readme.md"],
      ["apps/api/src/orders/orders.service.ts"],
      [".claude/skills/bug-hunt/SKILL.md"],
    ].map((f) => repoPinsNeeded(f)),
    [true, true, true, true, true, true, true, false, false, false],
  );
  const pinned = planTurboCalls({
    scope: fvScope,
    excluded: [],
    splitJest: false,
    fast: true,
    pins: true,
  });
  const pinCall = pinned.calls.find((c) => c.pins);
  check(
    "FP1b (a) fast + pins plans ONE api-cwd jest call: every pin file and the -script pattern",
    [
      pinCall?.cwd,
      pinCall?.argv.slice(0, 4),
      REPO_WIDE_PINS.every((p) => pinCall?.argv.includes(p.file.replace(/^apps\/api\//, ""))),
      pinCall?.argv.includes(SCRIPT_SPEC_PATTERN),
    ],
    [
      "apps/api",
      ["jest", "--testPathIgnorePatterns=/node_modules/", "--runInBand", "--"],
      true,
      true,
    ],
  );
  check(
    "FP1c (a) the pin call is last; the rest is exactly the fast plan without pins",
    pinned.calls.slice(0, -1),
    planTurboCalls({ scope: fvScope, excluded: [], splitJest: false, fast: true }).calls,
  );
  check(
    "FP1d (a) a docs-only fast diff plans no pin call",
    planTurboCalls({
      scope: fvScope,
      excluded: [],
      splitJest: false,
      fast: true,
      pins: false,
    }).calls.some((c) => c.pins),
    false,
  );
  // (b) the run's final line
  check(
    "FP2 (b) a fast run prints the stamp; a full / non-fast run prints nothing new",
    [fastStampLine(true), fastStampLine(false)],
    [STAMP, null],
  );
  const vt = readFileSync(join(ROOT, "scripts", "verify-turbo.mjs"), "utf8");
  check(
    "FP2b (b) main() ends the run through finishRun, after the heavy-slot hold",
    [
      /finishRun\(\{ fast: runMode\.fast/.test(vt),
      vt.indexOf("finishRun({ fast: runMode.fast") > vt.indexOf("await withHeavySlot"),
    ],
    [true, true],
  );
  // (c) the hook
  const skipLine =
    hook.split("\n").find((l) => l.includes("already passed 'npm run verify'")) ?? "";
  check(
    "FP3a (c) the hook's skip line and its after-pass line both carry the exact stamp",
    [
      hook.includes(`fast_stamp="${STAMP}"`),
      /not proof|\$fast_stamp|\$\{fast_stamp\}/.test(skipLine),
      /verify-gate\.mjs run[\s\S]*fast_stamp/.test(hook),
    ],
    [true, true, true],
  );
  // (d) nothing else changes
  const baseScopes = [fvScope, { mode: "full", reason: "CI" }];
  check(
    "FP4a (d) pins:true without fast is ignored: FULL / CI / no-mode plans are byte-identical",
    baseScopes.flatMap((scope) =>
      [false, true].map(
        (splitJest) =>
          JSON.stringify(planTurboCalls({ scope, excluded: [], splitJest, pins: true })) ===
          JSON.stringify(planTurboCalls({ scope, excluded: [], splitJest })),
      ),
    ),
    [true, true, true, true],
  );
  check(
    "FP4b (d) FULL_VERIFY=1 / CI / no RF_VERIFY_MODE are never fast, so never stamped or pinned",
    [{ FULL_VERIFY: "1", RF_VERIFY_MODE: "fast" }, { CI: "1", RF_VERIFY_MODE: "fast" }, {}].map(
      (env) => fastStampLine(isFastMode(env)),
    ),
    [null, null, null],
  );
}
// FR: review fold of the R3-c change (lead ruling 2026-10-28).
{
  const STAMP =
    "fast: not proof (related tests only; run FULL_VERIFY=1 or CI before a merge-ready claim)";
  const API = "@routeflow/api";
  // MUST: apps/api/scripts is walked by specs whose jest rootDir (src) --changedSince never relates.
  check(
    "FR1 a change under apps/api/scripts (either slash) wants the pin run",
    [
      "apps/api/scripts/x.mjs",
      "apps\\api\\scripts\\x.mjs",
      "scripts\\x.mjs",
      ".husky\\pre-push",
    ].map((f) => repoPinsNeeded([f])),
    [true, true, true, true],
  );
  check(
    "FR1b other apps' scripts-free paths still do not",
    [["apps/api/prisma/x.sql"], ["apps/web/app/page.tsx"], []].map((f) => repoPinsNeeded(f)),
    [false, false, false],
  );
  const pinned = REPO_WIDE_PINS.map((p) => p.file.replace(/^apps\/api\/src\/common\//, ""));
  check(
    "FR2 the specs that walk apps/api/scripts are repo-wide pins",
    [
      "scripts-unscoped-delete.spec.ts",
      "owner-report-db-url.spec.ts",
      "no-ui-package-import.spec.ts",
      "wipe-order-fk-pin.spec.ts",
      "schema-folder.spec.ts",
      "no-single-schema-path.spec.ts",
    ].map((f) => pinned.includes(f)),
    [true, true, true, true, true, true],
  );
  // SHOULD 1: fail closed
  check(
    "FR3 an uncomputable diff (null) RUNS the pins and says why",
    (({ pins, line }) => [pins, /cannot diff/.test(line ?? "")])(
      planPins({ fast: true, files: null, excluded: [] }),
    ),
    [true, true],
  );
  check(
    "FR3b a pin-worthy diff runs pins with the REPO PINS line; docs-only and non-fast do not",
    [
      planPins({ fast: true, files: ["scripts/a.mjs"], excluded: [] }).line?.startsWith(
        "+ REPO PINS",
      ),
      planPins({ fast: true, files: ["docs/a.md"], excluded: [] }).pins,
      planPins({ fast: false, files: ["scripts/a.mjs"], excluded: [] }).pins,
      planPins({ fast: false, files: null, excluded: [] }).line,
    ],
    [true, null, null, null],
  );
  // SHOULD 2: serialized
  const argv =
    planTurboCalls({
      scope: fvScope,
      excluded: [],
      splitJest: false,
      fast: true,
      pins: true,
    }).calls.find((c) => c.pins)?.argv ?? [];
  const dash = argv.indexOf("--");
  check(
    "FR4 the pin call is serialized (--runInBand) with every flag BEFORE the -- separator",
    [
      argv.includes("--runInBand"),
      argv.indexOf("--runInBand") < dash,
      dash > 0,
      argv.slice(dash + 1).some((a) => a.startsWith("--")),
    ],
    [true, true, true, false],
  );
  // SHOULD 3: VERIFY_EXCLUDE dropping api
  const noApi = planPins({ fast: true, files: ["scripts/a.mjs"], excluded: [API] });
  check(
    "FR5 api excluded: no pins, no REPO PINS line, no pin call even when forced",
    [
      noApi,
      planPins({ fast: true, files: null, excluded: [API] }).line,
      planTurboCalls({
        scope: fvScope,
        excluded: [API],
        splitJest: false,
        fast: true,
        pins: true,
      }).calls.some((c) => c.pins),
    ],
    [{ pins: null, line: null }, null, false],
  );
  // SHOULD 4: mutants
  const logged = [];
  const st = finishRun({ fast: true, status: 3, log: (l) => logged.push(l) });
  const quiet = [];
  const st2 = finishRun({ fast: false, status: 0, log: (l) => quiet.push(l) });
  check(
    "FR6 finishRun logs the exact stamp for a fast run, nothing otherwise, and returns the status",
    [logged, st, quiet, st2],
    [[STAMP], 3, [], 0],
  );
  const ran = [];
  const calls = [{ id: "a" }, { id: "pin", pins: true }, { id: "c" }];
  const run = async (c) => (ran.push(c.id), c.pins ? 1 : 0);
  check(
    "FR7 executePlan runs every call in order and a failing pin call fails the run",
    [await executePlan(calls, run), ran, await executePlan([{ id: "z" }], async () => 0)],
    [1, ["a", "pin", "c"], 0],
  );
  {
    // W-1045: `null ?? 0` read a signal-killed call as green. A non-number status is a failure, and `ran` gets every one.
    const got = [];
    check(
      "FR7a (W-1045) a null status from a killed call is a failure, never a pass; ran records every status",
      [
        await executePlan([{}, {}], async () => null, got),
        got,
        await executePlan([{}], async () => undefined),
      ],
      [1, [null, null], 1],
    );
  }
  check(
    "FR7b main() delegates the tail to executePlan and finishRun",
    (({ vt }) => [/executePlan\(\s*plan\.calls/.test(vt), /finishRun\(\{/.test(vt)])({
      vt: readFileSync(join(ROOT, "scripts", "verify-turbo.mjs"), "utf8"),
    }),
    [true, true],
  );
}
// R3C: a fast push runs the repo pins plus only the RELATED `-script` specs (lane ruling 2026-10-28:
// the whole 66-spec set is ~568 s serial). Always skip-verify-audit-script; uncomputable diff = all.
{
  const S = (f, text) => ({ file: `src/common/${f}`, text });
  const AUDIT = "src/common/skip-verify-audit-script.spec.ts";
  const specs = [
    S("alpha-script.spec.ts", 'readFileSync("scripts/pr-size.mjs")'),
    S("beta-script.spec.ts", "reads package.json and tsconfig.json"),
    S("gamma-script.spec.ts", "nothing to do with it"),
    S("skip-verify-audit-script.spec.ts", "audits .git/skip-verify.log"),
    S("delta-script.spec.ts", "spawns scripts/other-tool.mjs"),
  ];
  const plan = (files) => planPins({ fast: true, files, excluded: [], specs });
  check(
    "R3C-a a scripts/pr-size.mjs change selects the specs naming pr-size.mjs plus the audit spec, only",
    [plan(["scripts/pr-size.mjs"]).scriptSpecs, plan(["scripts/pr-size.mjs"]).pins],
    [[AUDIT, "src/common/alpha-script.spec.ts"], true],
  );
  check(
    "R3C-a2 a changed -script spec selects itself; an unrelated scripts change selects the audit spec only",
    [
      plan(["apps/api/src/common/gamma-script.spec.ts"]).scriptSpecs,
      plan(["scripts/zzz-unrelated.mjs"]).scriptSpecs,
    ],
    [[AUDIT, "src/common/gamma-script.spec.ts"], [AUDIT]],
  );
  check(
    "R3C-b a package.json-only change runs the pins plus the audit spec, not every spec that names it",
    [plan(["package.json"]).pins, plan(["apps/web/package.json"]).scriptSpecs],
    [true, [AUDIT]],
  );
  check(
    "R3C-c an uncomputable diff selects ALL -script specs",
    (({ pins, scriptSpecs }) => [pins, scriptSpecs])(plan(null)),
    [true, "all"],
  );
  check(
    "R3C-c2 a docs-only diff plans no pins and no script specs",
    (({ pins, scriptSpecs }) => [pins, scriptSpecs ?? null])(plan(["docs/a.md"])),
    [null, null],
  );
  const selectedCall = planTurboCalls({
    scope: fvScope,
    excluded: [],
    splitJest: false,
    fast: true,
    pins: { scriptSpecs: [AUDIT, "src/common/alpha-script.spec.ts"] },
  }).calls.find((c) => c.pins);
  const sArgv = selectedCall?.argv ?? [];
  const sDash = sArgv.indexOf("--");
  check(
    "R3C-d the planned argv has --runInBand before --, the chosen specs after it and no pattern",
    [
      sArgv.indexOf("--runInBand") > 0,
      sArgv.indexOf("--runInBand") < sDash,
      sArgv.slice(sDash + 1).includes("src/common/alpha-script.spec.ts"),
      sArgv.includes(SCRIPT_SPEC_PATTERN),
    ],
    [true, true, true, false],
  );
  const allCall = planTurboCalls({
    scope: fvScope,
    excluded: [],
    splitJest: false,
    fast: true,
    pins: { scriptSpecs: "all" },
  }).calls.find((c) => c.pins);
  check(
    "R3C-d2 scriptSpecs 'all' keeps the full -script pattern, still serialized",
    [allCall?.argv.includes(SCRIPT_SPEC_PATTERN), allCall?.argv.includes("--runInBand")],
    [true, true],
  );
  const line = plan(["scripts/pr-size.mjs"]).scriptLine ?? "";
  check(
    "R3C-f one line prints the count and why",
    [line.split("\n").length, /^\+ SCRIPT SPECS: 2 /.test(line), /pr-size\.mjs/.test(line)],
    [1, true, true],
  );
  check(
    "R3C-g the real repo has the audit spec on disk and loads every -script spec with its text",
    (({ real }) => [
      real.length > 20,
      real.some((s) => s.file === AUDIT),
      real.every((s) => typeof s.text === "string" && s.file.startsWith("src/")),
    ])({ real: loadScriptSpecs(ROOT) }),
    [true, true, true],
  );
  // R3C-h: TypeScript imports drop the extension, so the basename alone never matches them
  const T = (f, text) => ({ file: `src/common/${f}`, text });
  const tsSpecs = [
    T("skip-verify-audit-script.spec.ts", "audits"),
    T("overdue-sweep-script.spec.ts", 'import { toDay } from "./calendar-date";'),
    T("tz-census-script.spec.ts", "import { zone } from '../tenant-time-zone';"),
    T("quiet-script.spec.ts", 'import { x } from "./calendar-dated";'),
    ...Array.from({ length: 12 }, (_, i) => T(`idx${i}-script.spec.ts`, 'from "./index"')),
  ];
  const tsPlan = (files) => planPins({ fast: true, files, excluded: [], specs: tsSpecs });
  check(
    "R3C-h an extensionless import ('./calendar-date') selects the spec; a longer name does not",
    [
      tsPlan(["apps/api/src/common/calendar-date.ts"]).scriptSpecs,
      tsPlan(["apps/api/src/common/tenant-time-zone.ts"]).scriptSpecs,
    ],
    [
      ["src/common/skip-verify-audit-script.spec.ts", "src/common/overdue-sweep-script.spec.ts"],
      ["src/common/skip-verify-audit-script.spec.ts", "src/common/tz-census-script.spec.ts"],
    ],
  );
  check(
    "R3C-i a generic basename such as index.ts does not select every spec",
    tsPlan(["apps/api/src/common/index.ts"]).scriptSpecs.length < 10,
    true,
  );
  // R3C-j: a changed -script spec selects itself wherever it lives
  const outSpec = { file: "src/orders/outside-script.spec.ts", text: "nothing" };
  const outPlan = planPins({
    fast: true,
    files: ["apps/api/src/orders/outside-script.spec.ts"],
    excluded: [],
    specs: [...tsSpecs, outSpec],
  });
  check(
    "R3C-j a changed -script spec outside src/common selects itself and runs the pins",
    [outPlan.pins, outPlan.scriptSpecs?.includes("src/orders/outside-script.spec.ts")],
    [true, true],
  );
  // R3C-k: no specs on disk must not read as "0 of 0"
  const none = planPins({ fast: true, files: ["scripts/pr-size.mjs"], excluded: [], specs: [] });
  check(
    "R3C-k an empty spec list fails closed to all, with a reason",
    [none.scriptSpecs, /no -script specs/.test(none.scriptLine ?? "")],
    ["all", true],
  );
  // R3C-l: a -script spec that reads ANOTHER workspace (inferred-goods-rate-parity-script reads apps/mobile) is not
  // related by name to an apps/mobile edit, and no PIN_TRIGGER matches that path: it must be selected by what it reads.
  const xSpec = "src/common/xread-script.spec.ts";
  const xSpecs = [S("xread-script.spec.ts", "mentions none of the changed names"), ...specs];
  const cross = [{ file: xSpec, reads: ["apps/mobile"] }];
  const xPlan = (files, crossScript) =>
    planPins({ fast: true, files, excluded: [], specs: xSpecs, crossScript });
  check(
    "R3C-l an edit under a directory a cross-workspace -script spec reads runs the pins and selects it",
    (({ pins, scriptSpecs }) => [pins, scriptSpecs])(xPlan(["apps/mobile/lib/a.ts"], cross)),
    [true, [AUDIT, xSpec]],
  );
  check(
    "R3C-l2 the same edit with no cross list plans no pins (the old miss); an edit elsewhere still plans none",
    [xPlan(["apps/mobile/lib/a.ts"], []).pins, xPlan(["apps/web/app/page.tsx"], cross).pins],
    [null, null],
  );
  check(
    "R3C-l3 the real repo derives its cross-workspace -script specs (inferred-goods-rate-parity is one)",
    loadCrossScriptSpecs(ROOT).some((c) =>
      /inferred-goods-rate-parity-script.spec.ts$/.test(c.file),
    ),
    true,
  );
  // R3C-m: web and mobile configure the campaign reporter; a lane run that kept it would overwrite
  // .campaign/runs/<ws>.json with the lane's few specs, and campaign-check then refuses the push as PARTIAL.
  check(
    "R3C-m the workspace lane runner drops the campaign reporter",
    readFileSync(join(ROOT, "scripts", "run-cross-workspace-specs.mjs"), "utf8").includes(
      '"--reporters=default"',
    ),
    true,
  );
  // (e) FR2 covers every pin that walks apps/api/scripts
  const walkers = REPO_WIDE_PINS.filter((p) => /apps\/api\/scripts/.test(p.why)).map((p) =>
    p.file.replace(/^apps\/api\/src\/common\//, ""),
  );
  check("R3C-e the apps/api/scripts walkers are exactly the eight FR2 names", walkers.sort(), [
    "no-runtime-ddl.spec.ts",
    "no-single-schema-path.spec.ts",
    "no-ui-package-import.spec.ts",
    "owner-report-db-url.spec.ts",
    "schema-folder.spec.ts",
    "scripts-product-mirror-tripwire.spec.ts",
    "scripts-unscoped-delete.spec.ts",
    "wipe-order-fk-pin.spec.ts",
  ]);
}
// (e) every listed pin exists, with a reason
check(
  "FP5 (e) REPO_WIDE_PINS lists at least the two named pins; every file exists and says why",
  [
    REPO_WIDE_PINS.length >= 2,
    ["scripts-live-target-guard", "fixture-git-env-scrub"].every((n) =>
      REPO_WIDE_PINS.some((p) => p.file.endsWith(`${n}.spec.ts`)),
    ),
    REPO_WIDE_PINS.filter((p) => !existsSync(join(ROOT, p.file)) || !p.why).map((p) => p.file),
  ],
  [true, true, []],
);

// XW: every workspace that defines test:repo-truth gets the always-run lane (cross-workspace-lane.spec.ts). A web-only
// diff used to run only the api lane, whose hand-kept list missed api-error-codes-parity.
{
  const repoTruth = ["@routeflow/api", "@routeflow/web", "@routeflow/mobile"];
  const lane = (plan) =>
    plan.calls.filter((c) => c.args[0] === "test:repo-truth").map((c) => c.args);
  const want = [
    [
      "test:repo-truth",
      "--filter=@routeflow/api",
      "--filter=@routeflow/web",
      "--filter=@routeflow/mobile",
    ],
  ];
  check(
    "XW1 AFFECTED: the lane runs every repo-truth workspace, on a diff that selects only web",
    [
      lane(planTurboCalls({ scope: AFF([WEB]), splitJest: false, repoTruth })),
      lane(planTurboCalls({ scope: AFF([WEB]), splitJest: true, repoTruth })),
    ],
    [want, want],
  );
  check(
    "XW2 FAST: the lane runs every repo-truth workspace, FULL (no changedSince), on a web-only diff",
    [
      lane(planTurboCalls({ scope: AFF([WEB]), splitJest: false, fast: true, repoTruth })),
      planTurboCalls({ scope: AFF([WEB]), splitJest: false, fast: true, repoTruth }).calls.find(
        (c) => c.args[0] === "test:repo-truth",
      ).changedSince,
    ],
    [want, undefined],
  );
  check(
    "XW3 an excluded workspace is dropped from the lane; the default stays api only",
    [
      lane(planTurboCalls({ scope: AFF([WEB]), splitJest: false, excluded: [WEB], repoTruth })),
      lane(planTurboCalls({ scope: AFF([WEB]), splitJest: false })),
    ],
    [
      [["test:repo-truth", "--filter=@routeflow/api", "--filter=@routeflow/mobile"]],
      [["test:repo-truth", "--filter=@routeflow/api"]],
    ],
  );
}

// FS: a spec that reads its OWN workspace's source by fs path (a source pin) is invisible to `jest --changedSince`, which
// follows imports. A fast push that changed only the file it reads reported green while the pin was red (#4108). The fast
// plan now adds a `--runTestsByPath` call for every such spec whose read file (or directory) the diff touched.
{
  const PAGE = "apps/web/app/(dashboard)/products/page.tsx";
  const PIN = "app/(dashboard)/products/pin.static.test.ts";
  const readers = {
    "apps/web": [
      { spec: PIN, reads: [PAGE, "apps/web/lib/api/"] },
      { spec: "app/other/other.test.ts", reads: ["apps/web/app/other/x.tsx"] },
    ],
    "apps/mobile": [{ spec: "__tests__/m.test.ts", reads: ["apps/mobile/lib/a.ts"] }],
    "apps/api": [{ spec: "src/a.spec.ts", reads: ["apps/api/src/x.ts"] }],
  };
  const sel = (files) => selectFsReadSpecs({ files, readers });
  check("FS1 a changed file a spec reads selects that spec and no other", sel([PAGE]).specs, {
    "apps/web": [PIN],
  });
  check(
    "FS2 a changed file under a directory a spec reads selects it",
    sel(["apps/web/lib/api/customers.ts"]).specs,
    { "apps/web": [PIN] },
  );
  check("FS3 an unrelated file selects nothing", sel(["apps/web/lib/other.ts"]).specs, {});
  check(
    "FS3b a changed spec is not selected here (changedSince already runs it); a docs diff selects nothing",
    [sel([`apps/web/${PIN}`]).specs, sel(["docs/a.md"]).specs],
    [{}, {}],
  );
  const all = sel(null);
  check(
    "FS4 a diff that cannot be computed selects every spec, with a fail-closed line",
    [all.specs, /fail closed/.test(all.line ?? "")],
    [
      {
        "apps/web": [PIN, "app/other/other.test.ts"],
        "apps/mobile": ["__tests__/m.test.ts"],
        "apps/api": ["src/a.spec.ts"],
      },
      true,
    ],
  );
  check(
    "FS5 the line names how many specs run and why",
    [/1 spec/.test(sel([PAGE]).line ?? ""), sel(["docs/a.md"]).line],
    [true, null],
  );

  const wsList = loadWorkspaces(ROOT);
  const plan = (over = {}) =>
    planFsReadSpecs({
      fast: true,
      files: [PAGE, "apps/mobile/lib/a.ts", "apps/api/src/x.ts"],
      scope: AFF([WEB, "@routeflow/mobile", API, "@routeflow/pricing"]),
      excluded: [],
      readers,
      workspaces: wsList,
      ...over,
    });
  check(
    "FS6 FAST selects per workspace, api included (#4108: its tree scanners are not reached by --changedSince)",
    plan().specs,
    {
      "apps/web": [PIN],
      "apps/mobile": ["__tests__/m.test.ts"],
      "apps/api": ["src/a.spec.ts"],
    },
  );
  check(
    "FS6b an api -script or .db spec is never planned by path (its own lanes run it), a unit spec is",
    planFsReadSpecs({
      fast: true,
      files: ["apps/api/src/x.ts"],
      scope: AFF([API]),
      excluded: [],
      readers: {
        "apps/api": [
          { spec: "src/a.spec.ts", reads: ["apps/api/src/x.ts"] },
          { spec: "src/b-script.spec.ts", reads: ["apps/api/src/x.ts"] },
          { spec: "src/c.db.spec.ts", reads: ["apps/api/src/x.ts"] },
        ],
      },
      workspaces: wsList,
    }).specs,
    { "apps/api": ["src/a.spec.ts"] },
  );
  check(
    "FS7 a workspace outside the affected scope, or excluded, is dropped",
    [
      plan({ scope: AFF([WEB, "@routeflow/pricing"]) }).specs,
      plan({ excluded: ["@routeflow/mobile"] }).specs,
    ],
    [{ "apps/web": [PIN] }, { "apps/web": [PIN], "apps/api": ["src/a.spec.ts"] }],
  );
  check(
    "FS8 outside FAST nothing is planned (CI, master and FULL_VERIFY are byte-identical to before)",
    [plan({ fast: false }).specs, plan({ fast: false }).line],
    [null, null],
  );
  check(
    "FS9 a FULL scope keeps every workspace's selection; null files fails closed",
    [
      Object.keys(plan({ scope: { mode: "full", reason: "x" } }).specs),
      Object.keys(plan({ files: null }).specs),
    ],
    [
      ["apps/web", "apps/mobile", "apps/api"],
      ["apps/web", "apps/mobile", "apps/api"],
    ],
  );

  // FS15 (#4108): a scanner that walks a tree and filters by file KIND reads every file of that kind.
  const kindReaders = {
    "apps/api": [
      { spec: "src/dto.spec.ts", reads: [], kinds: [".dto.ts"] },
      { spec: "src/ctl.spec.ts", reads: [], kinds: [".controller.ts"] },
    ],
  };
  const kindSel = (files) => selectFsReadSpecs({ files, readers: kindReaders }).specs;
  check(
    "FS15 a changed file of a kind a scanner filters by selects it; another kind, another workspace's file and a spec of that name do not",
    [
      kindSel(["apps/api/src/p/dto/a.dto.ts"]),
      kindSel(["apps/api/src/p/p.controller.ts"]),
      kindSel(["apps/api/src/p/p.service.ts"]),
      kindSel(["apps/web/lib/a.dto.ts"]),
      kindSel(["apps/api/src/p/a.dto.spec.ts"]),
    ],
    [{ "apps/api": ["src/dto.spec.ts"] }, { "apps/api": ["src/ctl.spec.ts"] }, {}, {}, {}],
  );

  const base = planTurboCalls({ scope: AFF([WEB]), splitJest: false, fast: true });
  const withFs = planTurboCalls({
    scope: AFF([WEB]),
    splitJest: false,
    fast: true,
    fsRead: { "apps/web": [PIN] },
  });
  check(
    "FS10 FAST appends one by-path jest call per workspace; the existing calls are untouched",
    [withFs.calls.slice(0, base.calls.length), withFs.calls.slice(base.calls.length)],
    [
      base.calls,
      [
        {
          fsRead: true,
          cwd: "apps/web",
          argv: ["jest", "--passWithNoTests", "--runTestsByPath", PIN],
        },
      ],
    ],
  );
  // FS10b (#4116 review): the by-path call gets a worker cap (jest otherwise starts one worker per core: 19 on a
  // 19-core PC, as fast as 4 with far more memory), JEST_MAX_WORKERS honoured, and every flag BEFORE the paths.
  const byPath = { fsRead: true, argv: ["jest", "--passWithNoTests", "--runTestsByPath", PIN] };
  const at = (argv) => argv.indexOf("--runTestsByPath");
  check(
    "FS10b the by-path call is capped: --maxWorkers=4 by default, JEST_MAX_WORKERS honoured, a bad value falls back, the flag sits before the paths",
    [
      pinArgv(byPath, undefined),
      pinArgv(byPath, "2"),
      pinArgv(byPath, "50%"),
      pinArgv(byPath, "0"),
      pinArgv(byPath, "abc"),
      pinArgv(byPath, "--runInBand"),
      FS_READ_DEFAULT_WORKERS,
      at(pinArgv(byPath, "2")) - pinArgv(byPath, "2").indexOf("--maxWorkers=2"),
    ],
    [
      ["jest", "--passWithNoTests", "--maxWorkers=4", "--runTestsByPath", PIN],
      ["jest", "--passWithNoTests", "--maxWorkers=2", "--runTestsByPath", PIN],
      ["jest", "--passWithNoTests", "--maxWorkers=50%", "--runTestsByPath", PIN],
      ["jest", "--passWithNoTests", "--maxWorkers=4", "--runTestsByPath", PIN],
      ["jest", "--passWithNoTests", "--maxWorkers=4", "--runTestsByPath", PIN],
      ["jest", "--passWithNoTests", "--maxWorkers=4", "--runTestsByPath", PIN],
      "4",
      1,
    ],
  );
  const pinCall = { pins: true, argv: ["jest", "--runInBand", "--", PIN] };
  check(
    "FS10c the api pin call (already --runInBand) and a call that is not by-path are returned untouched",
    [pinArgv(pinCall, "2"), pinArgv({ fsRead: true, argv: ["jest", "x"] }, "2")],
    [pinCall.argv, ["jest", "x"]],
  );
  check(
    "FS11 without fsRead, and in a non-fast plan, the calls are byte-identical to before",
    [
      planTurboCalls({ scope: AFF([WEB]), splitJest: false, fast: true, fsRead: null }).calls,
      planTurboCalls({ scope: AFF([WEB]), splitJest: false, fsRead: { "apps/web": [PIN] } }).calls,
    ],
    [base.calls, planTurboCalls({ scope: AFF([WEB]), splitJest: false }).calls],
  );

  // The real repo: the detector finds the source pin that went unrun in #4108, and the plan selects it.
  const real = findSameWorkspaceReaders(ROOT);
  const tier = (real["apps/web"] ?? []).find((s) =>
    /tier-ladder-wiring\.static\.test\.ts$/.test(s.spec),
  );
  check(
    "FS12 the detector derives the products source pin: it reads both product pages and EditableNumber",
    tier?.reads,
    [
      "apps/web/app/(dashboard)/products/[id]/EditableNumber.tsx",
      "apps/web/app/(dashboard)/products/[id]/page.tsx",
      "apps/web/app/(dashboard)/products/page.tsx",
    ],
  );
  const realPlan = (file) =>
    planFsReadSpecs({
      fast: true,
      files: [file],
      scope: AFF([WEB, "@routeflow/pricing"]),
      excluded: [],
      readers: real,
      workspaces: wsList,
    }).specs;
  check(
    "FS13 (#4108) an edit to ONLY a product page selects the pin that reads it",
    [
      (realPlan("apps/web/app/(dashboard)/products/[id]/page.tsx")["apps/web"] ?? []).includes(
        tier?.spec,
      ),
      (realPlan("apps/web/app/(dashboard)/products/page.tsx")["apps/web"] ?? []).includes(
        tier?.spec,
      ),
    ],
    [true, true],
  );
  const realApi = (file) =>
    planFsReadSpecs({
      fast: true,
      files: [file],
      scope: AFF([API]),
      excluded: [],
      readers: real,
      workspaces: wsList,
    }).specs["apps/api"] ?? [];
  check(
    "FS17 (#4108) a DTO diff selects the DTO scanner and a controller diff selects the permission scanner, by path",
    [
      realApi("apps/api/src/products/dto/update-product.dto.ts").includes(
        "src/common/money-dto-null.spec.ts",
      ),
      realApi("apps/api/src/products/products.controller.ts").includes(
        "src/auth/permissions/permission-coverage.spec.ts",
      ),
      realApi("apps/api/src/audit/audit-actions.constant.ts").length,
    ],
    [true, true, 0],
  );

  // FS14: the detector's shapes, on a throwaway workspace tree (never the real repo).
  const fx = mkdtempSync(join(tmpdir(), "fs-readers-"));
  try {
    const put = (rel, text) => {
      mkdirSync(dirname(join(fx, rel)), { recursive: true });
      writeFileSync(join(fx, rel), text);
    };
    put("package.json", JSON.stringify({ workspaces: ["apps/*"] }));
    put("apps/w/package.json", JSON.stringify({ name: "@fx/w" }));
    put("apps/w/app/x/page.tsx", "export {};\n");
    put("apps/w/app/x/[id]/page.tsx", "export {};\n");
    put("apps/w/lib/util.ts", "export {};\n");
    put("apps/w/lib/other.ts", "export {};\n");
    put("apps/other/package.json", JSON.stringify({ name: "@fx/other" }));
    put("apps/other/lib/o.ts", "export {};\n");
    // join(__dirname, ...), a variable root + a literal file name, a path under the workspace root, a directory read
    put(
      "apps/w/app/x/a.test.ts",
      'const fs = require("fs"); const path = require("path");\n' +
        'fs.readFileSync(path.join(__dirname, "[id]/page.tsx"), "utf8");\n' +
        "const dir = __dirname;\n" +
        'fs.readFileSync(path.join(dir, "page.tsx"), "utf8");\n' +
        'fs.readFileSync(path.join(process.cwd(), "lib/util.ts"), "utf8");\n',
    );
    // reads nothing: an import alias, a literal that is not on disk, and a comment naming a real file
    put(
      "apps/w/app/x/b.test.ts",
      'import { x } from "@/lib/other";\n' +
        '// fs.readFileSync("lib/other.ts")\n' +
        'const msg = "see lib/missing.ts";\n' +
        "export {};\n",
    );
    // an fs read but only of another workspace and of itself: nothing in its own workspace
    put(
      "apps/w/app/x/c.test.ts",
      'const fs = require("fs");\nfs.readFileSync(require("path").join(__dirname, "../../../../other/lib/o.ts"));\n' +
        "fs.readFileSync(__filename);\n",
    );
    // a scanner of its own directory
    put(
      "apps/w/app/x/d.test.ts",
      'const fs = require("fs");\nfs.readdirSync(__dirname);\nexport {};\n',
    );
    const got = findSameWorkspaceReaders(fx)["apps/w"] ?? [];
    check(
      "FS14 the detector reads join(__dirname|cwd, ...), a literal beside a variable dir and a scanned directory; an alias, a missing path and a comment name nothing",
      got.map((s) => [s.spec, s.reads]),
      [
        [
          "app/x/a.test.ts",
          ["apps/w/app/x/[id]/page.tsx", "apps/w/app/x/page.tsx", "apps/w/lib/util.ts"],
        ],
        ["app/x/d.test.ts", ["apps/w/app/x/"]],
      ],
    );
  } finally {
    rmSync(fx, { recursive: true, force: true });
  }

  // FS16: the kinds a tree scanner filters by, on a throwaway tree: an endsWith filter, a regex in an imported helper;
  // a kind merely named inside a path string, and a spec that does not walk a tree, name none.
  const fk = mkdtempSync(join(tmpdir(), "fs-kinds-"));
  try {
    const put = (rel, text) => {
      mkdirSync(dirname(join(fk, rel)), { recursive: true });
      writeFileSync(join(fk, rel), text);
    };
    put("package.json", JSON.stringify({ workspaces: ["apps/*"] }));
    put("apps/w/package.json", JSON.stringify({ name: "@fx/w" }));
    put(
      "apps/w/src/a.spec.ts",
      'const fs = require("fs");\nconst all = fs.readdirSync(__dirname).filter((f) => f.endsWith(".dto.ts"));\n',
    );
    put("apps/w/src/b.spec.ts", 'import { handlers } from "./disc";\nhandlers();\nexport {};\n');
    put(
      "apps/w/src/disc.ts",
      'const fs = require("fs");\nexport const handlers = () => fs.readdirSync(".").filter((n) => /\\.controller\\.ts$/.test(n));\n',
    );
    put(
      "apps/w/src/c.spec.ts",
      'const fs = require("fs");\nfs.readFileSync("src/sales/sales.module.ts", "utf8");\n',
    );
    put("apps/w/src/d.spec.ts", 'const x = ".service.ts";\nexport {};\n');
    put("apps/w/src/sales/sales.module.ts", "export {};\n");
    const kinds = Object.fromEntries(
      (findSameWorkspaceReaders(fk)["apps/w"] ?? []).map((s) => [s.spec, s.kinds]),
    );
    check(
      "FS16 the detector reads kinds from an endsWith filter and from an imported helper's regex; a path string and a non-scanner name none",
      kinds,
      {
        "src/a.spec.ts": [".dto.ts"],
        "src/b.spec.ts": [".controller.ts"],
        "src/c.spec.ts": [],
      },
    );
  } finally {
    rmSync(fk, { recursive: true, force: true });
  }
}
// SA-1250 RF_VERIFY_LANE: one pure planner input. Unset = byte-identical to master (T6, P5);
// "static" = check-types + lint only (the `chain` lane), never a jest, pin or fs-read call.
{
  const base = { scope: FULL, excluded: [CONTROL], splitJest: true };
  const FROZEN_PRE_LANE_PLAN = JSON.stringify({
    calls: [
      { jest: false, args: ["check-types", "lint", NEG] },
      { jest: true, args: ["test", "test:repo-truth", NEG] },
    ],
    note: null,
  });
  check(
    "LN1 T6/P5: lane unset or empty plans byte-identically to the pre-lane planner",
    [
      JSON.stringify(planTurboCalls({ ...base, lane: undefined })),
      JSON.stringify(planTurboCalls({ ...base, lane: "" })),
    ],
    // L1 (R-24): a frozen copy of the pre-lane plan, not the same function's output
    [FROZEN_PRE_LANE_PLAN, FROZEN_PRE_LANE_PLAN],
  );
  check(
    "LN2 static, FULL split: only the check-types + lint call, negative filter kept",
    planTurboCalls({ ...base, lane: "static" }).calls,
    [{ jest: false, args: ["check-types", "lint", NEG] }],
  );
  check(
    "LN3 static, FULL unsplit: the bundled call loses its test tasks",
    planTurboCalls({ ...base, splitJest: false, lane: "static" }).calls,
    [{ jest: false, args: ["check-types", "lint", NEG] }],
  );
  const aff = {
    scope: { mode: "scoped", workspaces: ["@routeflow/api"], changed: [] },
    excluded: [],
    splitJest: true,
  };
  check(
    "LN4 static, AFFECTED: no jest call and no repo-truth tripwire",
    planTurboCalls({ ...aff, lane: "static" }).calls,
    [{ jest: false, args: ["check-types", "lint", "--filter=@routeflow/api"] }],
  );
  check(
    "LN5 an unknown lane name is refused, never silently planned as full",
    (() => {
      try {
        planTurboCalls({ ...base, lane: "bogus" });
        return "no throw";
      } catch (e) {
        return /RF_VERIFY_LANE/.test(String(e.message));
      }
    })(),
    true,
  );
}
// M2 (R-24): RF_VERIFY_LANE is CI-only. A stray export in a developer shell must not turn a push into a
// lint-and-tsc-only "verified" pass.
check(
  "LN6 laneRefusal: a lane without CI is refused, with CI or no lane it is not",
  [laneRefusal("static", {}) !== null, laneRefusal("static", { CI: "1" }), laneRefusal("", {})],
  [true, null, null],
);
check(
  "LN7 the pre-push hook unsets RF_VERIFY_LANE next to RF_VERIFY_MODE",
  /unset RF_VERIFY_LANE/.test(readFileSync(join(ROOT, ".husky", "pre-push"), "utf8")),
  true,
);
check(
  "LN8 cleanVerifyEnv drops an ambient RF_VERIFY_LANE (it is a verify knob)",
  Object.keys(cleanVerifyEnv({ RF_VERIFY_LANE: "static", KEEP_ME: "1" })),
  ["KEEP_ME"],
);
// R-28 M1: pin the wiring. Deleting the laneRefusal call from main() leaves LN6-LN8 green, so run the real entry point.
{
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "verify-turbo.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...cleanVerifyEnv(), RF_VERIFY_LANE: "static" },
  });
  check(
    "LN9 verify-turbo main() refuses RF_VERIFY_LANE without CI (exit 1, is CI-only)",
    [r.status, /is CI-only/.test(r.stderr)],
    [1, true],
  );
}
// ---- FF: local pre-push fail-fast (SA-1251 F3). One switch, RF_VERIFY_FAIL_FAST=1, exported by the hook. ----
{
  const calls = [
    { args: ["check-types", "lint"] },
    { args: ["test"] },
    { args: ["test:repo-truth"] },
  ];
  const run = (statuses, failFast) => {
    const started = [];
    const ran = [];
    const i = { n: 0 };
    return executePlan(
      calls,
      (c) => {
        started.push(c.args[0]);
        return statuses[i.n++];
      },
      ran,
      failFast,
    ).then((status) => ({ status, started, ran }));
  };
  check(
    "FF1 isFailFast is on only for exactly 1",
    [{}, { RF_VERIFY_FAIL_FAST: "0" }, { RF_VERIFY_FAIL_FAST: "1" }].map(isFailFast),
    [false, false, true],
  );
  check("FF2 T2/P1 fail-fast: call 1 fails, jest never starts", await run([1, 0, 0], true), {
    status: 1,
    started: ["check-types"],
    ran: [1],
  });
  check(
    "FF3 T5/P3 unset: every call still runs, first non-zero is the status",
    await run([1, 0, 3], false),
    {
      status: 1,
      started: ["check-types", "test", "test:repo-truth"],
      ran: [1, 0, 3],
    },
  );
  check(
    "FF3b fail-fast, a null (signal) status stops the run and is a failure",
    await run([null, 0, 0], true),
    {
      status: 1,
      started: ["check-types"],
      ran: [null],
    },
  );
  check("FF3c fail-fast, all green runs every call", (await run([0, 0, 0], true)).ran, [0, 0, 0]);
  check(
    "FF4 T6/P2 a stopped run is never a pass",
    [isPositiveGreen([1], 3), isPositiveGreen([0], 3), isPositiveGreen([0, 0, 0], 3)],
    [false, false, true],
  );
  check("FF5 stopped calls are listed as not run, naming the task", notRunLines(calls, [1]), [
    "verify: test: not run (stopped after check-types lint)",
    "verify: test:repo-truth: not run (stopped after check-types lint)",
  ]);
  check("FF5b nothing is listed when every call ran", notRunLines(calls, [0, 0, 0]), []);
  // W-1416: a pins / fsRead call has argv and cwd, no args; callTasks used to throw on it.
  const pinCall = { pins: true, cwd: "apps/api", argv: ["jest", "--", "a.spec.ts"] };
  const fsCall = {
    fsRead: true,
    cwd: "apps/web",
    argv: ["jest", "--runTestsByPath", "a.test.tsx"],
  };
  const thrown = (fn) => {
    try {
      return fn();
    } catch (e) {
      return `threw: ${e.message}`;
    }
  };
  check(
    "FF5c W-1416 a call without args is listed with a real label, no throw",
    thrown(() => notRunLines([{ args: ["lint"] }, pinCall, fsCall], [1])),
    [
      "verify: pin specs (apps/api): not run (stopped after lint)",
      "verify: fs-read specs (apps/web): not run (stopped after lint)",
    ],
  );
  check(
    "FF5d W-1416 the failing call is named when it has no args, never 'failing task unknown'",
    failFastReport(tmpdir(), Date.now() + 60_000, [{ args: ["lint"] }, pinCall], [0, 1]),
    ["FAILED: pin specs (apps/api) (its jest output is above)"],
  );
  const kinds = [false, true].flatMap((fast) =>
    [FULL, AFF(["@routeflow/web"])].flatMap((scope) => {
      const fsRead = { "apps/web": ["a.test.tsx"] };
      return planTurboCalls({ scope, splitJest: true, fast, pins: { pins: true }, fsRead }).calls;
    }),
  );
  check(
    "FF5e W-1416 every call kind the real plan can produce has a label",
    thrown(() => [...kinds, PHASE0_PREBUILD].filter((c) => !callTasks(c).trim()).length),
    0,
  );
  const split = planTurboCalls({ scope: { mode: "full" }, splitJest: true });
  check(
    "FF6 T3 the split plan is check-types+lint, then jest",
    split.calls.map((c) => c.args[0]),
    ["check-types", "test"],
  );
  check(
    "FF6b T5 the unsplit plan is one bundled call",
    planTurboCalls({ scope: { mode: "full" }, splitJest: false }).calls.map((c) => c.args),
    [["check-types", "lint", "test", "test:repo-truth"]],
  );
  const on = { RF_VERIFY_FAIL_FAST: "1" };
  check("FF7 T5/P3 phase 0 is off without the switch", phase0Call(split.calls, { env: {} }), null);
  check(
    "FF7b T1 phase 0 is lint with the plan's filters, full scope",
    phase0Call(split.calls, { env: on }),
    { jest: false, args: ["lint", "--filter=!@routeflow/api"] },
  );
  check(
    "FF7c phase 0 keeps a scoped plan's filters",
    phase0Call(
      planTurboCalls({ scope: { mode: "scoped", workspaces: ["@routeflow/web"] }, splitJest: true })
        .calls,
      { env: on },
    ),
    {
      jest: false,
      args: ["lint", "--filter=@routeflow/web"],
    },
  );
  check(
    "FF7d T8 fast mode plans phase 0 the same way",
    phase0Call(planTurboCalls({ scope: { mode: "full" }, fast: true }).calls, { env: on }),
    { jest: false, args: ["lint", "--filter=!@routeflow/api"] },
  );
  check(
    "FF7e a caller that holds the slot gets no phase 0 (lint runs inside it)",
    phase0Call(split.calls, { env: { ...on, RF_HEAVY_SLOT_TOKEN: "t" } }),
    null,
  );
  check(
    "FF7f an over-2GB workspace keeps its lint in the slot (full scope: a negative filter)",
    phase0Call(split.calls, { env: on, heavy: { "@routeflow/web": "2.5 GB" } }),
    {
      jest: false,
      args: ["lint", "--filter=!@routeflow/web"],
    },
  );
  check(
    "FF7g an over-2GB workspace is dropped from a scoped list; none left is no phase 0",
    [
      phase0Call([{ args: ["check-types", "lint", "--filter=@a", "--filter=@b"] }], {
        env: on,
        heavy: { "@a": "3 GB" },
      }),
      phase0Call([{ args: ["check-types", "lint", "--filter=@a"] }], {
        env: on,
        heavy: { "@a": "3 GB" },
      }),
    ],
    [{ jest: false, args: ["lint", "--filter=@b"] }, null],
  );
  check(
    "FF8 --summarize is added only when asked",
    [buildTurboFlags("", false), buildTurboFlags("", true)],
    [
      ["--concurrency=2", "--continue=dependencies-successful"],
      ["--concurrency=2", "--continue=dependencies-successful", "--summarize"],
    ],
  );
  check(
    "FF9 tailLines keeps the last 40 lines",
    [
      tailLines(Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n") + "\n").split("\n")
        .length,
      tailLines("a\nb\n"),
    ],
    [40, "a\nb"],
  );
  const summary = {
    tasks: [
      {
        taskId: "@routeflow/web#lint",
        task: "lint",
        directory: "apps/web",
        logFile: "apps/web/.turbo/turbo-lint.log",
        execution: { exitCode: 1 },
      },
      { taskId: "@routeflow/api#lint", task: "lint", execution: { exitCode: 0 } },
      { taskId: "@routeflow/ui#lint", task: "lint", execution: {} },
    ],
  };
  check("FF10 failedTasks lists only non-zero exits", failedTasks(summary), [
    { taskId: "@routeflow/web#lint", logFile: "apps/web/.turbo/turbo-lint.log" },
  ]);
  const ffRoot = mkdtempSync(join(tmpdir(), "ff-"));
  try {
    check("FF11 T7 no run summary: one line, no throw", failureReport(ffRoot, 0), [
      "verify: failing task unknown; see the output above",
    ]);
    mkdirSync(join(ffRoot, ".turbo", "runs"), { recursive: true });
    mkdirSync(join(ffRoot, "apps", "web", ".turbo"), { recursive: true });
    writeFileSync(join(ffRoot, ".turbo", "runs", "r.json"), JSON.stringify(summary));
    writeFileSync(
      join(ffRoot, "apps", "web", ".turbo", "turbo-lint.log"),
      Array.from({ length: 60 }, (_, i) => `e${i}`).join("\n") + "\n",
    );
    const rep = failureReport(ffRoot, 0);
    check(
      "FF12 T1/T4/P5 a summary names the task and tails 40 lines of its log",
      [rep[0], rep[1].split("\n").length, rep[1].split("\n")[39]],
      ["FAILED: @routeflow/web#lint", 40, "e59"],
    );
    check(
      "FF13 a summary older than the call is not used",
      failureReport(ffRoot, Date.now() + 60_000),
      ["verify: failing task unknown; see the output above"],
    );
  } finally {
    rmSync(ffRoot, { recursive: true, force: true });
  }
  const hook = readFileSync(join(ROOT, ".husky", "pre-push"), "utf8");
  check(
    "FF14 the hook exports the switch next to RF_VERIFY_MODE",
    /export RF_VERIFY_FAIL_FAST=1/.test(hook),
    true,
  );
  const vt = readFileSync(join(ROOT, "scripts", "verify-turbo.mjs"), "utf8");
  check(
    "FF15 P3 verify-turbo reads the switch only through isFailFast(process.env)",
    /isFailFast\(process\.env\)/.test(vt) && !/RF_VERIFY_FAIL_FAST\s*\?\?\s*"1"/.test(vt),
    true,
  );
  check(
    "FF16 P4 phase 0 runs before the heavy slot is taken",
    vt.indexOf("phase0Call(") > 0 && vt.indexOf("phase0Call(") < vt.indexOf("withHeavySlot({"),
    true,
  );
  check(
    "FF18 M1 phase 0 builds the packages (not the apps) before it lints, so a cold tree has the types scanning needs",
    [
      PHASE0_PREBUILD.args,
      vt.includes("turbo(PHASE0_PREBUILD.args)) || (await turbo(phase0.args)"),
    ],
    [["build", "--filter=./packages/*"], true],
  );
  check(
    "FF19 H1 a spawned fixture never inherits the hook's switch",
    Object.keys(cleanVerifyEnv({ ...scrubbedGitEnv(), RF_VERIFY_FAIL_FAST: "1" })).includes(
      "RF_VERIFY_FAIL_FAST",
    ),
    false,
  );
  check(
    "FF17 the split follows the switch",
    /splitJest: Boolean\(JEST_MAX_WORKERS\) \|\| failFast/.test(vt),
    true,
  );
}
console.log(`verify-turbo self-test: ${total - failures} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
