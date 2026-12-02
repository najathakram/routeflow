// node --test scripts/ci/refresh-merge-refs.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, isCandidate, judgeRef, refreshAll, report } from "./refresh-merge-refs.mjs";
import { HARD_NEVER_MERGE } from "../fleet/merge-desk.mjs";

const T = "a".repeat(40); // the target master sha
const OLD_BASE = "b".repeat(40);
const NEW_BASE = "c".repeat(40);
const MASTER_AT = "2026-12-01T22:31:23Z";

test("--only limits the run to the named PRs; others are never polled or reopened", () => {
  assert.deepEqual(parseArgs(["--since-master", T, "--only", "3,1"]).only, [3, 1]);
  assert.throws(() => parseArgs(["--since-master", T, "--only", "3,x"]), /--only/);
  const prs = [1, 2, 3].map((n) => ({ number: n, headSha: `h${n}` }));
  const runs = Object.fromEntries(prs.map((p) => [p.headSha, red(p.headSha)]));
  const refs = Object.fromEntries(
    prs.map((p) => [p.number, { fresh: { sha: `f${p.number}`, parents: [NEW_BASE, p.headSha] } }]),
  );
  const { deps, calls } = fakeWorld({ prs, runs, refs });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 30, only: [1, 3] },
    deps,
  );
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [
      [1, "reopened"],
      [3, "reopened"],
    ],
  );
  assert.ok(!calls.some((c) => c.join(" ").includes("pull/2/") || c.join(" ") === "gh pr close 2"));
});

test("parseArgs: dry run by default, cap 10, --since-master required", () => {
  const o = parseArgs(["--since-master", T]);
  assert.equal(o.apply, false);
  assert.equal(o.cap, 10);
  assert.equal(o.sinceMaster, T);
  assert.equal(parseArgs(["--since-master", T, "--apply", "--cap", "3"]).cap, 3);
  assert.equal(parseArgs(["--since-master", T, "--apply"]).apply, true);
  assert.throws(() => parseArgs([]), /--since-master/);
  assert.throws(() => parseArgs(["--since-master", T, "--cap", "0"]), /--cap/);
  assert.throws(() => parseArgs(["--since-master", T, "--bogus"]), /unknown/);
});

test("isCandidate: only a red run that predates the master sha, never a draft", () => {
  const pr = { number: 1, headSha: "h", isDraft: false };
  const red = { createdAt: "2026-12-01T22:00:00Z", status: "completed", conclusion: "failure" };
  assert.equal(isCandidate(pr, red, MASTER_AT), true);
  assert.equal(isCandidate(pr, { ...red, createdAt: "2026-12-01T22:40:00Z" }, MASTER_AT), false);
  assert.equal(isCandidate(pr, { ...red, conclusion: "success" }, MASTER_AT), false);
  assert.equal(isCandidate(pr, { ...red, status: "queued", conclusion: null }, MASTER_AT), false);
  assert.equal(isCandidate({ ...pr, isDraft: true }, red, MASTER_AT), false);
  assert.equal(isCandidate(pr, null, MASTER_AT), false);
});

test("judgeRef: fresh only when parent 1 contains master and parent 2 is the head", () => {
  const contains = (base) => base === NEW_BASE;
  assert.equal(judgeRef({ mergeSha: null }), "missing");
  assert.equal(
    judgeRef({ mergeSha: "m", parents: [NEW_BASE, "h"], headSha: "h", contains }),
    "fresh",
  );
  assert.equal(
    judgeRef({ mergeSha: "m", parents: [OLD_BASE, "h"], headSha: "h", contains }),
    "stale-base",
  );
  assert.equal(
    judgeRef({ mergeSha: "m", parents: [NEW_BASE, "old"], headSha: "h", contains }),
    "stale-head",
  );
});

/** A fake GitHub: PRs, their latest runs, and a merge ref that turns fresh after `freshAfter` polls. */
function fakeWorld({ prs, runs, refs, reopenFails, neverMerge = [] }) {
  const calls = [];
  let clock = 0;
  const polls = {};
  const gh = (args) => {
    calls.push(["gh", ...args]);
    const a = args.join(" ");
    if (a.startsWith("pr list"))
      return JSON.stringify(
        prs.map((p) => ({ number: p.number, headRefOid: p.headSha, isDraft: !!p.isDraft })),
      );
    let m = /actions\/runs\?head_sha=(\w+)/.exec(a);
    if (m) return (runs[m[1]] ?? []).map((r) => JSON.stringify(r)).join("\n");
    m = /actions\/runs\/(\d+)\/jobs/.exec(a);
    if (m) return `${m[1]}0\n`;
    m = /actions\/jobs\/(\d+)0\/logs/.exec(a);
    if (m) {
      const r = Object.values(runs)
        .flat()
        .find((x) => String(x.id) === m[1]);
      return r.testedBase
        ? `HEAD is now at 1234567 Merge ${r.head_sha} into ${r.testedBase}\n`
        : "";
    }
    m = /commits\/(\w+) /.exec(a + " ");
    if (m && a.includes("committer")) return MASTER_AT;
    if (m) {
      const ref = Object.values(refs).find((r) => r.fresh.sha === m[1] || r.stale?.sha === m[1]);
      const c = ref.fresh.sha === m[1] ? ref.fresh : ref.stale;
      return c.parents.join("\t");
    }
    m = /pulls\/(\d+)$/.exec(a.split(" --jq")[0]);
    if (m) return String(refs[m[1]]?.mergeable ?? true);
    m = /compare\/(\w+)\.\.\.(\w+)/.exec(a);
    if (m) return m[2] === NEW_BASE ? "ahead" : "behind";
    if (a.startsWith("pr reopen") && reopenFails?.includes(Number(args[2])))
      throw new Error("HTTP 502 on reopen");
    if (a.startsWith("pr close") || a.startsWith("pr reopen")) return "";
    throw new Error(`unexpected gh ${a}`);
  };
  const git = (args) => {
    calls.push(["git", ...args]);
    const n = /refs\/pull\/(\d+)\/merge/.exec(args.join(" "))[1];
    const r = refs[n];
    polls[n] = (polls[n] ?? 0) + 1;
    if (!r || r.missing) return "";
    const c = polls[n] > (r.freshAfter ?? 0) ? r.fresh : r.stale;
    return c ? `${c.sha}\trefs/pull/${n}/merge\n` : "";
  };
  const sleep = (ms) => {
    clock += ms;
  };
  const now = () => clock;
  const config = { neverMerge };
  return { deps: { gh, git, sleep, now, repo: "acme/repo", config }, calls };
}

const red = (headSha) => [
  {
    id: 9,
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    created_at: "2026-12-01T22:00:00Z",
    status: "completed",
    conclusion: "failure",
    head_sha: headSha,
  },
];

test("refreshAll --dry-run waits for a fresh ref and never closes or reopens", () => {
  const { deps, calls } = fakeWorld({
    prs: [{ number: 7, headSha: "h7" }],
    runs: { h7: red("h7") },
    refs: {
      7: {
        freshAfter: 2,
        stale: { sha: "s7", parents: [OLD_BASE, "h7"] },
        fresh: { sha: "f7", parents: [NEW_BASE, "h7"] },
      },
    },
  });
  const res = refreshAll(
    { sinceMaster: T, apply: false, cap: 10, pollSec: 10, timeoutSec: 120 },
    deps,
  );
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [[7, "would-reopen"]],
  );
  assert.equal(res[0].mergeSha, "f7");
  assert.ok(!calls.some((c) => c[1] === "pr" && (c[2] === "close" || c[2] === "reopen")));
});

test("refreshAll --apply closes then reopens only after the ref is fresh", () => {
  const { deps, calls } = fakeWorld({
    prs: [{ number: 7, headSha: "h7" }],
    runs: { h7: red("h7") },
    refs: {
      7: {
        freshAfter: 1,
        stale: { sha: "s7", parents: [OLD_BASE, "h7"] },
        fresh: { sha: "f7", parents: [NEW_BASE, "h7"] },
      },
    },
  });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 120 },
    deps,
  );
  assert.equal(res[0].outcome, "reopened");
  const i = calls.findIndex((c) => c[2] === "close");
  const j = calls.findIndex((c) => c[2] === "reopen");
  const lastPoll = calls.map((c) => c[1]).lastIndexOf("ls-remote");
  assert.ok(lastPoll < i && i < j, "ls-remote fresh, then close, then reopen");
});

test("refreshAll: a ref still stale at the timeout says the lane must merge master, no reopen", () => {
  const { deps, calls } = fakeWorld({
    prs: [{ number: 8, headSha: "h8" }],
    runs: { h8: red("h8") },
    refs: {
      8: {
        freshAfter: 999,
        stale: { sha: "s8", parents: [OLD_BASE, "h8"] },
        fresh: { sha: "f8", parents: [NEW_BASE, "h8"] },
      },
    },
  });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 30 },
    deps,
  );
  assert.equal(res[0].outcome, "stale");
  assert.match(res[0].detail, /lane must merge master/);
  assert.ok(!calls.some((c) => c[2] === "close"));
});

test("refreshAll: a conflicting PR is reported, not reopened", () => {
  const { deps, calls } = fakeWorld({
    prs: [{ number: 9, headSha: "h9" }],
    runs: { h9: red("h9") },
    refs: { 9: { mergeable: false, missing: true, fresh: { sha: "x", parents: [] } } },
  });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 30 },
    deps,
  );
  assert.equal(res[0].outcome, "conflict");
  assert.match(res[0].detail, /lane must merge master/);
  assert.ok(!calls.some((c) => c[2] === "close"));
});

test("refreshAll: the cap counts reopens; the rest wait for the next run without polling", () => {
  const prs = [1, 2, 3].map((n) => ({ number: n, headSha: `h${n}` }));
  const runs = Object.fromEntries(prs.map((p) => [p.headSha, red(p.headSha)]));
  const refs = Object.fromEntries(
    prs.map((p) => [p.number, { fresh: { sha: `f${p.number}`, parents: [NEW_BASE, p.headSha] } }]),
  );
  const { deps, calls } = fakeWorld({ prs, runs, refs });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 2, pollSec: 10, timeoutSec: 30 },
    deps,
  );
  assert.deepEqual(
    res.map((r) => r.outcome),
    ["reopened", "reopened", "over-cap"],
  );
  assert.ok(!calls.some((c) => c[0] === "git" && c.join(" ").includes("refs/pull/3/merge")));
});

test("refreshAll: a red run created AFTER master that tested a merge without master is a candidate (#4766)", () => {
  const { deps } = fakeWorld({
    prs: [{ number: 3, headSha: "h3" }],
    runs: {
      h3: [{ ...red("h3")[0], id: 31, created_at: "2026-12-01T22:32:33Z", testedBase: OLD_BASE }],
    },
    refs: { 3: { fresh: { sha: "f3", parents: [NEW_BASE, "h3"] } } },
  });
  const res = refreshAll(
    { sinceMaster: T, apply: false, cap: 10, pollSec: 10, timeoutSec: 30 },
    deps,
  );
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [[3, "would-reopen"]],
  );
});

test("refreshAll: a red run after master whose tested base is unreadable is reported, never acted on", () => {
  const { deps, calls } = fakeWorld({
    prs: [{ number: 2, headSha: "h2" }],
    runs: { h2: [{ ...red("h2")[0], id: 21, created_at: "2026-12-01T23:00:00Z" }] },
    refs: { 2: { fresh: { sha: "f2", parents: [NEW_BASE, "h2"] } } },
  });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 30 },
    deps,
  );
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [[2, "unknown"]],
  );
  assert.ok(!calls.some((c) => c[0] === "git" || c[2] === "close"));
});

test("refreshAll: a PR whose latest run tested master, or is green, is left alone", () => {
  const { deps, calls } = fakeWorld({
    prs: [
      { number: 4, headSha: "h4" },
      { number: 5, headSha: "h5" },
    ],
    runs: {
      h4: [{ ...red("h4")[0], created_at: "2026-12-01T23:00:00Z", testedBase: NEW_BASE }],
      h5: [{ ...red("h5")[0], conclusion: "success" }],
    },
    refs: {},
  });
  assert.deepEqual(
    refreshAll({ sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 30 }, deps),
    [],
  );
  assert.ok(!calls.some((c) => c[0] === "git"));
});

test("refreshAll: the newest ci.yml pull_request run decides, other workflows are ignored", () => {
  const { deps } = fakeWorld({
    prs: [{ number: 6, headSha: "h6" }],
    runs: {
      h6: [
        red("h6")[0],
        { ...red("h6")[0], id: 10, created_at: "2026-12-01T22:10:00Z", conclusion: "success" },
        {
          ...red("h6")[0],
          id: 11,
          path: ".github/workflows/pr-form.yml",
          created_at: "2026-12-01T22:20:00Z",
        },
      ],
    },
    refs: {},
  });
  assert.deepEqual(
    refreshAll({ sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 30 }, deps),
    [],
  );
});

// R-751 (pc-7): the desk's never-merge list (HARD_NEVER_MERGE + config.neverMerge) is a hold. A held PR
// that is ready and red must never be closed and reopened by --apply.
const freshRef = (n) => ({
  stale: { sha: `s${n}`, parents: [OLD_BASE, `h${n}`] },
  fresh: { sha: `f${n}`, parents: [NEW_BASE, `h${n}`] },
});

test("refreshAll --apply never touches a never-merge PR (desk hard list or config.neverMerge), even ready and red", () => {
  const hard = HARD_NEVER_MERGE[0];
  const prs = [hard, 8, 9].map((number) => ({ number, headSha: `h${number}` }));
  const runs = Object.fromEntries(prs.map((p) => [p.headSha, red(p.headSha)]));
  const refs = Object.fromEntries(prs.map((p) => [p.number, freshRef(p.number)]));
  const { deps, calls } = fakeWorld({ prs, runs, refs, neverMerge: [8] });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 60 },
    deps,
  );
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [
      [8, "held"],
      [9, "reopened"],
      [hard, "held"],
    ],
  );
  for (const n of [hard, 8]) {
    assert.match(res.find((r) => r.pr === n).detail, /never-merge/);
    const touched = calls.some(
      (c) => c.join(" ").includes(`refs/pull/${n}/`) || (c[1] === "pr" && c[3] === String(n)),
    );
    assert.ok(!touched, `#${n} was polled, closed or reopened`);
  }
});

test("refreshAll with no injected config reads the desk's own config.json (which holds #4753)", () => {
  const prs = [{ number: 4753, headSha: "h4753" }];
  const { deps, calls } = fakeWorld({
    prs,
    runs: { h4753: red("h4753") },
    refs: { 4753: freshRef(4753) },
  });
  delete deps.config;
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 60 },
    deps,
  );
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [[4753, "held"]],
  );
  assert.ok(!calls.some((c) => c[1] === "pr" && (c[2] === "close" || c[2] === "reopen")));
});

test("a reopen that fails after a successful close fails closed: loud, named, no further PRs touched, exit 1", () => {
  const prs = [7, 8].map((number) => ({ number, headSha: `h${number}` }));
  const runs = Object.fromEntries(prs.map((p) => [p.headSha, red(p.headSha)]));
  const refs = Object.fromEntries(prs.map((p) => [p.number, freshRef(p.number)]));
  const { deps, calls } = fakeWorld({ prs, runs, refs, reopenFails: [7] });
  const res = refreshAll(
    { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 60 },
    deps,
  );
  assert.equal(res[0].pr, 7);
  assert.equal(res[0].outcome, "reopen-failed");
  assert.match(res[0].detail, /CLOSED/);
  assert.match(res[0].detail, /HTTP 502/);
  assert.ok(!calls.some((c) => c[1] === "pr" && c[3] === "8"), "stops before touching #8");
  const lines = [];
  const code = report(res, { sinceMaster: T, apply: true }, (l) => lines.push(l));
  assert.equal(code, 1);
  assert.ok(
    lines.some((l) => /^::error/.test(l) && /#7/.test(l) && /gh pr reopen 7/.test(l)),
    lines.join("\n"),
  );
  assert.equal(
    report(
      [{ pr: 9, outcome: "reopened", detail: "ok" }],
      { sinceMaster: T, apply: true },
      () => {},
    ),
    0,
  );
});

test("a gh child killed mid-poll (status 143) skips that PR, names it, and the batch goes on", () => {
  // 12-02 ~11:55Z: one `gh api pulls/N` child was killed (exit 143) inside pollRef and the
  // uncaught throw ended the whole --apply batch, so #4835 never got its fresh Verify.
  const ref = (n) => ({
    freshAfter: 0,
    stale: { sha: `s${n}`, parents: [OLD_BASE, `h${n}`] },
    fresh: { sha: `f${n}`, parents: [NEW_BASE, `h${n}`] },
  });
  const { deps, calls } = fakeWorld({
    prs: [
      { number: 7, headSha: "h7" },
      { number: 8, headSha: "h8" },
    ],
    runs: { h7: red("h7"), h8: red("h8") },
    refs: { 7: ref(7), 8: ref(8) },
  });
  const gh = deps.gh;
  deps.gh = (args) => {
    if (args.join(" ").includes("pulls/7")) {
      const e = new Error("Command failed: gh api repos/acme/repo/pulls/7");
      e.status = 143;
      e.signal = null;
      throw e;
    }
    return gh(args);
  };
  const o = { sinceMaster: T, apply: true, cap: 10, pollSec: 10, timeoutSec: 120 };
  const res = refreshAll(o, deps);
  assert.deepEqual(
    res.map((r) => [r.pr, r.outcome]),
    [
      [7, "error"],
      [8, "reopened"],
    ],
  );
  assert.match(res[0].detail, /status 143/);
  assert.match(res[0].detail, /left alone/);
  assert.ok(
    !calls.some((c) => c[1] === "pr" && c[2] === "close" && c[3] === "7"),
    "the PR whose poll failed is never closed",
  );
  const lines = [];
  assert.equal(
    report(res, o, (l) => lines.push(l)),
    0,
    "nothing left closed: exit 0",
  );
  assert.ok(lines.some((l) => /::warning title=refresh-merge-refs::#7/.test(l)));
});
