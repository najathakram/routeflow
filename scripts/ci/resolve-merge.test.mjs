// node --test scripts/ci/resolve-merge.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolveMerge } from "./resolve-merge.mjs";

const HEAD = "1".repeat(40);
const BASE_OLD = "2".repeat(40);
const BASE_NEW = "3".repeat(40);
const STALE = "4".repeat(40);
const FRESH = "5".repeat(40);
const EVENT_SHA = STALE; // a reopened event carries the merge GitHub had before it rebuilt the ref

const env = (over = {}) => ({
  EVENT_NAME: "pull_request",
  GITHUB_SHA: EVENT_SHA,
  GITHUB_REPOSITORY: "acme/repo",
  PR_NUMBER: "7",
  HEAD_SHA: HEAD,
  BASE_REF: "master",
  ...over,
});

/** A fake API whose answers change per poll: `steps[i]` is the world on poll i (the last one repeats). */
function world(steps) {
  let i = 0;
  let clock = 0;
  const calls = [];
  const cur = () => steps[Math.min(i, steps.length - 1)];
  const api = async (p) => {
    calls.push(p);
    const w = cur();
    if (w.error) throw new Error(w.error);
    if (p === "repos/acme/repo/pulls/7")
      return { mergeable: w.mergeable, merge_commit_sha: w.merge, head: { sha: w.head ?? HEAD } };
    if (p === `repos/acme/repo/git/commits/${w.merge}`)
      return { parents: w.parents.map((sha) => ({ sha })) };
    if (p === "repos/acme/repo/git/ref/heads/master") return { object: { sha: w.base } };
    throw new Error(`unexpected ${p}`);
  };
  const sleep = async (ms) => {
    clock += ms;
    i++;
  };
  return { deps: { api, sleep, now: () => clock, pollSec: 10, timeoutSec: 60 }, calls };
}

const fresh = { mergeable: true, merge: FRESH, parents: [BASE_NEW, HEAD], base: BASE_NEW };

test("a push or dispatch passes github.sha through without calling the API", async () => {
  const { deps, calls } = world([fresh]);
  for (const EVENT_NAME of ["push", "workflow_dispatch"]) {
    const r = await resolveMerge(env({ EVENT_NAME, GITHUB_SHA: BASE_NEW }), deps);
    assert.deepEqual([r.ok, r.sha], [true, BASE_NEW]);
  }
  assert.equal(calls.length, 0);
});

test("a fresh merge (parents = [base tip, head]) is returned at once", async () => {
  const { deps } = world([fresh]);
  const r = await resolveMerge(env(), deps);
  assert.deepEqual([r.ok, r.sha], [true, FRESH]);
});

test("waits through mergeable=null and a stale base, then returns the fresh merge, never github.sha", async () => {
  const { deps } = world([
    { mergeable: null, merge: null, parents: [], base: BASE_NEW },
    { mergeable: true, merge: STALE, parents: [BASE_OLD, HEAD], base: BASE_NEW },
    fresh,
  ]);
  const r = await resolveMerge(env(), deps);
  assert.deepEqual([r.ok, r.sha], [true, FRESH]);
});

test("a merge still stale at the timeout fails loud, naming the shas; no fallback", async () => {
  const { deps } = world([
    { mergeable: true, merge: STALE, parents: [BASE_OLD, HEAD], base: BASE_NEW },
  ]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.equal(r.sha, undefined);
  assert.match(r.message, new RegExp(STALE.slice(0, 10)));
  assert.match(r.message, new RegExp(BASE_OLD.slice(0, 10)));
  assert.match(r.message, new RegExp(BASE_NEW.slice(0, 10)));
  assert.match(r.message, /60 ?s/);
});

test("a conflict fails loud at once", async () => {
  const { deps } = world([{ mergeable: false, merge: null, parents: [], base: BASE_NEW }]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /conflict/i);
});

test("a PR head that moved past this run's head fails loud (a newer run tests it)", async () => {
  const { deps } = world([{ ...fresh, head: "9".repeat(40) }]);
  const r = await resolveMerge(env(), deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /head moved/);
});

test("an API error is retried until the timeout, and named if it never clears", async () => {
  const ok = world([{ error: "HTTP 502" }, fresh]);
  assert.equal((await resolveMerge(env(), ok.deps)).sha, FRESH);
  const bad = world([{ error: "HTTP 502" }]);
  const r = await resolveMerge(env(), bad.deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /HTTP 502/);
});

test("a pull_request event with a missing env var fails loud", async () => {
  const { deps } = world([fresh]);
  const r = await resolveMerge(env({ HEAD_SHA: "" }), deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /HEAD_SHA/);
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
