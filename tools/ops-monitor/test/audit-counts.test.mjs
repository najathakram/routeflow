// rf audit counts: bug fix states print by name, the answered count skips closed rows, and
// "est 11-15" ETAs parse.
import "./local-tree.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { auditFromSnapshot, auditFromState } from "../bin/rf.mjs";
import { parseEta } from "../lib/ids.mjs";

test("audit tallies a bug's fix state, not the fix object", () => {
  const a = auditFromSnapshot({
    bugs: [{ fix: { state: "merged" } }, { fix: { state: "none" } }, {}],
  });
  assert.deepEqual(a.bugs.byFix, { merged: 1, none: 1, unknown: 1 });
});

test("owner-queue answered counts answered-but-open rows only (snapshot and events)", () => {
  const s = auditFromSnapshot({
    items: [
      { id: "1", status: "planned" },
      { id: "2", status: "live" },
    ],
    answeredRecently: [{ id: "1" }, { id: "2" }],
  });
  assert.equal(s.ownerQueue.answered, 1);
  const mk = (id, status) => [id, { id, status, tags: ["owner-queue"], answeredAt: 1 }];
  const e = auditFromState({ items: new Map([mk("1", "planned"), mk("2", "live")]) });
  assert.deepEqual(e.ownerQueue, { open: 0, booked: 0, answered: 1 });
});

test("parseEta reads an 'est 11-15' ETA (current year, UTC)", () => {
  const now = Date.parse("2026-11-20T00:00:00Z");
  assert.equal(parseEta("est 11-15", now), Date.UTC(2026, 10, 15, 23, 59, 59));
  assert.equal(parseEta("est. ~11-15 (maybe)", now), Date.UTC(2026, 10, 15, 23, 59, 59));
  assert.equal(parseEta("after census", now), null);
});
