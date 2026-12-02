// D2, the merge train (hygiene program step 11): RED TESTS, written ahead of the build.
// Source: local-assets/architect-panel/2026-12-02-hygiene-program/decision.md (D, failing test 7, option D-O2) and the
// owner's standing rule of 2026-12-02 ~08:37Z (a train whenever it is faster, max 4, no DB, tree-equality stop).
// Every case is `todo`: node reports it, a failure does not fail the run, and CI stays green until train.mjs exists.
// The builder of D2 deletes `todo` from each case, makes it pass, and adds the desk.test.mjs cases listed at the end.
//
// The API these tests pin (all pure, no gh, no git):
//   pickMembers({ candidates, config })  -> { members, left }   candidates are { pr, head, tier, ciGreen, passes,
//                                          paths, db } in ready order; members is at most 4, in order
//   manifestText(members) / parseManifest(text)                one "#<pr>@<head>" line per member, in merge order
//   trainGate({ manifest, pr, head, tier, ciGreen, passes, trainRun, mergedSince })
//                                       -> { ok, why }  the desk's tested-base answer for a train member
//   treeCheck({ masterTree, trainTree }) -> { ok, why }  run after the LAST member lands
import assert from "node:assert/strict";
import test from "node:test";

const todo = {
  todo: "D2 is built after D1 has 24 h of desk logs (hygiene program step 11)",
};
const train = () => import("./train.mjs");
const sha = (c) => c.repeat(40);
const config = { dbPrefixes: ["apps/api/prisma/"], maxTrainMembers: 4 };
const cand = (pr, o = {}) => ({
  pr,
  head: sha(String(pr % 10)),
  tier: 2,
  ciGreen: true,
  passes: 1,
  paths: [`apps/web/lib/unit-${pr}.ts`],
  db: false,
  ...o,
});

test(
  "pickMembers: at most 4, ready order kept, the rest left for the next train",
  todo,
  async () => {
    const { pickMembers } = await train();
    const r = pickMembers({
      candidates: [1, 2, 3, 4, 5, 6].map((n) => cand(n)),
      config,
    });
    assert.deepEqual(
      r.members.map((m) => m.pr),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      r.left.map((m) => m.pr),
      [5, 6],
    );
  },
);

test(
  "pickMembers: a DB-path PR never rides, and a PR whose own CI is not green never rides",
  todo,
  async () => {
    const { pickMembers } = await train();
    const r = pickMembers({
      candidates: [
        cand(1),
        cand(2, { db: true, paths: ["apps/api/prisma/schema/sales.prisma"] }),
        cand(3, { ciGreen: false }),
        cand(4),
      ],
      config,
    });
    assert.deepEqual(
      r.members.map((m) => m.pr),
      [1, 4],
    );
  },
);

test(
  "pickMembers: two members never share a file or a unit (the overlap rule), the second is left",
  todo,
  async () => {
    const { pickMembers } = await train();
    const r = pickMembers({
      candidates: [
        cand(1, { paths: ["apps/api/src/orders/orders.service.ts"] }),
        cand(2, { paths: ["apps/api/src/orders/order-items.service.ts"] }),
        cand(3),
      ],
      config,
    });
    assert.deepEqual(
      r.members.map((m) => m.pr),
      [1, 3],
    );
  },
);

test(
  "pickMembers: Tier 1 rides only with its own green CI and two exact-head PASSes",
  todo,
  async () => {
    const { pickMembers } = await train();
    const r = pickMembers({
      candidates: [
        cand(1, { tier: 1, passes: 1 }),
        cand(2, { tier: 1, passes: 2 }),
        cand(3, { tier: 1, passes: 2, ciGreen: false }),
      ],
      config,
    });
    assert.deepEqual(
      r.members.map((m) => m.pr),
      [2],
    );
  },
);

test("the manifest round-trips in merge order", todo, async () => {
  const { manifestText, parseManifest } = await train();
  const members = [cand(11), cand(12)];
  const text = manifestText(members);
  assert.equal(text, `#11@${members[0].head}\n#12@${members[1].head}\n`);
  assert.deepEqual(parseManifest(text), [
    { pr: 11, head: members[0].head },
    { pr: 12, head: members[1].head },
  ]);
  assert.deepEqual(parseManifest("junk\n#x@abc\n"), []);
});

const gate = (o = {}) => {
  const head = sha("a");
  return {
    manifest: [
      { pr: 11, head },
      { pr: 12, head: sha("b") },
    ],
    pr: 11,
    head,
    tier: 2,
    ciGreen: true,
    passes: 1,
    trainRun: { conclusion: "success", manifestHeads: [head, sha("b")] },
    mergedSince: [],
    ...o,
  };
};

test(
  "trainGate: a member at the manifest head with a green train run is tested",
  todo,
  async () => {
    const { trainGate } = await train();
    assert.equal(trainGate(gate()).ok, true);
  },
);

test("head moved after a green train: refused", todo, async () => {
  const { trainGate } = await train();
  const r = trainGate(gate({ head: sha("f") }));
  assert.equal(r.ok, false);
  assert.match(r.why, /head moved after the train/);
});

test("trainGate: a red or missing train run tests nothing", todo, async () => {
  const { trainGate } = await train();
  for (const trainRun of [
    { conclusion: "failure", manifestHeads: [sha("a")] },
    null,
  ]) {
    assert.equal(trainGate(gate({ trainRun })).ok, false);
  }
});

test(
  "Tier 1 in a manifest still needs its own CI and two reads",
  todo,
  async () => {
    const { trainGate } = await train();
    assert.equal(trainGate(gate({ tier: 1, passes: 1 })).ok, false);
    assert.equal(
      trainGate(gate({ tier: 1, passes: 2, ciGreen: false })).ok,
      false,
    );
    assert.equal(trainGate(gate({ tier: 1, passes: 2 })).ok, true);
  },
);

test("trainGate: members land in manifest order only", todo, async () => {
  const { trainGate } = await train();
  const r = trainGate(gate({ pr: 12, head: sha("b") }));
  assert.equal(r.ok, false);
  assert.match(r.why, /#11 is first in the manifest/);
  assert.equal(
    trainGate(gate({ pr: 12, head: sha("b"), mergedSince: [11] })).ok,
    true,
  );
});

test(
  "trainGate: a merge that is not a manifest member voids the train",
  todo,
  async () => {
    const { trainGate } = await train();
    const r = trainGate(gate({ mergedSince: [999] }));
    assert.equal(r.ok, false);
    assert.match(r.why, /#999 landed outside the train/);
  },
);

test(
  "treeCheck: after the last member master's tree must equal the train tree, else stop",
  todo,
  async () => {
    const { treeCheck } = await train();
    assert.equal(
      treeCheck({ masterTree: sha("1"), trainTree: sha("1") }).ok,
      true,
    );
    const bad = treeCheck({ masterTree: sha("1"), trainTree: sha("2") });
    assert.equal(bad.ok, false);
    assert.match(bad.why, /stop and investigate/);
  },
);

// desk.test.mjs cases the D2 builder adds with the desk change (a member's tested base may be a green train run whose
// manifest holds its head sha): the same gate through merge-desk.mjs with a fake train run in `world`; one deploy wait
// at the end of the train and not between members; a conflicting member is dropped at build time; Tier 1 and dbPrefixes
// PRs stay singleton on the single path; a red train maps the failing lane to members, ejects them and rebuilds N-1.
