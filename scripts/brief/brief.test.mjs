// LT-4 (rows 11-12; T2, T3, T4, T8, T9): the brief generator, the 12-line hand-back, the CI failure digest and the
// start-load meter. Plain `node --test scripts/brief/brief.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HANDBACK_FIELDS,
  HANDBACK_MAX_CHARS,
  HANDBACK_MAX_LINES,
  buildBrief,
  checkHandback,
  digestFailedLog,
  mapPointers,
  memoryIndexPath,
  startLoad,
} from "./lib.mjs";

const SHARED = "# Shared block\nHouse rules here.\n";

test("T3: every brief starts with the shared block byte for byte, then role, then item", () => {
  const a = buildBrief({ shared: SHARED, role: "ROLE builder", item: "Task one" });
  const b = buildBrief({ shared: SHARED, role: "ROLE reviewer", item: "Task two, longer" });
  assert.ok(a.text.startsWith(SHARED), "brief a starts with the shared block");
  assert.ok(b.text.startsWith(SHARED), "brief b starts with the shared block");
  assert.equal(a.sharedBytes, Buffer.byteLength(SHARED));
  assert.ok(a.text.indexOf("ROLE builder") < a.text.indexOf("Task one"), "role before item");
  assert.equal(a.bytes, Buffer.byteLength(a.text));
});

test("T3: the shared block is never altered (no trimming, no date, no item text inside it)", () => {
  const shared = "  leading spaces kept\n\ntrailing blank lines kept\n\n";
  const r = buildBrief({ shared, role: "r", item: "i" });
  assert.equal(r.text.slice(0, shared.length), shared);
});

test("T3: an empty role or item is refused, never a brief with a hole", () => {
  assert.throws(() => buildBrief({ shared: SHARED, role: "", item: "x" }), /role/);
  assert.throws(() => buildBrief({ shared: SHARED, role: "r", item: "  " }), /item/);
  assert.throws(() => buildBrief({ shared: "", role: "r", item: "x" }), /shared/);
});

test("T9: map pointers come from the code-map area files, capped at 2 KB", () => {
  const repo = mkdtempSync(join(tmpdir(), "brief-map-"));
  mkdirSync(join(repo, ".claude", "code-map", "api"), { recursive: true });
  writeFileSync(
    join(repo, ".claude", "code-map", "api.md"),
    [
      "# api",
      "- `apps/api/src/billing/billing.service.ts`: billing, subscribe() and plan changes",
      "- `apps/api/src/orders/orders.service.ts`: order writes",
      "- unrelated line",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, ".claude", "code-map", "api", "billing.md"),
    "- `apps/api/src/billing/billing.service.ts` cancel(): refunds\n",
  );
  const p = mapPointers(repo, ["apps/api/src/billing/billing.service.ts"]);
  assert.equal(p.lines.length, 2);
  assert.ok(p.lines.every((l) => l.includes("billing.service.ts")));
  assert.ok(p.lines[0].startsWith(".claude/code-map/"), "each pointer names its map file");
  const many = Array.from(
    { length: 200 },
    (_, i) => `- \`apps/api/src/x.ts\` entry ${i} ${"y".repeat(40)}`,
  );
  writeFileSync(join(repo, ".claude", "code-map", "api.md"), many.join("\n"));
  const capped = mapPointers(repo, ["apps/api/src/x.ts"]);
  assert.ok(Buffer.byteLength(capped.lines.join("\n")) <= 2048, "pointers stay within 2 KB");
  assert.equal(capped.truncated, true);
});

// generated/** (the fleet job's per-file tables) sorts ahead of mobile/packages/web and names every file,
// so it would fill the 2 KB cap before any hand note. Pointers come from the hand-written map only.
test("T9: generated/** never fills the pointer cap ahead of the hand notes", () => {
  const repo = mkdtempSync(join(tmpdir(), "brief-gen-"));
  const map = join(repo, ".claude", "code-map");
  mkdirSync(join(map, "generated", "web"), { recursive: true });
  const target = "apps/web/lib/api/returns.ts";
  writeFileSync(
    join(map, "generated", "web", "lib.md"),
    Array.from({ length: 80 }, (_, i) => `| \`${target}\` | export${i} ${"z".repeat(30)} |`).join(
      "\n",
    ),
  );
  writeFileSync(join(map, "web.md"), `- \`${target}\`: returns client, why it batches\n`);
  const p = mapPointers(repo, [target]);
  assert.deepEqual(p.lines, [
    `.claude/code-map/web.md: - \`${target}\`: returns client, why it batches`,
  ]);
  assert.equal(p.truncated, false);
});

test("T9: no code map means no pointers and no throw", () => {
  const repo = mkdtempSync(join(tmpdir(), "brief-nomap-"));
  assert.deepEqual(mapPointers(repo, ["a.ts"]), { lines: [], truncated: false });
});

test("T9: pointers land after the item, under their own heading", () => {
  const r = buildBrief({ shared: SHARED, role: "r", item: "i", pointers: ["- p1", "- p2"] });
  assert.match(r.text, /i\n\n## Where to look \(code map\)\n- p1\n- p2\n$/);
});

const goodHandback = [
  "Verdict: done",
  "Sha: 0123456789abcdef0123456789abcdef01234567",
  "Files: scripts/brief/lib.mjs, scripts/brief/brief.test.mjs",
  "Tests: 14 passed, 0 failed (node --test scripts/brief/brief.test.mjs)",
  "Risks: none",
  "Next: open the PR",
].join("\n");

test("T4: a 12-line hand-back with every field passes", () => {
  assert.equal(HANDBACK_MAX_LINES, 12);
  assert.equal(HANDBACK_MAX_CHARS, 1500);
  assert.deepEqual(HANDBACK_FIELDS, ["Verdict", "Sha", "Files", "Tests", "Risks", "Next"]);
  assert.deepEqual(checkHandback(goodHandback), { ok: true, problems: [] });
});

test("T4: a missing field, a 13th line or over 1,500 characters fails, naming the problem", () => {
  const noTests = goodHandback.replace(/^Tests:.*\n/m, "");
  assert.deepEqual(checkHandback(noTests).problems, ["missing field: Tests"]);
  const long = goodHandback + "\n" + Array.from({ length: 7 }, (_, i) => `extra ${i}`).join("\n");
  assert.ok(checkHandback(long).problems.includes("13 lines (limit 12)"));
  const wordy = goodHandback.replace("Risks: none", "Risks: " + "r".repeat(1500));
  assert.ok(checkHandback(wordy).problems.some((p) => /characters \(limit 1500\)/.test(p)));
  assert.equal(checkHandback("").ok, false);
});

test("T4: a Tests line needs counts, not just 'green'", () => {
  const vague = goodHandback.replace(/^Tests:.*$/m, "Tests: all green");
  assert.deepEqual(checkHandback(vague).problems, ["Tests line has no counts"]);
});

const GH_LOG = [
  "Verify\tVerify (tests)\t2026-11-30T04:14:56.1749122Z \u001b[31m✖ settings.json: the ops hooks are appended (1.4ms)\u001b[39m",
  "Verify\tVerify (tests)\t2026-11-30T04:14:56.1750000Z   AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
  "Verify\tVerify (tests)\t2026-11-30T04:14:57.0000000Z ✔ something fine (0.1ms)",
  "Verify\tVerify (tests)\t2026-11-30T04:15:44.0321011Z ✖ failing tests:",
  "Verify\tVerify (tests)\t2026-11-30T04:15:44.0322142Z ✖ settings.json: the ops hooks are appended (1.4ms)",
  "Verify\tVerify (tests)\t2026-11-30T04:16:00.0000000Z @routeflow/api:test: FAIL src/common/x.spec.ts (55 s)",
  "Verify\tVerify (tests)\t2026-11-30T04:16:00.1000000Z @routeflow/api:test:   ● x › y works",
  "Verify\tVerify (tests)\t2026-11-30T04:16:01.0000000Z src/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
  "Verify\tVerify (tests)\t2026-11-30T04:19:59.4788404Z ##[error]Process completed with exit code 1.",
].join("\n");

test("T8: a failed run is cut to its failures: test names, first error lines, no timestamps or colour", () => {
  const d = digestFailedLog(GH_LOG);
  assert.ok(d.text.includes("✖ settings.json: the ops hooks are appended"));
  assert.ok(d.text.includes("FAIL src/common/x.spec.ts"));
  assert.ok(d.text.includes("● x › y works"));
  assert.ok(d.text.includes("error TS2322"));
  assert.ok(d.text.includes("Process completed with exit code 1."));
  assert.ok(!d.text.includes("something fine"), "passing lines are dropped");
  assert.ok(!/\d{4}-\d\d-\d\dT\d\d:\d\d/.test(d.text), "timestamps are dropped");
  assert.ok(!d.text.includes("\u001b["), "colour codes are dropped");
  assert.equal(
    d.text.split("\n").filter((l) => l.includes("settings.json: the ops hooks are appended"))
      .length,
    1,
    "a failure listed twice is shown once",
  );
  // settings.json (once), its AssertionError line, FAIL, ●, error TS, ##[error]
  assert.equal(d.failures, 6);
});

test("T8: the digest never exceeds 2 KB and says when it cut", () => {
  const big = Array.from(
    { length: 400 },
    (_, i) => `job\tstep\t2026-11-30T00:00:00Z ✖ case ${i} ${"z".repeat(30)}`,
  ).join("\n");
  const d = digestFailedLog(big);
  assert.ok(Buffer.byteLength(d.text) <= 2048, `digest is ${Buffer.byteLength(d.text)} bytes`);
  assert.equal(d.truncated, true);
  assert.match(d.text, /more failure lines not shown/);
});

test("T8: a log with no failure lines says so, never an empty digest", () => {
  const d = digestFailedLog("job\tstep\t2026-11-30T00:00:00Z ✔ all good\n");
  assert.equal(d.failures, 0);
  assert.match(d.text, /no failure lines found/);
});

test("T2: start load sums the standing files that exist and lists each one", () => {
  const dir = mkdtempSync(join(tmpdir(), "start-load-"));
  writeFileSync(join(dir, "a.md"), "x".repeat(2048));
  writeFileSync(join(dir, "b.md"), "y".repeat(1024));
  const r = startLoad([
    { label: "global CLAUDE.md", file: join(dir, "a.md") },
    { label: "memory index", file: join(dir, "b.md") },
    { label: "missing", file: join(dir, "nope.md") },
  ]);
  assert.equal(r.totalBytes, 3072);
  assert.deepEqual(
    r.parts.map((p) => [p.label, p.bytes]),
    [
      ["global CLAUDE.md", 2048],
      ["memory index", 1024],
    ],
  );
  assert.match(
    r.line,
    /^\[start load\] 3\.0 KB of standing rules: global CLAUDE\.md 2\.0 KB, memory index 1\.0 KB$/,
  );
});

test("T2: the memory index path follows the harness's project-folder naming", () => {
  assert.equal(
    memoryIndexPath("C:\\ClaudeCode\\routeflow", "C:/Users/u/.claude").replace(/\\/g, "/"),
    "C:/Users/u/.claude/projects/C--ClaudeCode-routeflow/memory/MEMORY.md",
  );
  assert.equal(
    memoryIndexPath("/Users/u/code/routeflow", "/Users/u/.claude").replace(/\\/g, "/"),
    "/Users/u/.claude/projects/-Users-u-code-routeflow/memory/MEMORY.md",
  );
});
