// type-check-heap.test.mjs: the chain lane's api type-check heap follows the runner's free memory.
// Plain `node --test`, no install.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CEILING_MB,
  FLOOR_MB,
  RESERVE_MB,
  availableMb,
  cgroupAvailableMb,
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

test("R-556: a container's cgroup room is read from memory.max - memory.current", () => {
  const gib = 1024 * 1024 * 1024;
  assert.equal(cgroupAvailableMb(`${9 * gib}\n`, `${1 * gib}\n`), 8192);
  assert.ok(Number.isNaN(cgroupAvailableMb("max\n", "123\n")), "no limit");
  assert.ok(Number.isNaN(cgroupAvailableMb(null, null)), "cgroup v1 or no files");
  assert.ok(Number.isNaN(cgroupAvailableMb("garbage", "1")));
});

test("R-556: the smaller reading wins, so a 9 GB container under a 16 GB host gets a 9 GB-sized heap", () => {
  const gib = 1024 * 1024 * 1024;
  // the host shows ~14.6 GB available; the container's cap leaves 8 GB
  const avail = availableMb(14648, cgroupAvailableMb(`${9 * gib}`, `${1 * gib}`));
  assert.equal(avail, 8192);
  assert.equal(chainHeapMb(avail), 8192 - RESERVE_MB);
  // no cgroup limit: MemAvailable alone, today's 12288 on the 16 GB hosted runner
  assert.equal(chainHeapMb(availableMb(14648, NaN)), 12288);
  assert.ok(Number.isNaN(availableMb(NaN, NaN)));
});
