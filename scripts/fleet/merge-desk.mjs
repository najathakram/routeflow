#!/usr/bin/env node
// The only path to master. Dry-run unless --apply. One line per gate per open PR; merges only when ALL hold.
// usage: merge-desk.mjs [--apply] [--pr N]
// Every path gate runs on BOTH the new and the previous path of a renamed file.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireLock,
  appendLog,
  builderFromStatuses,
  fleetDir,
  GH_TIMEOUT_MS,
  ghJson,
  ghRun,
  loadConfig,
  parseMarkDescription,
  writeAtomic,
} from "./lib.mjs";
import { deskDocsPaths, docsCheck as judgeDocs, isDeskCampaignPath } from "./docs-check.mjs";
import { docsRunners } from "./docs-check-run.mjs";
import { gitSources, staleVerdict } from "./overlap.mjs";
import { appendPruneEntry, machineName } from "./prune-queue.mjs";
import {
  isDocsOnly,
  isRegisterPath,
  isUiPath,
  listFiles,
  marksNeeded,
  matchesAny,
  prPaths,
  trailerExempt,
} from "./read-rule.mjs";
import {
  TRUSTED_AUTHORS,
  capturesOk,
  independentPasses,
  malformedBlocks,
  readVerdictComments,
  readsAt,
  testedBase,
} from "./verdicts.mjs";

/** Desk merges remembered: the overlap rule needs every one since a tested base up to maxBehindNoOverlap (60) behind. */
const RECENT_MERGES_KEPT = 120;

/** The checkout this script runs from: its git objects answer the overlap scan (no REST budget). */
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The default docs check (W-1956): the pure judgement over the real runners; the tree copy is always removed. */
async function defaultDocsCheck({ n, sha, files, config }) {
  const run = docsRunners({ repoDir: REPO_DIR, pr: n, sha });
  try {
    return await judgeDocs({ files, config, run });
  } finally {
    run.cleanup();
  }
}

/** Time a merge needs once started: gh pr merge + gh pr view (each up to GH_TIMEOUT_MS) plus 10 s margin. */
export const MERGE_RESERVE_MS = 2 * GH_TIMEOUT_MS + 10_000;

// The path and read-count rules live in read-rule.mjs (shared with review-queue.mjs); re-exported for callers.
export {
  globMatch,
  isRegisterPath,
  isUiPath,
  listFiles,
  marksNeeded,
  matchesAny,
  trailerExempt,
} from "./read-rule.mjs";

/** Never merged by the desk, whatever config.json says (owner: never merge these). */
export const HARD_NEVER_MERGE = Object.freeze([4467, 4307, 4408]);

/** The never-merge hold, one definition for every tool that acts on PRs (the desk, refresh-merge-refs). */
export const onNeverMergeList = (n, config) =>
  HARD_NEVER_MERGE.includes(n) || (config.neverMerge ?? []).includes(n);

export const startsAnyCI = (f, prefixes = []) =>
  prefixes.some((p) => f.toLowerCase().startsWith(p.toLowerCase()));
const LOG_KEEP = 2000;
export const ignoredByCi = (f, globs) => matchesAny(f, globs);

/** Default tier source: scripts/review-tier.mjs in --pr mode, fed every path (old and new). Failure = tier 1. */
export async function defaultTierOf(n, gh, files) {
  const { main } = await import("../review-tier.mjs");
  const rows = files
    ? files.flatMap((f) => [
        { path: f.filename, additions: f.additions, deletions: f.deletions },
        ...(f.previous ? [{ path: f.previous, additions: 0, deletions: 0 }] : []),
      ])
    : null;
  const feed = rows ? () => JSON.stringify({ files: rows }) : gh;
  let out = "";
  const code = await main(["--pr", String(n), "--json"], {
    gh: feed,
    log: { log: (s) => (out = s), error: () => {} },
  });
  if (code !== 0 || !out) return { tier: 1, reason: "classifier gave no answer" };
  return JSON.parse(out);
}

/**
 * check_suite id -> "<workflow path>@<event>" from the Actions runs on this sha (paginated). A rerun lands in a
 * NEW check suite of the same workflow, so keying by suite would keep an old failure forever.
 */
export function suiteWorkflows(gh, repo, sha) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
    "--jq",
    ".workflow_runs[] | [.check_suite_id, .path, .event] | @json",
  ]);
  const map = new Map();
  for (const l of String(out).split("\n")) {
    if (!l.trim()) continue;
    const [suite, wfPath, event] = JSON.parse(l);
    map.set(suite, `${wfPath}@${event}`);
  }
  return map;
}

/**
 * Latest run per (app id, workflow path + event, job name); the highest id wins, so a passing rerun clears an
 * old failure of the SAME workflow, while the same job name in a different workflow stays separate. A suite
 * with no Actions run behind it (another app) keys by its own suite id.
 */
export function checkGates({ runs, statuses, required, config, workflows = new Map() }) {
  const key = (r) =>
    `${r.app?.id ?? "?"}|${workflows.get(r.check_suite?.id) ?? `suite:${r.check_suite?.id ?? "?"}`}|${r.name}`;
  const byKey = new Map();
  for (const r of runs) if (!byKey.has(key(r)) || r.id > byKey.get(key(r)).id) byKey.set(key(r), r);
  const latest = [...byKey.values()];
  const names = new Set(latest.map((r) => r.name));
  const whenPresent = config.requiredWhenPresent ?? [];
  const pending = latest.filter((r) => r.status !== "completed").map((r) => r.name);
  const failed = latest
    .filter((r) => r.status === "completed" && r.conclusion !== "success")
    // A skip is fine only for skipOkChecks; a requiredWhenPresent check that ran must be success.
    .filter(
      (r) =>
        !(
          r.conclusion === "skipped" &&
          config.skipOkChecks.includes(r.name) &&
          !whenPresent.includes(r.name)
        ),
    )
    .map((r) => `${r.name}=${r.conclusion}`);
  const other = statuses.filter(
    (s) => !s.context.startsWith("review/") && s.context !== "fleet/builder",
  );
  for (const s of other) {
    if (s.state === "pending") pending.push(s.context);
    else if (s.state !== "success") failed.push(`${s.context}=${s.state}`);
  }
  const missing = required.filter((n) => !names.has(n));
  const greenRuns = latest.filter((r) => r.status === "completed" && r.conclusion === "success");
  return { pending, failed, missing, greenRuns: greenRuns.length };
}

/** Evaluate one PR into gates [{ name, ok, detail }]. Network gates are skipped once a static gate refuses. */
export async function evaluate(
  n,
  {
    gh,
    config,
    tierOf,
    now = () => Date.now(),
    recentMerges = [],
    overlapSources = null,
    docsCheck = null,
  },
) {
  const gates = [];
  const add = (name, ok, detail = "") => gates.push({ name, ok, detail });
  const pr = ghJson(gh, [
    "pr",
    "view",
    String(n),
    "--repo",
    config.repo,
    "--json",
    "headRefOid,isDraft,changedFiles,mergeable,state,baseRefName,isCrossRepository",
  ]);
  const sha = pr.headRefOid;
  const files = listFiles(gh, config.repo, n);
  const paths = prPaths(files);
  const renamed = files.filter((f) => f.previous).length;
  const docsOnly = isDocsOnly(paths, config);
  const noTrailer = trailerExempt(paths, config);
  // W-1956: a desk docs PR (code-map, lessons, docs, or the register's bug and status files) is judged by the
  // scripted docs check at its head instead of a lead mark. The ledger and board stay with the lead.
  const deskDocs = Boolean(config.docsOnlyOnly) && deskDocsPaths(paths, config);
  const campaign = deskDocs && paths.some((f) => isDeskCampaignPath(f, config));
  const uiPaths = paths.filter((f) => isUiPath(f, config));
  let behind = null;
  try {
    behind = ghJson(gh, ["api", `repos/${config.repo}/compare/master...${sha}`]).behind_by ?? null;
  } catch {
    // unknown: refused below for code PRs
  }
  const maxBehind = config.maxBehindBy ?? 20;
  // ci.yml runs on any path outside ciIgnore; such a PR is judged by the base its CI TESTED (as gated-merge.sh
  // does), not by how far its branch lags. A PR ci.yml skips falls back to the branch lag.
  const ciRuns = paths.some((f) => !matchesAny(f, config.ciIgnore));

  add("open", pr.state === "OPEN", pr.state);
  add("base-is-master", pr.baseRefName === "master", pr.baseRefName);
  add("not-draft", !pr.isDraft, "draft");
  add("not-never-merge", !onNeverMergeList(n, config), "on the never-merge list");
  const nmp = paths.filter((f) => startsAnyCI(f, config.neverMergePaths));
  add("no-never-merge-paths", nmp.length === 0, `never-merge path: ${nmp[0] ?? ""}`);
  add(
    "file-list-complete",
    files.length > 0 && files.length === pr.changedFiles,
    `listed ${files.length} of ${pr.changedFiles} changed files; merge by hand`,
  );
  // W-1955 (owner box "Yes, auto-merge docs-only", 2026-12-11): with config.docsOnlyOnly the desk merges docs-only
  // PRs (code-map and lessons auto PRs) and leaves every code PR to the lead, as before.
  add(
    "docs-only-desk",
    !config.docsOnlyOnly || deskDocs,
    "the desk merges only PRs whose every path is under config.deskDocsGlobs (code-map, lessons, docs) or is a register bug/status file (config.deskRegisterSubdirs); anything else is merged by the lead",
  );
  const db = paths.filter((f) => startsAnyCI(f, config.dbPrefixes));
  add("no-database-paths", db.length === 0, `waits for a migration sitting: ${db[0] ?? ""}`);
  const exempt = new Set(config.productExempt ?? []);
  const prod = paths.filter((f) => !exempt.has(f) && startsAnyCI(f, config.productPrefixes));
  add(
    "product-not-paused",
    !(config.productPaused && prod.length),
    `product merges paused: ${prod[0] ?? ""}`,
  );
  add(
    "mergeable",
    pr.mergeable === "MERGEABLE",
    pr.mergeable === "UNKNOWN"
      ? "UNKNOWN: GitHub is still computing; retry next run"
      : pr.mergeable,
  );
  if (!ciRuns)
    add(
      "not-too-far-behind",
      docsOnly || deskDocs || (behind !== null && behind <= maxBehind),
      `behind master by ${behind ?? "unknown"} (max ${maxBehind}); update the branch`,
    );
  const later = [
    "head-old-enough",
    "checks-complete",
    "checks-green",
    "required-checks-present",
    "some-check-passed",
    "no-failed-review",
    "marks-on-this-sha",
  ];
  if (uiPaths.length) later.splice(later.indexOf("marks-on-this-sha"), 0, "ui-captures");
  if (!noTrailer) later.push("bookkeeping-trailer");
  if (ciRuns && !docsOnly) later.push("tested-base-fresh");
  if (gates.some((g) => g.ok !== true)) {
    for (const name of later) add(name, false, "skipped: an earlier gate refused");
    return { sha, gates, ok: false, behind, paths };
  }

  const commit = ghJson(gh, ["api", `repos/${config.repo}/commits/${sha}`]).commit ?? {};
  // GitHub's clock, not the committer's: the earliest check suite created on this sha. No suite refuses.
  const suiteTimes = String(
    gh([
      "api",
      "--paginate",
      `repos/${config.repo}/commits/${sha}/check-suites?per_page=100`,
      "--jq",
      ".check_suites[].created_at",
    ]),
  )
    .split("\n")
    .map((l) => Date.parse(l.trim()))
    .filter(Number.isFinite);
  const ageMin = suiteTimes.length ? (now() - Math.min(...suiteTimes)) / 60_000 : NaN;
  const minAge = config.minHeadAgeMinutes ?? 10;
  add(
    "head-old-enough",
    Number.isFinite(ageMin) && ageMin >= minAge,
    suiteTimes.length
      ? `first check suite on this sha is ${ageMin.toFixed(0)} min old (min ${minAge}); late workflows may not have registered`
      : "no check suite on this sha yet; GitHub has not registered the push",
  );

  const cr = ghJson(gh, ["api", `repos/${config.repo}/commits/${sha}/check-runs?per_page=100`]);
  const runs = cr.check_runs ?? [];
  const st = ghJson(gh, ["api", `repos/${config.repo}/commits/${sha}/status?per_page=100`]);
  const statuses = st.statuses ?? [];
  // campaign-check runs in light-check on exactly these PRs (ci.yml ignores .claude/**): a register edit needs it green.
  const required = [
    ...(config.requiredAlways ?? []),
    ...(ciRuns ? config.requiredChecks : []),
    ...(campaign ? ["light-check"] : []),
  ];
  const workflows = suiteWorkflows(gh, config.repo, sha);
  const c = checkGates({ runs, statuses, required, config, workflows });
  if ((cr.total_count ?? runs.length) > runs.length)
    c.pending.push(`${cr.total_count - runs.length} check runs beyond the first page`);
  if ((st.total_count ?? statuses.length) > statuses.length)
    c.pending.push(`${st.total_count - statuses.length} statuses beyond the first page`);
  add("checks-complete", c.pending.length === 0, `pending: ${c.pending.join(", ")}`);
  add("checks-green", c.failed.length === 0, `failed: ${c.failed.join(", ")}`);
  add("required-checks-present", c.missing.length === 0, `missing: ${c.missing.join(", ")}`);
  add("some-check-passed", c.greenRuns > 0, "no completed successful check run on this sha");

  // Reads come from two places: review/pass-N statuses (mark.mjs) and canonical VERDICT comments (verdicts.mjs).
  const vc = readVerdictComments(gh, config.repo, n);
  const reads = readsAt(vc.verdicts, sha);
  // Fail closed: a VERDICT line for this PR the desk cannot read may be a FAIL; never merge past it. A line that
  // names only other shas is about an older head and does not block this one; a line with no sha always does.
  const malformed = vc.malformed.filter((m) => malformedBlocks(m, sha));
  add(
    "no-malformed-verdict",
    malformed.length === 0,
    `ALERT malformed VERDICT line(s) for this head; edit that comment, or delete it; a new comment does not clear it: ${malformed.map((m) => `"${m.line}"`).join("; ")}`,
  );
  const badReview = statuses
    .filter((s) => s.context.startsWith("review/") && s.state !== "success")
    .map((s) => `${s.context}=${s.state}`)
    .concat(reads.fails.map((v) => `${v.reviewer} (${v.seat}) FAIL`));
  add("no-failed-review", badReview.length === 0, `${badReview.join(", ")} on this sha`);

  // House rule: Tier 2 UI needs captures at 1440/768/390 from one host at this head before it merges.
  if (uiPaths.length) {
    const widths = config.uiCaptureWidths ?? [1440, 768, 390];
    const tried = vc.captures.map((c) => capturesOk(c.body, n, sha, widths));
    add(
      "ui-captures",
      tried.some((r) => r.ok),
      `UI file(s) (${uiPaths[0]}${uiPaths.length > 1 ? ` +${uiPaths.length - 1}` : ""}) need a comment whose first line is ` +
        `"CAPTURES · #${n} at ${sha} · ${widths.join(",")} · host=<machine> · os=<os> · chromium=<version>"` +
        (tried.length
          ? ` (${tried.length} CAPTURES comment(s) did not qualify; latest: ${tried[tried.length - 1].why})`
          : " (none found)"),
    );
  }

  let t;
  try {
    t = await tierOf(n, gh, files);
  } catch (e) {
    t = { tier: 1, reason: `classifier error ${e.message}` };
  }
  if (t?.tier !== 1 && t?.tier !== 2) t = { tier: 1, reason: "unknown tier" };
  let need = marksNeeded({ tier: t.tier, docsOnly, paths, config });
  // Zero marks only for a tier-2 docs PR from a trusted source: the same repo (no fork) and a member author
  // (verdicts.mjs's trust list). Anything else keeps the marks it needed before, and the check is not asked.
  // (`gh pr view` has no authorAssociation field; the REST pull has author_association)
  const trusted =
    t.tier === 2 &&
    pr.isCrossRepository === false &&
    TRUSTED_AUTHORS.has(
      String(gh(["api", `repos/${config.repo}/pulls/${n}`, "-q", ".author_association"])).trim(),
    );
  if (deskDocs && trusted) {
    let dc;
    // The check reads and runs things, so it waits for every earlier gate (CI present and green included).
    if (gates.some((g) => g.ok !== true))
      dc = { ok: false, reasons: ["skipped: an earlier gate refused"] };
    else
      try {
        dc = await (docsCheck ?? defaultDocsCheck)({ n, sha, files, paths, config, gh });
      } catch (e) {
        dc = { ok: false, reasons: [`docs check error: ${e.message}`] };
      }
    add("docs-check", dc.ok === true, dc.reasons?.join("; ") ?? "");
    // The scripted check replaces the one docs mark; a failing check refuses outright (no mark rescues it).
    if (dc.ok === true) need = 0;
  }
  const builder = builderFromStatuses(statuses);
  const have = [1, 2]
    .map((p) => statuses.find((s) => s.context === `review/pass-${p}`))
    .map((m) => (m && m.state === "success" ? parseMarkDescription(m.description) : null))
    .filter(Boolean);
  let markOk = have.length >= need;
  let markDetail = `need ${need}${need === 0 ? " (the docs check passed)" : ""} (tier ${t.tier}: ${t.reason}${renamed ? `; ${renamed} renamed` : ""}), have ${have.length} on ${sha.slice(0, 10)}`;
  if (markOk && need === 2 && have[0].reviewer === have[1].reviewer) {
    markOk = false;
    markDetail = "both passes by the same reviewer";
  }
  if (markOk && need === 2 && have[0].session === have[1].session) {
    markOk = false;
    markDetail = "both passes from the same session";
  }
  if (markOk && need > 0 && !builder) {
    markOk = false;
    markDetail = `no fleet/builder status on ${sha.slice(0, 10)}; the builder runs: node scripts/fleet/mark.mjs --record-builder --pr ${n} --sha ${sha} --session <id>`;
  }
  if (markOk && need > 0 && have.some((m) => m.session === builder)) {
    markOk = false;
    markDetail = "a mark came from the builder session";
  }
  // Comment verdicts: distinct reviewer AND seat per counted read, never from the session that pushed this head
  // (fleet/builder, posted by the post-push hook through record-builder.mjs). With requireVerdictSession a read
  // must name its session and the head must have a builder record, so builder ≠ reader is checked, not trusted.
  const excluded = [];
  const eligible = reads.passes.filter((v) => {
    const who = `${v.reviewer}/${v.seat}`;
    if (v.session && v.session === builder) excluded.push(`${who} is the builder session`);
    else if (config.requireVerdictSession && !v.session) excluded.push(`${who} has no sess=`);
    else return true;
    return false;
  });
  if (config.requireVerdictSession && !builder && eligible.length)
    excluded.push(`no fleet/builder status on ${sha.slice(0, 10)}`);
  const counted = config.requireVerdictSession && !builder ? [] : independentPasses(eligible);
  if (need === 0) excluded.length = 0; // no read is asked for, so none is explained
  const commentOk = counted.length >= need;
  add(
    "marks-on-this-sha",
    markOk || commentOk,
    `${markDetail}; VERDICT comments: ${counted.length} independent PASS on ${sha.slice(0, 10)}` +
      (counted.length ? ` (${counted.map((v) => `${v.reviewer}/${v.seat}`).join(", ")})` : "") +
      (excluded.length ? `; not counted: ${excluded.join(", ")}` : ""),
  );

  if (!noTrailer) {
    add(
      "bookkeeping-trailer",
      (commit.message ?? "").split("\n").some((l) => l.trim() === config.trailer),
      "head commit lacks the trailer",
    );
  }

  // Last and dearest (one job log): the base the PR's CI tested must be master or at most maxBehind behind it.
  let testedLag = null;
  if (ciRuns && !docsOnly) {
    if (gates.some((g) => g.ok !== true))
      add("tested-base-fresh", false, "skipped: an earlier gate refused");
    else {
      const tb = testedBase(gh, config.repo, sha);
      if (tb.error) add("tested-base-fresh", false, `tested base unknown: ${tb.error}`);
      else {
        const cmp = ghJson(gh, ["api", `repos/${config.repo}/compare/${tb.base}...master`]);
        testedLag =
          cmp.status === "identical" ? 0 : cmp.status === "ahead" ? (cmp.ahead_by ?? null) : null;
        // Overlap-aware (overlap.mjs): up to config.maxBehindNoOverlap behind is fresh when nothing that landed since
        // the tested base touches this PR's files or their imports; migrations, schema and pricing stay at maxBehind.
        const wide = config.overlapRuleOn === true && testedLag !== null && testedLag > maxBehind;
        const src = wide
          ? (overlapSources ??
            gitSources({
              repoDir: REPO_DIR,
              pr: n,
              sha,
              // the master tip the lag above was measured against: a failed fetch may use local origin/master only
              // if it already contains this commit
              masterTip: () =>
                ghJson(gh, ["api", `repos/${config.repo}/commits/master`])?.sha ?? null,
            }))
          : { readPr: () => "", readMaster: () => "" };
        // delta: local git first (no file cap); the compare API's list (cut at 300) is the fallback
        const gitDelta = wide ? (src.delta?.(tb.base) ?? null) : null;
        // F3 (b): every commit since the tested base that the desk did not merge itself (desk-state recentMerges)
        const deskShas = new Set(recentMerges.map((m) => m.mergeCommit));
        const since = wide ? (src.commits?.(tb.base) ?? null) : [];
        const v = staleVerdict({
          lag: testedLag,
          nonDeskCommits: since === null ? null : since.filter((c) => !deskShas.has(c.sha)),
          paths,
          delta: wide ? (gitDelta ?? cmp.files ?? null) : [],
          capped: gitDelta === null,
          config,
          readPr: src.readPr,
          readMaster: src.readMaster,
        });
        add(
          "tested-base-fresh",
          v.ok,
          `CI run ${tb.runId} tested on ${tb.base.slice(0, 10)}, ${testedLag ?? cmp.status} behind master: ${v.detail}`,
        );
        // Train rule: a desk merge that landed AFTER this PR's tested base and touches one of its files makes
        // that test stale, however few commits behind it is.
        if (testedLag !== null && testedLag > 0) {
          const mine = new Set(paths);
          const stale = recentMerges.filter((m) => {
            if (m.pr === n || !(m.files ?? []).some((f) => mine.has(f))) return false;
            const c = ghJson(gh, [
              "api",
              `repos/${config.repo}/compare/${tb.base}...${m.mergeCommit}`,
            ]);
            return c.status === "ahead" || c.status === "diverged";
          });
          add(
            "no-overlap-since-test",
            stale.length === 0,
            `#${stale.map((m) => m.pr).join(", #")} merged after the tested base and shares files; needs a fresh Verify (close+reopen)`,
          );
        }
      }
    }
  }
  return { sha, gates, ok: gatesPass(gates), behind, testedLag, paths };
}

/** Keep the last `keep` lines of a log file. */
export function trimLog(file, keep = LOG_KEEP) {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > keep) writeAtomic(file, lines.slice(-keep).join("\n") + "\n");
  } catch {
    // no log yet
  }
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const OPS_NOTE_TIMEOUT_MS = 30_000;

/**
 * Why an Ops note failed, in one line: "timeout 30s" when rf was killed for running long (the writer is busy), else
 * "exit <code>: <first stderr line>". stderr is a Buffer from execFileSync, and an EMPTY Buffer is truthy, so the old
 * `e.stderr || e.message` printed nothing at all; read the text first and fall back to the message.
 */
export function opsNoteReason(e, timeoutMs = OPS_NOTE_TIMEOUT_MS) {
  if (e?.code === "ETIMEDOUT" || (e?.killed && e?.status == null)) {
    return `timeout ${Math.round(timeoutMs / 1000)}s`;
  }
  const firstLine = (v) =>
    String(v ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const detail = firstLine(e?.stderr) || firstLine(e?.message) || "no output";
  const code = e?.status ?? e?.code ?? e?.signal ?? "?";
  return `exit ${code}: ${detail}`.slice(0, 200);
}

/** Ops board note (`rf event note --text`), run from this checkout (the scheduler's master tree). */
export function defaultOpsNote(text) {
  execFileSync(
    process.execPath,
    [
      path.join(REPO_ROOT, "tools", "ops-monitor", "bin", "rf.mjs"),
      "event",
      "note",
      "--text",
      text,
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: OPS_NOTE_TIMEOUT_MS,
      windowsHide: true,
    },
  );
}

const readState = (file) => {
  let s = {};
  try {
    s = JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
  } catch {
    // no state yet
  }
  // A corrupt file never aborts a run: every field of the wrong shape starts empty.
  if (!isMap(s)) s = {};
  return {
    notes: isMap(s.notes) ? s.notes : {},
    holds: isMap(s.holds) ? s.holds : {},
    reopens: isMap(s.reopens) ? s.reopens : {},
    recentMerges: Array.isArray(s.recentMerges)
      ? s.recentMerges.filter(
          (m) => isMap(m) && typeof m.mergeCommit === "string" && Array.isArray(m.files ?? []),
        )
      : [],
    cursor: Number.isInteger(s.cursor) ? s.cursor : 0,
    sticky: isMap(s.sticky) ? s.sticky : {},
    runGateNote: typeof s.runGateNote === "string" ? s.runGateNote : "",
  };
};

/** A plain JSON object (not null, not an array): the only shape a state map or entry may have. */
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Only `ok === true` passes: a missing, truthy or string `ok` refuses, and so does an empty gate list. */
export function gatesPass(gates) {
  return Array.isArray(gates) && gates.length > 0 && gates.every((g) => isMap(g) && g.ok === true);
}

/**
 * Gates that cannot change while the head sha stays the same: the PR's file list is fixed by its head (the
 * diff is against the merge base, which moves only with the head). Cached per (PR, head sha, path config).
 */
export const STATIC_AT_SHA = Object.freeze(["no-database-paths", "no-never-merge-paths"]);
const stickyPrint = (config) =>
  JSON.stringify([config.dbPrefixes ?? [], config.neverMergePaths ?? []]);

/**
 * A refusal decided from the `pr list` row alone, with no per-PR gh call: never-merge, draft, or a static
 * gate cached at this very head sha. null = evaluate in full. A row without a head sha is never cheap.
 */
export function cheapRefusal(row, config, sticky = {}) {
  const n = row.number;
  if (typeof row.headRefOid !== "string" || !row.headRefOid) return null;
  const gates = [];
  if (HARD_NEVER_MERGE.includes(n) || (config.neverMerge ?? []).includes(n))
    gates.push({ name: "not-never-merge", ok: false, detail: "on the never-merge list" });
  if (row.isDraft === true) gates.push({ name: "not-draft", ok: false, detail: "draft" });
  // A cache entry of the wrong shape is ignored: the PR is read in full, which decides on live data.
  const c = isMap(sticky) ? sticky[n] : null;
  const cached =
    isMap(c) &&
    c.sha === row.headRefOid &&
    c.print === stickyPrint(config) &&
    Array.isArray(c.gates) &&
    c.gates.length > 0 &&
    c.gates.every((g) => isMap(g) && STATIC_AT_SHA.includes(g.name));
  if (!gates.length && cached)
    for (const g of c.gates)
      gates.push({ name: g.name, ok: false, detail: `${g.detail ?? ""} (cached at this sha)` });
  return gates.length ? { sha: row.headRefOid, gates, ok: false, behind: null, paths: [] } : null;
}

/** Oldest first, starting after the PR the previous run stopped at (round robin), so no PR starves. */
export function rotate(nums, cursor = 0) {
  const sorted = [...nums].sort((a, b) => a - b);
  const i = sorted.findIndex((n) => n > cursor);
  return i <= 0 ? sorted : [...sorted.slice(i), ...sorted.slice(0, i)];
}

/**
 * Run-level gates, read live (never cached) at the start of a run and again right before every merge:
 * - repo-public: Railway cannot snapshot a private repo, so a merge while PRIVATE lands but never deploys.
 * - last-deploy-success: every Railway service status on master's tip is success (a deploy or "no deployment
 *   needed"); a pending, failed or missing one means the previous merge has not finished deploying.
 * Any gh error fails closed.
 */
export function runGates(gh, config) {
  const err = (e) =>
    String(e.stderr || e.message)
      .trim()
      .slice(0, 200);
  const gates = [];
  try {
    const vis = ghJson(gh, ["api", `repos/${config.repo}`]).visibility ?? "unknown";
    gates.push({
      name: "repo-public",
      ok: vis === "public",
      detail: `repo is ${vis}; Railway cannot snapshot a private repo, so the desk merges only inside a public window`,
    });
  } catch (e) {
    gates.push({ name: "repo-public", ok: false, detail: `visibility unknown: ${err(e)}` });
  }
  const want = config.deployStatusContexts ?? [];
  try {
    const st = ghJson(gh, ["api", `repos/${config.repo}/commits/master/status?per_page=100`]);
    const byCtx = new Map((st.statuses ?? []).map((s) => [s.context, s.state]));
    const bad = want
      .filter((c) => byCtx.get(c) !== "success")
      .map((c) => `${c}=${byCtx.get(c) ?? "missing"}`);
    gates.push({
      name: "last-deploy-success",
      ok: want.length > 0 && bad.length === 0,
      detail: want.length
        ? `master ${String(st.sha ?? "?").slice(0, 10)} deploy not finished: ${bad.join(", ")}`
        : "no deployStatusContexts in config",
    });
  } catch (e) {
    gates.push({
      name: "last-deploy-success",
      ok: false,
      detail: `master deploy status unknown: ${err(e)}`,
    });
  }
  return gates;
}

export async function run(argv, deps = {}) {
  const {
    gh = ghRun,
    config = loadConfig(),
    dir = fleetDir(),
    tierOf = defaultTierOf,
    log = console,
    now = () => new Date(),
    opsNote = defaultOpsNote,
    machine = machineName(),
  } = deps;
  const apply = argv.includes("--apply");
  // Kill switch and single desk: --apply runs only on the machine that holds the opt-in file. Deleting it stops
  // the desk within one run; no other machine (the laptop's scheduler) ever runs a second desk. Dry runs ignore it.
  const switchFile = path.join(dir, "desk-apply.on");
  if (apply && !fs.existsSync(switchFile)) {
    log.log(`desk: off on this machine (no ${switchFile}); nothing done`);
    return 0;
  }
  const maxMerges = config.maxMergesPerRun ?? 1;
  const maxReopens = config.maxReopensPerRun ?? 2;
  const budgetMs = (config.deskBudgetSec ?? 200) * 1000;
  const killMs = (config.deskKillSec ?? 240) * 1000; // jobs.json desk-apply timeoutSec: SIGKILL, no finally
  const started = now().getTime();
  // A dry run keeps its own cursor and cache (desk-dry-state.json), so it never moves the live desk's place
  // in the queue, but it judges with the live desk's holds, reopens and recentMerges, read-only.
  const liveFile = path.join(dir, "desk-state.json");
  const dryFile = path.join(dir, "desk-dry-state.json");
  const load = () => {
    if (apply) return readState(liveFile);
    const live = readState(liveFile);
    const dry = readState(dryFile);
    return { ...live, notes: {}, runGateNote: "", cursor: dry.cursor, sticky: dry.sticky };
  };
  let state = load();
  const save = () => {
    try {
      if (apply) writeAtomic(liveFile, state);
      else writeAtomic(dryFile, { cursor: state.cursor, sticky: state.sticky });
    } catch (e) {
      log.log(`desk: state not saved: ${e.message}`);
    }
  };
  // Ops: every merge, every alert, and a skip whenever its reason (sha + refusing gates) changes. Apply only.
  const ops = (text) => {
    if (!apply) return;
    try {
      opsNote(text.slice(0, 900));
    } catch (e) {
      // rf exit 3: saved here and not sent yet
      if (e?.status === 3) log.log("desk: ops note saved on this machine, not sent yet");
      else log.log(`desk: ops note failed: ${opsNoteReason(e)}`);
    }
  };
  const alert = (n, sha, text) => {
    summary.alerts.push(`#${n}: ${text}`);
    ops(
      `DESK ALERT #${n}${sha ? ` at ${sha.slice(0, 10)}` : ""}: ${text}. Skipped; the desk holds this PR at this sha until the lead clears holds["${n}"] in ~/.routeflow/fleet/desk-state.json.`,
    );
    if (sha) state.holds[n] = sha;
  };
  const only = argv.includes("--pr") ? Number(argv[argv.indexOf("--pr") + 1]) : null;
  const logFile = path.join(dir, apply ? "desk.log" : "desk-dry.log");
  const lock = apply
    ? acquireLock(path.join(dir, "desk.lock"), { now: () => now().getTime() })
    : { release() {}, refresh() {} };
  if (!lock) {
    log.log("desk: another desk holds the lock; nothing done");
    return 0;
  }
  if (apply) state = load(); // re-read under the lock: never start from state another run rewrites
  const record = (rec) => appendLog(logFile, { apply, ...rec }, now);
  const summary = {
    mode: apply ? "apply" : "dry",
    open: 0,
    merged: 0,
    refused: 0,
    alerts: [],
    error: null,
  };
  try {
    const rows = ghJson(gh, [
      "pr",
      "list",
      "--repo",
      config.repo,
      "--state",
      "open",
      "--base",
      "master",
      "--limit",
      "200",
      "--json",
      "number,headRefOid,headRefName,isDraft",
    ]).filter((p) => only === null || p.number === only);
    const rowOf = new Map(rows.map((p) => [p.number, p]));
    for (const k of Object.keys(state.sticky)) if (!rowOf.has(Number(k))) delete state.sticky[k];
    // Round robin: oldest first from where the previous run stopped. Cheap refusals make no per-PR gh call,
    // but they still count against the budget (an Ops note is a subprocess).
    const open = rotate([...rowOf.keys()], state.cursor);
    summary.open = open.length;

    // Run gates: one live read per run. Applying while one fails would merge into a private repo or on top of
    // an unfinished deploy, so an apply run stops here (one Ops note when the reason changes). A dry run
    // still reads every PR and shows the run gates on each.
    const rg = runGates(gh, config);
    const rgBad = rg.filter((g) => !gatesPass([g]));
    for (const g of rg) {
      const ok = gatesPass([g]);
      log.log(`desk: run gate ${ok ? "ok     " : "REFUSED"} ${g.name}${ok ? "" : ": " + g.detail}`);
    }
    if (apply) {
      const key = rgBad.map((g) => `${g.name}: ${g.detail}`).join("; ");
      if (key !== state.runGateNote) {
        ops(key ? `desk PAUSED (no merges, no reopens): ${key}` : "desk run gates clear again");
        state.runGateNote = key;
      }
      if (rgBad.length) {
        summary.paused = rgBad.map((g) => g.name);
        record({ decision: "paused", why: rgBad.map((g) => `${g.name}: ${g.detail}`) });
        log.log(`desk: paused by run gates; ${open.length} open PRs wait`);
        return 0;
      }
    }

    for (const n of open) {
      if (summary.merged >= maxMerges) {
        log.log(
          `desk: ${maxMerges} merge(s) this run; the rest wait for the next run (fresh state)`,
        );
        break;
      }
      if (now().getTime() - started > budgetMs) {
        log.log(`desk: time budget ${budgetMs / 1000}s used; the rest wait for the next run`);
        break;
      }
      lock.refresh();
      try {
        state.cursor = n;
        const cheap = cheapRefusal(rowOf.get(n), config, state.sticky);
        const ev =
          cheap ??
          (await evaluate(n, {
            gh,
            config,
            tierOf,
            now: () => now().getTime(),
            recentMerges: state.recentMerges,
            overlapSources: deps.overlapSources ?? null,
            docsCheck: deps.docsCheck ?? null,
          }));
        if (!cheap) {
          const fixed = ev.gates.filter((g) => !gatesPass([g]) && STATIC_AT_SHA.includes(g.name));
          if (fixed.length)
            state.sticky[n] = {
              sha: ev.sha,
              print: stickyPrint(config),
              gates: fixed.map(({ name, detail }) => ({ name, detail })),
            };
          else delete state.sticky[n];
        }
        if (!apply) ev.gates.push(...rg);
        const b = `behind=${ev.behind ?? "?"}`;
        if (state.holds[n] && state.holds[n] !== ev.sha) delete state.holds[n]; // new head: hold lapses
        if (state.holds[n])
          ev.gates.push({
            name: "not-held",
            ok: false,
            detail: `held after a desk alert at ${ev.sha.slice(0, 10)}; the lead clears holds["${n}"] in desk-state.json`,
          });
        ev.ok = gatesPass(ev.gates);
        for (const g of ev.gates) {
          const ok = gatesPass([g]);
          log.log(
            `#${n} ${b} ${ok ? "ok     " : "REFUSED"} ${g?.name}${ok ? "" : ": " + g?.detail}`,
          );
        }
        if (!ev.ok) {
          const why = ev.gates.filter(
            (g) => !gatesPass([g]) && !String(g?.detail ?? "").startsWith("skipped"),
          );
          log.log(`#${n} ${b} => REFUSE`);
          summary.refused++;
          record({
            pr: n,
            sha: ev.sha,
            behind: ev.behind,
            decision: "refused",
            why: why.map((g) => `${g.name}: ${g.detail}`),
          });
          // B2: when the ONLY thing between a PR and the merge is a stale test, ask for a fresh Verify by
          // close+reopen (never a rerun: a rerun re-tests the old merge ref). Once per sha per reopenEveryMin.
          const STALE = new Set(["tested-base-fresh", "no-overlap-since-test"]);
          if (
            apply &&
            why.length > 0 &&
            why.every(
              (g) => STALE.has(g.name) && !String(g.detail).startsWith("tested base unknown"),
            )
          ) {
            const last = state.reopens[n];
            const every = (config.reopenEveryMin ?? 60) * 60_000;
            if (last && last.sha === ev.sha && now().getTime() - Date.parse(last.at) < every) {
              log.log(`#${n} ${b} => fresh Verify already asked at ${last.at}; waiting`);
            } else if ((summary.reopened ?? 0) >= maxReopens) {
              log.log(`#${n} ${b} => reopen cap ${maxReopens} per run reached; next run`);
            } else {
              const reason = why.map((g) => g.detail).join("; ");
              try {
                gh([
                  "pr",
                  "close",
                  String(n),
                  "--repo",
                  config.repo,
                  "--comment",
                  `Desk: close+reopen for a fresh Verify on current master. ${reason}`,
                ]);
              } catch (e) {
                alert(
                  n,
                  ev.sha,
                  `close for a fresh Verify failed: ${String(e.stderr || e.message)
                    .trim()
                    .slice(0, 200)}`,
                );
                continue;
              }
              try {
                gh(["pr", "reopen", String(n), "--repo", config.repo]);
              } catch (e) {
                alert(
                  n,
                  ev.sha,
                  `PR LEFT CLOSED: reopen after close failed: ${String(e.stderr || e.message)
                    .trim()
                    .slice(0, 200)}; reopen it by hand`,
                );
                continue;
              }
              state.reopens[n] = { sha: ev.sha, at: now().toISOString() };
              summary.reopened = (summary.reopened ?? 0) + 1;
              log.log(`#${n} ${b} => CLOSE+REOPEN for a fresh Verify`);
              record({ pr: n, sha: ev.sha, decision: "reopened", why: [reason] });
              ops(
                `desk CLOSE+REOPEN #${n} at ${ev.sha.slice(0, 10)} for a fresh Verify: ${reason}`,
              );
              continue;
            }
          }
          const key = `${ev.sha}|${why.map((g) => g.name).join(",")}`;
          if (apply && state.notes[n] !== key) {
            state.notes[n] = key;
            const alarm = why.some((g) => g.name === "no-malformed-verdict") ? "DESK ALERT " : "";
            ops(
              `${alarm}desk SKIP #${n} at ${ev.sha.slice(0, 10)}: ${why.map((g) => `${g.name}: ${g.detail}`).join("; ")}`,
            );
          }
          continue;
        }
        const head = ghJson(gh, [
          "pr",
          "view",
          String(n),
          "--repo",
          config.repo,
          "--json",
          "headRefOid",
        ]).headRefOid;
        if (head !== ev.sha) {
          log.log(
            `#${n} ${b} => REFUSE head moved ${ev.sha.slice(0, 10)} -> ${String(head).slice(0, 10)}`,
          );
          summary.refused++;
          record({ pr: n, sha: ev.sha, decision: "refused", why: [`head moved to ${head}`] });
          continue;
        }
        if (!apply) {
          log.log(`#${n} ${b} => would merge ${ev.sha.slice(0, 10)} (dry run)`);
          record({ pr: n, sha: ev.sha, decision: "would-merge" });
          continue;
        }
        // Live again right before the merge: a run lasts minutes, and the repo can go private or a hand merge
        // can start a deploy in that time. Read BEFORE the reserve check below: these two reads can take up to
        // two gh timeouts themselves, and the reserve must still be whole when the merge starts (R-748).
        const late = runGates(gh, config).filter((g) => !gatesPass([g]));
        if (late.length) {
          const why = late.map((g) => `${g.name}: ${g.detail}`);
          log.log(`#${n} ${b} => REFUSE run gate before merge: ${why.join("; ")}`);
          summary.refused++;
          record({ pr: n, sha: ev.sha, decision: "refused", why });
          break;
        }
        // The job is SIGKILLed at its timeout (no finally): only start a merge with time left to confirm and save.
        // Measured against the kill (deskKillSec), not deskBudgetSec: the reserve covers both gh timeouts. Nothing
        // but this check stands between it and gh pr merge.
        const left = killMs - (now().getTime() - started);
        if (left < MERGE_RESERVE_MS) {
          log.log(
            `#${n} ${b} => REFUSE time budget: ${Math.round(left / 1000)}s before the job kill, a merge needs ${MERGE_RESERVE_MS / 1000}s; next run`,
          );
          summary.refused++;
          record({ pr: n, sha: ev.sha, decision: "refused", why: ["time budget before merge"] });
          break;
        }
        try {
          gh([
            "pr",
            "merge",
            String(n),
            "--repo",
            config.repo,
            "--squash",
            "--match-head-commit",
            ev.sha,
          ]);
        } catch (e) {
          const why = String(e.stderr || e.message)
            .trim()
            .slice(0, 300);
          log.log(`#${n} ${b} => MERGE FAILED: ${why}`);
          summary.refused++;
          record({ pr: n, sha: ev.sha, decision: "alert", why: [`merge failed: ${why}`] });
          alert(n, ev.sha, `gh pr merge failed: ${why}`);
          continue;
        }
        const after = ghJson(gh, [
          "pr",
          "view",
          String(n),
          "--repo",
          config.repo,
          "--json",
          "state,mergeCommit",
        ]);
        if (after.state !== "MERGED") {
          log.log(`#${n} ${b} => MERGE NOT CONFIRMED: state ${after.state}`);
          summary.refused++;
          record({ pr: n, sha: ev.sha, decision: "alert", why: [`state ${after.state}`] });
          alert(n, ev.sha, `merge ran but the PR is ${after.state}`);
          continue;
        }
        summary.merged++;
        delete state.notes[n];
        delete state.reopens[n];
        state.recentMerges = [
          ...state.recentMerges,
          {
            pr: n,
            files: ev.paths ?? [],
            mergeCommit: after.mergeCommit?.oid ?? null,
            at: now().toISOString(),
          },
        ]
          .filter((m) => m.mergeCommit)
          .slice(-RECENT_MERGES_KEPT);
        save(); // before anything else: a kill from here on must not lose the merge (overlap rule)
        const mc = after.mergeCommit?.oid ?? "?";
        // Folder prune (hygiene program B2): queue the branch so the 15-minute tree-prune job can remove its
        // finished work folder. Never blocks or undoes the merge; a failure is said in the log.
        const headRef = rowOf.get(n)?.headRefName;
        if (typeof headRef === "string" && headRef) {
          try {
            appendPruneEntry({
              dir,
              entry: { machine, pr: n, headRef, headSha: ev.sha, mergeCommit: mc },
              now,
            });
          } catch (e) {
            log.log(`#${n} prune queue not written: ${String(e.message).slice(0, 200)}`);
          }
        }
        log.log(`#${n} ${b} => MERGED ${ev.sha.slice(0, 10)} as ${String(mc).slice(0, 10)}`);
        record({
          pr: n,
          sha: ev.sha,
          decision: "merged",
          mergeCommit: mc,
          testedLag: ev.testedLag,
        });
        ops(
          `desk MERGED #${n} (squash) head ${ev.sha.slice(0, 10)} -> master ${String(mc).slice(0, 10)}; tested base ${ev.testedLag ?? "n/a"} behind; every gate green`,
        );
      } catch (e) {
        const why = String(e.stderr || e.message)
          .trim()
          .slice(0, 300);
        log.log(`#${n} => REFUSE error: ${why}`);
        summary.refused++;
        record({ pr: n, decision: "refused", why: [`error: ${why}`] });
      }
    }
    log.log(`desk: ${summary.open} open PRs, ${summary.merged} merged${apply ? "" : " (dry run)"}`);
    return 0;
  } catch (e) {
    summary.error = String(e.stderr || e.message)
      .trim()
      .slice(0, 300);
    log.log(`desk: error ${summary.error}`);
    return 1;
  } finally {
    save(); // apply: desk-state.json; dry: desk-dry-state.json (cursor and cache only matter there)
    lock.release();
    trimLog(logFile);
    writeAtomic(path.join(dir, "merge-desk.json"), { at: now().toISOString(), ...summary });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
