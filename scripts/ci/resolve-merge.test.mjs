// node --test scripts/ci/resolve-merge.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolveMerge, PR_ENV } from "./resolve-merge.mjs";

const HEAD = "1".repeat(40);
const BASE_OLD = "2".repeat(40); // master before the event
const BASE_EVT = "3".repeat(40); // master's tip when the run was requested
const BASE_LATER = "6".repeat(40); // master after the event (later merges while the run queued)
const STALE = "4".repeat(40);
const FRESH = "5".repeat(40);
const RUN_AT = "2026-12-01T22:32:33Z";
// For each base, does it contain BASE_EVT? (what compare/BASE_EVT...<base> answers)
const STATUS = { [BASE_OLD]: "behind", [BASE_EVT]: "identical", [BASE_LATER]: "ahead" };

const env = (over = {}) => ({
  EVENT_NAME: "pull_request",
  GITHUB_SHA: STALE, // a reopened event carries the merge GitHub had before it rebuilt the ref
  GITHUB_REPOSITORY: "acme/repo",
  GITHUB_RUN_ID: "99",
  PR_NUMBER: "7",
  HEAD_SHA: HEAD,
  BASE_REF: "master",
  ...over,
});

/** A fake API whose PR answer changes per poll: steps[i] is the PR on poll i (the last one repeats). */
function world(steps, { runError } = {}) {
  let i = 0;
  let clock = 0;
  const calls = [];
  const cur = () => steps[Math.min(i, steps.length - 1)];
  const api = async (p) => {
    calls.push(p);
    const w = cur();
    if (p === "repos/acme/repo/actions/runs/99") {
      if (runError) throw new Error(runError);
      return { created_at: RUN_AT };
    }
    if (p === `repos/acme/repo/commits?sha=master&until=${encodeURIComponent(RUN_AT)}&per_page=1`)
      return [{ sha: BASE_EVT }];
    if (w.error) throw new Error(w.error);
    if (p === "repos/acme/repo/pulls/7")
      return { mergeable: w.mergeable, merge_commit_sha: w.merge, head: { sha: w.head ?? HEAD } };
    if (p === `repos/acme/repo/git/commits/${w.merge}`)
      return { parents: w.parents.map((sha) => ({ sha })) };
    const m = /^repos\/acme\/repo\/compare\/(\w+)\.\.\.(\w+)$/.exec(p);
    if (m && m[1] === BASE_EVT) return { status: STATUS[m[2]] ?? "diverged" };
    throw new Error(`unexpected ${p}`);
  };
  const sleep = async (ms) => {
    clock += ms;
    i++;
  };
  return { deps: { api, sleep, now: () => clock, pollSec: 10, timeoutSec: 60 }, calls };
}

const pr = (base, merge = FRESH) => ({ mergeable: true, merge, parents: [base, HEAD] });

test("a push or dispatch passes github.sha through without calling the API", async () => {
  const { deps, calls } = world([pr(BASE_EVT)]);
  for (const EVENT_NAME of ["push", "workflow_dispatch"]) {
    const r = await resolveMerge(env({ EVENT_NAME, GITHUB_SHA: BASE_EVT }), deps);
    assert.deepEqual([r.ok, r.sha], [true, BASE_EVT]);
  }
  assert.equal(calls.length, 0);
});

test("a merge on master as of the run's request is returned at once", async () => {
  const { deps } = world([pr(BASE_EVT)]);
  const r = await resolveMerge(env(), deps);
  assert.deepEqual([r.ok, r.sha], [true, FRESH]);
});

test("a merge on a LATER master is fine too (it contains the event-time tip)", async () => {
  const { deps } = world([pr(BASE_LATER)]);
  assert.equal((await resolveMerge(env(), deps)).sha, FRESH);
});

test("master moving while the run queued does not matter: the current tip is never required", async () => {
  // GitHub leaves an idle PR's merge on the master it last saw (#4796: still on 62ee771a50 six minutes
  // after b69e631fee landed). The contract is the master that existed when the run was requested.
  const { deps, calls } = world([pr(BASE_EVT)]);
  assert.equal((await resolveMerge(env(), deps)).sha, FRESH);
  assert.ok(!calls.some((c) => c.includes("git/ref/heads")), "never reads the current tip");
});

test("the #4766 stale reopen: a merge on master BEFORE the event waits, then takes the rebuilt merge", async () => {
  const { deps } = world([
    { mergeable: null, merge: null, parents: [] },
    pr(BASE_OLD, STALE),
    pr(BASE_EVT),
  ]);
  const r = await resolveMerge(env(), deps);
  assert.deepEqual([r.ok, r.sha], [true, FRESH]);
});

test("a merge still older than the event at the timeout fails loud, naming the shas; no fallback", async () => {
  const { deps } = world([pr(BASE_OLD, STALE)]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.equal(r.sha, undefined);
  for (const sha of [STALE, BASE_OLD, BASE_EVT])
    assert.match(r.message, new RegExp(sha.slice(0, 10)));
  assert.match(r.message, new RegExp(RUN_AT));
  assert.match(r.message, /60 ?s/);
});

test("a merge whose second parent is not this run's head keeps waiting", async () => {
  const { deps } = world([{ mergeable: true, merge: STALE, parents: [BASE_EVT, "8".repeat(40)] }]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /head/);
});

test("a conflict fails loud at once", async () => {
  const { deps } = world([{ mergeable: false, merge: null, parents: [] }]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /conflict/i);
});

test("a PR head that moved past this run's head fails loud (a newer run tests it)", async () => {
  const { deps } = world([{ ...pr(BASE_EVT), head: "9".repeat(40) }]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /head moved/);
});

test("an API error is retried until the timeout, and named if it never clears", async () => {
  const ok = world([{ error: "HTTP 502" }, pr(BASE_EVT)]);
  assert.equal((await resolveMerge(env(), ok.deps)).sha, FRESH);
  const bad = world([{ error: "HTTP 502" }]);
  const r = await resolveMerge(env(), bad.deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /HTTP 502/);
  const noRun = world([pr(BASE_EVT)], { runError: "HTTP 404" });
  const r2 = await resolveMerge(env(), noRun.deps);
  assert.equal(r2.ok, false);
  assert.match(r2.message, /HTTP 404/);
});

test("a pull_request event with a missing env var fails loud", async () => {
  for (const k of ["HEAD_SHA", "PR_NUMBER", "GITHUB_RUN_ID"]) {
    const { deps } = world([pr(BASE_EVT)]);
    const r = await resolveMerge(env({ [k]: "" }), deps);
    assert.equal(r.ok, false);
    assert.match(r.message, new RegExp(k));
  }
});

// ─── ci.yml wiring ──────────────────────────────────────────────────────────────────────────────
const CI = fs.readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
/** The text of one top-level job (`  <id>:` up to the next job at the same indent). */
function job(id) {
  const lines = CI.split("\n");
  const start = lines.findIndex((l) => l === `  ${id}:`);
  assert.ok(start > 0, `job ${id} exists`);
  let end = start + 1;
  while (end < lines.length && !/^ {2}[a-z0-9_-]+:\s*$/.test(lines[end]) && !/^\S/.test(lines[end]))
    end++;
  return lines.slice(start, end).join("\n");
}

test("ci.yml: no step fetches refs/pull/N/merge by name (it is gone after a close)", () => {
  assert.doesNotMatch(
    CI,
    /refs\/pull\/\$\{\{?\s*[^}]*\}?\}?\/merge|refs\/pull\/\$\{PR_NUMBER\}\/merge/,
  );
});

test("ci.yml: the resolve step sets every env var the script needs on a pull_request (R-752: PR_NUMBER was missing)", () => {
  const r = job("resolve");
  const step = r.slice(r.indexOf("- id: resolve"));
  const envBlock = step.slice(step.indexOf("env:"), step.indexOf("run:"));
  const set = Object.fromEntries(
    [...envBlock.matchAll(/^ {10}([A-Z_]+): (.+)$/gm)].map((m) => [m[1], m[2].trim()]),
  );
  // GITHUB_* come from the runner itself; everything else must be set on the step.
  for (const k of PR_ENV.filter((k) => !k.startsWith("GITHUB_")))
    assert.ok(set[k], `resolve step env lacks ${k}: ${JSON.stringify(set)}`);
  assert.equal(set.PR_NUMBER, "${{ github.event.pull_request.number }}");
  assert.equal(set.HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
  assert.equal(set.BASE_REF, "${{ github.base_ref }}");
  assert.equal(set.EVENT_NAME, "${{ github.event_name }}");
});

test("ci.yml: a job reads needs.<id> only for jobs it needs (resolve must not read its own output)", () => {
  const jobsText = CI.slice(CI.indexOf("\njobs:\n"));
  const ids = [...jobsText.matchAll(/^ {2}([a-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
  assert.ok(ids.includes("resolve") && ids.includes("lanes"), `jobs found: ${ids}`);
  for (const id of ids) {
    const text = job(id);
    const m = /^ {4}needs: (.+)$/m.exec(text);
    const needs = m
      ? m[1]
          .replace(/[[\]\s]/g, "")
          .split(",")
          .filter(Boolean)
      : [];
    for (const [, used] of text.matchAll(/needs\.([a-z0-9_-]+)\./g))
      assert.ok(
        needs.includes(used),
        `job ${id} reads needs.${used} but needs [${needs.join(", ")}]`,
      );
  }
});

test("ci.yml: resolve runs the script with no install, and lanes and Parity need it", () => {
  const r = job("resolve");
  assert.match(r, /node scripts\/ci\/resolve-merge\.mjs/);
  assert.doesNotMatch(r, /npm (ci|install)|setup-node/);
  assert.match(r, /^ {6}sha: \$\{\{ steps\.\w+\.outputs\.sha \}\}\s*$/m);
  assert.match(job("lanes"), /^ {4}needs: resolve\s*$/m);
  assert.match(job("parity"), /^ {4}needs: resolve\s*$/m);
  assert.match(job("lanes"), /^ {6}sha: \$\{\{ needs\.resolve\.outputs\.sha \}\}\s*$/m);
});

test("ci.yml: every checkout in lanes, Parity and Verify checks out the resolved sha", () => {
  for (const [id, src] of [
    ["lanes", "needs.resolve.outputs.sha"],
    ["parity", "needs.resolve.outputs.sha"],
    ["verify", "needs.lanes.outputs.sha"],
  ]) {
    const text = job(id);
    const checkouts = text.split(/(?=^ {6}- )/m).filter((s) => s.includes("actions/checkout@"));
    assert.ok(checkouts.length > 0, `${id} has a checkout`);
    for (const c of checkouts)
      assert.ok(c.includes(`ref: \${{ ${src} }}`), `${id} checkout uses ${src}:\n${c}`);
  }
});

test("ci.yml: resolve may read the run (actions: read) to find when it was requested", () => {
  assert.match(job("resolve"), /^ {6}actions: read\s*$/m);
});
