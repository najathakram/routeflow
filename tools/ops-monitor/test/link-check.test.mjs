import test from "node:test";
import assert from "node:assert/strict";
import { itemsNamedBy, linkMatches, readPrTitle } from "../lib/link-check.mjs";

test("a shared word matches, ignoring case, plurals and commit words", () => {
  assert.equal(
    linkMatches({ id: "W-1", title: "Hide barcodes on invoices" }, "fix(web): hide it"),
    true,
  );
  assert.equal(linkMatches({ id: "W-1", title: "Barcode on the invoice" }, "feat: Barcodes"), true);
  assert.equal(
    linkMatches({ id: "W-1", title: "Counter returns" }, "fix(counter): rounding"),
    true,
  );
});

test("words every title carries do not match", () => {
  assert.equal(
    linkMatches({ id: "W-1", title: "Fix the web tests" }, "fix(web): add tests"),
    false,
  );
  assert.equal(
    linkMatches({ id: "W-1", title: "Go to it" }, "feat(api): go to it"),
    false,
    "short",
  );
  assert.equal(linkMatches({ id: "W-1", title: "Order emails" }, "fix(web): drop overlap"), false);
});

test("the item's own id in the PR title matches", () => {
  assert.equal(linkMatches({ id: "W-853", title: "Order emails" }, "fix: W-853 overlap"), true);
  assert.equal(linkMatches({ id: "W-853", title: "Order emails" }, "fix: W-8530 overlap"), false);
});

test("readPrTitle asks gh for this repo's PR and returns null when it cannot", () => {
  const seen = [];
  const run = (cmd, args) => {
    seen.push([cmd, ...args]);
    return { status: 0, stdout: "fix: a title\n" };
  };
  assert.equal(readPrTitle(12, { env: {}, run }), "fix: a title");
  assert.deepEqual(seen[0].slice(0, 4), ["gh", "pr", "view", "12"]);
  assert.ok(seen[0].includes("najathakram/routeflow"));
  assert.equal(readPrTitle(12, { env: {}, run: () => ({ status: 1, stdout: "" }) }), null);
  assert.equal(readPrTitle(12, { env: {}, run: () => ({ error: new Error("ENOENT") }) }), null);
  assert.equal(readPrTitle(12, { env: {}, run: () => ({ status: 0, stdout: " " }) }), null);
});

test("RF_GH_CMD replaces gh", () => {
  const seen = [];
  const run = (cmd, args) => {
    seen.push([cmd, ...args]);
    return { status: 0, stdout: "t" };
  };
  readPrTitle(3, { env: { RF_GH_CMD: JSON.stringify(["node", "fake.mjs"]) }, run });
  assert.deepEqual(seen[0].slice(0, 5), ["node", "fake.mjs", "pr", "view", "3"]);
});

test("itemsNamedBy: the items a PR is for, from its title, branch or body", () => {
  const items = new Map(["W-1", "W-2", "W-3", "W-33", "B77", "525"].map((id) => [id, {}]));
  const named = (pr) =>
    itemsNamedBy({ title: "fix: x", branch: "fix/x", body: "", ...pr }, items).map(
      ({ id, part }) => id + (part ? " part" : ""),
    );
  const cases = [
    [{ title: "fix(api): one press (W-1, W-2)" }, ["W-1", "W-2"]],
    [{ branch: "fix/w33-one-press" }, ["W-33"]],
    [{ body: "Item W-3. What was wrong: W-1 and W-2 are other work." }, ["W-3"]],
    [{ body: "What\n\nFixes W-1, W-2" }, ["W-1", "W-2"]],
    [{ title: "fix: B77 and row 525" }, ["B77", "525"]],
    [{ title: "feat: x (W-3, part 2 of 3)" }, ["W-3 part"]],
    [{ title: "feat: x (W-3)", body: "**W-3 (PR 3 of 4).** On an order" }, ["W-3 part"]],
    [{ title: "feat: x (W-3)", body: "W-33, part 1 of 2, comes later" }, ["W-3"]],
    [{ body: "Part of W-2: the list" }, ["W-2 part"]],
    [{ title: "fix: x (W-1)", body: "W-2 is not touched" }, ["W-1"]],
    [{ body: "The rule W-2 asked for" }, ["W-2"]], // the only item named anywhere
    [{ body: "Beside W-1 and W-2" }, []], // which one? the untracked-pr alarm asks
    [{ title: "fix: x (W-999)" }, []], // not on the board
    [{ title: "docs: bookkeeping for the window (W-1, W-2)" }, []],
    [{ title: "chore(ops): bookkeeping for W-1", branch: "chore/w1-rows" }, []],
    [{ title: "x (W-1)", branch: "docs/bookkeeping-2026-12-21" }, []],
    [{ title: 'Revert "fix: x (W-1)"' }, []],
    [{ title: null, body: null, branch: null }, []],
  ];
  for (const [pr, want] of cases) assert.deepEqual(named(pr), want, JSON.stringify(pr));
});
