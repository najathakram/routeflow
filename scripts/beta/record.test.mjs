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

test("--no-carry skips the carry path on a dry run and is refused on a real run", async () => {
  const { allowCarry } = await import("./record.mjs");
  assert.equal(allowCarry({ dryRun: true, noCarry: true }), false);
  assert.equal(allowCarry({ dryRun: true, noCarry: false }), true);
  assert.equal(allowCarry({ dryRun: false, noCarry: false }), true);
  assert.throws(() => allowCarry({ dryRun: false, noCarry: true }), /dry-run only/);
});
