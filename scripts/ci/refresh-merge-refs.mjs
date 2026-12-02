#!/usr/bin/env node
// Refresh the CI runs that tested a merge ref older than a given master commit.
//
// WHY (#4779, 2026-12-01): a `reopened` pull_request event carries the merge commit GitHub had AT THAT
// MOMENT as github.sha. Closing and reopening a PR whose refs/pull/N/merge is still the old merge re-tests
// the old tree on the old master. #4766 was reopened at 22:32:29Z, and run 46760820529 tested ffe768916c
// (built 19:51Z, without #4779). GitHub wrote the fresh merge 8ef346c2 one second later. Closing also
// deletes refs/pull/N/merge until GitHub rebuilds it, and the chain lane fetches that ref by name.
//
// So: ask GitHub for mergeability (which starts the rebuild), poll `git ls-remote` until the merge ref's
// first parent contains the target master and its second parent is the PR head, and only then close and
// reopen. A ref still stale at the timeout, or a conflict, is reported as "lane must merge master".
//
// Candidates: open, non-draft PRs whose newest ci.yml pull_request run is red and either predates the
// target master or tested a merge whose base lacks it (read from a job log). Dry run by default.
// --apply acts, at most --cap reopens per run (default 10), because every reopen queues a full CI run.
//
//   node scripts/ci/refresh-merge-refs.mjs --since-master <sha> [--apply] [--cap 10]
//        [--only 12,34] [--poll-sec 10] [--timeout-sec 120] [--repo owner/name]
//
// Exit 0 when it ran (outcomes are printed one PR per line), 2 on a usage error.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../fleet/lib.mjs";
import { onNeverMergeList } from "../fleet/merge-desk.mjs";

const CI_PATH = ".github/workflows/ci.yml";

export function parseArgs(argv) {
  const o = {
    apply: false,
    cap: 10,
    pollSec: 10,
    timeoutSec: 120,
    sinceMaster: null,
    repo: null,
    only: null,
  };
  const num = (flag, v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1)
      throw new Error(`${flag} needs a whole number >= 1, got ${v}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") o.apply = true;
    else if (a === "--dry-run") o.apply = false;
    else if (a === "--since-master") o.sinceMaster = argv[++i];
    else if (a === "--repo") o.repo = argv[++i];
    else if (a === "--only") {
      const v = String(argv[++i] ?? "");
      if (!/^\d+(,\d+)*$/.test(v)) throw new Error(`--only needs PR numbers like 12,34, got ${v}`);
      o.only = v.split(",").map(Number);
    } else if (a === "--cap") o.cap = num(a, argv[++i]);
    else if (a === "--poll-sec") o.pollSec = num(a, argv[++i]);
    else if (a === "--timeout-sec") o.timeoutSec = num(a, argv[++i]);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.sinceMaster || !/^[0-9a-f]{7,40}$/.test(o.sinceMaster))
    throw new Error("--since-master <sha> is required (hex)");
  return o;
}

/** A PR is a candidate when its newest ci.yml run finished red before the target master existed. */
export function isCandidate(pr, run, masterAt) {
  if (!run || pr.isDraft) return false;
  if (run.status !== "completed" || run.conclusion !== "failure") return false;
  return Date.parse(run.createdAt) < Date.parse(masterAt);
}

/** "fresh" | "missing" | "stale-base" | "stale-head". `contains(base)` says base includes the target. */
export function judgeRef({ mergeSha, parents, headSha, contains }) {
  if (!mergeSha) return "missing";
  if (parents[1] !== headSha) return "stale-head";
  return contains(parents[0]) ? "fresh" : "stale-base";
}

function latestCiRun(gh, repo, headSha) {
  const lines = String(
    gh([
      "api",
      `repos/${repo}/actions/runs?head_sha=${headSha}&event=pull_request&per_page=50`,
      "--jq",
      ".workflow_runs[] | {id, path, created_at, status, conclusion} | @json",
    ]),
  )
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((r) => r.path === CI_PATH);
  if (!lines.length) return null;
  const r = lines.reduce((a, b) => (Date.parse(b.created_at) > Date.parse(a.created_at) ? b : a));
  return { id: r.id, createdAt: r.created_at, status: r.status, conclusion: r.conclusion };
}

/**
 * The base a run tested, from a finished job's checkout line "Merge <head> into <base>" (as
 * scripts/fleet/verdicts.mjs testedBase reads it). null when no job log carries the line.
 */
function testedBase(gh, repo, runId, headSha) {
  const jobs = String(
    gh([
      "api",
      `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
      "--jq",
      '.jobs[] | select(.conclusion == "success" or .conclusion == "failure") | .id',
    ]),
  )
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2);
  for (const id of jobs) {
    const log = String(
      gh(["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${id}/logs`]),
    );
    const m = new RegExp(String.raw`Merge ${headSha} into ([0-9a-f]{40})`).exec(log);
    if (m) return m[1];
  }
  return null;
}

function containsTarget(gh, repo, target) {
  const cache = new Map();
  return (base) => {
    if (!cache.has(base)) {
      const s = String(
        gh(["api", `repos/${repo}/compare/${target}...${base}`, "--jq", ".status"]),
      ).trim();
      cache.set(base, s === "ahead" || s === "identical");
    }
    return cache.get(base);
  };
}

/** One line naming how a gh/git child failed: exit status, signal and the first message line. */
export function childFailure(e) {
  const parts = [];
  if (e?.status != null) parts.push(`status ${e.status}`);
  if (e?.signal) parts.push(`signal ${e.signal}`);
  parts.push(String(e?.message ?? e).split("\n")[0]);
  return parts.join(", ");
}

function pollRef(pr, o, deps, contains) {
  const { gh, git, sleep, now, repo } = deps;
  const ref = `refs/pull/${pr.number}/merge`;
  const deadline = now() + o.timeoutSec * 1000;
  let last = { state: "missing", mergeSha: null };
  for (;;) {
    // Reading the PR is what makes GitHub (re)compute mergeability and the merge ref.
    const mergeable = String(
      gh(["api", `repos/${repo}/pulls/${pr.number}`, "--jq", ".mergeable"]),
    ).trim();
    if (mergeable === "false") return { state: "conflict", mergeSha: null };
    const line = String(git(["ls-remote", "origin", ref])).trim();
    const mergeSha = line ? line.split(/\s+/)[0] : null;
    let state = "missing";
    if (mergeSha) {
      const parents = String(
        gh(["api", `repos/${repo}/commits/${mergeSha}`, "--jq", "[.parents[].sha] | @tsv"]),
      )
        .trim()
        .split(/\s+/);
      state = judgeRef({ mergeSha, parents, headSha: pr.headSha, contains });
    }
    last = { state, mergeSha };
    if (state === "fresh" || now() >= deadline) return last;
    sleep(o.pollSec * 1000);
  }
}

/** Returns one result per candidate: { pr, outcome, mergeSha?, detail }. */
export function refreshAll(o, deps) {
  const { gh, repo } = deps;
  const config = deps.config ?? loadConfig();
  const target = o.sinceMaster;
  const masterAt = String(
    gh(["api", `repos/${repo}/commits/${target}`, "--jq", ".commit.committer.date"]),
  ).trim();
  const prs = JSON.parse(
    String(
      gh([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--limit",
        "300",
        "--json",
        "number,headRefOid,isDraft",
      ]),
    ),
  ).map((p) => ({ number: p.number, headSha: p.headRefOid, isDraft: p.isDraft }));
  const contains = containsTarget(gh, repo, target);
  const out = [];
  let acted = 0;
  for (const pr of prs.sort((a, b) => a.number - b.number)) {
    if (o.only && !o.only.includes(pr.number)) continue;
    // R-751: a held PR is never closed and reopened, however red or ready (the desk's own list).
    if (onNeverMergeList(pr.number, config)) {
      out.push({
        pr: pr.number,
        outcome: "held",
        detail: "on the merge desk's never-merge list; not touched",
      });
      continue;
    }
    let r;
    // Every read for one PR (runs, logs, compare, the merge-ref poll) is fenced: a gh or git child
    // that fails or is killed (status 143 under load, 12-02) skips that PR, never the whole batch.
    // Nothing has been closed yet at this point, so a skip leaves the PR exactly as it was.
    try {
      const run = latestCiRun(gh, repo, pr.headSha);
      if (!isCandidate(pr, run, masterAt)) {
        // A red run created after master can still have tested an older merge: a `reopened` event
        // carries the merge commit GitHub had before it rebuilt the ref (#4766, run 46760820529).
        if (!isCandidate(pr, run, "9999-12-31T00:00:00Z")) continue;
        const base = testedBase(gh, repo, run.id, pr.headSha);
        if (!base) {
          out.push({
            pr: pr.number,
            outcome: "unknown",
            detail: `red run ${run.id} after master; tested base unreadable, left alone`,
          });
          continue;
        }
        if (contains(base)) continue;
      }
      if (acted >= o.cap) {
        out.push({ pr: pr.number, outcome: "over-cap", detail: `cap ${o.cap} reached; next run` });
        continue;
      }
      r = pollRef(pr, o, deps, contains);
    } catch (e) {
      out.push({
        pr: pr.number,
        outcome: "error",
        detail: `a read failed (${childFailure(e)}); left alone, next run`,
      });
      continue;
    }
    if (r.state === "conflict") {
      out.push({
        pr: pr.number,
        outcome: "conflict",
        detail: "not mergeable: lane must merge master",
      });
    } else if (r.state !== "fresh") {
      out.push({
        pr: pr.number,
        outcome: "stale",
        mergeSha: r.mergeSha,
        detail: `merge ref ${r.state} after ${o.timeoutSec}s (${r.mergeSha ? r.mergeSha.slice(0, 10) : "absent"}): lane must merge master`,
      });
    } else {
      acted++;
      if (o.apply) {
        gh(["pr", "close", String(pr.number), "--repo", repo]);
        try {
          gh(["pr", "reopen", String(pr.number), "--repo", repo]);
        } catch (e) {
          // Fail closed: the PR is now CLOSED. Stop here so no other PR ends up the same way.
          out.push({
            pr: pr.number,
            outcome: "reopen-failed",
            detail: `CLOSED and the reopen failed (${String(e.message).split("\n")[0]}): reopen it by hand: gh pr reopen ${pr.number} --repo ${repo}`,
          });
          return out;
        }
      }
      out.push({
        pr: pr.number,
        outcome: o.apply ? "reopened" : "would-reopen",
        mergeSha: r.mergeSha,
        detail: `merge ref ${r.mergeSha.slice(0, 10)} contains ${target.slice(0, 10)}`,
      });
    }
  }
  return out;
}

function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    console.error(`refresh-merge-refs: ${e.message}`);
    return 2;
  }
  const run = (cmd) => (args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 });
  const gh = run("gh");
  const repo =
    o.repo ??
    String(gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
  const deps = {
    gh,
    git: run("git"),
    repo,
    now: () => Date.now(),
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  };
  return report(refreshAll(o, deps), o, (l) => console.log(l));
}

/** Prints the results; exit 1 when a PR was left closed (a failed reopen), else 0. */
export function report(res, o, log) {
  log(
    `${o.apply ? "APPLY" : "DRY RUN"} since master ${o.sinceMaster.slice(0, 10)}: ${res.length} candidate(s)`,
  );
  for (const r of res) log(`#${r.pr} ${r.outcome}: ${r.detail}`);
  const closed = res.filter((r) => r.outcome === "reopen-failed");
  for (const r of closed) log(`::error title=refresh-merge-refs::#${r.pr} is CLOSED: ${r.detail}`);
  for (const r of res.filter((x) => x.outcome === "error"))
    log(`::warning title=refresh-merge-refs::#${r.pr} skipped: ${r.detail}`);
  return closed.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(main(process.argv.slice(2)));
}
