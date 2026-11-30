// type-check-heap.test.mjs: the chain lane's api type-check heap follows the runner's free memory.
// Plain `node --test`, no install.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CEILING_MB,
  FLOOR_MB,
  RESERVE_MB,
  chainHeapMb,
  memAvailableMb,
} from "./type-check-heap.mjs";

test("the 16 GB public runner keeps today's 12288 MB heap", () => {
  // run 46421279942: 14648 MB available.
  assert.equal(chainHeapMb(14648), 12288);
  assert.equal(chainHeapMb(64000), CEILING_MB);
});

test("a smaller runner gets available minus the reserve, so the heap ends before the runner swaps", () => {
  // a private ~7 GB runner
  assert.equal(chainHeapMb(6900), 6900 - RESERVE_MB);
  assert.equal(chainHeapMb(12000), 12000 - RESERVE_MB);
  for (const avail of [FLOOR_MB + RESERVE_MB, 6900, 9000, 14000]) {
    assert.ok(chainHeapMb(avail) + RESERVE_MB <= avail, `heap + reserve fits in ${avail}`);
  }
});

test("never below the 1024 MB the ratchet accepts (a lower value would be ignored and fall back to 12288)", () => {
  assert.equal(chainHeapMb(2500), FLOOR_MB);
  assert.equal(chainHeapMb(0), FLOOR_MB);
  assert.equal(chainHeapMb(Number.NaN), FLOOR_MB);
  assert.equal(FLOOR_MB, 1024);
});

test("whole numbers only (CHECK_TYPES_HEAP_MB is digits only)", () => {
  assert.equal(chainHeapMb(9000.9), 6952);
  assert.match(String(chainHeapMb(8123.5)), /^\d+$/);
});

test("MemAvailable is read from /proc/meminfo text in kB", () => {
  const text =
    "MemTotal:       16367088 kB\nMemFree:         1000000 kB\nMemAvailable:   14999552 kB\n";
  assert.equal(memAvailableMb(text), 14648);
  assert.ok(Number.isNaN(memAvailableMb("MemTotal: 1 kB\n")));
});
