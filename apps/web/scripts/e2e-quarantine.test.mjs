// LT-5 row 18: the flaky-test quarantine register. Run: `node --test apps/web/scripts/e2e-quarantine.test.mjs`.
// A quarantined test carries "@quarantine" in its title; the gate run skips it (grepInvert in playwright.config.ts)
// and the nightly run includes it. Every tagged test has a register entry of at most 14 days, and the check turns red
// when one expires, so a quarantine is never a quiet way to delete a test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DAYS, checkQuarantine, main, taggedSpecs } from "./e2e-quarantine.mjs";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const entry = (o = {}) => ({
  id: "Q-1",
  spec: "e2e/42-orders.spec.ts",
  title: "order total updates @quarantine",
  reason: "cold-start timing on the shared tenant",
  addedAt: "2026-11-30",
  expiresAt: "2026-12-14",
  owner: "LT-5",
  ...o,
});
const SPEC = 'test("order total updates @quarantine", async () => {});\n';

test("a tagged test with a live entry of 14 days or less passes", () => {
  assert.equal(MAX_DAYS, 14);
  const r = checkQuarantine({
    register: { entries: [entry()] },
    specs: { "e2e/42-orders.spec.ts": SPEC },
    now: NOW,
  });
  assert.deepEqual(r, { ok: true, problems: [] });
});

test("an expired entry turns the check red, naming the id and the date", () => {
  const r = checkQuarantine({
    register: { entries: [entry({ addedAt: "2026-11-10", expiresAt: "2026-11-24" })] },
    specs: { "e2e/42-orders.spec.ts": SPEC },
    now: NOW,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [
    "Q-1 expired on 2026-11-24: fix the test or remove it, never extend silently",
  ]);
});

test("an entry longer than 14 days is refused", () => {
  const r = checkQuarantine({
    register: { entries: [entry({ addedAt: "2026-11-30", expiresAt: "2026-12-15" })] },
    specs: { "e2e/42-orders.spec.ts": SPEC },
    now: NOW,
  });
  assert.deepEqual(r.problems, ["Q-1 lasts 15 days (limit 14)"]);
});

test("a tagged test with no entry is red: no unregistered quarantine", () => {
  const r = checkQuarantine({
    register: { entries: [] },
    specs: { "e2e/42-orders.spec.ts": SPEC },
    now: NOW,
  });
  assert.deepEqual(r.problems, [
    'e2e/42-orders.spec.ts: "order total updates @quarantine" is tagged @quarantine with no register entry',
  ]);
});

test("an entry whose test no longer carries the tag is stale", () => {
  const r = checkQuarantine({
    register: { entries: [entry()] },
    specs: { "e2e/42-orders.spec.ts": 'test("order total updates", async () => {});\n' },
    now: NOW,
  });
  assert.deepEqual(r.problems, [
    'Q-1: e2e/42-orders.spec.ts has no test titled "order total updates @quarantine" (stale entry)',
  ]);
});

test("missing fields, bad dates and duplicate ids are each named", () => {
  const r = checkQuarantine({
    register: {
      entries: [
        entry({ reason: "" }),
        entry({ id: "Q-2", expiresAt: "soon" }),
        entry({ id: "Q-1", title: "other @quarantine" }),
      ],
    },
    specs: { "e2e/42-orders.spec.ts": SPEC + 'test("other @quarantine", async () => {});\n' },
    now: NOW,
  });
  assert.ok(r.problems.includes("Q-1: missing reason"));
  assert.ok(r.problems.includes("Q-2: addedAt / expiresAt are not dates"));
  assert.ok(r.problems.includes("duplicate id Q-1"));
});

test("an unreadable register is red, never an empty quarantine", () => {
  const r = checkQuarantine({ register: null, specs: {}, now: NOW });
  assert.deepEqual(r.problems, ["the register is missing or not an { entries: [] } object"]);
});

test("taggedSpecs finds tagged titles with either quote style, and only tagged ones", () => {
  const t = taggedSpecs({
    "e2e/a.spec.ts": "test('a @quarantine', async () => {});\ntest(\"b\", async () => {});\n",
    "e2e/b.spec.ts": "test(`c @quarantine`, async () => {});\n",
  });
  assert.deepEqual(t, [
    { spec: "e2e/a.spec.ts", title: "a @quarantine" },
    { spec: "e2e/b.spec.ts", title: "c @quarantine" },
  ]);
});

test("the CLI reads the register and the spec folder, exit 1 on a problem", () => {
  const web = mkdtempSync(join(tmpdir(), "quarantine-"));
  mkdirSync(join(web, "e2e"), { recursive: true });
  writeFileSync(join(web, "e2e", "42-orders.spec.ts"), SPEC);
  writeFileSync(join(web, "e2e", "quarantine.json"), JSON.stringify({ entries: [entry()] }));
  const out = [];
  const io = { log: (s) => out.push(s), err: (s) => out.push(s) };
  assert.equal(main(["--web", web, "--now", "2026-11-30T12:00:00Z"], io), 0);
  assert.equal(main(["--web", web, "--now", "2026-12-20T00:00:00Z"], io), 1);
  assert.ok(out.some((l) => /Q-1 expired on 2026-12-14/.test(l)));
});

// R-495 LOWs: describe titles, multi-line template titles, and both problems on one entry.
test("a tagged test.describe title is found [only test( calls were seen]", () => {
  const t = taggedSpecs({
    "e2e/c.spec.ts":
      "test.describe(\"orders @quarantine\", () => {});\ntest.describe.serial('serial @quarantine', () => {});\n",
  });
  assert.deepEqual(t, [
    { spec: "e2e/c.spec.ts", title: "orders @quarantine" },
    { spec: "e2e/c.spec.ts", title: "serial @quarantine" },
  ]);
});

test("a template-literal title spanning lines is found [a line-bound match misses it]", () => {
  const src = "test(`totals after a long\n  refund @quarantine`, async () => {});\n";
  assert.deepEqual(taggedSpecs({ "e2e/d.spec.ts": src }), [
    { spec: "e2e/d.spec.ts", title: "totals after a long\n  refund @quarantine" },
  ]);
});

test("an entry both over 14 days and expired reports both problems [only the first was reported]", () => {
  const r = checkQuarantine({
    register: { entries: [entry({ addedAt: "2026-11-01", expiresAt: "2026-11-20" })] },
    specs: { "e2e/42-orders.spec.ts": SPEC },
    now: NOW,
  });
  assert.deepEqual(r.problems, [
    "Q-1 lasts 19 days (limit 14)",
    "Q-1 expired on 2026-11-20: fix the test or remove it, never extend silently",
  ]);
});

// R-537 LOW: a backslash could match either branch, so an unclosed title full of `\\` backtracked exponentially.
test("an unclosed title full of backslashes fails fast [exponential backtracking took seconds]", () => {
  const src = 'test("' + "\\\\a\n".repeat(16);
  const start = performance.now();
  assert.deepEqual(taggedSpecs({ "e2e/e.spec.ts": src }), []);
  const ms = performance.now() - start;
  assert.ok(ms < 250, `taggedSpecs took ${Math.round(ms)} ms on 16 escaped backslashes`);
});

test("escaped backslashes and quotes inside a title still read as one title", () => {
  const src = 'test("path a\\\\b \\"quoted\\" @quarantine", () => {});\n';
  assert.deepEqual(taggedSpecs({ "e2e/f.spec.ts": src }), [
    { spec: "e2e/f.spec.ts", title: 'path a\\\\b \\"quoted\\" @quarantine' },
  ]);
});
