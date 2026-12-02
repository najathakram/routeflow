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
function fakeGh({ comments = [], body = "", files = null, builder = "sess-builder-1" } = {}) {
  const calls = [];
  const gh = (args) => {
    const a = args.join(" ");
    calls.push(a);
    if (args[0] === "pr" && args[1] === "list")
      return JSON.stringify([
        { number: 9000, headRefOid: SHA, isDraft: false, files: [{ path: "scripts/x.mjs" }] },
      ]);
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ headRefOid: SHA });
    if (a.includes(`commits/${SHA}/status`))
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
