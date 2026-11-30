// L5a: item status comes from GitHub, not from agents typing it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LIVE_CONTEXTS,
  NOT_MEASURED,
  checkResult,
  ghRollupResult,
  liveOf,
  parsePrTruth,
  truthFresh,
  itemGithub,
  servingCommit,
  compareTruth,
} from "../lib/github-truth.mjs";
import { GRAPHQL_QUERY } from "../lib/collector.mjs";
import { buildSnapshot } from "../lib/snapshot.mjs";
import { LEGACY_CONFIG as DEFAULT_CONFIG } from "./legacy-config.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const allLive = LIVE_CONTEXTS.map((context) => ({ context, state: "SUCCESS" }));

const gql = {
  data: {
    repository: {
      open: {
        nodes: [
          {
            number: 11,
            state: "OPEN",
            headRefOid: A,
            mergeable: "CONFLICTING",
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
          },
          {
            number: 12,
            state: "OPEN",
            headRefOid: B,
            mergeable: "MERGEABLE",
            commits: { nodes: [] },
          },
        ],
      },
      merged: {
        nodes: [
          {
            number: 9,
            state: "MERGED",
            headRefOid: B,
            mergeCommit: { oid: M, status: { contexts: allLive } },
          },
          {
            number: 8,
            state: "MERGED",
            headRefOid: A,
            mergeCommit: { oid: B, status: { contexts: allLive.slice(0, 3) } },
          },
        ],
      },
    },
  },
};

test("the GraphQL query asks for what gh pr list --json gives: state, mergeable, merge-commit statuses", () => {
  assert.match(GRAPHQL_QUERY, /nodes \{ number state mergeable title/);
  assert.match(GRAPHQL_QUERY, /mergeCommit \{ oid status \{ contexts \{ context state \} \} \}/);
});

test("checkResult: the rollup state becomes one plain word", () => {
  assert.equal(checkResult("SUCCESS"), "success");
  assert.equal(checkResult("FAILURE"), "failure");
  assert.equal(checkResult("ERROR"), "failure");
  assert.equal(checkResult("PENDING"), "pending");
  assert.equal(checkResult("EXPECTED"), "pending");
  assert.equal(checkResult(null), "none");
  assert.equal(checkResult(undefined), "none");
});

test("ghRollupResult: gh pr list's check list folds the same way as GraphQL's rollup", () => {
  assert.equal(ghRollupResult([]), "none");
  assert.equal(
    ghRollupResult([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }]),
    "success",
  );
  assert.equal(
    ghRollupResult([
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { status: "COMPLETED", conclusion: "SKIPPED" },
      { status: "COMPLETED", conclusion: "NEUTRAL" },
    ]),
    "success",
  );
  assert.equal(ghRollupResult([{ status: "IN_PROGRESS", conclusion: "" }]), "pending");
  assert.equal(
    ghRollupResult([
      { status: "IN_PROGRESS", conclusion: "" },
      { status: "COMPLETED", conclusion: "FAILURE" },
    ]),
    "failure",
  );
  assert.equal(ghRollupResult([{ __typename: "StatusContext", state: "PENDING" }]), "pending");
  assert.equal(ghRollupResult([{ __typename: "StatusContext", state: "ERROR" }]), "failure");
});

test("liveOf: live only when all four Railway statuses on the merge commit are SUCCESS", () => {
  assert.deepEqual(liveOf(allLive), { live: true, waiting: [] });
  const three = liveOf(allLive.slice(0, 3));
  assert.equal(three.live, false);
  assert.deepEqual(three.waiting, [LIVE_CONTEXTS[3]]);
  const failed = liveOf([...allLive.slice(1), { context: LIVE_CONTEXTS[0], state: "FAILURE" }]);
  assert.equal(failed.live, false);
  assert.deepEqual(failed.waiting, [LIVE_CONTEXTS[0]]);
  assert.equal(liveOf(null).live, false);
  // The REST status API says "success"; GraphQL says "SUCCESS". Both count.
  assert.equal(liveOf(LIVE_CONTEXTS.map((context) => ({ context, state: "success" }))).live, true);
  assert.equal(LIVE_CONTEXTS.length, 4);
});

test("parsePrTruth: one row per PR with state, head sha, mergeable, checks, merge sha and live", () => {
  const t = parsePrTruth(gql);
  assert.deepEqual(t.get(11), {
    number: 11,
    state: "open",
    headSha: A,
    mergeable: "conflicting",
    checks: "failure",
    mergeSha: null,
    live: null,
    waiting: [],
  });
  assert.equal(t.get(12).mergeable, "mergeable");
  assert.equal(t.get(12).checks, "none");
  assert.deepEqual(t.get(9), {
    number: 9,
    state: "merged",
    headSha: B,
    mergeable: null,
    checks: null,
    mergeSha: M,
    live: true,
    waiting: [],
  });
  assert.equal(t.get(8).live, false);
  assert.deepEqual(t.get(8).waiting, [LIVE_CONTEXTS[3]]);
  assert.equal(parsePrTruth({}).size, 0);
});

test("truthFresh: only an ok source inside its interval × factor counts", () => {
  const now = 1_000_000;
  assert.equal(truthFresh({ ok: true, at: now - 60_000, intervalSec: 60 }, now, 3), true);
  assert.equal(truthFresh({ ok: true, at: now - 200_000, intervalSec: 60 }, now, 3), false);
  assert.equal(truthFresh({ ok: false, at: now, intervalSec: 60 }, now, 3), false);
  assert.equal(truthFresh(undefined, now, 3), false);
  assert.equal(truthFresh({ ok: true, at: now, intervalSec: 60, data: {} }, now, 3), true);
});

test("itemGithub: a failed or stale collector shows not measured, never the last good green", () => {
  const truth = parsePrTruth(gql);
  assert.deepEqual(itemGithub([9], truth, false), {
    measured: false,
    label: NOT_MEASURED,
    prs: [],
  });
  const ok = itemGithub(["9", 11], truth, true);
  assert.equal(ok.measured, true);
  assert.deepEqual(
    ok.prs.map((p) => [p.number, p.state, p.live]),
    [
      [9, "merged", true],
      [11, "open", null],
    ],
  );
  // A linked PR outside the fetched window is not measured on its own; it is never guessed.
  const gone = itemGithub([4000], truth, true);
  assert.deepEqual(gone.prs, [{ number: 4000, measured: false, label: NOT_MEASURED }]);
  assert.deepEqual(itemGithub([], truth, true), { measured: true, prs: [] });
});

test("servingCommit: Railway's deploy sha first, then the checkout's HEAD, else not measured", () => {
  assert.equal(
    servingCommit({ RAILWAY_GIT_COMMIT_SHA: M }, () => A),
    M,
  );
  assert.equal(
    servingCommit({}, () => `${A}\n`),
    A,
  );
  assert.equal(
    servingCommit({}, () => null),
    null,
  );
  assert.equal(
    servingCommit({}, () => "not a sha"),
    null,
  );
  assert.equal(
    servingCommit({}, () => {
      throw new Error("no git");
    }),
    null,
  );
});

test("compareTruth: field by field against gh pr list --json", () => {
  const ours = parsePrTruth(gql);
  const gh = [
    {
      number: 11,
      state: "OPEN",
      headRefOid: A,
      mergeable: "CONFLICTING",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
      mergeCommit: null,
    },
    {
      number: 9,
      state: "MERGED",
      headRefOid: B,
      mergeable: "UNKNOWN",
      statusCheckRollup: [],
      mergeCommit: { oid: M },
    },
    {
      number: 12,
      state: "OPEN",
      headRefOid: A,
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
      mergeCommit: null,
    },
  ];
  const r = compareTruth(ours, gh);
  assert.equal(r.compared, 3);
  assert.equal(r.matched, 2);
  assert.deepEqual(r.mismatches, [{ number: 12, field: "headSha", ours: B, github: A }]);
});

const srcOk = (data, at) => ({ ok: true, at, intervalSec: 60, data });

test("snapshot: items carry the GitHub facts, PR rows carry mergeable and live, and the serving commit shows", () => {
  const now = Date.parse("2026-11-29T23:00:00Z");
  const events = [
    {
      v: 1,
      id: "pc-1795000000000-a001",
      ts: "2026-11-29T10:00:00Z",
      machine: "pc",
      actor: "lead",
      lane: "lead",
      kind: "item.new",
      item: "W-1",
      data: { title: "acme thing", type: "feature", status: "review", links: { prs: [9] } },
    },
  ];
  const github = {
    open: [],
    merged: [
      { number: 9, title: "t", branch: "feat/x", mergedAt: "2026-11-29T12:00:00Z", mergeSha: M },
    ],
    master: null,
    deploys: [],
    truth: parsePrTruth(gql),
  };
  const fresh = buildSnapshot({
    sources: { specs: srcOk({ events }, now), github: srcOk(github, now) },
    config: DEFAULT_CONFIG,
    now,
    serving: M,
  });
  assert.equal(fresh.serving.commit, M);
  const it = fresh.items.find((i) => i.id === "W-1");
  assert.equal(it.github.measured, true);
  assert.equal(it.github.prs[0].live, true);
  assert.equal(fresh.prs.merged[0].live, true);

  const failed = buildSnapshot({
    sources: {
      specs: srcOk({ events }, now),
      github: { ...srcOk(github, now - 3600_000), ok: false },
    },
    config: DEFAULT_CONFIG,
    now,
    serving: null,
  });
  assert.equal(failed.serving.commit, null);
  const it2 = failed.items.find((i) => i.id === "W-1");
  assert.deepEqual(it2.github, { measured: false, label: NOT_MEASURED, prs: [] });
  assert.equal(failed.prs.merged[0].live, null);
});
