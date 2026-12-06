// review-queue.mjs: claims, slots, deltas, publish, self-claim. Fake gh, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  entryFor,
  main,
  nextFor,
  parseClaim,
  publish,
  readsNeeded,
  render,
} from "./review-queue.mjs";
import { loadConfig } from "./lib.mjs";
import { parseVerdict } from "./verdicts.mjs";
import { registrySource } from "../lib/registry-root.mjs";

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const T0 = Date.parse("2026-12-01T08:00:00Z");
const config = { ...loadConfig(), reviewQueueIssue: 1 };
const iso = (minAgo) => new Date(T0 - minAgo * 60_000).toISOString();
const v = (reviewer, seat, verdict, sha = SHA, minAgo = 5) => ({
  reviewer,
  seat,
  verdict,
  sha,
  pr: 9000,
  at: iso(minAgo),
});
const c = (reviewer, seat, sha = SHA, minAgo = 10) => ({
  reviewer,
  seat,
  sha,
  pr: 9000,
  at: iso(minAgo),
  slot: "1",
});
const entry = (o) =>
  entryFor({
    pr: 9000,
    sha: SHA,
    cls: "red",
    tier: 1,
    need: 2,
    verdicts: [],
    claims: [],
    now: T0,
    ...o,
  });

test("parseClaim / parseVerdict: canonical first line only, full sha", () => {
  assert.deepEqual(parseClaim(`CLAIM R-7 · pc-7 · #9000 at ${SHA} · slot 2\n\nx`), {
    reviewer: "R-7",
    seat: "pc-7",
    pr: 9000,
    sha: SHA,
    slot: "2",
  });
  assert.equal(parseClaim(`CLAIM R-7 · pc-7 · #9000 at ${SHA.slice(0, 10)}`), null);
  assert.equal(parseClaim(`hello\nCLAIM R-7 · pc-7 · #9000 at ${SHA}`), null);
  assert.equal(parseVerdict(`**VERDICT R-3 | mac-2 | #9000 at ${SHA} | FAIL**`).verdict, "FAIL");
});

test("readsNeeded: docs-only 1; register path, code, or untrusted classifier 2", () => {
  assert.equal(readsNeeded({ paths: ["docs/a.md"], tier: 2, config }), 1);
  assert.equal(
    readsNeeded({ paths: [`${registrySource().prefix}/bugs/B1.md`], tier: 2, config }),
    2,
  );
  assert.equal(readsNeeded({ paths: ["scripts/x.mjs"], tier: 2, config }), 2);
  assert.equal(
    readsNeeded({
      paths: ["scripts/x.mjs"],
      tier: 2,
      config: { ...config, trustedClassifier: true },
    }),
    1,
  );
  assert.equal(
    readsNeeded({
      paths: ["apps/web/x.ts"],
      tier: 2,
      config: { ...config, trustedClassifier: true },
    }),
    2,
  );
});

test("a fresh two-read PR has two open slots at once (parallel reads)", () => {
  const e = entry({});
  assert.equal(e.state, "read");
  assert.deepEqual(
    e.items.map((i) => [i.kind, i.slot, i.claimedBy]),
    [
      ["read", "1", null],
      ["read", "2", null],
    ],
  );
});

test("claims fill slots; two claims = claimed; a claim lapses after 90 min; a verdict resolves it", () => {
  assert.equal(entry({ claims: [c("R-1", "pc-7"), c("R-2", "mac-2")] }).state, "claimed");
  const one = entry({ claims: [c("R-1", "pc-7")] });
  assert.equal(one.items[0].claimedBy, "R-1/pc-7");
  assert.equal(one.items[1].claimedBy, null);
  assert.equal(entry({ claims: [c("R-1", "pc-7", SHA, 91)] }).items[0].claimedBy, null);
  assert.equal(
    entry({ claims: [c("R-1", "pc-7", OLD)] }).items[0].claimedBy,
    null,
    "claim on an old sha",
  );
  const resolved = entry({
    claims: [c("R-1", "pc-7", SHA, 20)],
    verdicts: [v("R-1", "pc-7", "PASS", SHA, 5)],
  });
  assert.deepEqual(resolved.done, ["R-1/pc-7"]);
  assert.deepEqual(
    resolved.items.map((i) => i.claimedBy),
    [null],
  );
});

test("done needs independent PASSes on the head; any FAIL on the head = waiting for a fix", () => {
  assert.equal(
    entry({ verdicts: [v("R-1", "pc-7", "PASS"), v("R-2", "mac-2", "PASS")] }).state,
    "done",
  );
  assert.equal(
    entry({ verdicts: [v("R-1", "pc-7", "PASS"), v("R-2", "pc-7", "PASS")] }).state,
    "read",
  );
  const f = entry({ verdicts: [v("R-1", "pc-7", "PASS"), v("R-2", "mac-2", "FAIL")] });
  assert.equal(f.state, "fail");
  assert.deepEqual(f.items, []);
});

test("a pushed delta makes a delta item for the ORIGINAL reader, not a fresh slot", () => {
  const e = entry({
    verdicts: [v("R-1", "pc-7", "PASS", OLD, 60), v("R-2", "mac-2", "FAIL", OLD, 50)],
  });
  assert.deepEqual(
    e.items.map((i) => [i.kind, i.seat, i.prior]),
    [
      ["delta", "pc-7", "R-1 PASS"],
      ["delta", "mac-2", "R-2 FAIL"],
    ],
  );
  // One of them already re-read the head: only the other's delta remains.
  const half = entry({
    verdicts: [
      v("R-1", "pc-7", "PASS", OLD, 60),
      v("R-2", "mac-2", "FAIL", OLD, 50),
      v("R-3", "mac-2", "PASS"),
    ],
  });
  assert.deepEqual(
    half.items.map((i) => [i.kind, i.seat ?? i.slot]),
    [["delta", "pc-7"]],
  );
});

test("nextFor: own delta first; never a PR this seat already read or claimed", () => {
  const a = { ...entry({ pr: 1 }), pr: 1 };
  const b = { ...entry({ pr: 2, verdicts: [v("R-1", "pc-7", "PASS", OLD, 60)] }), pr: 2 };
  assert.equal(nextFor([a, b], "pc-7").pr, 2);
  assert.equal(nextFor([a, b], "pc-7").item.kind, "delta");
  assert.equal(nextFor([a, b], "mac-2").pr, 1);
  const read = { ...entry({ verdicts: [v("R-1", "mac-2", "PASS")] }), pr: 3 };
  assert.equal(nextFor([read], "mac-2"), null);
  assert.equal(nextFor([read], "pc-6").pr, 3);
});

/** Fake gh: one PR with given comments; records posts. */
function fakeGh({
  comments = [],
  body = "",
  files = null,
  builder = "sess-builder-1",
  others = 0,
  remaining = 5000,
  head = SHA,
} = {}) {
  const calls = [];
  const gh = (args) => {
    const a = args.join(" ");
    calls.push(a);
    if (a === "api rate_limit")
      return JSON.stringify({ resources: { core: { remaining, reset: 1796185144 } } });
    if (args[0] === "pr" && args[1] === "list")
      return JSON.stringify([
        { number: 9000, headRefOid: head, isDraft: false },
        // Other open PRs: any call that names one of them throws below, so a scan of them shows up as a failure.
        ...Array.from({ length: others }, (_, i) => ({
          number: 9001 + i,
          headRefOid: String(i % 10).repeat(40),
          isDraft: false,
        })),
      ]);
    if (args[0] === "pr" && args[1] === "view")
      return JSON.stringify({ number: 9000, headRefOid: head, isDraft: false, state: "OPEN" });
    if (a.includes(`commits/${head}/status`))
      return JSON.stringify({
        statuses: builder
          ? [{ context: "fleet/builder", state: "success", description: `sess=${builder}` }]
          : [],
      });
    if (/pulls\/9000\/files/.test(a))
      return (files ?? [["scripts/x.mjs", ""]])
        .map(([n, prev]) => JSON.stringify([n, prev, prev ? "renamed" : "modified", 1, 0]))
        .join("\n");
    if (/issues\/9000\/comments\?/.test(a))
      return comments.map((b, i) => JSON.stringify([i, iso(5), "OWNER", b])).join("\n");
    if (args[1] === `repos/${config.repo}/issues/9000/comments`) return "{}";
    if (/issues\/1$/.test(a) && !a.includes("PATCH")) return JSON.stringify({ body });
    if (a.includes("PATCH")) return "{}";
    throw new Error(`unexpected gh ${a}`);
  };
  return { gh, calls };
}
const run = (argv, f, dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-")), session = null) => {
  const out = [];
  const err = [];
  const code = main(argv, {
    gh: f.gh,
    config,
    dir,
    now: () => T0,
    tierOf: () => ({ tier: 1, cls: "red" }),
    session,
    log: { log: (s) => out.push(s), error: (s) => err.push(s) },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), dir };
};

test("claim posts the canonical CLAIM on the head sha; a second claim by the same seat is refused", () => {
  const f = fakeGh();
  const r = run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-700"], f);
  assert.equal(r.code, 0, r.err);
  assert.ok(f.calls.some((x) => x.includes(`body=CLAIM R-700 · pc-7 · #9000 at ${SHA} · slot 1`)));
  const again = fakeGh({ comments: [`CLAIM R-700 · pc-7 · #9000 at ${SHA} · slot 1`] });
  const r2 = run(["claim", "--pr", "9000", "--seat", "pc-7"], again);
  assert.equal(r2.code, 2);
  assert.match(r2.err, /already holds a read/);
  // A second seat takes slot 2 in parallel.
  const r3 = run(["claim", "--pr", "9000", "--seat", "mac-2", "--reviewer", "R-701"], again);
  assert.equal(r3.code, 0, r3.err);
  assert.ok(again.calls.some((x) => x.includes("slot 2")));
});

test("claim --dry-run posts nothing; verdict-line prints the canonical line for the head", () => {
  const f = fakeGh();
  assert.match(
    run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-1", "--dry-run"], f).out,
    /would post: CLAIM/,
  );
  assert.ok(!f.calls.some((x) => x.includes("body=")));
  const line = run(
    [
      "verdict-line",
      "--pr",
      "9000",
      "--seat",
      "pc-7",
      "--reviewer",
      "R-1",
      "--verdict",
      "PASS",
      "--sha",
      SHA,
    ],
    f,
  ).out;
  assert.equal(line, `VERDICT R-1 · pc-7 · #9000 at ${SHA} · PASS`);
  assert.deepEqual(parseVerdict(line), {
    reviewer: "R-1",
    seat: "pc-7",
    pr: 9000,
    sha: SHA,
    verdict: "PASS",
    session: null,
  });
});

test("build writes json + md; publish rewrites the issue only when the table changed", () => {
  const f = fakeGh();
  const r = run(["build"], f);
  const md = fs.readFileSync(path.join(r.dir, "review-queue.md"), "utf8");
  assert.match(md, /\| #9000 \| `aaaaaaaaaa` \| red \| 2 \| - \| slot 1 OPEN; slot 2 OPEN \|/);
  const same = fakeGh({ body: md.replace(/^Built .*$/m, "Built earlier") });
  assert.match(publish({ gh: same.gh, config, md }), /unchanged/);
  assert.ok(!same.calls.some((x) => x.includes("PATCH")));
  const diff = fakeGh({ body: "old" });
  assert.match(publish({ gh: diff.gh, config, md }), /updated/);
});

test("render never prints PR titles (public issue): only numbers, shas, seats", () => {
  const md = render([entry({})], "2026-12-01T08:00:00Z");
  assert.doesNotMatch(md, /title/i);
});

// ── Read fixes R-647 / R-648 ─────────────────────────────────────────────────
test("readsNeeded is the desk's rule: docs-only needs 2 at tier 1 or an unknown tier", () => {
  assert.equal(readsNeeded({ paths: ["docs/a.md"], tier: 1, config }), 2);
  assert.equal(readsNeeded({ paths: ["docs/a.md"], tier: undefined, config }), 2);
  assert.equal(readsNeeded({ paths: ["docs/a.md"], tier: 2, config }), 1);
});

test("build reads old AND new paths: a rename from apps/ into docs/ needs 2", () => {
  const f = fakeGh({ files: [["docs/x.md", "apps/web/x.ts"]] });
  const docs = fakeGh({ files: [["docs/x.md", ""]] });
  const dirs = [
    fs.mkdtempSync(path.join(os.tmpdir(), "rq-")),
    fs.mkdtempSync(path.join(os.tmpdir(), "rq-")),
  ];
  for (const [g, d] of [
    [f, dirs[0]],
    [docs, dirs[1]],
  ])
    main(["build"], {
      gh: g.gh,
      config,
      dir: d,
      now: () => T0,
      tierOf: () => ({ tier: 2, cls: "green" }),
      log: { log() {}, error() {} },
    });
  const need = (d) =>
    JSON.parse(fs.readFileSync(path.join(d, "review-queue.json"), "utf8")).entries[0].need;
  assert.equal(need(dirs[0]), 2, "rename out of apps/");
  assert.equal(need(dirs[1]), 1, "plain docs at tier 2");
});

test("verdict-line needs --sha, the sha read; a moved head prints nothing", () => {
  const f = fakeGh();
  const base = [
    "verdict-line",
    "--pr",
    "9000",
    "--seat",
    "pc-7",
    "--reviewer",
    "R-1",
    "--verdict",
    "PASS",
  ];
  assert.equal(run(base, f).code, 2);
  const moved = run([...base, "--sha", OLD], f);
  assert.equal(moved.code, 2);
  assert.equal(moved.out, "");
  assert.match(moved.err, /head moved since your read/);
});

test("claim ids never collide: same-minute claims get distinct ids; a reused --reviewer is refused", () => {
  const first = fakeGh();
  const a = run(["claim", "--pr", "9000", "--seat", "pc-7"], first);
  assert.equal(a.code, 0, a.err);
  const posted = first.calls
    .find((x) => x.includes("body=CLAIM"))
    .split("body=")[1]
    .split("\n")[0];
  const idA = parseClaim(posted).reviewer;
  const second = fakeGh({ comments: [posted] });
  const b = run(["claim", "--pr", "9000", "--seat", "mac-2"], second);
  assert.equal(b.code, 0, b.err);
  const idB = parseClaim(
    second.calls.find((x) => x.includes("body=CLAIM")).split("body=")[1],
  ).reviewer;
  assert.notEqual(idA, idB);
  const reused = run(
    ["claim", "--pr", "9000", "--seat", "mac-2", "--reviewer", idA],
    fakeGh({ comments: [posted] }),
  );
  assert.equal(reused.code, 2);
  assert.match(reused.err, /already used on #9000/);
});

// ── Builder ≠ reader: the session that pushed the head ───────────────────────
test("verdict-line and claim carry this session; a claim from the builder session is refused", () => {
  const f = fakeGh();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  const argv = [
    "verdict-line",
    "--pr",
    "9000",
    "--seat",
    "pc-7",
    "--reviewer",
    "R-1",
    "--verdict",
    "FAIL",
    "--sha",
    SHA,
  ];
  const line = run(argv, f, dir, "sess-reader-9").out;
  assert.equal(line, `VERDICT R-1 · pc-7 · #9000 at ${SHA} · FAIL · sess=sess-reader-9`);
  assert.equal(parseVerdict(line).session, "sess-reader-9");
  const own = run(["claim", "--pr", "9000", "--seat", "pc-7"], f, dir, "sess-builder-1");
  assert.equal(own.code, 2);
  assert.match(own.err, /built by this session/);
  const other = run(
    ["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-5"],
    f,
    dir,
    "sess-reader-9",
  );
  assert.equal(other.code, 0, other.err);
  assert.ok(f.calls.some((x) => x.includes("slot 1 · sess=sess-reader-9")));
});

// ── R-648d: delta R ids in CLAIM lines, --reviewer and verdict-line ──────────
test("delta R ids (R-646d, R-597d2) parse in CLAIM lines and are accepted by claim and verdict-line", () => {
  assert.equal(parseClaim(`CLAIM R-646d · pc-7 · #9000 at ${SHA} · slot delta`).reviewer, "R-646d");
  const f = fakeGh();
  const c = run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-646d"], f);
  assert.equal(c.code, 0, c.err);
  const argv = ["verdict-line", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-597d2"];
  const line = run([...argv, "--verdict", "PASS", "--sha", SHA], f).out;
  assert.equal(parseVerdict(line).reviewer, "R-597d2");
  assert.equal(run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-6x-1"], f).code, 2);
});

// ── Gaps (plan-w1504 on #4754): a missing builder record is visible; claim says when it skipped the check ──
test("PLANTED the queue table shows builder recorded / unknown per head", () => {
  const known = run(["build"], fakeGh());
  const md = fs.readFileSync(path.join(known.dir, "review-queue.md"), "utf8");
  assert.ok(md.includes("| PR | head | class | reads | done at head | open items | builder |"), md);
  assert.match(md, /^\| #9000 \| .*\| recorded \|$/m);
  const none = run(["build"], fakeGh({ builder: null }));
  const md2 = fs.readFileSync(path.join(none.dir, "review-queue.md"), "utf8");
  assert.match(md2, /^\| #9000 \| .*\| \*\*unknown\*\* \|$/m);
  const j = JSON.parse(fs.readFileSync(path.join(none.dir, "review-queue.json"), "utf8"));
  assert.equal(j.entries[0].builderKnown, false);
});

test("PLANTED claim with CLAUDE_CODE_SESSION_ID unset warns that the builder check was skipped", () => {
  const r = run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-5"], fakeGh());
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /CLAUDE_CODE_SESSION_ID is unset: the builder check was skipped/);
  const withSess = run(
    ["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-5"],
    fakeGh(),
    undefined,
    "sess-reader-9",
  );
  assert.doesNotMatch(withSess.err, /unset/);
});

// ── Rate-limit round (the queue drained the shared GitHub REST limit to 0/5000) ─────────────────────────────
const callsFor = (f, re) => f.calls.filter((x) => re.test(x)).length;
const ghCalls = (f) => f.calls.filter((x) => x !== "api rate_limit").length;
const noGh = () => ({
  gh: () => assert.fail("this command must not call gh"),
  calls: [],
});

test("PLANTED claim touches only PR N: the same small call count with 1 open PR or 60", () => {
  const few = fakeGh();
  const many = fakeGh({ others: 60 });
  for (const f of [few, many]) {
    const r = run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-700"], f);
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(ghCalls(many), ghCalls(few), "claim cost does not grow with the open PRs");
  assert.ok(ghCalls(many) <= 8, `claim made ${ghCalls(many)} gh calls: ${many.calls.join(" | ")}`);
  assert.equal(callsFor(many, /pr list/), 0, "claim never lists the open PRs");
  assert.equal(callsFor(many, /pulls\/9\d\d\d\/files/) <= 1, true);
});

test("PLANTED a claim reads PR N's comments once (claims and verdicts share one fetch)", () => {
  const f = fakeGh();
  run(["claim", "--pr", "9000", "--seat", "pc-7", "--reviewer", "R-700"], f);
  assert.equal(callsFor(f, /issues\/9000\/comments\?/), 1);
  const v = fakeGh();
  run(
    [
      "verdict-line",
      "--pr",
      "9000",
      "--seat",
      "pc-7",
      "--reviewer",
      "R-1",
      "--verdict",
      "PASS",
      "--sha",
      SHA,
    ],
    v,
  );
  assert.equal(callsFor(v, /issues\/9000\/comments\?/), 1);
  assert.ok(ghCalls(v) <= 3, v.calls.join(" | "));
});

test("PLANTED claim on a closed PR is refused with no post", () => {
  const f = fakeGh();
  const closed = (args) =>
    args[0] === "pr" && args[1] === "view"
      ? JSON.stringify({ number: 9000, headRefOid: SHA, isDraft: false, state: "CLOSED" })
      : f.gh(args);
  const code = main(["claim", "--pr", "9000", "--seat", "pc-7"], {
    gh: closed,
    config,
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "rq-")),
    now: () => T0,
    tierOf: () => ({ tier: 1, cls: "red" }),
    session: "sess-reader-9",
    log: { log() {}, error() {} },
  });
  assert.equal(code, 2);
  assert.ok(!f.calls.some((x) => x.includes("body=")));
});

test("PLANTED next reads the published queue file and makes no gh call at all", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  assert.equal(run(["build"], fakeGh(), dir).code, 0);
  const r = run(["next", "--seat", "pc-7"], noGh(), dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).pr, 9000);
});

test("PLANTED next without a published queue says so and does not rebuild", () => {
  const r = run(["next", "--seat", "pc-7"], noGh());
  assert.equal(r.code, 2);
  assert.match(r.err, /no published queue/);
});

test("next warns when the published queue is older than the stale limit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  run(["build"], fakeGh(), dir);
  const later = (min) => {
    const err = [];
    main(["next", "--seat", "pc-7"], {
      gh: noGh().gh,
      config,
      dir,
      now: () => T0 + min * 60_000,
      log: { log() {}, error: (s) => err.push(s) },
    });
    return err.join("\n");
  };
  assert.equal(later(4), "");
  assert.match(later(30), /published queue is 30 min old/);
});

test("PLANTED build keeps pulls/N/files per head sha: an unchanged head is not fetched again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  const first = fakeGh();
  run(["build"], first, dir);
  assert.equal(callsFor(first, /pulls\/9000\/files/), 1);
  const again = fakeGh();
  const r = run(["build"], again, dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(callsFor(again, /pulls\/9000\/files/), 0, "same head: served from the cache");
  const pushed = fakeGh({ head: OLD });
  run(["build"], pushed, dir);
  assert.equal(callsFor(pushed, /pulls\/9000\/files/), 1, "new head: fetched");
  const md = fs.readFileSync(path.join(dir, "review-queue.md"), "utf8");
  assert.match(md, /\| #9000 \| `bbbbbbbbbb` \|/);
});

test("PLANTED a cached file list gives the same need as a fresh one (renames keep both paths)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  const need = () =>
    JSON.parse(fs.readFileSync(path.join(dir, "review-queue.json"), "utf8")).entries[0].need;
  const build = () =>
    main(["build"], {
      gh: fakeGh({ files: [["docs/x.md", "apps/web/x.ts"]] }).gh,
      config,
      dir,
      now: () => T0,
      tierOf: () => ({ tier: 2, cls: "green" }),
      log: { log() {}, error() {} },
    });
  build();
  const cold = need();
  build();
  assert.equal(need(), cold);
  assert.equal(cold, 2);
});

test("PLANTED build below the rate floor scans nothing, keeps the old queue, and says why", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  run(["build"], fakeGh(), dir);
  const before = fs.readFileSync(path.join(dir, "review-queue.json"), "utf8");
  const low = fakeGh({ remaining: 400 });
  const r = run(["build", "--publish"], low, dir);
  assert.equal(r.code, 3);
  assert.match(r.err, /400 left/);
  assert.match(r.err, /floor 1000/);
  assert.equal(ghCalls(low), 0, "no scan, no publish");
  assert.equal(fs.readFileSync(path.join(dir, "review-queue.json"), "utf8"), before);
  assert.equal(run(["build"], fakeGh({ remaining: 1000 }), dir).code, 0, "at the floor it runs");
});

test("PLANTED a failed rate-limit read refuses the scan (fail closed)", () => {
  const f = fakeGh();
  const err = [];
  const code = main(["build"], {
    gh: (args) => {
      if (args.join(" ") === "api rate_limit") throw new Error("HTTP 403");
      return f.gh(args);
    },
    config,
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "rq-")),
    now: () => T0,
    tierOf: () => ({ tier: 1, cls: "red" }),
    log: { log() {}, error: (s) => err.push(s) },
  });
  assert.equal(code, 3);
  assert.match(err.join("\n"), /rate limit unknown/);
});

test("PLANTED claim R ids come from the seat's own block, with no scan of other ids", () => {
  const cfg = { ...config, reviewerIdBlocks: { "pc-6": [760, 762], "mac-*": [850, 869] } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rq-"));
  const claim = (seat, f = fakeGh({ others: 20 })) => {
    const out = [];
    const code = main(["claim", "--pr", "9000", "--seat", seat], {
      gh: f.gh,
      config: cfg,
      dir,
      now: () => T0,
      tierOf: () => ({ tier: 1, cls: "red" }),
      session: "sess-reader-9",
      log: { log: (s) => out.push(s), error: (s) => out.push(s) },
    });
    return { code, out: out.join("\n"), f };
  };
  const a = claim("pc-6");
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /CLAIM R-760 · pc-6/);
  assert.ok(ghCalls(a.f) <= 8);
  assert.match(claim("pc-6").out, /CLAIM R-761 · pc-6/);
  assert.match(claim("pc-6").out, /CLAIM R-762 · pc-6/);
  // Block used up: it wraps (an R id is per PR for the desk) and never repeats an id already used on this PR.
  const used = fakeGh({ comments: [`CLAIM R-760 · mac-2 · #9000 at ${SHA} · slot 1`] });
  assert.match(claim("mac-9", used).out, /CLAIM R-850 · mac-9/);
  const wrap = claim("pc-6", used);
  assert.match(wrap.out, /CLAIM R-76[12] /);
});

test("a seat with no block keeps the epoch-ms id, and an explicit --reviewer wins", () => {
  const r = run(["claim", "--pr", "9000", "--seat", "zz-1"], fakeGh(), undefined, "sess-reader-9");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`CLAIM R-${T0} · zz-1`));
  const e = run(["claim", "--pr", "9000", "--seat", "zz-1", "--reviewer", "R-5"], fakeGh());
  assert.match(e.out, /CLAIM R-5 · zz-1/);
});

test("config carries the seat blocks and the floor the lead set", () => {
  const cfg = loadConfig();
  assert.equal(cfg.reviewQueueRateFloor, 1000);
  assert.deepEqual(cfg.reviewerIdBlocks["pc-6"], [760, 769]);
  assert.deepEqual(cfg.reviewerIdBlocks["plan-autopay"], [840, 849]);
  assert.deepEqual(cfg.reviewerIdBlocks["mac-*"], [850, 869]);
  const ranges = Object.values(cfg.reviewerIdBlocks).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++)
    assert.ok(ranges[i][0] > ranges[i - 1][1], "blocks never overlap");
});
