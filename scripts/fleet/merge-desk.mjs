#!/usr/bin/env node
// The only path to master. Dry-run unless --apply. One line per gate per open PR; merges only when ALL hold.
// usage: merge-desk.mjs [--apply] [--pr N]
// Every path gate runs on BOTH the new and the previous path of a renamed file.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireLock,
  appendLog,
  builderFromStatuses,
  fleetDir,
  ghJson,
  ghRun,
  loadConfig,
  parseMarkDescription,
  writeAtomic,
} from "./lib.mjs";
import { registrySource } from "../lib/registry-root.mjs";

const startsAny = (f, prefixes = []) => prefixes.some((p) => f.startsWith(p));
export const startsAnyCI = (f, prefixes = []) =>
  prefixes.some((p) => f.toLowerCase().startsWith(p.toLowerCase()));
const LOG_KEEP = 2000;

/** The bug register feeds campaign-check, so a PR touching it is never docs-only, even a .md file. */
export const isRegisterPath = (f, prefix = registrySource().prefix) =>
  f === prefix || f.startsWith(`${prefix}/`);

/** Tiny glob: "**.md" or "**" + "/*.md" (suffix), "dir/**" (prefix), or an exact path. */
export const globMatch = (f, g) => {
  if (g.startsWith("**/*")) return f.endsWith(g.slice(4));
  if (g.startsWith("**")) return f.endsWith(g.slice(2));
  if (g.endsWith("/**")) return f.startsWith(g.slice(0, -2));
  return f === g;
};
export const matchesAny = (f, globs = []) => globs.some((g) => globMatch(f, g));
export const ignoredByCi = (f, globs) => matchesAny(f, globs);

/** All PR files from the REST files API (gives previous_filename for renames), paginated. */
export function listFiles(gh, repo, n) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/pulls/${n}/files?per_page=100`,
    "--jq",
    '.[] | [.filename, (.previous_filename // ""), .status, .additions, .deletions] | @json',
  ]);
  return String(out)
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const [filename, previous, status, additions, deletions] = JSON.parse(l);
      return { filename, previous: previous || null, status, additions, deletions };
    });
}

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

/** One mark only when every path (old and new) is green docs; otherwise the trustedClassifier rule. */
export function marksNeeded({ tier, docsOnly, paths, config }) {
  if (tier !== 2) return 2;
  if (docsOnly) return 1;
  const untrusted = paths.some((f) => startsAny(f, config.untrustedPrefixes));
  return config.trustedClassifier && !untrusted ? 1 : 2;
}

/** Evaluate one PR into gates [{ name, ok, detail }]. Network gates are skipped once a static gate refuses. */
export async function evaluate(n, { gh, config, tierOf, now = () => Date.now() }) {
  const gates = [];
  const add = (name, ok, detail = "") => gates.push({ name, ok, detail });
  const pr = ghJson(gh, [
    "pr",
    "view",
    String(n),
    "--repo",
    config.repo,
    "--json",
    "headRefOid,isDraft,changedFiles,mergeable,state,baseRefName",
  ]);
  const sha = pr.headRefOid;
  const files = listFiles(gh, config.repo, n);
  const paths = [...new Set(files.flatMap((f) => [f.filename, f.previous].filter(Boolean)))];
  const renamed = files.filter((f) => f.previous).length;
  const docsOnly =
    paths.length > 0 && paths.every((f) => matchesAny(f, config.docsGlobs) && !isRegisterPath(f));
  let behind = null;
  try {
    behind = ghJson(gh, ["api", `repos/${config.repo}/compare/master...${sha}`]).behind_by ?? null;
  } catch {
    // unknown: refused below for code PRs
  }
  const maxBehind = config.maxBehindBy ?? 20;

  add("open", pr.state === "OPEN", pr.state);
  add("base-is-master", pr.baseRefName === "master", pr.baseRefName);
  add("not-draft", !pr.isDraft, "draft");
  add("not-never-merge", !config.neverMerge.includes(n), "on the never-merge list");
  const nmp = paths.filter((f) => startsAnyCI(f, config.neverMergePaths));
  add("no-never-merge-paths", nmp.length === 0, `never-merge path: ${nmp[0] ?? ""}`);
  add(
    "file-list-complete",
    files.length > 0 && files.length === pr.changedFiles,
    `listed ${files.length} of ${pr.changedFiles} changed files; merge by hand`,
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
  add(
    "not-too-far-behind",
    docsOnly || (behind !== null && behind <= maxBehind),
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
  if (!docsOnly) later.push("bookkeeping-trailer");
  if (gates.some((g) => !g.ok)) {
    for (const name of later) add(name, false, "skipped: an earlier gate refused");
    return { sha, gates, ok: false, behind };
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
  const ciRuns = paths.some((f) => !matchesAny(f, config.ciIgnore));
  const required = [...(config.requiredAlways ?? []), ...(ciRuns ? config.requiredChecks : [])];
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

  const badReview = statuses.filter(
    (s) => s.context.startsWith("review/") && s.state !== "success",
  );
  add(
    "no-failed-review",
    badReview.length === 0,
    `${badReview.map((s) => `${s.context}=${s.state}`).join(", ")} on this sha`,
  );

  let t;
  try {
    t = await tierOf(n, gh, files);
  } catch (e) {
    t = { tier: 1, reason: `classifier error ${e.message}` };
  }
  if (t?.tier !== 1 && t?.tier !== 2) t = { tier: 1, reason: "unknown tier" };
  const need = marksNeeded({ tier: t.tier, docsOnly, paths, config });
  const builder = builderFromStatuses(statuses);
  const have = [1, 2]
    .map((p) => statuses.find((s) => s.context === `review/pass-${p}`))
    .map((m) => (m && m.state === "success" ? parseMarkDescription(m.description) : null))
    .filter(Boolean);
  let markOk = have.length >= need;
  let markDetail = `need ${need} (tier ${t.tier}: ${t.reason}${renamed ? `; ${renamed} renamed` : ""}), have ${have.length} on ${sha.slice(0, 10)}`;
  if (markOk && need === 2 && have[0].reviewer === have[1].reviewer) {
    markOk = false;
    markDetail = "both passes by the same reviewer";
  }
  if (markOk && need === 2 && have[0].session === have[1].session) {
    markOk = false;
    markDetail = "both passes from the same session";
  }
  if (markOk && !builder) {
    markOk = false;
    markDetail = `no fleet/builder status on ${sha.slice(0, 10)}; the builder runs: node scripts/fleet/mark.mjs --record-builder --pr ${n} --sha ${sha} --session <id>`;
  }
  if (markOk && have.some((m) => m.session === builder)) {
    markOk = false;
    markDetail = "a mark came from the builder session";
  }
  add("marks-on-this-sha", markOk, markDetail);

  if (!docsOnly) {
    add(
      "bookkeeping-trailer",
      (commit.message ?? "").split("\n").some((l) => l.trim() === config.trailer),
      "head commit lacks the trailer",
    );
  }
  return { sha, gates, ok: gates.every((g) => g.ok), behind };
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

export async function run(argv, deps = {}) {
  const {
    gh = ghRun,
    config = loadConfig(),
    dir = fleetDir(),
    tierOf = defaultTierOf,
    log = console,
    now = () => new Date(),
  } = deps;
  const apply = argv.includes("--apply");
  const only = argv.includes("--pr") ? Number(argv[argv.indexOf("--pr") + 1]) : null;
  const logFile = path.join(dir, apply ? "desk.log" : "desk-dry.log");
  const lock = apply
    ? acquireLock(path.join(dir, "desk.lock"), { now: () => now().getTime() })
    : { release() {}, refresh() {} };
  if (!lock) {
    log.log("desk: another desk holds the lock; nothing done");
    return 0;
  }
  const record = (rec) => appendLog(logFile, { apply, ...rec }, now);
  const summary = { mode: apply ? "apply" : "dry", open: 0, merged: 0, refused: 0, error: null };
  try {
    const open = ghJson(gh, [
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
      "number",
    ])
      .map((p) => p.number)
      .filter((n) => only === null || n === only);
    summary.open = open.length;
    for (const n of open) {
      lock.refresh();
      try {
        const ev = await evaluate(n, { gh, config, tierOf, now: () => now().getTime() });
        const b = `behind=${ev.behind ?? "?"}`;
        for (const g of ev.gates)
          log.log(
            `#${n} ${b} ${g.ok ? "ok     " : "REFUSED"} ${g.name}${g.ok ? "" : ": " + g.detail}`,
          );
        if (!ev.ok) {
          const why = ev.gates.filter((g) => !g.ok && !g.detail.startsWith("skipped"));
          log.log(`#${n} ${b} => REFUSE`);
          summary.refused++;
          record({
            pr: n,
            sha: ev.sha,
            behind: ev.behind,
            decision: "refused",
            why: why.map((g) => `${g.name}: ${g.detail}`),
          });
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
        summary.merged++;
        log.log(`#${n} ${b} => MERGED ${ev.sha.slice(0, 10)}`);
        record({ pr: n, sha: ev.sha, decision: "merged" });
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
    lock.release();
    trimLog(logFile);
    writeAtomic(path.join(dir, "merge-desk.json"), { at: now().toISOString(), ...summary });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
