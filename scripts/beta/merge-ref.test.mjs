import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeCommit } from "./merge-ref.mjs";
import { runLine } from "./post.mjs";
import { ALL_ENGINES, engineGap, gateLine, betaOf } from "./test-util.mjs";

const H = "a".repeat(40);
const M = "b".repeat(40);
const mkGit =
  ({ fetchOk = true, parent2 = H } = {}) =>
  (args) => {
    if (args[0] === "fetch") return { status: fetchOk ? 0 : 1, stdout: "" };
    if (args[0] === "rev-parse" && args[1] === "FETCH_HEAD") return { status: 0, stdout: `${M}\n` };
    if (args[0] === "rev-parse" && args[1] === `${M}^2`)
      return { status: 0, stdout: `${parent2}\n` };
    return { status: 1, stdout: "" };
  };

test("the build commit is refs/pull/N/merge when its second parent is the PR head", () => {
  const r = mergeCommit({ n: 5108, head: H }, mkGit());
  assert.deepEqual(r, { sha: M, kind: "merge" });
});
test("a merge ref built from another head is stale: refuse, never build it", () => {
  assert.throws(
    () => mergeCommit({ n: 5108, head: H }, mkGit({ parent2: "c".repeat(40) })),
    /stale/,
  );
});
test("a PR with no merge ref (a conflict) falls back to its head and says so", () => {
  assert.deepEqual(mergeCommit({ n: 5108, head: H }, mkGit({ fetchOk: false })), {
    sha: H,
    kind: "head",
  });
});
for (const engine of ALL_ENGINES) {
  const gap = engineGap(engine);
  if (gap) {
    test(`BETA line gate case [${engine}]: engine present`, () => assert.fail(gap));
    continue;
  }
  test(`the BETA line carries the merge sha after the viewports and still counts at the PR head [${engine}]`, () => {
    const l = runLine({
      n: 5108,
      head: H,
      host: "mac-mini",
      verdict: "PASS",
      built: { sha: M, kind: "merge" },
    });
    assert.match(l, /· merge bbbbbbbbbb · PASS$/);
    const at = (line) =>
      gateLine(
        {
          number: 5108,
          head: H,
          comments: [{ body: line, createdAt: "2026-12-05T00:00:00Z" }],
        },
        engine,
      );
    assert.equal(betaOf(at(l)), 1);
  });
}
