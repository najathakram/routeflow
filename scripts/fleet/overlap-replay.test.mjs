// The F3 replay (hygiene panel D1 (c)): over the last N master merges, every pair that turned master red must be
// refused by the 60 rule. Pure core here with injected facts; the CLI gathers them from git and gh.
import assert from "node:assert/strict";
import test from "node:test";
import { renderReplay, replayRows } from "./overlap-replay.mjs";

const config = {
  overlapRuleOn: true,
  maxBehindBy: 20,
  maxBehindNoOverlap: 60,
  strictFreshPrefixes: ["apps/api/prisma/", "packages/pricing/"],
  strictFreshFiles: ["packages/types/api/enums.ts"],
  strictFreshNames: ["package.json", "package-lock.json"],
  dbPrefixes: ["apps/api/prisma/"],
};
const sha = (c) => c.repeat(40);
const merge = (pr, c, o = {}) => ({
  pr,
  sha: sha(c),
  parent: sha("0"),
  subject: `x (#${pr})`,
  ...o,
});
const none = () => "";
/** facts for one merge: { red, base|baseError, lag, paths, delta, commits, readPr, readMaster } */
const facts = (o) => ({
  red: false,
  base: sha("b"),
  lag: 45,
  paths: ["apps/web/components/list-kit/ListShell.tsx"],
  delta: [{ filename: "docs/x.md", status: "modified" }],
  commits: [],
  readPr: none,
  readMaster: none,
  ...o,
});
const run = (list, deskShas = new Set()) =>
  replayRows({
    merges: list.map(([m]) => m),
    deskShas,
    config,
    factsOf: (m) => list.find(([x]) => x.pr === m.pr)[1],
  });

test("a red pair 45 behind that touches the same service is refused (overlap)", () => {
  const rows = run([
    [
      merge(1, "1"),
      facts({
        red: true,
        paths: ["apps/api/src/orders/orders.service.ts"],
        delta: [{ filename: "apps/api/src/orders/order-items.service.ts", status: "modified" }],
      }),
    ],
  ]);
  assert.equal(rows[0].red, true);
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].escaped, false);
  assert.match(rows[0].detail, /same module/);
});

test("a red pair refused only by the symmetric strict rule, and one refused only by the non-desk rule, say so", () => {
  const strict = run([
    [
      merge(2, "2"),
      facts({
        red: true,
        paths: ["apps/api/src/orders/x.ts"],
        delta: [{ filename: "apps/api/prisma/schema/sales.prisma", status: "modified" }],
      }),
    ],
  ]);
  assert.equal(strict[0].ok, false);
  assert.equal(strict[0].clause, "strict delta");
  const hand = run([
    [merge(3, "3"), facts({ red: true, commits: [{ sha: sha("9"), subject: "hand merge (#5)" }] })],
  ]);
  assert.equal(hand[0].ok, false);
  assert.equal(hand[0].clause, "non-desk commit");
  assert.equal(
    hand[0].refusedWithoutDeskRule,
    false,
    "without (b) alone this pair would have been allowed",
  );
});

test("a red pair the rule would ALLOW is an escape: the replay fails", () => {
  const rows = run([[merge(4, "4"), facts({ red: true })]]);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].escaped, true);
  assert.match(renderReplay(rows).text, /ESCAPED/);
  assert.equal(renderReplay(rows).exitCode, 1);
});

test("desk merges since the tested base do not count as non-desk; a green merge with no overlap is allowed", () => {
  const rows = run(
    [[merge(5, "5"), facts({ commits: [{ sha: sha("9"), subject: "desk merge (#6)" }] })]],
    new Set([sha("9")]),
  );
  assert.equal(rows[0].ok, true, rows[0].detail);
  assert.equal(rows[0].red, false);
  assert.equal(renderReplay(rows).exitCode, 0);
});

test("a red merge within 20 of its tested base is outside this rule; an unknown tested base is listed, not hidden", () => {
  const rows = run([
    [merge(6, "6"), facts({ red: true, lag: 12 })],
    [merge(7, "7"), facts({ red: true, base: null, baseError: "no ci.yml run" })],
  ]);
  assert.equal(rows[0].covered, false);
  assert.equal(rows[0].escaped, false);
  assert.equal(rows[1].unknown, true);
  const out = renderReplay(rows);
  assert.match(out.text, /outside this rule/);
  assert.match(out.text, /UNKNOWN/);
  assert.equal(out.exitCode, 1, "a red pair whose base cannot be read is not proof of refusal");
});

test("the summary counts red pairs, refusals and how many green merges the 60 rule lets through", () => {
  const rows = run([
    [merge(8, "8"), facts({ red: true, commits: [{ sha: sha("9"), subject: "h" }] })],
    [merge(9, "a"), facts({})],
    [merge(10, "c"), facts({ lag: 70 })],
  ]);
  const out = renderReplay(rows);
  assert.match(out.text, /3 merges replayed; 1 turned master red; 1 of 1 red pair\(s\) refused/);
  assert.match(out.text, /1 green merge\(s\) more than 20 behind would pass the 60 rule/);
  assert.match(out.text, /by clause \(all merges\): .*non-desk commit 1/);
  assert.match(out.text, /1 merge\(s\) more than 20 behind are refused ONLY by the non-desk rule/);
  assert.equal(out.exitCode, 0);
});

test("recall mode: forceLag judges a 2-behind red merge as 45 behind, assumeDesk drops the non-desk clause, failed checks are shown", () => {
  const list = [
    [
      merge(11, "d"),
      facts({
        red: true,
        lag: 2,
        failed: ["Lane api-unit-1/3 (failure)"],
        paths: ["apps/api/src/orders/orders-x.service.ts"],
        delta: [{ filename: "apps/api/package.json", status: "modified" }],
        commits: [{ sha: sha("9"), subject: "hand merge (#5)" }],
      }),
    ],
  ];
  const real = run(list)[0];
  assert.equal(real.covered, false, "2 behind: outside the rule as recorded");
  const rows = replayRows({
    merges: list.map(([m]) => m),
    config,
    factsOf: (m) => list.find(([x]) => x.pr === m.pr)[1],
    forceLag: 45,
    assumeDesk: true,
  });
  assert.equal(rows[0].covered, true);
  assert.equal(rows[0].lag, 45);
  assert.equal(rows[0].ok, false, "a toolchain file in the delta is refused on content alone");
  assert.match(rows[0].detail, /apps\/api\/package\.json/);
  assert.deepEqual(rows[0].failed, ["Lane api-unit-1/3 (failure)"]);
  assert.match(renderReplay(rows).text, /\[failed: Lane api-unit-1\/3 \(failure\)\]/);
});
