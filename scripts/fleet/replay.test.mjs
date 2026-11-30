import assert from "node:assert/strict";
import test from "node:test";
import { pathClass, replay, statedTier } from "./replay-tier.mjs";

test("replay: stated tier parse and an under-rated PR is reported", async () => {
  assert.equal(statedTier({ title: "x Tier 2", body: "Tier 1 billing", labels: [] }), 1);
  assert.equal(statedTier({ title: "x", body: "", labels: [] }), null);
  const prs = [
    {
      number: 1,
      title: "t",
      body: "Tier 1 money",
      labels: [],
      files: [{ path: "docs/readme.md", additions: 3, deletions: 0 }],
    },
  ];
  const lines = [];
  const cases = await replay({ gh: () => JSON.stringify(prs), log: { log: (s) => lines.push(s) } });
  assert.equal(cases.length, 1);
  assert.ok(lines.some((l) => /1 under-rated/.test(l)));
  assert.ok(lines.some((l) => /path classes .*docs\//.test(l)));
});

test("replay: a PR the classifier rates at or above its board tier is not reported", async () => {
  const prs = [
    {
      number: 2,
      title: "Tier 2",
      body: "",
      labels: [],
      files: [{ path: "docs/a.md", additions: 1, deletions: 0 }],
    },
    {
      number: 3,
      title: "no tier",
      body: "",
      labels: [],
      files: [{ path: "docs/b.md", additions: 1, deletions: 0 }],
    },
  ];
  const lines = [];
  assert.equal(
    (await replay({ gh: () => JSON.stringify(prs), log: { log: (s) => lines.push(s) } })).length,
    0,
  );
  assert.ok(lines.some((l) => /1 with a stated tier, 1 without/.test(l)));
});
test("pathClass", () => {
  assert.equal(pathClass("apps/mobile/lib/x.ts"), "apps/mobile/");
  assert.equal(pathClass("scripts/x.mjs"), "scripts/");
  assert.equal(pathClass("LICENSE"), "LICENSE");
});
