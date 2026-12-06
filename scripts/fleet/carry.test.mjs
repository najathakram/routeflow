// carry.mjs / lead-digest.mjs: eligibility and escalation rules. Pure functions, fake gh and git, no network, no post.
import assert from "node:assert/strict";
import test from "node:test";
import { carryBodies, checkCarry, evaluateCarry, runCarry } from "./carry.mjs";
import {
  escalations,
  landedCounts,
  multiVerdictComments,
  needFor,
  readCount,
  parseTrainList,
  rollup,
  rowFor,
} from "./lead-digest.mjs";

const FROM = "a".repeat(40);
const HEAD = "b".repeat(40);
const v = (reviewer, seat, verdict, sha = FROM) => ({ reviewer, seat, verdict, sha, pr: 9000 });
// A fake git: merge-base answers "mb", --name-only lists x.mjs (the reviewed file), a quiet diff exits 0 (clean) unless
// dirty, when it throws as git does (status 1). log answers the head message.
const fakeGit =
  ({ dirty = false, names = "x.mjs\n", calls } = {}) =>
  (args) => {
    calls?.push(args.join(" "));
    if (args[0] === "log") return base().message;
    if (args[0] === "merge-base") return "mb\n";
    if (args[0] === "diff" && args.includes("--name-only")) return names;
    if (args[0] === "diff") {
      if (dirty) throw Object.assign(new Error("differs"), { status: 1 });
      return "";
    }
    return "";
  };
const base = () => ({
  from: FROM,
  head: HEAD,
  verdicts: [v("R-1", "reader-1", "PASS"), v("R-2", "reader-2", "PASS")],
  diffEmpty: true,
  message: "feat(x): y\n\nBookkeeping-Follow-Up: pending\n",
});

test("evaluateCarry: eligible when head moved, diff empty, trailer, PASS at from", () => {
  const r = evaluateCarry(base());
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.passes.map((p) => p.reviewer),
    ["R-1", "R-2"],
  );
});

test("evaluateCarry: head equal to from is not eligible", () => {
  const r = evaluateCarry({ ...base(), head: FROM });
  assert.equal(r.ok, false);
  assert.match(r.why, /head/);
});

test("evaluateCarry: a non-empty diff of the PR's own files is not eligible", () => {
  const r = evaluateCarry({ ...base(), diffEmpty: false });
  assert.equal(r.ok, false);
  assert.match(r.why, /diff/);
});

test("evaluateCarry: no trailer is not eligible", () => {
  const r = evaluateCarry({ ...base(), message: "feat(x): y\n" });
  assert.equal(r.ok, false);
  assert.match(r.why, /Bookkeeping-Follow-Up/);
});

test("evaluateCarry: a FAIL at from is not eligible, even beside a PASS", () => {
  const r = evaluateCarry({
    ...base(),
    verdicts: [v("R-1", "reader-1", "PASS"), v("R-2", "reader-2", "FAIL")],
  });
  assert.equal(r.ok, false);
  assert.match(r.why, /FAIL/);
});

test("evaluateCarry: a verdict already at the head is not eligible", () => {
  const r = evaluateCarry({
    ...base(),
    verdicts: [...base().verdicts, v("R-3", "reader-3", "PASS", HEAD)],
  });
  assert.equal(r.ok, false);
  assert.match(r.why, /already/);
});

test("evaluateCarry: no PASS at from is not eligible", () => {
  const r = evaluateCarry({ ...base(), verdicts: [v("R-1", "reader-1", "PASS", "c".repeat(40))] });
  assert.equal(r.ok, false);
  assert.match(r.why, /PASS/);
});

test("carryBodies: one comment per reader, each with its own R id, CI line, then Carry line", () => {
  const { passes } = evaluateCarry(base());
  const bodies = carryBodies({ pr: 9000, passes, head: HEAD, from: FROM });
  assert.equal(bodies.length, 2);
  const [first, second] = bodies.map((b) => b.split("\n"));
  assert.equal(first[0], `VERDICT R-1 · reader-1 · #9000 at ${HEAD} · PASS`);
  assert.equal(second[0], `VERDICT R-2 · reader-2 · #9000 at ${HEAD} · PASS`);
  assert.equal(first[1], "CI pending at this head");
  assert.ok(first[2].startsWith(`Carry (lead, method 3) from ${FROM.slice(0, 10)}`));
});

test("carryBodies: the first line of every comment parses as a verdict at the new head", async () => {
  const { parseVerdict } = await import("./verdicts.mjs");
  const { passes } = evaluateCarry(base());
  for (const b of carryBodies({ pr: 9000, passes, head: HEAD, from: FROM })) {
    const p = parseVerdict(b);
    assert.equal(p.sha, HEAD);
    assert.equal(p.verdict, "PASS");
  }
});

test("checkCarry: gathers facts from fake gh and git, never posts", () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    const a = args.join(" ");
    if (a.includes("/pulls/9000/files"))
      return JSON.stringify(["x.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("pulls/9000") && a.includes("head.sha")) return HEAD + "\n";
    if (a.includes("/comments"))
      return (
        [[1, "2026-12-06T00:00:00Z", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`]]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n"
      );
    return "";
  };
  const git = fakeGit();
  const r = checkCarry({ gh, git, repo: "o/r", pr: 9000, from: FROM });
  assert.equal(r.ok, true, r.why);
  assert.ok(!calls.some((c) => /POST|--method|-f body/.test(c)));
});

test("checkCarry: a non-empty git diff of the PR files is not eligible", () => {
  const gh = (args) => {
    const a = args.join(" ");
    if (a.includes("/files")) return JSON.stringify(["x.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return (
      JSON.stringify([
        1,
        "2026-12-06T00:00:00Z",
        "MEMBER",
        `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`,
      ]) + "\n"
    );
  };
  const git = fakeGit({ dirty: true });
  const r = checkCarry({ gh, git, repo: "o/r", pr: 9000, from: FROM });
  assert.equal(r.ok, false);
  assert.match(r.why, /diff/);
});

// ---- lead-digest ----

test("parseTrainList: PR tier beta [after=PR]; # lines are notes", () => {
  const rows = parseTrainList("# note\n5096 1 1\n#   (x)\n5141 1 0 after=5140\n\n");
  assert.deepEqual(rows, [
    { pr: 5096, tier: 1, beta: 1, after: null },
    { pr: 5141, tier: 1, beta: 0, after: 5140 },
  ]);
});

test("needFor: tier 2 needs one read, anything else two", () => {
  assert.equal(needFor(2), 1);
  assert.equal(needFor(1), 2);
});

test("rollup: counts pass, fail, pending across check runs and status contexts", () => {
  const r = rollup([
    { conclusion: "SUCCESS", status: "COMPLETED" },
    { conclusion: "SKIPPED", status: "COMPLETED" },
    { conclusion: "FAILURE", status: "COMPLETED" },
    { status: "IN_PROGRESS" },
    { state: "SUCCESS" },
    { state: "PENDING" },
    { state: "ERROR" },
  ]);
  assert.deepEqual(r, { pass: 3, fail: 2, pending: 2 });
});

test("landedCounts: since and UTC today", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  const r = landedCounts(
    [
      { mergedAt: "2026-12-06T09:00:00Z" },
      { mergedAt: "2026-12-06T01:00:00Z" },
      { mergedAt: "2026-12-05T23:00:00Z" },
    ],
    "2026-12-06T05:00:00Z",
    now,
  );
  assert.deepEqual(r, { since: 1, today: 2 });
});

const row = (o = {}) => ({
  pr: 1,
  state: "OPEN",
  head: HEAD,
  ci: { pass: 5, fail: 0, pending: 0 },
  mergeState: "CLEAN",
  verdictsAtHead: 2,
  need: 2,
  fails: 0,
  carry: { ok: false, why: "no earlier PASS" },
  from: null,
  ...o,
});

test("escalations: a clean PR needs nothing", () => {
  assert.deepEqual(escalations([row()]), []);
});

test("escalations: FAIL verdict, red CI, conflict each escalate", () => {
  const out = escalations([
    row({ pr: 1, fails: 1 }),
    row({ pr: 2, ci: { pass: 1, fail: 1, pending: 0 } }),
    row({ pr: 3, mergeState: "DIRTY" }),
  ]);
  assert.equal(out.length, 3);
  assert.match(out[0], /#1.*FAIL/);
  assert.match(out[1], /#2.*CI/);
  assert.match(out[2], /#3.*conflict/i);
});

test("escalations: carry-eligible does not escalate; missing reads with a moved diff do", () => {
  assert.deepEqual(
    escalations([row({ verdictsAtHead: 0, from: FROM, carry: { ok: true, why: "" } })]),
    [],
  );
  const out = escalations([
    row({
      verdictsAtHead: 0,
      from: FROM,
      carry: { ok: false, why: "diff of the PR's own files is not empty" },
    }),
  ]);
  assert.equal(out.length, 1);
  assert.match(out[0], /fresh read/);
});

test("escalations: a PR the script cannot decide escalates; merged PRs and PRs awaiting reads do not", () => {
  const out = escalations([
    row({ pr: 7, error: "gh pr view failed" }),
    row({ pr: 8, state: "MERGED" }),
    row({ pr: 9, verdictsAtHead: 0, from: null }),
  ]);
  assert.equal(out.length, 1);
  assert.match(out[0], /#7/);
});

test("rowFor: builds a row from fake gh data and calls the carry check without posting", () => {
  const gh = (args) => {
    const a = args.join(" ");
    if (a.startsWith("pr view"))
      return JSON.stringify({
        state: "OPEN",
        headRefOid: HEAD,
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
      });
    if (a.includes("/comments"))
      return (
        [[1, "2026-12-06T00:00:00Z", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`]]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n"
      );
    return "";
  };
  const carryCheck = ({ from }) => ({ ok: from === FROM, why: "" });
  const r = rowFor({ gh, repo: "o/r", entry: { pr: 9000, tier: 1 }, carryCheck });
  assert.equal(r.verdictsAtHead, 0);
  assert.equal(r.need, 2);
  assert.equal(r.from, FROM);
  assert.equal(r.carry.ok, true);
  assert.deepEqual(r.ci, { pass: 1, fail: 0, pending: 0 });
});

// ---- one comment per carried verdict; multi-verdict comments are flagged ----

test("runCarry --post: posts exactly one comment per carried verdict, each with one VERDICT line", () => {
  const posts = [];
  const gh = (args) => {
    const a = args.join(" ");
    if (args.includes("POST")) {
      posts.push(args[args.indexOf("-f") + 1]);
      return "{}";
    }
    if (a.includes("/files")) return JSON.stringify(["x.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return (
      [
        [1, "2026-12-06T00:00:00Z", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`],
        [2, "2026-12-06T00:01:00Z", "MEMBER", `VERDICT R-2 · reader-2 · #9000 at ${FROM} · PASS`],
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n"
    );
  };
  const git = fakeGit();
  const r = runCarry({ gh, git, repo: "o/r", pr: 9000, from: FROM, post: true });
  assert.equal(r.ok, true, r.why);
  assert.equal(posts.length, 2);
  for (const p of posts) {
    assert.equal(
      p
        .replace(/^body=/, "")
        .split("\n")
        .filter((l) => /^VERDICT/.test(l)).length,
      1,
    );
  }
});

test("runCarry without --post: dry run, no post call", () => {
  const gh = (args) => {
    assert.ok(!args.includes("POST"));
    const a = args.join(" ");
    if (a.includes("/files")) return JSON.stringify(["x.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return (
      JSON.stringify([
        1,
        "2026-12-06T00:00:00Z",
        "MEMBER",
        `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`,
      ]) + "\n"
    );
  };
  const git = fakeGit();
  const r = runCarry({ gh, git, repo: "o/r", pr: 9000, from: FROM, post: false });
  assert.equal(r.ok, true);
  assert.equal(r.bodies.length, 1);
});

test("multiVerdictComments: a comment holding more than one VERDICT line is flagged", () => {
  const two = `VERDICT R-1 · reader-1 · #9000 at ${HEAD} · PASS\nVERDICT R-2 · reader-2 · #9000 at ${HEAD} · PASS`;
  const one = `VERDICT R-3 · reader-3 · #9000 at ${HEAD} · PASS\nCI pending at this head`;
  const flagged = multiVerdictComments([
    { id: 11, body: two },
    { id: 12, body: one },
  ]);
  assert.deepEqual(flagged, [11]);
});

test("escalations: a multi-verdict comment escalates", () => {
  const out = escalations([row({ pr: 4, multi: [11] })]);
  assert.equal(out.length, 1);
  assert.match(out[0], /#4.*more than one VERDICT/);
});

// ---- parity with gate-delta.jq (the train's primary source) ----

test("parity: digest and gate-delta.jq count the same reads, seats with a model suffix included", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const { readVerdictComments, readsAt, independentPasses } = await import("./verdicts.mjs");
  const signedIn =
    spawnSync("gh", ["api", "rate_limit", "--jq", "."], { stdio: "ignore" }).status === 0;
  if (!signedIn) return t.skip("gh is not signed in here");
  const H = "c".repeat(40);
  const OLD = "d".repeat(40);
  const lines = [
    `VERDICT R-2217 · reader-1 (Opus) · #5161 at ${H} · PASS`,
    `VERDICT R-2218 · reader-2 (Sonnet) · #5161 at ${H} · PASS`,
    `VERDICT R-2219 · reader-2 (Sonnet) · #5161 at ${H} · PASS`,
    `VERDICT R-2220 · reader-3 · #5161 at ${H} · FAIL`,
    `VERDICT R-2221 · reader-4 · #5161 at ${OLD} · PASS`,
  ];
  const fixtures = [lines.slice(0, 1), lines.slice(0, 3), lines.slice(0, 4), lines];
  const dir = new URL(".", import.meta.url);
  const src = fs
    .readFileSync(new URL("gate-delta.jq", dir), "utf8")
    .trimEnd()
    .split("\n")
    .slice(0, -1)
    .join("\n");
  for (const f of fixtures) {
    const comments = f.map((body, i) => ({ createdAt: `2026-12-06T00:0${i}:00Z`, body }));
    const prog = `${src}\n{number: 5161, headRefOid: "${H}", statusCheckRollup: [], comments: ${JSON.stringify(comments)}} | gate`;
    const r = spawnSync("gh", ["api", "rate_limit", "--jq", prog], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const jqV = Number(/ v=(\d+)/.exec(r.stdout)[1]);
    const gh = () =>
      f
        .map((body, i) => JSON.stringify([i + 1, `2026-12-06T00:0${i}:00Z`, "MEMBER", body]))
        .join("\n");
    const { verdicts } = readVerdictComments(gh, "o/r", 5161);
    const at = readsAt(verdicts, H);
    // jq counts distinct reader names among PASSes; a seat whose latest is FAIL is excluded by the desk rule too,
    // so compare on fixtures where the two rules coincide (the FAIL seat has no PASS at the head).
    assert.equal(independentPasses(at.passes).length, jqV, `fixture of ${f.length} lines`);
  }
});

test("carryBodies repeat the seat exactly as written, model suffix included", () => {
  const passes = [{ reviewer: "R-9", seat: "reader-1 (Opus)", verdict: "PASS", sha: FROM }];
  const [b] = carryBodies({ pr: 9000, passes, head: HEAD, from: FROM });
  assert.equal(b.split("\n")[0], `VERDICT R-9 · reader-1 (Opus) · #9000 at ${HEAD} · PASS`);
});

test("escalations: no 'fresh read' escalation when a verdict already exists at the head", () => {
  const out = escalations([
    row({
      verdictsAtHead: 1,
      need: 2,
      from: FROM,
      carry: { ok: false, why: "a verdict already at the head" },
    }),
  ]);
  assert.deepEqual(out, []);
});

// ---- R-2248 ----

test("evaluateCarry: a FAIL at another sha newer than the PASS at from refuses the carry", () => {
  const mid = "c".repeat(40);
  const r = evaluateCarry({
    ...base(),
    verdicts: [v("R-1", "reader-1", "PASS"), v("R-2", "reader-2", "FAIL", mid)],
  });
  assert.equal(r.ok, false);
  assert.match(r.why, /FAIL/);
});

test("checkCarry: probe 1, PASS at A then a later FAIL at B, head C: refuses", () => {
  const B = "c".repeat(40);
  const gh = (args) => {
    const a = args.join(" ");
    if (a.includes("/files")) return JSON.stringify(["x.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return (
      [
        [1, "2026-12-06T00:00:00Z", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`],
        [2, "2026-12-06T01:00:00Z", "MEMBER", `VERDICT R-2 · reader-2 · #9000 at ${B} · FAIL`],
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n"
    );
  };
  assert.equal(checkCarry({ gh, git: fakeGit(), repo: "o/r", pr: 9000, from: FROM }).ok, false);
});

test("rowFor: a newer FAIL at another sha is never carried from the older PASS, and escalates", () => {
  const B = "c".repeat(40);
  const gh = (args) => {
    if (args[0] === "pr")
      return JSON.stringify({
        state: "OPEN",
        headRefOid: HEAD,
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [],
      });
    return (
      [
        [1, "2026-12-06T00:00:00Z", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`],
        [2, "2026-12-06T01:00:00Z", "MEMBER", `VERDICT R-2 · reader-2 · #9000 at ${B} · FAIL`],
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n"
    );
  };
  const r = rowFor({
    gh,
    repo: "o/r",
    entry: { pr: 9000, tier: 1 },
    carryCheck: () => ({ ok: true, why: "" }),
  });
  assert.equal(r.carry.ok, false);
  assert.equal(escalations([r]).length, 1);
});

test("checkCarry: own files include the files changed up to from, so a partial revert is caught", () => {
  const gh = (args) => {
    const a = args.join(" ");
    if (a.includes("/files")) return JSON.stringify(["y.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return (
      JSON.stringify([1, "t", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`]) + "\n"
    );
  };
  const calls = [];
  const git = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "diff" && args.includes("--name-only")) return "x.mjs\n";
    if (args[0] === "diff" && args.includes("x.mjs"))
      throw Object.assign(new Error("differs"), { status: 1 });
    return fakeGit()(args);
  };
  const r = checkCarry({ gh, git, repo: "o/r", pr: 9000, from: FROM });
  assert.equal(r.ok, false);
  assert.ok(calls.some((c) => /^diff .*--quiet.*--no-ext-diff.*--no-textconv/.test(c)));
});

test("checkCarry: probe 2, nothing listed for the reviewed head fails closed", () => {
  const gh = (args) => {
    const a = args.join(" ");
    if (a.includes("/files")) return JSON.stringify(["y.mjs", "", "modified", 1, 0]) + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return (
      JSON.stringify([1, "t", "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`]) + "\n"
    );
  };
  const git = (args) => (args[0] === "log" ? base().message : "");
  assert.equal(checkCarry({ gh, git, repo: "o/r", pr: 9000, from: FROM }).ok, false);
});

test("parity: more than two seats, and a newer FAIL by a seat that also has a PASS", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const { readVerdictComments, readsAt } = await import("./verdicts.mjs");
  const { readCount } = await import("./lead-digest.mjs");
  const signedIn =
    spawnSync("gh", ["api", "rate_limit", "--jq", "."], { stdio: "ignore" }).status === 0;
  if (!signedIn) return t.skip("gh is not signed in here");
  const H = "c".repeat(40);
  const L = (r, seat, res) => `VERDICT R-${r} · ${seat} · #5161 at ${H} · ${res}`;
  const fixtures = [
    {
      lines: [
        L(1, "reader-1 (Opus)", "PASS"),
        L(2, "reader-2", "PASS"),
        L(3, "reader-3 (Sonnet)", "PASS"),
      ],
      failSeat: false,
    },
    {
      lines: [L(1, "reader-1", "PASS"), L(2, "reader-2", "PASS"), L(3, "reader-1", "FAIL")],
      failSeat: true,
    },
  ];
  const src = fs
    .readFileSync(new URL("gate-delta.jq", import.meta.url), "utf8")
    .trimEnd()
    .split("\n")
    .slice(0, -1)
    .join("\n");
  for (const { lines, failSeat } of fixtures) {
    const comments = lines.map((body, i) => ({ createdAt: `2026-12-06T00:0${i}:00Z`, body }));
    const prog = `${src}
{number: 5161, headRefOid: "${H}", statusCheckRollup: [], comments: ${JSON.stringify(comments)}} | gate`;
    const r = spawnSync("gh", ["api", "rate_limit", "--jq", prog], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const jqV = Number(/ v=(\d+)/.exec(r.stdout)[1]);
    const gh = () =>
      lines
        .map((body, i) => JSON.stringify([i + 1, `2026-12-06T00:0${i}:00Z`, "MEMBER", body]))
        .join("\n");
    const at = readsAt(readVerdictComments(gh, "o/r", 5161).verdicts, H);
    // Where the two rules can differ (a seat's later FAIL), the digest counts fewer and escalates the FAIL; never more.
    if (failSeat) {
      assert.ok(readCount(at.passes) <= jqV);
      assert.ok(at.fails.length > 0);
    } else assert.equal(readCount(at.passes), jqV);
  }
});

// ---- R-2255: per-seat latest verdict, any sha ----

const at = (n) => `2026-12-06T0${n}:00:00Z`;
const vt = (reviewer, seat, verdict, sha, n) => ({ ...v(reviewer, seat, verdict, sha), at: at(n) });

test("evaluateCarry: PASS at A, FAIL at B, a late PASS at A by a third seat still refuses (seat 2 latest is FAIL)", () => {
  const B = "c".repeat(40);
  const r = evaluateCarry({
    ...base(),
    verdicts: [
      vt("R-1", "reader-1", "PASS", FROM, 0),
      vt("R-2", "reader-2", "FAIL", B, 1),
      vt("R-3", "reader-3", "PASS", FROM, 2),
    ],
  });
  assert.equal(r.ok, false);
  assert.match(r.why, /reader-2/);
});

test("evaluateCarry: a seat that FAILed and later PASSed at from is eligible", () => {
  const B = "c".repeat(40);
  const r = evaluateCarry({
    ...base(),
    verdicts: [vt("R-2", "reader-2", "FAIL", B, 0), vt("R-2", "reader-2", "PASS", FROM, 1)],
  });
  assert.equal(r.ok, true, r.why);
});

test("evaluateCarry: order is by comment time, not list position", () => {
  const B = "c".repeat(40);
  const r = evaluateCarry({
    ...base(),
    verdicts: [
      vt("R-2", "reader-2", "PASS", FROM, 1),
      vt("R-2", "reader-2", "FAIL", B, 2),
      vt("R-9", "reader-2", "PASS", FROM, 0),
    ],
  });
  assert.equal(r.ok, false);
});

test("checkCarry: the reader's three probes refuse, the control is eligible", () => {
  const B = "c".repeat(40);
  const row = (id, n, who, res, sha) => [
    id,
    at(n),
    "MEMBER",
    `VERDICT R-${id} · ${who} · #9000 at ${sha} · ${res}`,
  ];
  const mk = (files, rows) => (args) => {
    const a = args.join(" ");
    if (a.includes("/files"))
      return files.map((f) => JSON.stringify([f, "", "modified", 1, 0])).join("\n") + "\n";
    if (a.includes("head.sha")) return HEAD + "\n";
    return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  };
  const P1 = row(1, 0, "reader-1", "PASS", FROM);
  const F2 = row(2, 1, "reader-2", "FAIL", B);
  const P3 = row(3, 2, "reader-3", "PASS", FROM);
  const git =
    (names, dirty = []) =>
    (args) => {
      if (args[0] === "log") return base().message;
      if (args[0] === "merge-base") return "e\n";
      if (args[0] === "diff" && args.includes("--name-only")) return names.join("\n") + "\n";
      if (args[0] === "diff" && args.some((x) => dirty.includes(x)))
        throw Object.assign(new Error("differs"), { status: 1 });
      return "";
    };
  const run = (files, rows, g) =>
    checkCarry({ gh: mk(files, rows), git: g, repo: "o/r", pr: 9000, from: FROM });
  assert.equal(run(["x.mjs"], [P1, F2], git(["x.mjs"])).ok, false);
  assert.equal(run(["y.mjs"], [P1], git(["x.mjs", "y.mjs"], ["x.mjs"])).ok, false);
  assert.equal(run(["x.mjs"], [P1, F2, P3], git(["x.mjs"])).ok, false);
  assert.equal(run(["x.mjs"], [P1], git(["x.mjs"])).ok, true);
});

test("rowFor: a seat whose latest verdict is a FAIL elsewhere is never carried and escalates", () => {
  const B = "c".repeat(40);
  const rows = [
    [1, at(0), "MEMBER", `VERDICT R-1 · reader-1 · #9000 at ${FROM} · PASS`],
    [2, at(1), "MEMBER", `VERDICT R-2 · reader-2 · #9000 at ${B} · FAIL`],
    [3, at(2), "MEMBER", `VERDICT R-3 · reader-3 · #9000 at ${FROM} · PASS`],
  ];
  const gh = (args) =>
    args[0] === "pr"
      ? JSON.stringify({
          state: "OPEN",
          headRefOid: HEAD,
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [],
        })
      : rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const r = rowFor({
    gh,
    repo: "o/r",
    entry: { pr: 9000, tier: 1 },
    carryCheck: () => ({ ok: true, why: "" }),
  });
  assert.equal(r.carry.ok, false);
  assert.equal(escalations([r]).length, 1);
});
