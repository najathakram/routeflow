#!/usr/bin/env node
// The turbo step of `npm run verify`: check-types + lint + Jest (+ the api repo-truth tripwire).
//
// Affected scope is the DEFAULT on a non-master branch (scripts/lib/verify-scope.mjs): only the
// workspaces the diff reaches are checked, printed as "AFFECTED SCOPE: <workspaces>". master,
// CI, a detached HEAD, an uncomputable diff, a diff that touches a file feeding every workspace,
// and FULL_VERIFY=1 (the coordinator's landing run — the only override) run every workspace.
// A workspace whose campaign report is missing/partial/stale (`campaign-check --print-stale`) is
// added to a scoped run so its tests execute — see scripts/lib/verify-scope.mjs `withStale`.
// CI's full run is the authority.
//
// FAST VERIFY (owner ruling 2026-10-10, "Fast local check, full in CI"): when the pre-push hook has
// exported RF_VERIFY_MODE=fast (scripts/verify-mode.mjs decides: not CI, not master/detached,
// FULL_VERIFY unset) the plan keeps check-types + lint for the affected scope but runs Jest with
// `--changedSince=<merge-base with origin/master>` — only the tests related to the diff. The two
// always-run tripwires stay FULL (`@routeflow/pricing` tests, api `test:repo-truth`). CI, master,
// FULL_VERIFY=1 and a bare `npm run verify` (no RF_VERIFY_MODE) are byte-identical to before. See
// `planTurboCalls({ fast })`, `argvForCall` and `chooseRunMode` below.
// `--changedSince` follows imports, not file reads, so a source pin (a spec that reads a page's text with fs) would not
// run when only that page changed: FAST also runs, by path, every non-api spec whose read file the diff touched
// (`planFsReadSpecs`, derived by `findSameWorkspaceReaders`; #4108).
import { execFileSync } from "node:child_process";
import { cpus as osCpus, freemem, totalmem } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { spawnAsync, withHeavySlot } from "./lib/heavy-slot.mjs";
import { RESULT_FILE_ENV, clearStage, stageRun } from "./lib/verify-result.mjs";
import {
  FAST_VERIFY_BANNER,
  REPO_WIDE_PINS,
  SCRIPT_SPEC_PATTERN,
  changedFilesSince,
  currentBranch,
  decideScope,
  fastStampLine,
  isFastMode,
  isStaticMode,
  prScopeInput,
  STATIC_NOT_PROOF_LINE,
  STATIC_VERIFY_BANNER,
  loadScriptSpecs,
  loadWorkspaces,
  mergeBaseSha,
  repoPinsNeeded,
  selectFsReadSpecs,
  selectScriptSpecs,
  wantsFastVerify,
} from "./lib/verify-scope.mjs";
import { prismaPreflight } from "./lib/prisma-fresh.mjs";
import {
  PHASE0_PREBUILD,
  failFastReport,
  failureReport,
  isFailFast,
  notRunLines,
  phase0Call,
} from "./lib/verify-fail-fast.mjs";
import { createRequire } from "node:module";

const { workspacesWithScript, findCrossWorkspaceSpecs, findSameWorkspaceReaders } = createRequire(
  import.meta.url,
)("./lib/cross-workspace-specs.cjs");

/**
 * The api `-script` specs that read another workspace, as { file, reads } (derived, never hand-kept). The api unit
 * and repo-truth lanes skip `-script` specs (they run serially), so these reach a fast push only through the pins
 * call: `planPins` selects one when the diff touches a directory it reads.
 */
export function loadCrossScriptSpecs(root) {
  return (findCrossWorkspaceSpecs(root)["apps/api"] ?? [])
    .filter((s) => s.spec.endsWith("-script.spec.ts"))
    .map((s) => ({ file: s.spec, reads: s.reads }));
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Worker/concurrency caps (owner incident, 2026-09-22: an unbounded verify hit the Mac mini's
 * memory kill line in ~2 minutes — pressure 4, free 21%, swap 11.6 GB, load 17, 21-22 live
 * worker processes measured directly, not the naively-derived 18). Both env vars default to
 * exactly today's values — UNSET reproduces the prior behaviour byte-for-byte (same
 * `--concurrency=2`, same single bundled `check-types lint test` invocation, no passthrough
 * args at all), so CI (which sets neither) is bit-for-bit unchanged. See `buildTurboFlags` /
 * `jestPassthrough` below and their pins in `verify-turbo.self-test.mjs`.
 *
 * `JEST_MAX_WORKERS` was already being told to lanes tonight as the fix for exactly this
 * incident — nothing actually read it (jest has no such env var; this script read no env var
 * at all). This makes that belief true: forwarded to jest via `turbo run test -- --maxWorkers=N`
 * passthrough args, which turbo appends to the underlying `jest`/`jest --config ...` script of
 * EVERY task it runs in that invocation. `check-types` (tsc) and `lint` (eslint) do not
 * understand `--maxWorkers`, so `test`/`test:repo-truth` are NEVER in the same invocation as
 * `check-types`/`lint` once this is set — see `turboJest` vs `turbo` and their call sites below.
 *
 * RECOVERY, if a verify spikes memory again: killing only the jest worker processes is NOT
 * enough and looks like it worked while it doesn't — `--continue=dependencies-successful`
 * means turbo reads a killed task as one more failed task and, by design, moves on to the NEXT
 * task in the graph, spawning fresh jest workers seconds later (pressure drops, then ramps
 * straight back up). Kill the WHOLE tree — the root `npx turbo` process and every descendant
 * (Windows: `taskkill /T /F` on the npm/turbo parent's PID; Unix: the process group) — never
 * just the jest leaves. A live kill-mid-run process test would be slow, timing-sensitive and
 * platform-divergent for a fact this comment states outright; `verify-turbo.self-test.mjs`'s
 * SP-CONTINUE case instead pins that `--continue=dependencies-successful` — the flag this
 * recovery note depends on — is never silently dropped, which is the property that actually
 * matters and the one a code change could accidentally break.
 */
export function buildTurboFlags(verifyConcurrency, summarize = false) {
  const flags = [`--concurrency=${verifyConcurrency || "2"}`, "--continue=dependencies-successful"];
  return summarize ? [...flags, "--summarize"] : flags;
}

/** `[]` (byte-identical to no passthrough at all) when unset; `["--", "--maxWorkers=<n>"]`
 *  when set — the `--` must be the LAST thing before it on the argv, after every turbo flag.
 *  FAST VERIFY adds `--changedSince=<sha> --passWithNoTests` (jest-only flags: a workspace with no
 *  related test must pass, not exit 1 "No tests found"); `changedSince` must be a 40-hex sha. */
export function jestPassthrough(jestMaxWorkers, changedSince) {
  const flags = [];
  if (jestMaxWorkers) flags.push(`--maxWorkers=${jestMaxWorkers}`);
  if (changedSince) {
    if (!/^[0-9a-f]{40}$/.test(changedSince)) {
      throw new Error(
        `verify: refusing a non-sha --changedSince base ${JSON.stringify(String(changedSince).slice(0, 60))}`,
      );
    }
    flags.push(`--changedSince=${changedSince}`, "--passWithNoTests");
  }
  return flags.length ? ["--", ...flags] : [];
}

/** Pure argv builder (no spawn) so a self-test can assert the exact command line for every
 *  branch below without actually running turbo. */
export function buildArgv(args, turboFlags, passthrough = []) {
  return ["turbo", "run", ...args, ...turboFlags, ...passthrough];
}

/**
 * VERIFY_EXCLUDE (lead ruling 2026-10-01): a comma-separated list of workspace names that THIS run
 * does not verify because CI verifies them in their OWN job (`.github/workflows/control.yml` for
 * `@routeflow/control`). ci.yml's Verify step sets it; developers do NOT, so a local FULL_VERIFY
 * and the pre-push affected scope still run control.
 *
 * ALLOW-LIST, not a free list: only EXACTLY the names in `VERIFY_EXCLUDE_ALLOWED` are accepted and
 * anything else is REFUSED LOUDLY (a thrown Error, `main()` exits 1 before any turbo call), so a
 * later ci.yml edit, a typo or a hostile value can never silently exclude api, web or anything else
 * from the shared Verify. Widening the list is a deliberate edit of this file (and its self-test).
 *
 * Pure. Trims each entry, drops empties and duplicates (first appearance wins). An allow-listed
 * name that is absent from `knownNames` (the workspace was removed) is dropped: nothing to exclude.
 * A non-string (the variable is unset) is `[]`.
 */
export const VERIFY_EXCLUDE_ALLOWED = Object.freeze(["@routeflow/control"]);
export function parseVerifyExclude(raw, knownNames) {
  if (typeof raw !== "string") return [];
  const known = knownNames ? new Set(knownNames) : null;
  const out = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (!name) continue;
    if (!VERIFY_EXCLUDE_ALLOWED.includes(name)) {
      throw new Error(
        `VERIFY_EXCLUDE may only name ${VERIFY_EXCLUDE_ALLOWED.join(", ")} (CI verifies that ` +
          `workspace in its own job); refusing ${JSON.stringify(name.slice(0, 60))}. Widening the ` +
          `allow-list is a deliberate edit of scripts/verify-turbo.mjs.`,
      );
    }
    if (known && !known.has(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** The one line printed when something is excluded; `null` (print nothing) when nothing is. */
export function excludedLine(excluded) {
  return excluded.length
    ? `EXCLUDED FROM THIS RUN (separate CI job): ${excluded.join(", ")}`
    : null;
}

const API_NAME = "@routeflow/api";

/**
 * Pure planner for every turbo call a run makes (no spawn, no env), so the self-test can assert the
 * exact argv for FULL/AFFECTED x unsplit/split x excluded/not. `splitJest` is "JEST_MAX_WORKERS is
 * set": check-types/lint and the jest tasks then go in separate invocations so the `--maxWorkers`
 * passthrough (`jest: true` calls) never reaches tsc/eslint. Returns `{ calls: [{ jest, args }], note }`
 * in execution order; the caller runs every call and exits with the first non-zero status.
 *
 * With `excluded` empty the calls are byte-identical to the pre-VERIFY_EXCLUDE ones.
 *  - FULL: turbo's "only negative filters = everything except those", so each call gets
 *    `--filter=!<name>` per excluded workspace.
 *  - AFFECTED: the selection already is a positive filter list, so excluded names are simply dropped
 *    from it (a negative filter next to positive ones would WIDEN the run, never narrow it). If no
 *    workspace is left that call is skipped; the api `test:repo-truth` tripwire is skipped only if
 *    api itself is excluded. `note` is set when no call is left at all.
 */
function planAll({
  scope,
  excluded = [],
  splitJest,
  fast = false,
  pins = null,
  fsRead = null,
  repoTruth: repoTruthNames = [API_NAME],
}) {
  const drop = new Set(excluded);
  if (fast) {
    return withFsRead(
      withPins(planFastCalls({ scope, drop, excluded, repoTruthNames }), pins, drop),
      fsRead,
    );
  }
  if (scope.mode === "full") {
    const negatives = excluded.map((name) => `--filter=!${name}`);
    return splitJest
      ? {
          calls: [
            { jest: false, args: ["check-types", "lint", ...negatives] },
            { jest: true, args: ["test", "test:repo-truth", ...negatives] },
          ],
          note: null,
        }
      : {
          calls: [
            { jest: false, args: ["check-types", "lint", "test", "test:repo-truth", ...negatives] },
          ],
          note: null,
        };
  }
  const filters = scope.workspaces.filter((w) => !drop.has(w)).map((w) => `--filter=${w}`);
  const calls = [];
  // Every workspace that defines test:repo-truth (the caller derives the names from the workspaces' package.json;
  // default api only) runs it on every affected push, whatever the diff touched.
  const repoTruth = repoTruthNames.filter((w) => !drop.has(w)).map((w) => "--filter=" + w);
  if (!splitJest) {
    if (filters.length)
      calls.push({ jest: false, args: ["check-types", "lint", "test", ...filters] });
    if (repoTruth.length) calls.push({ jest: false, args: ["test:repo-truth", ...repoTruth] });
  } else {
    if (filters.length) {
      calls.push({ jest: false, args: ["check-types", "lint", ...filters] });
      calls.push({ jest: true, args: ["test", ...filters] });
    }
    if (repoTruth.length) calls.push({ jest: true, args: ["test:repo-truth", ...repoTruth] });
  }
  return {
    calls,
    note: calls.length
      ? null
      : `nothing left to verify after the exclusions (${excluded.join(", ")}) — no turbo calls`,
  };
}

/**
 * SA-1250 `RF_VERIFY_LANE`: one pure input. Unset or empty = the plan above, byte-identical. "static" (the `chain`
 * CI lane) keeps only the tsc/eslint calls: no jest, pin or fs-read call, and the test tasks leave a bundled call.
 * The jest lanes are scripts/ci-lanes.mjs's; its parity job proves together they cover the single run.
 */
export function planTurboCalls(opts) {
  const lane = opts.lane ?? "";
  if (lane === "") return planAll(opts);
  if (lane !== "static") {
    throw new Error(`RF_VERIFY_LANE must be unset or "static" (got "${lane}")`);
  }
  const plan = planAll(opts);
  const calls = [];
  for (const c of plan.calls) {
    if (c.jest || c.pins || c.fsRead) continue;
    const args = c.args.filter((a) => a !== "test" && a !== "test:repo-truth");
    if (args.some((a) => !a.startsWith("--"))) calls.push({ ...c, args });
  }
  // The LOCAL static run (never CI's chain lane, whose jest lanes run these) appends the pin calls (*.pin.spec + named walkers).
  calls.push(...(opts.staticPins ?? []));
  return { ...plan, calls, note: calls.length ? null : plan.note };
}

/** Repo-scan specs a static push runs that are not named `*.pin.spec.ts` (REPO_WIDE_PINS adds the api walkers). */
export const STATIC_SCAN_SPECS = ["apps/api/src/common/no-bare-cron.spec.ts"];
const PIN_FILE_RE = /\.pin\.spec\.tsx?$/;
/** The jest path pattern for every pin spec of one workspace. */
export const PIN_SPEC_PATTERN = "\\.pin\\.spec\\.tsx?$";

/**
 * STATIC pins (B1 follow-up, lead 2026-12-01; #4724 went red in CI on pricing's no-hand-rolled-money-rounding, #4730
 * on api's fixture-git-env-scrub). A static push skips Jest, but these specs SCAN the repo (any workspace's files,
 * scripts/, hooks), so no affected-scope rule relates them to the diff: every one runs on every static push, one
 * jest call set per workspace, from that workspace. `pinFiles` is the tracked `*.pin.spec.ts(x)` list (repo paths);
 * `workspaces` is loadWorkspaces' [{ name, dir }]. A workspace named in `excluded` (VERIFY_EXCLUDE) is dropped.
 * Cost (measured 12-01 in an installed tree): all api scan specs in ONE --runInBand call took 283 s, as long as the
 * api#test run B1 removed. So each workspace gets up to two calls: its pin specs as ONE path pattern (PIN_SPEC_PATTERN,
 * not 89 paths: on Windows npx runs through cmd.exe, whose 8191-character line a path list would cross) in parallel
 * under `workers` (STATIC_PIN_WORKERS, or fewer: staticPinWorkers), and the other scan specs by path, --runInBand
 * (REPO_WIDE_PINS spawn real children, the same reason as withPins). Each call carries `specCount`, the number of
 * spec FILES it runs (a pattern call counts its pin files, not the pattern).
 * SCOPE (R-662): this is `*.pin.spec` plus the NAMED walkers only. Many repo-scan tripwires are not named `.pin`
 * (writer censuses, enum parity, ...); those run in CI only until they are registered (follow-up row).
 * `--testPathIgnorePatterns=/node_modules/` replaces each workspace's own ignore list, so api's repo-truth-lane pins
 * (invoice-delete-sites.pin, write-off-ledger.pin) run here too, on purpose: they are pins. Pure.
 */
export const STATIC_PIN_WORKERS = 4;
/** Pin workers under the run's jest cap (R-662): a numeric JEST_MAX_WORKERS (the low-memory default is 2) lowers it. */
export function staticPinWorkers(jestMaxWorkers) {
  const n = /^[1-9]\d*$/.test(String(jestMaxWorkers ?? "")) ? Number(jestMaxWorkers) : Infinity;
  return Math.min(STATIC_PIN_WORKERS, n);
}
export function planStaticPins({
  pinFiles,
  workspaces,
  excluded = [],
  workers = STATIC_PIN_WORKERS,
}) {
  const byDir = new Map();
  const add = (file) => {
    const ws = workspaces.find((w) => file.startsWith(`${w.dir}/`));
    if (!ws || excluded.includes(ws.name)) return;
    if (!byDir.has(ws.dir)) byDir.set(ws.dir, { pins: new Set(), serial: new Set() });
    const rel = file.slice(ws.dir.length + 1);
    byDir.get(ws.dir)[PIN_FILE_RE.test(file) ? "pins" : "serial"].add(rel);
  };
  for (const f of [...pinFiles, ...STATIC_SCAN_SPECS, ...REPO_WIDE_PINS.map((p) => p.file)]) add(f);
  // "--" ends the array option (see withPins); every flag sits before it.
  const call = (cwd, flags, paths, specCount) => ({
    pins: true,
    staticPins: true,
    cwd,
    specCount,
    argv: ["jest", "--testPathIgnorePatterns=/node_modules/", ...flags, "--", ...paths],
  });
  return [...byDir.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([dir, { pins, serial }]) => [
      ...(pins.size ? [call(dir, [`--maxWorkers=${workers}`], [PIN_SPEC_PATTERN], pins.size)] : []),
      ...(serial.size ? [call(dir, ["--runInBand"], [...serial].sort(), serial.size)] : []),
    ]);
}

/** The run's "+ STATIC PINS" line (pure): spec FILES, not argv entries (R-662: the pattern used to count as 1). */
export function staticPinsLine(calls) {
  const n = calls.reduce((sum, c) => sum + (c.specCount ?? 0), 0);
  const dirs = [...new Set(calls.map((c) => c.cwd))].join(", ");
  return `+ STATIC PINS: ${n} specs (*.pin.spec + named walkers) run in ${dirs}; other repo-scan tripwires run in CI.`;
}

/**
 * The pin, static-pin and by-path source-read calls: plain jest from the call's own workspace. Its status IS the call's
 * (R-662: a failing pin refuses the push through executePlan; a signal's null is a failure). The pin call is serialized
 * by its own flags; the by-path call gets a worker cap (pinArgv), put before the paths: a flag appended after the "--"
 * separator would be read as a path pattern.
 */
export function makePinJest({ root, jestMaxWorkers, spawn = spawnAsync }) {
  return async (c) => {
    const r = await spawn("npx", pinArgv(c, jestMaxWorkers), {
      cwd: join(root, c.cwd),
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    return r.status ?? 1;
  };
}

/** Every tracked `*.pin.spec.ts(x)` (repo paths). Throws when git cannot list them: a static push fails closed. */
export function listPinSpecs(root) {
  const out = execFileSync("git", ["ls-files", "-z", "--", "*.pin.spec.ts", "*.pin.spec.tsx"], {
    cwd: root,
    encoding: "utf8",
  });
  return out.split("\0").filter(Boolean);
}

/**
 * FAST VERIFY plan (owner 2026-10-10). Same scope selection as above, but jest is never bundled with
 * tsc/eslint and only the `test` task of the NON-tripwire workspaces is narrowed:
 *   1. check-types + lint              — exactly the affected-scope call (no jest flags ever);
 *   2. `test` with `changedSince: true` — the related-only run (main appends --changedSince=<sha>);
 *   3. `@routeflow/pricing` `test`      — the cross-workspace tripwire stays FULL;
 *   4. api `test:repo-truth`            — the structural-pin tripwire stays FULL.
 * `changedSince` is set on call 2 ONLY — never on a `jest: false` call and never on a tripwire.
 */
const PRICING = "@routeflow/pricing";
function planFastCalls({ scope, drop, excluded, repoTruthNames = [API_NAME] }) {
  const calls = [];
  if (scope.mode === "full") {
    const negatives = excluded.map((name) => `--filter=!${name}`);
    calls.push({ jest: false, args: ["check-types", "lint", ...negatives] });
    // "only negative filters = everything except those": all workspaces but pricing (its own full call).
    calls.push({
      jest: true,
      changedSince: true,
      args: ["test", `--filter=!${PRICING}`, ...negatives],
    });
    if (!drop.has(PRICING)) calls.push({ jest: true, args: ["test", `--filter=${PRICING}`] });
    calls.push({ jest: true, args: ["test:repo-truth", ...negatives] });
    return { calls, note: null };
  }
  const selected = scope.workspaces.filter((w) => !drop.has(w));
  const filters = selected.map((w) => `--filter=${w}`);
  const related = selected.filter((w) => w !== PRICING).map((w) => `--filter=${w}`);
  if (filters.length) calls.push({ jest: false, args: ["check-types", "lint", ...filters] });
  if (related.length) calls.push({ jest: true, changedSince: true, args: ["test", ...related] });
  if (selected.includes(PRICING)) calls.push({ jest: true, args: ["test", `--filter=${PRICING}`] });
  const repoTruth = repoTruthNames.filter((w) => !drop.has(w)).map((w) => `--filter=${w}`);
  if (repoTruth.length) calls.push({ jest: true, args: ["test:repo-truth", ...repoTruth] });
  return {
    calls,
    note: calls.length
      ? null
      : `nothing left to verify after the exclusions (${excluded.join(", ")}) — no turbo calls`,
  };
}

/**
 * FAST only: a diff that can break a repo-wide pin (`repoPinsNeeded`) appends ONE jest call, run from
 * apps/api, over `REPO_WIDE_PINS` plus the `-script` specs `pins.scriptSpecs` names (an array from
 * `selectScriptSpecs`; anything else, incl. `pins: true`, means ALL via `SCRIPT_SPEC_PATTERN`). `pins`
 * falsy leaves the plan untouched; a failure here fails the push.
 */
function withPins(plan, pins, drop) {
  if (!pins || drop.has("@routeflow/api")) return plan;
  const files = [
    ...REPO_WIDE_PINS.map((p) => p.file.replace(/^apps\/api\//, "")),
    ...(Array.isArray(pins.scriptSpecs) ? pins.scriptSpecs : [SCRIPT_SPEC_PATTERN]),
  ];
  // "--" ends the array option: --testPathIgnorePatterns would otherwise swallow every file as one
  // more ignore pattern and jest would run the whole api suite.
  // --runInBand: these specs spawn real children and time out under parallel load (#2146, #2176), so
  // the pin call is serialized the way jest.scripts.config.js (maxWorkers 1) runs the -script set.
  // Every flag sits BEFORE "--": anything after it is a path pattern.
  const argv = [
    "jest",
    "--testPathIgnorePatterns=/node_modules/",
    "--runInBand",
    "--",
    ...new Set(files),
  ];
  return { ...plan, calls: [...plan.calls, { pins: true, cwd: "apps/api", argv }] };
}

/**
 * FAST only: one more jest call per workspace in `fsRead` (`{ "apps/web": ["<spec>", ...] }` from `planFsReadSpecs`), run
 * from that workspace by path: the specs that read a file this diff changed, which `--changedSince` cannot see (#4108).
 * `--runTestsByPath` takes the paths literally: a Next route name such as `app/(dashboard)/[id]/page.test.tsx` is a
 * regex to a bare pattern argument. Every flag sits BEFORE the paths. `fsRead` null leaves the plan untouched.
 */
function withFsRead(plan, fsRead) {
  if (!fsRead) return plan;
  const calls = Object.entries(fsRead)
    .filter(([, specs]) => specs.length)
    .map(([cwd, specs]) => ({
      fsRead: true,
      cwd,
      argv: ["jest", "--passWithNoTests", "--runTestsByPath", ...specs],
    }));
  return calls.length ? { ...plan, calls: [...plan.calls, ...calls] } : plan;
}

/**
 * The argv of one planned call (pure). jest calls get the `--` passthrough (`--maxWorkers` when set,
 * `--changedSince=<sha> --passWithNoTests` on a related-only call); `jest: false` calls (tsc/eslint)
 * get NOTHING after the turbo flags, whatever else is configured.
 */
export function argvForCall(call, { turboFlags, jestMaxWorkers, changedSince }) {
  if (!call.jest) return buildArgv(call.args, turboFlags);
  return buildArgv(
    call.args,
    turboFlags,
    jestPassthrough(jestMaxWorkers, call.changedSince ? changedSince : undefined),
  );
}

/** Workers for the by-path source-read call when nothing sets `JEST_MAX_WORKERS`: measured as fast as 19 on a 19-core PC (a handful of specs) with far less memory (#4116 review). */
export const FS_READ_DEFAULT_WORKERS = "4";

/**
 * The argv one pin or fs-read call runs with (pure). The api pin call already carries `--runInBand` (it is serialized),
 * so it goes through unchanged. The fs-read call carries NO worker flag from the planner, and jest then starts one
 * worker per core; here it gets `--maxWorkers=<cap>` (`JEST_MAX_WORKERS` when set and a count or a percentage, else
 * `FS_READ_DEFAULT_WORKERS`), inserted BEFORE `--runTestsByPath` so that it is read as a flag and never as a path.
 */
export function pinArgv(call, jestMaxWorkers) {
  if (!call.fsRead) return call.argv;
  const at = call.argv.indexOf("--runTestsByPath");
  if (at < 0) return call.argv;
  const cap = /^[1-9]\d*%?$/.test(String(jestMaxWorkers ?? ""))
    ? String(jestMaxWorkers)
    : FS_READ_DEFAULT_WORKERS;
  return [...call.argv.slice(0, at), `--maxWorkers=${cap}`, ...call.argv.slice(at)];
}

/**
 * Pure: may this run be FAST? `requested` = the explicit switch (RF_VERIFY_MODE=fast, already checked
 * against CI/FULL_VERIFY by `isFastMode`) AND the branch policy; `mergeBase` = the sha the related-only
 * filter needs. Requested but no merge-base -> FULL plan, with a loud message (never a silent narrow).
 */
export function chooseRunMode({ requested, mergeBase }) {
  if (!requested) return { fast: false, changedSince: null, message: null };
  if (!mergeBase) {
    return {
      fast: false,
      changedSince: null,
      message:
        "FAST VERIFY UNAVAILABLE: cannot compute the merge-base with origin/master — falling back to the FULL plan (every test of the selected scope).",
    };
  }
  return { fast: true, changedSince: mergeBase, message: FAST_VERIFY_BANNER };
}

/**
 * B772: the Mac mini is 16 GB — a bare `git push` there can't reach the memory-pressure
 * incident line (2026-09-22) unless VERIFY_CONCURRENCY=1 / JEST_MAX_WORKERS=2 are set inline,
 * which lanes forgot twice in one night. Below 24 GB total memory, default BOTH to the
 * incident's known-safe values when the env doesn't already set them — an explicit env value
 * always wins, independently per variable (a SET-BUT-EMPTY value, e.g. `VERIFY_CONCURRENCY=""`,
 * counts as an explicit opt-out — checked by presence, `"X" in env`, never by truthiness).
 *
 * CI is EXCLUDED from the low-memory default entirely (`env.CI` truthy), never by its own
 * memory size: GitHub's standard `ubuntu-latest` runner is ~16 GB on a public repo and ~7 GB on
 * a private one (GitHub's own docs) — both are UNDER this threshold, not over it, so CI would
 * silently get concurrency 1 / --maxWorkers=2 (and the split-invocation code path) without this
 * exclusion, breaking the "CI is bit-for-bit unchanged" promise the original worker-cap comment
 * above already makes, and costing Actions minutes against the 20-minute timeout. On CI (no
 * explicit override), both resolve to `""`, byte-identical to today's raw
 * `process.env.X || ""` read — never trimmed, so a whitespace-only explicit value on ANY host
 * (including a real >=24 GB one) is preserved exactly as `process.env.X || ""` always has been.
 */
export const LOW_MEM_THRESHOLD_BYTES = 24 * 1024 ** 3;
const LOW_MEM_VERIFY_CONCURRENCY = "1";
const LOW_MEM_JEST_MAX_WORKERS = "2";

/** `max(2, floor(cpus * 0.75 / concurrency))`: jest workers per test task on a roomy shared host. */
export function jestWorkerBudget({ cpus, concurrency, freeMemBytes, sharers = 2 }) {
  const byCpu = Math.max(2, Math.floor((cpus * 0.75) / concurrency));
  if (!Number.isFinite(freeMemBytes)) return byCpu;
  return Math.min(byCpu, memoryWorkerCap({ freeMemBytes, concurrency, sharers }));
}

/**
 * Free memory the host should keep after this run's jest workers start (infra-l1: 6 GB). The cap below is an
 * ESTIMATE, not a guarantee: it assumes 1 GB per jest worker and ignores the API type check and anything else
 * the host starts later.
 */
export const MEM_FLOOR_BYTES = 6 * 1024 ** 3;
/** Planning estimate of one jest worker's resident memory. */
export const WORKER_MEM_BYTES = 1024 ** 3;

/**
 * Pure. How many jest workers per test task fit above the floor when `sharers` verify runs may start
 * at the same moment and each sees the same free-memory reading (so the headroom is split between them).
 * Never below 1: a starved host still runs, one worker at a time.
 */
export function memoryWorkerCap({ freeMemBytes, concurrency, sharers = 2 }) {
  const headroom = (freeMemBytes - MEM_FLOOR_BYTES) / Math.max(1, sharers);
  return Math.max(1, Math.floor(headroom / (Math.max(1, concurrency) * WORKER_MEM_BYTES)));
}

/** Pure — no env/os read inside. `env` is a plain object (e.g. `process.env`); `totalMemBytes`
 *  is the host's total memory in bytes (e.g. `os.totalmem()`); `cpus` the logical cpu count (e.g.
 *  `os.cpus().length`; omitted/invalid = no worker budget). Returns the two resolved values
 *  plus `message` (a single explanatory line) — `null` when nothing was defaulted, so CI, a
 *  real high-memory host, or an already-fully-explicit low-memory host prints nothing new. */
export function chooseVerifyDefaults({ totalMemBytes, env, cpus, freeMemBytes }) {
  const hasEnvConcurrency = "VERIFY_CONCURRENCY" in env;
  const hasEnvJestWorkers = "JEST_MAX_WORKERS" in env;
  const envConcurrency = env.VERIFY_CONCURRENCY || "";
  const envJestWorkers = env.JEST_MAX_WORKERS || "";
  const isLowMem = !env.CI && totalMemBytes < LOW_MEM_THRESHOLD_BYTES;

  const defaultedConcurrency = isLowMem && !hasEnvConcurrency;
  const defaultedJestWorkers = isLowMem && !hasEnvJestWorkers;

  const verifyConcurrency = hasEnvConcurrency
    ? envConcurrency
    : defaultedConcurrency
      ? LOW_MEM_VERIFY_CONCURRENCY
      : "";
  const jestMaxWorkers = hasEnvJestWorkers
    ? envJestWorkers
    : defaultedJestWorkers
      ? LOW_MEM_JEST_MAX_WORKERS
      : "";

  let message = null;
  if (defaultedConcurrency || defaultedJestWorkers) {
    const gb = Math.round(totalMemBytes / 1024 ** 3);
    message = `verify: low-memory host (${gb} GB) → concurrency ${verifyConcurrency}, jest workers ${jestMaxWorkers}`;
  }

  // Worker budget for a >= 24 GB, non-CI host whose JEST_MAX_WORKERS is not in env (a presence check,
  // like every other rule here): jest's own default is cpus-1 workers PER test task, and turbo runs
  // VERIFY_CONCURRENCY (2) tasks at once, so a bare push on a 14-cpu box asked for ~26 workers and
  // starved every other job on the host. Budget ~75% of the cpus across the concurrent tasks.
  const hasBudgetInputs = Number.isInteger(cpus) && cpus > 0;
  if (!env.CI && !isLowMem && !hasEnvJestWorkers && hasBudgetInputs) {
    const parsed = Number.parseInt(verifyConcurrency, 10);
    const concurrency = Number.isInteger(parsed) && parsed > 0 ? parsed : 2;
    const workers = jestWorkerBudget({ cpus, concurrency, freeMemBytes });
    return {
      verifyConcurrency,
      jestMaxWorkers: String(workers),
      message: `verify: worker budget → jest workers ${workers} per task (cpus ${cpus}, concurrency ${concurrency})`,
    };
  }

  return { verifyConcurrency, jestMaxWorkers, message };
}

/**
 * Everything below is side-effecting (reads env, spawns real processes, calls `process.exit`) —
 * kept behind `main()` and the direct-execution guard at the bottom so `verify-turbo.self-test.mjs`
 * can `import` the pure builders above without ALSO running a real verify (an ES module runs its
 * top-level body on first import; without this guard, importing this file for its exports would
 * spawn `npx turbo` and call `process.exit` inside the test process). Same pattern as
 * `scripts/janitor.mjs`.
 */
/**
 * FAST only: do the repo pins run, and what does the run print about it? Fails CLOSED: a diff that
 * cannot be computed (`files` null) runs the pins rather than skipping them. VERIFY_EXCLUDE naming
 * api drops the pins (they are api specs), with no line. `pins: null` means "plan none".
 */
export function planPins({ fast, files, excluded = [], specs, crossScript }) {
  if (!fast || excluded.includes("@routeflow/api")) return { pins: null, line: null };
  if (files === null) {
    return {
      pins: true,
      scriptSpecs: "all",
      line: "+ REPO PINS: cannot diff against origin/master, so the pin specs and ALL -script specs run (fail closed).",
    };
  }
  const cross = crossScript ?? loadCrossScriptSpecs(ROOT);
  if (!repoPinsNeeded(files, cross)) return { pins: null, line: null };
  const picked = selectScriptSpecs({
    files,
    specs: specs ?? loadScriptSpecs(ROOT),
    crossScript: cross,
  });
  return {
    pins: true,
    scriptSpecs: picked.files,
    scriptLine: picked.line,
    line: `+ REPO PINS: this diff can break a repo-wide pin, so ${REPO_WIDE_PINS.length} pin specs and the related -script specs run too.`,
  };
}

/**
 * FAST only: the source-pin specs (a spec that reads its own workspace's files by path) whose read file the diff
 * changed, per workspace dir: `{ specs: { "apps/web": [...] }, line }`. Outside FAST nothing is planned
 * (`specs: null`, CI, master and FULL_VERIFY=1 are byte-identical to before). A workspace outside the affected scope or
 * named by VERIFY_EXCLUDE is dropped. The api is included (#4108): its tree scanners filter by file kind (`.dto.ts`,
 * `.controller.ts`) and import none of the files they read, so `--changedSince` never reached them; a changed file of
 * the kind selects them (`kinds`, derived). `files` null fails closed.
 */
// The api's `-script` specs (serial script lane, `selectScriptSpecs`) and `.db.spec.ts` specs (the DB lane) are not
// runnable by path under its unit config, so they are never planned here.
const NOT_BY_PATH = /(?:-script|\.db)\.spec\.ts$/;
export function planFsReadSpecs({ fast, files, scope, excluded = [], readers, workspaces }) {
  if (!fast) return { specs: null, line: null };
  const nameOf = new Map(workspaces.map((w) => [w.dir, w.name]));
  const inScope = (dir) => {
    const name = nameOf.get(dir);
    if (!name || excluded.includes(name)) return false;
    return scope.mode === "full" || scope.workspaces.includes(name);
  };
  const eligible = Object.fromEntries(
    Object.entries(readers)
      .filter(([dir]) => inScope(dir))
      .map(([dir, list]) => [dir, list.filter((r) => !NOT_BY_PATH.test(r.spec))]),
  );
  return selectFsReadSpecs({ files, readers: eligible });
}

/**
 * Runs every planned call in order (never short-circuits unless `failFast`, the local hook's switch, which stops at the
 * first non-zero call); the first non-zero status is the run's. A status that is not
 * a number (null from a signal) is a failure, never a pass: `null ?? 0` used to read as green (W-1045). `ran` receives
 * every status so the caller can prove all planned calls finished green.
 */
export async function executePlan(calls, runCall, ran = [], failFast = false) {
  for (const c of calls) {
    ran.push(await runCall(c));
    if (failFast && ran[ran.length - 1] !== 0) break;
  }
  const i = ran.findIndex((s) => s !== 0); // not find(): an undefined status must not look like "none"
  return i === -1 ? 0 : typeof ran[i] === "number" ? ran[i] : 1;
}

/**
 * Whether this run settles its campaign reports inside the slot. campaign-check's pre-step predicts
 * a cache miss before the queue, and the shared turbo cache can fill during the wait, so turbo
 * replays the task and no report is written. The check at the end of the chain then forces those
 * tests outside any slot, where the slot log can't see the load. A fast run enforces no reports,
 * a failed plan has already lost, and CI holds no slot, so its end-of-chain check does this.
 */
export function settlesReports({ fast, staticRun = false, status, env }) {
  return status === 0 && !fast && !staticRun && !env.CI;
}

/** The last line of a fast or static run is its not-proof stamp; any other run prints nothing new. */
export function finishRun({ fast, staticRun = false, status, log = console.log }) {
  const stamp = fastStampLine(fast) ?? (staticRun ? STATIC_NOT_PROOF_LINE : null);
  if (stamp) log(stamp);
  return status;
}

/**
 * The lane a run plans (pure). CI's chain lane sets RF_VERIFY_LANE=static itself (laneRefusal keeps that CI-only).
 * B1 STATIC VERIFY: the hook's RF_VERIFY_MODE=static on a feature branch plans the same tsc/eslint-only calls
 * locally. Anything else ("" = planAll) is unchanged.
 */
export function localLane(env, branch) {
  if (env.RF_VERIFY_LANE) return env.RF_VERIFY_LANE;
  return isStaticMode(env) && wantsFastVerify({ env, branch }) ? "static" : "";
}

export async function main() {
  const mainStarted = Date.now();
  const refusal = laneRefusal(process.env.RF_VERIFY_LANE || "", process.env);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
  // W-1045: any pass stage already on disk was not written by THIS run; a run that then runs nothing must not inherit it.
  clearStage(process.env);
  const defaults = chooseVerifyDefaults({
    totalMemBytes: totalmem(),
    env: process.env,
    cpus: osCpus().length,
    freeMemBytes: freemem(),
  });
  if (defaults.message) console.log(defaults.message);
  const JEST_MAX_WORKERS = defaults.jestMaxWorkers;
  const VERIFY_CONCURRENCY = defaults.verifyConcurrency;
  const failFast = isFailFast(process.env);
  const TURBO_FLAGS = buildTurboFlags(VERIFY_CONCURRENCY, failFast);

  // Awaited async spawns (not spawnSync): the heavy-slot heartbeat is a timer and must keep firing
  // for the whole turbo run, or a long verify would look dead and lose its slot.
  async function turbo(args) {
    const r = await spawnAsync("npx", buildArgv(args, TURBO_FLAGS), {
      cwd: ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    return r.status ?? 1;
  }

  /** Like `turbo`, but for a jest-only task (`test`/`test:repo-truth`) — appends the
   *  `--maxWorkers` passthrough when `JEST_MAX_WORKERS` is set, appends nothing (byte-identical
   *  argv to plain `turbo`) when it is not. NEVER call this with `check-types`/`lint` in `args`. */
  async function turboJest(args, changedSince) {
    const r = await spawnAsync(
      "npx",
      buildArgv(args, TURBO_FLAGS, jestPassthrough(JEST_MAX_WORKERS, changedSince)),
      { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" },
    );
    return r.status ?? 1;
  }

  const pinJest = makePinJest({ root: ROOT, jestMaxWorkers: JEST_MAX_WORKERS });

  const scope = decideScope(ROOT, process.env, {}, prScopeInput(process.env));
  // FAST VERIFY: the explicit switch (hook-exported RF_VERIFY_MODE=fast) + the branch policy + a
  // computable merge-base. Anything else is the unchanged plan.
  const runMode = chooseRunMode({
    requested:
      isFastMode(process.env) && wantsFastVerify({ env: process.env, branch: currentBranch(ROOT) }),
    mergeBase: mergeBaseSha(ROOT),
  });
  if (runMode.message) console.log(runMode.message);
  // STATIC VERIFY (B1): types + lint only, Jest in CI. Never under CI / FULL_VERIFY=1 / master (localLane).
  const lane = localLane(process.env, currentBranch(ROOT));
  const staticRun = lane === "static" && !process.env.CI;
  if (staticRun) console.log(STATIC_VERIFY_BANNER);
  let excluded;
  try {
    excluded = parseVerifyExclude(
      process.env.VERIFY_EXCLUDE,
      loadWorkspaces(ROOT).map((w) => w.name),
    );
  } catch (e) {
    // refuse BEFORE any turbo call: a bad exclusion list must never run a narrowed verify
    console.error(`verify: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const banner = excludedLine(excluded);
  if (banner) console.log(banner);

  if (scope.mode === "full") {
    console.log(`FULL SCOPE (${scope.reason}) — every workspace`);
  } else {
    console.log(
      `AFFECTED SCOPE: ${scope.workspaces.join(", ")} (changed: ${scope.changed.join(", ") || "none"}; ` +
        `always-run tripwires: @routeflow/pricing tests, @routeflow/api test:repo-truth). ` +
        `FULL_VERIFY=1 runs everything.`,
    );
    if (scope.prBase) {
      console.log(
        `scope: ${scope.workspaces.join(", ")} (pull_request, base ${scope.prBase.slice(0, 7)}); full on push/train`,
      );
    }
    if (scope.importedBy?.length) {
      console.log(
        `+ RELATIVE IMPORTERS: ${scope.importedBy.join(", ")} import a changed file by path.`,
      );
    }
    if (scope.stale?.length) {
      console.log(
        `+ STALE REPORTS: ${scope.stale.join(", ")} — campaign-check would refuse their report, so ` +
          `their tests join the run (turbo regenerates the report on a cache miss; on a hit, campaign-check --reports-only forces a real run inside the slot). No enforcement is relaxed.`,
      );
    }
  }

  // (RF_VERIFY_FAIL_FAST=1, the local hook only, supersedes this: it stops at the first failing call.) Every planned call always runs (never `A() || B()`) so a check-types/lint failure can't skip
  // the jest run and hide its results from one push's report — a single bundled invocation gives the
  // unsplit path that property by itself. With JEST_MAX_WORKERS set the calls are split so the
  // --maxWorkers passthrough only ever reaches jest, never tsc/eslint. Exit = first non-zero status.
  let pins = null;
  let fsRead = null;
  if (runMode.fast) {
    const files = changedFilesSince(ROOT);
    const planned = planPins({ fast: true, files, excluded });
    pins = planned.pins ? { scriptSpecs: planned.scriptSpecs } : null;
    if (planned.line) console.log(planned.line);
    if (planned.scriptLine) console.log(planned.scriptLine);
    // Source pins: specs that read a file this diff changed run by path (--changedSince cannot see an fs read).
    const reads = planFsReadSpecs({
      fast: true,
      files,
      scope,
      excluded,
      readers: findSameWorkspaceReaders(ROOT),
      workspaces: loadWorkspaces(ROOT),
    });
    fsRead = reads.specs;
    if (reads.line) console.log(reads.line);
  }
  // B1 follow-up: a LOCAL static push still runs every *.pin.spec and the named walkers (they see no diff, so no scope narrows them).
  const staticPins = staticRun
    ? planStaticPins({
        pinFiles: listPinSpecs(ROOT),
        workspaces: loadWorkspaces(ROOT),
        excluded,
        workers: staticPinWorkers(JEST_MAX_WORKERS),
      })
    : null;
  if (staticPins?.length) console.log(staticPinsLine(staticPins));
  const plan = planTurboCalls({
    scope,
    excluded,
    splitJest: Boolean(JEST_MAX_WORKERS) || failFast,
    lane,
    fast: runMode.fast,
    pins,
    fsRead,
    repoTruth: workspacesWithScript(ROOT, "test:repo-truth").map((w) => w.name),
    staticPins,
  });
  if (plan.note) console.log(plan.note);
  // Fail fast BEFORE queueing for the slot: a generated Prisma client that predates this checkout's
  // schema folder otherwise surfaces ~45 min into the hold (api check-types + schema specs red).
  // Seconds, offline, skipped on CI. See scripts/lib/prisma-fresh.mjs.
  const prisma = prismaPreflight({
    env: process.env,
    scope,
    excluded,
    apiDir: join(ROOT, "apps", "api"),
  });
  if (prisma.ran && !prisma.fresh) {
    console.error(prisma.message);
    process.exit(1);
  }
  // Fail-fast phase 0 (hook only): lint is the cheapest step, so it runs BEFORE queueing for the slot. A failure here
  // never takes a lease. Not planned when the caller already holds the slot (lint then runs inside it, as before).
  const phase0 = phase0Call(plan.calls, { env: process.env });
  if (phase0) {
    const since = Date.now() - 1000;
    const st = (await turbo(PHASE0_PREBUILD.args)) || (await turbo(phase0.args));
    if (st !== 0) {
      console.log(failureReport(ROOT, since).join("\n"));
      process.exit(typeof st === "number" ? st : 1);
    }
  }
  // The whole turbo step is ONE heavy-slot hold (scripts/lib/heavy-slot.mjs): one verify at a time
  // per host, FIFO, fail closed when the wait cap passes. Calls run strictly in order, awaited.
  const ran = [];
  const slotAsked = Date.now();
  let slotGot = null;
  const status = await withHeavySlot({ label: "verify" }, async () => {
    slotGot = Date.now();
    let since = Date.now();
    const planned = await executePlan(
      plan.calls,
      (c) => {
        since = Date.now() - 1000;
        return c.jest
          ? turboJest(c.args, c.changedSince ? runMode.changedSince : undefined)
          : c.pins || c.fsRead
            ? pinJest(c)
            : turbo(c.args);
      },
      ran,
      failFast,
    );
    if (failFast && planned !== 0) {
      console.log(failFastReport(ROOT, since, plan.calls, ran).join("\n"));
      for (const line of notRunLines(plan.calls, ran)) console.log(line);
    }
    if (!settlesReports({ fast: runMode.fast, staticRun, status: planned, env: process.env }))
      return planned;
    const settled = await spawnAsync(
      process.execPath,
      [join(ROOT, "scripts", "campaign-check.mjs"), "--reports-only"],
      { cwd: ROOT, stdio: "inherit" },
    );
    return settled.status ?? 1;
  });
  // W-1045: under the pre-push hook a pass is a written token, not an exit code. Only a run in which every planned call
  // returned the number 0, and whose reports settled, writes it (scripts/lib/verify-result.mjs); the chain's last link
  // promotes it.
  const staged = stageRun(process.env, { status, statuses: ran, planned: plan.calls.length });
  if (!staged && status === 0 && process.env[RESULT_FILE_ENV])
    console.log(
      "verify-turbo: no pass token written (nothing was planned, or a call did not finish green).",
    );
  // infra-l1: the chain runner's timing table does not cover this step, so it prints its own.
  const s = (ms) => `${Math.round(ms / 1000)}s`;
  const end = Date.now();
  console.log(
    `verify-turbo: total ${s(end - mainStarted)}` +
      (slotGot ? ` (heavy-slot wait ${s(slotGot - slotAsked)}, held ${s(end - slotGot)})` : ""),
  );
  // Last line of a fast run: a related-tests-only pass is not a merge-ready claim.
  process.exit(finishRun({ fast: runMode.fast, staticRun, status }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // HeavySlotTimeout (and any other failure) is a closed failure: non-zero, nothing run.
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(e?.name === "HeavySlotTimeout" ? 75 : 1);
  });
}

/** R-24 M2: RF_VERIFY_LANE plans no jest, so outside CI it would stage a pass token for a run that tested nothing. */
export function laneRefusal(lane, env) {
  return lane && !env.CI
    ? `verify: RF_VERIFY_LANE=${lane} is CI-only (it plans no jest); unset it, or set CI for a CI run.`
    : null;
}
