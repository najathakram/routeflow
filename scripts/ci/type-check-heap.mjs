#!/usr/bin/env node
// type-check-heap.mjs (W-1570 follow-up): the api type check's heap for the CI chain lane, from the
// runner's own free memory, so a runner that is too small fails as a named out-of-memory instead of
// swapping until GitHub loses it.
//
// apps/api/scripts/check-types-ratchet.mjs passes its own --max-old-space-size (chooseHeapMb() in
// apps/api/scripts/lib/check-types-ratchet-core.mjs: 12288 MB from 14 GiB of RAM up), and that flag
// comes after NODE_OPTIONS, so NODE_OPTIONS cannot lower it. The one input it reads is
// CHECK_TYPES_HEAP_MB (a whole number from 1024 to 65536; turbo.json passes it to
// @routeflow/api#check-types). ci.yml's chain lane exports the number this prints.
//
//   node scripts/ci/type-check-heap.mjs     prints the heap in MB (reads MemAvailable in /proc/meminfo)
//
// Pinned by scripts/ci/type-check-heap.test.mjs, and the ci.yml wiring by scripts/ci-lanes.self-test.mjs MX14.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The ceiling: today's heap on a 16 GB runner (chooseHeapMb), so a big runner sees no change. */
export const CEILING_MB = 12288;
/** Left for everything that is not the type check's heap: its own RSS above the heap, turbo, npm, the runner agent. */
export const RESERVE_MB = 2048;
/** check-types-ratchet-core ignores CHECK_TYPES_HEAP_MB below 1024 and falls back to its host default. */
export const FLOOR_MB = 1024;

/** Heap in MB for `availableMb` MB of free memory: available minus the reserve, between FLOOR_MB and CEILING_MB. */
export function chainHeapMb(availableMb) {
  if (!Number.isFinite(availableMb) || availableMb <= 0) return FLOOR_MB;
  return Math.max(FLOOR_MB, Math.min(CEILING_MB, Math.floor(availableMb) - RESERVE_MB));
}

/** MemAvailable from /proc/meminfo text, in MB; NaN when the line is missing. */
export function memAvailableMb(meminfo) {
  const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  return m ? Math.floor(Number(m[1]) / 1024) : NaN;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const available = memAvailableMb(readFileSync("/proc/meminfo", "utf8"));
  if (!Number.isFinite(available)) {
    console.error("type-check-heap: no MemAvailable line in /proc/meminfo");
    process.exit(1);
  }
  process.stdout.write(`${chainHeapMb(available)}\n`);
}
