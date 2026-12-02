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
//   node scripts/ci/type-check-heap.mjs     prints the heap in MB: the smaller of MemAvailable in
//                                           /proc/meminfo and the cgroup's room (memory.max - memory.current)
//
// R-556: inside a container /proc/meminfo shows the host (or WSL VM), not the container's --memory cap, so
// MemAvailable alone sized a 9 GB container's heap at 12288 MB and the cgroup killed it (exit 137, no log).
// The cgroup v2 files are the container's own limit; "max" (no limit) or a missing file leaves MemAvailable.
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

/**
 * The cgroup v2 room in MB: memory.max minus memory.current, from the two files' text. NaN when there is no
 * limit ("max"), a file is missing (null) or unreadable, so the caller keeps MemAvailable.
 */
export function cgroupAvailableMb(maxText, currentText) {
  const max = /^\s*(\d+)\s*$/.exec(maxText ?? "")?.[1];
  const current = /^\s*(\d+)\s*$/.exec(currentText ?? "")?.[1];
  if (!max || !current) return NaN;
  return Math.floor((Number(max) - Number(current)) / (1024 * 1024));
}

/** The memory the type check may count on: the smaller of the two readings that are known. */
export function availableMb(memAvailable, cgroupAvailable) {
  const known = [memAvailable, cgroupAvailable].filter(Number.isFinite);
  return known.length ? Math.min(...known) : NaN;
}

const readOrNull = (f) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mem = memAvailableMb(readFileSync("/proc/meminfo", "utf8"));
  if (!Number.isFinite(mem)) {
    console.error("type-check-heap: no MemAvailable line in /proc/meminfo");
    process.exit(1);
  }
  const cg = cgroupAvailableMb(
    readOrNull("/sys/fs/cgroup/memory.max"),
    readOrNull("/sys/fs/cgroup/memory.current"),
  );
  process.stdout.write(`${chainHeapMb(availableMb(mem, cg))}\n`);
}
