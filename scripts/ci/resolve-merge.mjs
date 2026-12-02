#!/usr/bin/env node
// Resolve the exact tree a CI run tests, once, for every job of the run (ci.yml `resolve` job).
//
// WHY (2026-12-01, after #4779). For pull_request events, github.sha is the merge commit GitHub had
// WHEN THE EVENT FIRED. A `reopened` event can carry the merge built before the close: #4766 was
// reopened at 22:32:29Z and run 46760820529 tested ffe768916c (built 19:51Z, without #4779) while
// GitHub wrote the fresh merge 8ef346c2 at 22:32:30Z. And closing deletes refs/pull/N/merge until
// GitHub rebuilds it (#4776: still missing 2 h later), so steps that fetched it BY NAME died with
// `couldn't find remote ref` (exit 128).
//
// So, for a pull_request event: read pulls/N (which also starts GitHub's mergeability rebuild) and
// poll until merge_commit_sha's parents are exactly [the base branch tip, this run's head]. Print that
// sha as the job output. On a conflict, a moved head, or a timeout, fail loud with `::error::` naming
// the shas. NEVER fall back to github.sha or the head: a stale tree reported green is the failure.
// Any other event (push, workflow_dispatch) passes github.sha through.
//
// Env: EVENT_NAME GITHUB_SHA GITHUB_REPOSITORY PR_NUMBER HEAD_SHA BASE_REF GH_TOKEN GITHUB_OUTPUT
//      RESOLVE_TIMEOUT_SEC (default 300) RESOLVE_POLL_SEC (default 10)
// Plain node (fetch), no dependencies: the job installs nothing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const short = (s) => (s ? String(s).slice(0, 10) : "none");

/** Returns { ok: true, sha, message } or { ok: false, message }. `deps.api(path)` resolves JSON or throws. */
export async function resolveMerge(env, deps) {
  if (env.EVENT_NAME !== "pull_request") {
    if (!env.GITHUB_SHA) return { ok: false, message: "GITHUB_SHA is empty" };
    return {
      ok: true,
      sha: env.GITHUB_SHA,
      message: `${env.EVENT_NAME}: testing ${env.GITHUB_SHA}`,
    };
  }
  for (const k of ["GITHUB_REPOSITORY", "PR_NUMBER", "HEAD_SHA", "BASE_REF"])
    if (!env[k]) return { ok: false, message: `${k} is empty on a pull_request event` };
  const { api, sleep, now, pollSec, timeoutSec } = deps;
  const repo = env.GITHUB_REPOSITORY;
  const deadline = now() + timeoutSec * 1000;
  let last = "no answer yet";
  for (;;) {
    try {
      const pr = await api(`repos/${repo}/pulls/${env.PR_NUMBER}`);
      if (pr.head?.sha && pr.head.sha !== env.HEAD_SHA)
        return {
          ok: false,
          message: `PR head moved to ${short(pr.head.sha)} (this run is for ${short(env.HEAD_SHA)}); a newer run tests it`,
        };
      if (pr.mergeable === false)
        return {
          ok: false,
          message: `#${env.PR_NUMBER} has a merge conflict with ${env.BASE_REF}: merge ${env.BASE_REF} into the branch`,
        };
      if (pr.mergeable === null || pr.mergeable === undefined || !pr.merge_commit_sha) {
        last = "GitHub has not computed the merge yet (mergeable=null)";
      } else {
        const merge = pr.merge_commit_sha;
        const commit = await api(`repos/${repo}/git/commits/${merge}`);
        const parents = (commit.parents ?? []).map((p) => p.sha);
        const ref = await api(`repos/${repo}/git/ref/heads/${env.BASE_REF}`);
        const tip = ref.object?.sha;
        if (parents.length === 2 && parents[0] === tip && parents[1] === env.HEAD_SHA)
          return {
            ok: true,
            sha: merge,
            message: `testing merge ${merge} = ${env.BASE_REF} ${tip} + head ${env.HEAD_SHA}${merge === env.GITHUB_SHA ? "" : ` (the event carried ${short(env.GITHUB_SHA)}, a stale merge)`}`,
          };
        last = `merge ${short(merge)} has parents [${parents.map(short).join(", ")}], want [${short(tip)} (${env.BASE_REF} tip), ${short(env.HEAD_SHA)} (head)]`;
      }
    } catch (e) {
      last = `API error: ${e.message}`;
    }
    if (now() >= deadline)
      return {
        ok: false,
        message: `no fresh merge for #${env.PR_NUMBER} after ${timeoutSec}s: ${last}. The event carried ${short(env.GITHUB_SHA)}; not testing it. Push, or close and reopen once the merge is fresh.`,
      };
    await sleep(pollSec * 1000);
  }
}

async function main() {
  const env = process.env;
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const api = async (p) => {
    const res = await fetch(`https://api.github.com/${p}`, {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${p}`);
    return res.json();
  };
  const num = (v, d) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const r = await resolveMerge(env, {
    api,
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    now: () => Date.now(),
    pollSec: num(env.RESOLVE_POLL_SEC, 10),
    timeoutSec: num(env.RESOLVE_TIMEOUT_SEC, 300),
  });
  if (!r.ok) {
    console.log(`::error title=Resolve merge::${r.message}`);
    return 1;
  }
  if (!env.GITHUB_OUTPUT) {
    console.log("::error title=Resolve merge::GITHUB_OUTPUT is not set; no job can read the sha");
    return 2;
  }
  fs.appendFileSync(env.GITHUB_OUTPUT, `sha=${r.sha}\n`);
  console.log(`::notice title=Resolve merge::${r.message}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main();
}
