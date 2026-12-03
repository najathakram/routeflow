// 12-02 07:31Z: ops-writer restarted a hung views writer while the old one (pid 40432, mid specs pass)
// still lived, so two `server.mjs --views` shared one specs clone and fought for its lock. One views
// writer per ops home: a pidfile with the holder's pid and start time. A live pid whose start time
// matches holds it; a reused pid (start time off) does not; an unreadable start time is not proof
// the holder is gone, so it still holds (R-768: never read a doubt as green).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  START_MATCH_MS,
  claimViewsInstance,
  instanceVerdict,
  processStartMs,
} from "../lib/single-instance.mjs";

const T0 = Date.parse("2026-12-02T07:32:05Z");
const rec = { pid: 40432, startedAt: new Date(T0).toISOString() };
const self = { pid: 34632 };

test("instanceVerdict: free when there is no record, the holder is dead, or it is ourselves", () => {
  assert.equal(instanceVerdict({ record: null, self }).claim, true);
  assert.equal(instanceVerdict({ record: rec, self, alive: () => false }).claim, true);
  assert.equal(
    instanceVerdict({ record: { ...rec, pid: self.pid }, self, alive: () => true }).claim,
    true,
  );
});

test("instanceVerdict: a live holder whose start time matches the record keeps it", () => {
  const v = instanceVerdict({
    record: rec,
    self,
    alive: () => true,
    startTimeOf: () => T0 + 3000,
  });
  assert.equal(v.claim, false);
  assert.match(v.line, /pid 40432 already runs the views writer/);
});

test("instanceVerdict: a reused pid (start time 1 h off) does not hold it", () => {
  const v = instanceVerdict({
    record: rec,
    self,
    alive: () => true,
    startTimeOf: () => T0 + 3_600_000,
  });
  assert.equal(v.claim, true);
  assert.ok(START_MATCH_MS <= 10_000);
});

test("instanceVerdict: a live pid with an unreadable start time still holds it (never green on doubt)", () => {
  const v = instanceVerdict({ record: rec, self, alive: () => true, startTimeOf: () => NaN });
  assert.equal(v.claim, false);
  assert.match(v.line, /UNVERIFIED/);
  const noStart = instanceVerdict({
    record: { pid: rec.pid },
    self,
    alive: () => true,
    startTimeOf: () => T0,
  });
  assert.equal(noStart.claim, false, "a record without startedAt cannot be judged; held");
});

test("claimViewsInstance: writes the record, refuses a second claim, releases only its own", () => {
  const dir = mkdtempSync(join(tmpdir(), "single-instance-"));
  const file = join(dir, "views-writer.json");
  const a = claimViewsInstance({ file, pid: 111, now: T0, alive: () => false });
  assert.equal(a.claim, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    pid: 111,
    startedAt: new Date(T0).toISOString(),
  });
  const b = claimViewsInstance({
    file,
    pid: 222,
    now: T0 + 60_000,
    alive: (p) => p === 111,
    startTimeOf: () => T0 + 500,
  });
  assert.equal(b.claim, false);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, 111, "the holder's record is untouched");
  b.release(); // a refused claim releases nothing
  assert.equal(existsSync(file), true);
  writeFileSync(file, JSON.stringify({ pid: 333, startedAt: rec.startedAt }));
  a.release(); // the record is no longer ours: left
  assert.equal(existsSync(file), true);
  writeFileSync(file, JSON.stringify({ pid: 111, startedAt: rec.startedAt }));
  a.release();
  assert.equal(existsSync(file), false);
});

test("processStartMs: reads a live process's real start time; a dead pid reads NaN", async () => {
  const t0 = Date.now();
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  try {
    await new Promise((r) => child.once("spawn", r));
    const start = processStartMs(child.pid);
    assert.ok(Number.isFinite(start), `start ${start}`);
    assert.ok(Math.abs(start - t0) <= START_MATCH_MS, `start ${start} vs ${t0}`);
  } finally {
    child.kill();
  }
  await new Promise((r) => child.once("exit", r));
  assert.ok(Number.isNaN(processStartMs(child.pid)));
});
