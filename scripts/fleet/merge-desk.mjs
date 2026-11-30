#!/usr/bin/env node
// The only path to master. Dry-run unless --apply. One line per gate per open PR; merges only when ALL hold.
// usage: merge-desk.mjs [--apply] [--pr N]
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireLock,
  appendLog,
  builderSessionOf,
  fleetDir,
  ghJson,
  ghRun,
  loadConfig,
  parseMarkDescription,
} from "./lib.mjs";

const startsAny = (f, prefixes) => prefixes.some((p) => f.startsWith(p));

/** ci.yml paths-ignore subset: "**.md", "dir/**", or an exact path. */
export const ignoredByCi = (f, globs) =>
  globs.some((g) =>
    g.startsWith("**")
      ? f.endsWith(g.slice(2))
      : g.endsWith("/**")
        ? f.startsWith(g.slice(0, -2))
        : f === g,
  );

/** Default tier source: scripts/review-tier.mjs in --pr mode. Any failure means unknown, which is risky. */
export async function defaultTierOf(n, gh) {
  const { main } = await import("../review-tier.mjs");
  let out = "";
  const code = await main(["--pr", String(n), "--json"], {
    gh,
    log: { log: (s) => (out = s), error: () => {} },
  });
  if (code !== 0 || !out) return { tier: 1, reason: "classifier gave no answer" };
  return JSON.parse(out);
}

export function checkGates({ runs, statuses, required, config }) {
  // Latest run per name (a rerun has a higher id).
  const byName = new Map();
  for (const r of runs)
    if (!byName.has(r.name) || r.id > byName.get(r.name).id) byName.set(r.name, r);
  const latest = [...byName.values()];
  const pending = latest.filter((r) => r.status !== "completed").map((r) => r.name);
  const failed = latest
    .filter((r) => r.status === "completed" && r.conclusion !== "success")
    // A skip is fine only for skipOkChecks; a requiredWhenPresent check that ran must be success.
    .filter(
      (r) =>
        !(
          r.conclusion === "skipped" &&
          config.skipOkChecks.includes(r.name) &&
          !(config.requiredWhenPresent ?? []).includes(r.name)
        ),
    )
    .map((r) => `${r.name}=${r.conclusion}`);
  for (const s of statuses.filter((s) => !s.context.startsWith("review/"))) {
    if (s.state === "pending") pending.push(s.context);
    else if (s.state !== "success") failed.push(`${s.context}=${s.state}`);
  }
  const missing = required.filter((n) => !byName.has(n));
  return { pending, failed, missing };
}

/** Marks needed: 2 unless the classifier says tier 2 AND (docs-only, or trusted and off untrusted paths). */
export function marksNeeded({ tier, isCode, files, config }) {
  if (tier !== 2) return 2;
  if (!isCode) return 1;
  const untrusted = files.some((f) => startsAny(f, config.untrustedPrefixes ?? []));
  return config.trustedClassifier && !untrusted ? 1 : 2;
}

/** Evaluate one PR into gates [{ name, ok, detail }]. Network gates are skipped once a static gate refuses. */
export async function evaluate(n, { gh, config, dir, tierOf }) {
  const gates = [];
  const add = (name, ok, detail = "") => gates.push({ name, ok, detail });
  const pr = ghJson(gh, [
    "pr",
    "view",
    String(n),
    "--repo",
    config.repo,
    "--json",
    "headRefOid,isDraft,body,files,changedFiles,mergeable,state,baseRefName",
  ]);
  const sha = pr.headRefOid;
  const files = (pr.files ?? []).map((f) => f.path);
  const isCode = files.some((f) => startsAny(f, config.codeRoots));
  add("open", pr.state === "OPEN", pr.state);
  add("base-is-master", pr.baseRefName === "master", pr.baseRefName);
  add("not-draft", !pr.isDraft, "draft");
  add("not-never-merge", !config.neverMerge.includes(n), "on the never-merge list");
  add(
    "file-list-complete",
    files.length > 0 && files.length === pr.changedFiles && files.length < 100,
    `listed ${files.length} of ${pr.changedFiles} changed files; merge by hand`,
  );
  const db = files.filter((f) => startsAny(f, config.dbPrefixes));
  add("no-database-paths", db.length === 0, `waits for a migration sitting: ${db[0] ?? ""}`);
  const prod = files.filter((f) => startsAny(f, config.productPrefixes));
  add(
    "product-not-paused",
    !(config.productPaused && prod.length),
    `product merges paused: ${prod[0] ?? ""}`,
  );
  add("mergeable", pr.mergeable !== "CONFLICTING", pr.mergeable);
  const later = ["checks-complete", "checks-green", "required-checks-present", "marks-on-this-sha"];
  if (isCode) later.push("bookkeeping-trailer");
  if (gates.some((g) => !g.ok)) {
    for (const name of later) add(name, false, "skipped: an earlier gate refused");
    return { sha, gates, ok: false };
  }

  const cr = ghJson(gh, ["api", `repos/${config.repo}/commits/${sha}/check-runs?per_page=100`]);
  const runs = cr.check_runs ?? [];
  const statuses = ghJson(gh, ["api", `repos/${config.repo}/commits/${sha}/status`]).statuses ?? [];
  const ciRuns = files.some((f) => !ignoredByCi(f, config.ciIgnore));
  const required = [...(config.requiredAlways ?? []), ...(ciRuns ? config.requiredChecks : [])];
  const c = checkGates({ runs, statuses, required, config });
  if ((cr.total_count ?? runs.length) > runs.length)
    c.pending.push(`${cr.total_count - runs.length} check runs beyond the first page`);
  add("checks-complete", c.pending.length === 0, `pending: ${c.pending.join(", ")}`);
  add("checks-green", c.failed.length === 0, `failed: ${c.failed.join(", ")}`);
  add("required-checks-present", c.missing.length === 0, `missing: ${c.missing.join(", ")}`);

  let t;
  try {
    t = await tierOf(n, gh);
  } catch (e) {
    t = { tier: 1, reason: `classifier error ${e.message}` };
  }
  if (t?.tier !== 1 && t?.tier !== 2) t = { tier: 1, reason: "unknown tier" };
  const need = marksNeeded({ tier: t.tier, isCode, files, config });
  const builder = builderSessionOf(n, pr.body, dir);
  const have = [1, 2]
    .map((p) => statuses.find((s) => s.context === `review/pass-${p}`))
    .map((m) => (m && m.state === "success" ? parseMarkDescription(m.description) : null))
    .filter(Boolean);
  let markOk = have.length >= need;
  let markDetail = `need ${need} (tier ${t.tier}: ${t.reason}), have ${have.length} on ${sha.slice(0, 10)}`;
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
    markDetail = "no builder session recorded; independence unproven";
  }
  if (markOk && have.some((m) => m.session === builder)) {
    markOk = false;
    markDetail = "a mark came from the builder session";
  }
  add("marks-on-this-sha", markOk, markDetail);

  if (isCode) {
    const msg = ghJson(gh, ["api", `repos/${config.repo}/commits/${sha}`]).commit?.message ?? "";
    add(
      "bookkeeping-trailer",
      msg.split("\n").some((l) => l.trim() === config.trailer),
      "head commit lacks the trailer",
    );
  }
  return { sha, gates, ok: gates.every((g) => g.ok) };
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
  const logFile = path.join(dir, "desk.log");
  const unlock = apply
    ? acquireLock(path.join(dir, "desk.lock"), { now: () => now().getTime() })
    : () => {};
  if (!unlock) {
    log.log("desk: another desk holds the lock; nothing done");
    return 0;
  }
  const record = (rec) => appendLog(logFile, { apply, ...rec }, now);
  let merged = 0;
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
    for (const n of open) {
      try {
        const ev = await evaluate(n, { gh, config, dir, tierOf });
        for (const g of ev.gates)
          log.log(`#${n} ${g.ok ? "ok     " : "REFUSED"} ${g.name}${g.ok ? "" : ": " + g.detail}`);
        if (!ev.ok) {
          const why = ev.gates.filter((g) => !g.ok && !g.detail.startsWith("skipped"));
          log.log(`#${n} => REFUSE`);
          record({
            pr: n,
            sha: ev.sha,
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
            `#${n} => REFUSE head moved ${ev.sha.slice(0, 10)} -> ${String(head).slice(0, 10)}`,
          );
          record({ pr: n, sha: ev.sha, decision: "refused", why: [`head moved to ${head}`] });
          continue;
        }
        if (!apply) {
          log.log(`#${n} => would merge ${ev.sha.slice(0, 10)} (dry run)`);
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
        merged++;
        log.log(`#${n} => MERGED ${ev.sha.slice(0, 10)}`);
        record({ pr: n, sha: ev.sha, decision: "merged" });
      } catch (e) {
        const why = String(e.stderr || e.message)
          .trim()
          .slice(0, 300);
        log.log(`#${n} => REFUSE error: ${why}`);
        record({ pr: n, decision: "refused", why: [`error: ${why}`] });
      }
    }
    log.log(`desk: ${open.length} open PRs, ${merged} merged${apply ? "" : " (dry run)"}`);
    return 0;
  } finally {
    unlock();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
