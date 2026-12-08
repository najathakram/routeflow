// node --test scripts/ci/new-clones.test.mjs
// Guard 2 (W-1741): new-clones.mjs reports clones a PR ADDS, never ones already on the base, never in tests.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  annotation,
  isIgnored,
  isScannable,
  newCloneWarnings,
  parseAddedLines,
  summaryMarkdown,
} from "./new-clones.mjs";

const BS = String.fromCharCode(92);
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "new-clones.mjs");

test("newCloneWarnings keeps only clones whose side is mostly lines the PR added, in a non-ignored file", () => {
  const side = (name, start = 1, end = 20) => ({ name, start, end });
  const report = {
    duplicates: [
      {
        kind: "renamed",
        tokens: 90,
        firstFile: side(`src${BS}a.ts`),
        secondFile: side(`src${BS}c.ts`, 5, 25),
      },
      { firstFile: side("src/a.ts"), secondFile: side("src/old.ts", 1, 20) },
      { firstFile: side("src/a.ts"), secondFile: side("src/d.test.ts") },
      { firstFile: side("src/q.ts"), secondFile: side("src/r.ts") },
    ],
  };
  const w = newCloneWarnings(
    report,
    new Map([
      ["src/c.ts", new Set(Array.from({ length: 21 }, (_, i) => i + 5))],
      ["src/old.ts", new Set([1, 2, 3])], // 3 of 20 lines added: the clone was already there
      ["src/d.test.ts", new Set(Array.from({ length: 20 }, (_, i) => i + 1))],
    ]),
  );
  assert.equal(w.length, 1);
  assert.deepEqual(
    [w[0].file, w[0].line, w[0].endLine, w[0].otherFile, w[0].kind],
    ["src/c.ts", 5, 25, "src/a.ts", "renamed"],
  );
  assert.match(
    annotation(w[0]),
    /^::error file=src\/c\.ts,line=5,endLine=25,title=Reinvention blocked::.*src\/a\.ts:1.*Reuse-Waiver/,
  );
  assert.match(summaryMarkdown(w), /\| `src\/c\.ts` \| 5-25 \| `src\/a\.ts:1` \| renamed \| 90 \|/);
  assert.match(summaryMarkdown([]), /No new clones/);
});

test("ignore rules: migrations, specs, tests, e2e, code-map, generated, d.ts", () => {
  for (const p of [
    "apps/api/prisma/migrations/2026_x/migration.sql",
    "apps/api/src/a.spec.ts",
    "apps/web/src/a.test.tsx",
    "apps/web/e2e/login.spec.ts",
    ".claude/code-map/api.ts",
    "apps/api/src/generated/x.ts",
    "apps/web/types.d.ts",
  ])
    assert.equal(isScannable(p), false, p);
  assert.equal(isScannable("apps/api/src/orders/orders.service.ts"), true);
  assert.equal(isScannable("apps/web/src/app/page.tsx"), true);
  assert.equal(isIgnored(`apps${BS}web${BS}e2e${BS}x.ts`), true);
});

test("parseAddedLines reads added line numbers from a -U0 diff and skips ignored files", () => {
  const diff = [
    "diff --git a/src/c.ts b/src/c.ts",
    "--- a/src/c.ts",
    "+++ b/src/c.ts",
    "@@ -3,0 +4,2 @@",
    "@@ -9 +11 @@",
    "+++ b/src/c.test.ts",
    "@@ -0,0 +1,5 @@",
    "+++ /dev/null",
  ].join(String.fromCharCode(10));
  const m = parseAddedLines(diff);
  assert.deepEqual([...m.keys()], ["src/c.ts"]);
  assert.deepEqual([...m.get("src/c.ts")], [4, 5, 11]);
});

test("the CLI exits 0 and warns (not a silent notice) when it cannot run: bad base ref", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--base", "no-such-ref"], {
    encoding: "utf8",
    env: { ...scrubbedGitEnv(), GITHUB_STEP_SUMMARY: "" },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^::warning title=new-clones did not run::/m);
});

test("test dirs, *.fixtures.ts, *-spec.ts and *-mock.ts are ignored, so clones there do not block", () => {
  for (const p of [
    "apps/api/test/orders.e2e-helpers.ts",
    "apps/api/src/testing/stage-db-harness.ts",
    "apps/api/src/orders/orders.fixtures.ts",
    "apps/web/lib/order.fixture.ts",
    "apps/web/lib/orders-spec.ts",
    "apps/web/lib/api-mock.ts",
    "apps/api/src/orders/orders-fixtures.ts",
    "apps/web/test-utils/render.tsx",
    "apps/web/lib/test-support/server.ts",
  ])
    assert.equal(isScannable(p), false, p);
  // anchored: near-miss production names stay scanned
  for (const p of [
    "apps/web/lib/test-utils-real.ts",
    "apps/web/lib/test-supporter.ts",
    "apps/api/src/fixtures-service.ts",
    "apps/mobile/test-utils/a.ts",
  ])
    assert.equal(isScannable(p), true, p);
  const side = (name) => ({ name, start: 1, end: 20 });
  const added = (f) => new Map([[f, new Set(Array.from({ length: 20 }, (_, i) => i + 1))]]);
  for (const f of ["apps/api/test/helpers.ts", "apps/api/src/orders.fixtures.ts"])
    assert.deepEqual(
      newCloneWarnings(
        { duplicates: [{ firstFile: side(f), secondFile: side("src/a.ts") }] },
        added(f),
      ),
      [],
      f,
    );
});

test("the summary says when annotations are capped, so the overflow notice is not lost", () => {
  const many = Array.from({ length: 31 }, (_, i) => ({
    file: `src/f${i}.ts`,
    line: 1,
    endLine: 9,
    otherFile: "src/a.ts",
    otherLine: 1,
    tokens: 60,
    kind: "exact",
  }));
  assert.match(summaryMarkdown(many), /Only the first 30 clones are annotated.*all 31/);
});
