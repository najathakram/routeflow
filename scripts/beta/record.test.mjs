import { test } from "node:test";
import assert from "node:assert/strict";
import { runRecord } from "./record.mjs";

test("a dry run never logs posted:true: it logs dryRun:true and what it would have posted", () => {
  const r = runRecord(
    { ran: true, posted: true, verdict: "PASS" },
    { host: "mac-mini", dryRun: true, at: "t" },
  );
  assert.equal(r.posted, false);
  assert.equal(r.dryRun, true);
  assert.equal(r.wouldPost, true);
  assert.equal(r.verdict, "PASS");
});
test("a real run keeps its result and is marked dryRun:false", () => {
  const r = runRecord({ ran: true, posted: true }, { host: "r2-a", dryRun: false, at: "t" });
  assert.equal(r.posted, true);
  assert.equal(r.dryRun, false);
  assert.equal("wouldPost" in r, false);
});
