// master-green.test.mjs: the merge desk's master probe, with `gh` faked. Plain node --test, no install.

import test from "node:test";
import assert from "node:assert/strict";
import {
  EXIT,
  LOOKBACK,
  REQUIRED,
  LATE_REQUIRED,
  hasPushTrigger,
  STALE_RED_AFTER_MIN,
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

const PUSH_ON =
  'name: Migration replay\n\non:\n  # a comment\n  push:\n    branches: [master]\n  pull_request:\n    paths:\n      - "a"\n';
const NO_PUSH =
  'name: Migration replay\n\non:\n  pull_request:\n    paths:\n      - "a"\n  workflow_dispatch:\n';
// commits: [{ sha, message, date?, runs, workflow? }] newest first (date: the commit's committer date; default now)
function fakeGh(commits) {
  const calls = [];
  const gh = (p) => {
    calls.push(p);
    if (p.startsWith("repos/acme/app/commits?"))
      return commits.map((c) => ({
        sha: c.sha,
        commit: { message: c.message, committer: { date: c.date ?? new Date().toISOString() } },
      }));
    const m = /^repos\/acme\/app\/commits\/(\w+)\/check-runs/.exec(p);
    if (m) return { check_runs: commits.find((c) => c.sha === m[1]).runs };
    // The workflow file at a commit: `workflow: false` = no push trigger, "error" = the read fails, default = trigger.
    const w = /^repos\/acme\/app\/contents\/[^?]+\?ref=(\w+)$/.exec(p);
    if (w) {
      const wf = commits.find((c) => c.sha === w[1]).workflow;
      if (wf === "error") throw new Error("HTTP 502");
      return {
        encoding: "base64",
        content: Buffer.from(wf === false ? NO_PUSH : PUSH_ON).toString("base64"),
      };
    }
    throw new Error(`unexpected gh call ${p}`);
  };
  return { gh, calls };
}

test("the required checks are the master-push ones, by their exact names", () => {
  assert.deepEqual(REQUIRED, [
    "Verify",
    "Parity",
    "tool-tests",
    "light-check",
    "Replay migrations on a fresh database",
  ]);
});

test("prOf reads the squash title's PR number only", () => {
  assert.equal(prOf("feat(x): y (#4618)\n\nbody (#1)"), 4618);
  assert.equal(prOf("Merge branch 'x'"), null);
  assert.equal(prOf(undefined), null);
});

test("commitState: green, red on a failed check, pending on running, missing or skipped", () => {
  assert.equal(commitState(allGreen()).state, "green");
  const failed = [...allGreen().slice(1), run("Verify", "completed", "failure")];
  assert.deepEqual(commitState(failed), {
    state: "red",
    failing: ["Verify (failure)"],
    waiting: [],
  });
  assert.equal(
    commitState([...allGreen().slice(1), run("Verify", "completed", "timed_out")]).state,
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

// ─── ci.yml's master concurrency queue (cancel-in-progress: false keeps ONE pending run) ─────────────
// Merges a few minutes apart supersede the pending run: its push run ends `cancelled`, before its jobs
// start (no check runs: "missing") or with them cancelled. Nothing failed; the next run that finishes
// tests a later master that contains that commit, so it COVERS it. The newest commit with a finished
// result decides. RED stays for a real failure, or when nothing has finished for STALE_RED_AFTER_MIN.
const at = (min) => new Date(Date.parse("2026-12-02T06:00:00Z") + min * 60_000).toISOString();
const NOW = Date.parse(at(0));
const greenAt = (min) => REQUIRED.map((n) => ({ ...run(n), completed_at: at(min) }));
const cancelled = () => REQUIRED.map((n) => run(n, "completed", "cancelled"));

test("commitState: a cancelled check is no verdict (a superseded run), never red", () => {
  const res = commitState([...allGreen().slice(1), run("Verify", "completed", "cancelled")]);
  assert.equal(res.state, "pending");
  assert.deepEqual(res.waiting, ["Verify (cancelled)"]);
  assert.deepEqual(res.failing, []);
});

test("masterGreen: cancelled, cancelled, green (newest first) is covered by the green run, not RED", () => {
  const { gh } = fakeGh([
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-6), runs: cancelled() },
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-9), runs: cancelled() },
    { sha: "aaa111", message: "feat: a (#4701)", date: at(-50), runs: greenAt(-8) },
  ]);
  const res = masterGreen({ repo: "acme/app", gh, now: NOW });
  assert.equal(res.state, "pending");
  assert.equal(res.lastSettled.sha, "aaa111");
  assert.equal(EXIT[res.state], 0);
});

test("masterGreen: green head over cancelled commits is GREEN (a later green covers them)", () => {
  const { gh } = fakeGh([
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-50), runs: greenAt(-2) },
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-52), runs: cancelled() },
    { sha: "aaa111", message: "feat: a (#4701)", date: at(-55), runs: cancelled() },
  ]);
  assert.equal(masterGreen({ repo: "acme/app", gh, now: NOW }).state, "green");
});

test("masterGreen: the 12-02 queue (queued head, a cancelled push, a running one) over green is PENDING", () => {
  // Before: Verify missing on the last 3 master commits -> RED, though nothing had failed.
  const running = [
    ...allGreen().filter((r) => r.name !== "Verify" && r.name !== "Parity"),
    run("Parity", "in_progress"),
  ];
  const { gh } = fakeGh([
    { sha: "ddd444", message: "feat: d (#4704)", date: at(-3), runs: [] },
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-7), runs: [] },
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-25), runs: running },
    { sha: "aaa111", message: "feat: a (#4701)", date: at(-70), runs: greenAt(-20) },
  ]);
  const res = masterGreen({ repo: "acme/app", gh, now: NOW });
  assert.equal(res.state, "pending");
  assert.equal(res.lastSettled.sha, "aaa111");
  assert.match(describe(res), /^master-green: PENDING at ddd444 \(#4704\)/);
  assert.match(describe(res), /last settled aaa111 \(#4701\) green/);
});

test("masterGreen: a real failure on the newest finished commit stays RED under cancelled newer ones", () => {
  const failedVerify = { ...run("Verify", "completed", "failure"), completed_at: at(-5) };
  const { gh } = fakeGh([
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-4), runs: cancelled() },
    {
      sha: "bbb222",
      message: "feat: b (#4702)",
      date: at(-30),
      runs: [...greenAt(-5).slice(1), failedVerify],
    },
  ]);
  const res = masterGreen({ repo: "acme/app", gh, now: NOW });
  assert.equal(res.state, "red");
  assert.match(describe(res), /RED at bbb222 \(#4702\): Verify \(failure\)/);
});

test("masterGreen: nothing finished for more than 60 min since an unsettled merge is RED, naming what waits", () => {
  const noTool = () => greenAt(-200).filter((r) => r.name !== "tool-tests");
  const { gh } = fakeGh([
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-30), runs: noTool() },
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-61), runs: noTool() },
    { sha: "aaa111", message: "feat: a (#4701)", date: at(-240), runs: greenAt(-200) },
  ]);
  const res = masterGreen({ repo: "acme/app", gh, now: NOW });
  assert.equal(res.state, "red");
  assert.equal(res.head.sha, "ccc333");
  assert.match(res.head.failing.join(), /no finished run on master for 61 min/);
  assert.match(res.head.failing.join(), /tool-tests \(missing\)/);
  assert.match(describe(res), /^master-green: RED at ccc333 \(#4703\): no finished run/);
  assert.equal(STALE_RED_AFTER_MIN, 60);
});

test("masterGreen: the stale clock starts at the later of the last finish and the first unsettled merge", () => {
  // Busy queue: first unsettled merge 70 min ago, but a run finished 20 min ago -> not stale.
  const busy = fakeGh([
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-10), runs: [] },
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-70), runs: cancelled() },
    { sha: "aaa111", message: "feat: a (#4701)", date: at(-75), runs: greenAt(-20) },
  ]);
  assert.equal(masterGreen({ repo: "acme/app", gh: busy.gh, now: NOW }).state, "pending");
  // Quiet master: the last finish was hours ago, the new merge only 10 min -> not stale.
  const quiet = fakeGh([
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-10), runs: [] },
    { sha: "aaa111", message: "feat: a (#4701)", date: at(-400), runs: greenAt(-360) },
  ]);
  assert.equal(masterGreen({ repo: "acme/app", gh: quiet.gh, now: NOW }).state, "pending");
  // 59 min is not stale yet; 61 is.
  const edge = (min) =>
    fakeGh([
      { sha: "bbb222", message: "feat: b (#4702)", date: at(-min), runs: [] },
      { sha: "aaa111", message: "feat: a (#4701)", date: at(-400), runs: greenAt(-360) },
    ]).gh;
  assert.equal(masterGreen({ repo: "acme/app", gh: edge(59), now: NOW }).state, "pending");
  assert.equal(masterGreen({ repo: "acme/app", gh: edge(61), now: NOW }).state, "red");
});

test("masterGreen: no settled commit in the lookback is RED once the oldest read is stale, else pending", () => {
  const commits = (oldestMin) =>
    Array.from({ length: LOOKBACK }, (_, i) => ({
      sha: `c${String(i).padStart(5, "0")}`,
      message: `feat: n (#${4800 - i})`,
      date: at(-(i === LOOKBACK - 1 ? oldestMin : i + 1)),
      runs: cancelled(),
    }));
  const fresh = fakeGh(commits(40));
  const res = masterGreen({ repo: "acme/app", gh: fresh.gh, now: NOW });
  assert.equal(res.state, "pending");
  assert.match(describe(res), new RegExp(`no settled commit in the last ${LOOKBACK}`));
  assert.equal(fresh.calls.filter((c) => c.includes("check-runs")).length, LOOKBACK);
  assert.equal(
    masterGreen({ repo: "acme/app", gh: fakeGh(commits(90)).gh, now: NOW }).state,
    "red",
  );
});

test("masterGreen: a check missing on 3 recent commits over a green one is pending (R-442 is now the clock)", () => {
  const noTool = () => greenAt(-15).filter((r) => r.name !== "tool-tests");
  const { gh } = fakeGh([
    { sha: "eee555", message: "feat: e (#4705)", date: at(-5), runs: noTool() },
    { sha: "ddd444", message: "feat: d (#4704)", date: at(-12), runs: noTool() },
    { sha: "ccc333", message: "feat: c (#4703)", date: at(-20), runs: noTool() },
    { sha: "bbb222", message: "feat: b (#4702)", date: at(-40), runs: greenAt(-15) },
  ]);
  assert.equal(masterGreen({ repo: "acme/app", gh, now: NOW }).state, "pending");
});

// W-1972 F6-F8: a commit owes the replay run only when its own db-migrations.yml has a push trigger on master.
const REPLAY = "Replay migrations on a fresh database";
const T0 = Date.parse("2026-12-20T00:00:00Z");
const min = (n) => new Date(T0 + n * 60_000).toISOString(); // n minutes after T0
const okAt = (m, withReplay) =>
  greenAt(0)
    .filter((r) => withReplay || r.name !== REPLAY)
    .map((r) => ({ ...r, completed_at: min(m) }));
// A commit merged before the lane ran on push: no trigger in its workflow file, no replay run.
const old = (i) => ({
  sha: `o${String(i).padStart(5, "0")}`,
  message: `feat: o (#${4700 - i})`,
  date: min(-600 - i * 30),
  runs: okAt(-590 - i * 30, false),
  workflow: false,
});

test("hasPushTrigger: master push in a flow list or a block list, never a comment or another branch", () => {
  assert.equal(hasPushTrigger(PUSH_ON), true);
  assert.equal(hasPushTrigger(NO_PUSH), false);
  assert.equal(hasPushTrigger("on:\n  push:\n    branches:\n      - main\n      - master\n"), true);
  assert.equal(hasPushTrigger("on:\n  push:\n    branches: [main]\n"), false);
  assert.equal(
    hasPushTrigger("on:\n  # push:\n  #   branches: [master]\n  pull_request:\n"),
    false,
  );
  assert.equal(hasPushTrigger(""), false);
});

test("masterGreen: a commit whose workflow has no push trigger is waived for the replay lane", () => {
  assert.equal(LATE_REQUIRED[REPLAY].allowanceMin, 120);
  const olds = Array.from({ length: LOOKBACK }, (_, i) => old(i));
  assert.equal(masterGreen({ repo: "acme/app", gh: fakeGh(olds).gh, now: T0 }).state, "green");
});

test("masterGreen: a commit with the trigger and no replay run is pending, then RED past 120 min", () => {
  const head = { sha: "h00001", message: "feat: h (#4800)", date: min(10), runs: okAt(12, false) };
  const readAt = (m) =>
    masterGreen({ repo: "acme/app", gh: fakeGh([head, old(0)]).gh, now: Date.parse(min(m)) });
  assert.equal(readAt(100).state, "pending");
  assert.deepEqual(readAt(100).head.waiting, [`${REPLAY} (missing)`]);
  assert.equal(readAt(129).state, "pending"); // 119 min after the commit
  const stale = readAt(131); // 121 min
  assert.equal(stale.state, "red");
  assert.match(stale.head.failing.join(), new RegExp(`over 120; waiting: ${REPLAY} \\(missing\\)`));
});

test("masterGreen: a train merge before this PR lands, then this PR with its replay running, is pending, not red", () => {
  // Newest first: this PR's merge (trigger, replay running); a train merge dated after the old ones but before it
  // (no trigger yet, so no run); an old commit. The train merge is waived by its own file, not by a date.
  const pr = {
    sha: "p00001",
    message: "ci: replay (#5495)",
    date: min(50),
    runs: [...okAt(52, false), run(REPLAY, "in_progress")],
  };
  const train = {
    sha: "t00001",
    message: "feat: t (#5400)",
    date: min(20),
    runs: okAt(22, false),
    workflow: false,
  };
  const res = masterGreen({
    repo: "acme/app",
    gh: fakeGh([pr, train, old(0)]).gh,
    now: Date.parse(min(70)),
  });
  assert.equal(res.state, "pending");
  assert.deepEqual(res.head.waiting, [`${REPLAY} (in_progress)`]);
  assert.equal(res.lastSettled.sha, "t00001");
  assert.equal(EXIT[res.state], 0);
});

test("masterGreen: a failed workflow-file read is not waived (fail closed)", () => {
  const head = {
    sha: "h00001",
    message: "feat: h (#4800)",
    date: min(10),
    runs: okAt(12, false),
    workflow: "error",
  };
  const res = masterGreen({ repo: "acme/app", gh: fakeGh([head]).gh, now: Date.parse(min(40)) });
  assert.equal(res.state, "pending");
  assert.deepEqual(res.head.waiting, [`${REPLAY} (missing)`]);
  // A read that is not base64 content is the same.
  const odd = (p) =>
    p.includes("/contents/")
      ? { message: "Not Found" }
      : fakeGh([{ ...head, workflow: undefined }]).gh(p);
  assert.equal(
    masterGreen({ repo: "acme/app", gh: odd, now: Date.parse(min(40)) }).state,
    "pending",
  );
  // And it turns red past the allowance, never green.
  assert.equal(
    masterGreen({ repo: "acme/app", gh: fakeGh([head]).gh, now: Date.parse(min(140)) }).state,
    "red",
  );
});

test("masterGreen: a replay lane that dies after working is RED and stays RED after 10 more commits", () => {
  const died = (conclusion) => ({
    sha: "x00001",
    message: "feat: x (#4900)",
    date: min(10),
    runs: [...okAt(12, false), { ...run(REPLAY, "completed", conclusion), completed_at: min(40) }],
  });
  for (const conclusion of ["failure", "timed_out"]) {
    const red = masterGreen({
      repo: "acme/app",
      gh: fakeGh([died(conclusion), old(0)]).gh,
      now: Date.parse(min(45)),
    });
    assert.equal(red.state, "red", conclusion);
    assert.deepEqual(red.head.failing, [`${REPLAY} (${conclusion})`]);
  }
  // The lane is dead from then on: 10 later commits, every other check green, no replay run on any. The red
  // commit is outside the 10-commit window, yet master is not green: the oldest unsettled merge ages past 120.
  const later = Array.from({ length: LOOKBACK }, (_, i) => ({
    sha: `n${String(i).padStart(5, "0")}`,
    message: `feat: n (#${5000 - i})`,
    date: min(60 + (LOOKBACK - 1 - i) * 20),
    runs: okAt(62 + (LOOKBACK - 1 - i) * 20, false),
  }));
  const res = masterGreen({
    repo: "acme/app",
    gh: fakeGh(later).gh,
    now: Date.parse(min(60 + 9 * 20 + 200)),
  });
  assert.equal(res.state, "red");
  assert.notEqual(EXIT[res.state], 0);
});

test("masterGreen: a commit with no readable date is a probe failure, never silently fresh", () => {
  const gh = (p) =>
    p.includes("check-runs")
      ? { check_runs: [] }
      : [{ sha: "aaa111", commit: { message: "x (#1)", committer: {} } }];
  assert.throws(() => masterGreen({ repo: "acme/app", gh, now: NOW }), /no committer date/);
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
