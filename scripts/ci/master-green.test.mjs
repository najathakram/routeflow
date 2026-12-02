// master-green.test.mjs: the merge desk's master probe, with `gh` faked. Plain node --test, no install.

import test from "node:test";
import assert from "node:assert/strict";
import {
  EXIT,
  MISSING_RED_AFTER,
  REQUIRED,
  commitState,
  describe,
  masterGreen,
  prOf,
  RATE_EXIT,
  RATE_FLOOR,
  rateRefusal,
} from "./master-green.mjs";

const run = (
  name,
  status = "completed",
  conclusion = "success",
  started_at = "2026-11-30T07:00:00Z",
  id = 1,
) => ({
  name,
  status,
  conclusion: status === "completed" ? conclusion : null,
  started_at,
  id,
});
const allGreen = () => REQUIRED.map((n) => run(n));

// commits: [{ sha, message, runs }] newest first
function fakeGh(commits) {
  const calls = [];
  const gh = (p) => {
    calls.push(p);
    if (p.startsWith("repos/acme/app/commits?"))
      return commits.map((c) => ({ sha: c.sha, commit: { message: c.message } }));
    const m = /^repos\/acme\/app\/commits\/(\w+)\/check-runs/.exec(p);
    if (m) return { check_runs: commits.find((c) => c.sha === m[1]).runs };
    throw new Error(`unexpected gh call ${p}`);
  };
  return { gh, calls };
}

test("the required checks are the master-push ones, by their exact names", () => {
  assert.deepEqual(REQUIRED, ["Verify", "Parity", "tool-tests", "light-check"]);
});

test("prOf reads the squash title's PR number only", () => {
  assert.equal(prOf("feat(x): y (#4618)\n\nbody (#1)"), 4618);
  assert.equal(prOf("Merge branch 'x'"), null);
  assert.equal(prOf(undefined), null);
});

test("commitState: green, red on a failed or cancelled or skipped check, pending on running or missing", () => {
  assert.equal(commitState(allGreen()).state, "green");
  const failed = [...allGreen().slice(1), run("Verify", "completed", "failure")];
  assert.deepEqual(commitState(failed), {
    state: "red",
    failing: ["Verify (failure)"],
    waiting: [],
  });
  assert.equal(
    commitState([...allGreen().slice(1), run("Verify", "completed", "cancelled")]).state,
    "red",
  );
  // skipped is the job's `if:` excluding that event (the deploy-driven ci.yml run on a master sha), not a verdict
  assert.deepEqual(
    commitState([...allGreen().slice(1), run("Verify", "completed", "skipped")]).waiting,
    ["Verify (missing)"],
  );
  const deployAfterPush = [
    ...allGreen().slice(1),
    run("Verify", "completed", "success", "2026-11-30T07:00:00Z", 1),
    run("Verify", "completed", "skipped", "2026-11-30T07:20:00Z", 2),
  ];
  assert.equal(
    commitState(deployAfterPush).state,
    "green",
    "a later skipped deploy run must not hide the push verdict",
  );
  assert.equal(
    commitState([...allGreen().slice(1), run("Verify", "in_progress")]).state,
    "pending",
  );
  assert.deepEqual(commitState(allGreen().slice(1)).waiting, ["Verify (missing)"]);
});

test("commitState: the newest attempt of a check counts (a re-run fixes a red)", () => {
  const runs = [
    ...allGreen().slice(1),
    run("Verify", "completed", "failure", "2026-11-30T07:00:00Z", 1),
    run("Verify", "completed", "success", "2026-11-30T07:30:00Z", 2),
  ];
  assert.equal(commitState(runs).state, "green");
});

test("masterGreen: a red head names its commit and PR", () => {
  const { gh } = fakeGh([
    {
      sha: "aaa111",
      message: "fix: z (#4700)",
      runs: [...allGreen().slice(1), run("Verify", "completed", "failure")],
    },
  ]);
  const res = masterGreen({ repo: "acme/app", gh });
  assert.equal(res.state, "red");
  assert.match(
    describe(res),
    /RED at aaa111 \(#4700\): Verify \(failure\)\. Stop merging; the last merged PR is #4700\./,
  );
});

test("masterGreen: a running head over a green settled commit is pending, and the walk stops there", () => {
  const { gh, calls } = fakeGh([
    { sha: "bbb222", message: "feat: b (#4702)", runs: [run("Verify", "in_progress")] },
    { sha: "aaa111", message: "feat: a (#4701)", runs: allGreen() },
    { sha: "zzz000", message: "feat: z (#4699)", runs: [] },
  ]);
  const res = masterGreen({ repo: "acme/app", gh });
  assert.equal(res.state, "pending");
  assert.equal(res.lastSettled.sha, "aaa111");
  assert.equal(calls.filter((c) => c.includes("check-runs")).length, 2);
});

test("masterGreen: a running head does not clear a red settled commit", () => {
  const { gh } = fakeGh([
    { sha: "bbb222", message: "feat: b (#4702)", runs: [run("Verify", "queued")] },
    {
      sha: "aaa111",
      message: "feat: a (#4701)",
      runs: [...allGreen().slice(1), run("Verify", "completed", "failure")],
    },
  ]);
  const res = masterGreen({ repo: "acme/app", gh });
  assert.equal(res.state, "red");
  assert.match(describe(res), /RED at aaa111 \(#4701\)/);
});

test("masterGreen: a check missing on 3 consecutive master commits is RED, naming it (R-442)", () => {
  const noTool = () => allGreen().filter((r) => r.name !== "tool-tests");
  const { gh } = fakeGh([
    { sha: "eee555", message: "feat: e (#4705)", runs: noTool() },
    { sha: "ddd444", message: "feat: d (#4704)", runs: noTool() },
    { sha: "ccc333", message: "feat: c (#4703)", runs: noTool() },
    { sha: "bbb222", message: "feat: b (#4702)", runs: allGreen() },
  ]);
  const res = masterGreen({ repo: "acme/app", gh });
  assert.equal(res.state, "red");
  assert.equal(res.head.sha, "eee555");
  assert.match(res.head.failing.join(), /tool-tests \(missing on the last 3 master commits\)/);
  assert.match(describe(res), /^master-green: RED at eee555 \(#4705\): tool-tests \(missing/);
  assert.equal(MISSING_RED_AFTER, 3);
});

test("masterGreen: missing on only 2 commits, over a green one, stays pending", () => {
  const noTool = () => allGreen().filter((r) => r.name !== "tool-tests");
  const { gh } = fakeGh([
    { sha: "eee555", message: "feat: e (#4705)", runs: noTool() },
    { sha: "ddd444", message: "feat: d (#4704)", runs: noTool() },
    { sha: "ccc333", message: "feat: c (#4703)", runs: allGreen() },
  ]);
  assert.equal(masterGreen({ repo: "acme/app", gh }).state, "pending");
});

test("masterGreen: green head", () => {
  const { gh } = fakeGh([{ sha: "ccc333", message: "ci: x (#4703)", runs: allGreen() }]);
  assert.equal(masterGreen({ repo: "acme/app", gh }).state, "green");
});

test("masterGreen: no commits read is a probe failure, never green", () => {
  assert.throws(() => masterGreen({ repo: "acme/app", gh: () => [] }), /no master commits/);
});

test("exit codes fit the fleet job runner: 0 ok (green or pending), 1 red", () => {
  assert.deepEqual(EXIT, { green: 0, red: 1, pending: 0 });
});

// ── Shared REST budget: the probe reads rate_limit (free) first and does not spend the last calls ──
test("PLANTED rateRefusal: below the floor the probe is not run and says master is unknown", () => {
  const calls = [];
  const gh = (p) => {
    calls.push(p);
    return { resources: { core: { remaining: 40, reset: 1796185144 } } };
  };
  const msg = rateRefusal(gh);
  assert.match(msg, /GitHub REST core has 40 left \(floor 100\)/);
  assert.match(msg, /master state unknown, not probing/);
  assert.deepEqual(calls, ["rate_limit"], "only the free rate_limit read");
});

test("rateRefusal: at the floor the probe runs; a failed or odd rate read never blocks the probe", () => {
  const at = (remaining) => () => ({ resources: { core: { remaining } } });
  assert.equal(rateRefusal(at(100)), null);
  assert.equal(rateRefusal(at(4000)), null);
  assert.equal(
    rateRefusal(() => {
      throw new Error("HTTP 403");
    }),
    null,
    "the probe's own read then reports its own failure",
  );
  assert.equal(
    rateRefusal(() => ({})),
    null,
  );
  assert.equal(RATE_FLOOR, 100);
});

test("a low budget exits 3, never 1 (red master) or 2 (probe failed): the fleet maps 3 to AMBER", () => {
  assert.notEqual(RATE_EXIT, EXIT.red);
  assert.notEqual(RATE_EXIT, 2);
  assert.equal(RATE_EXIT, 3);
});
