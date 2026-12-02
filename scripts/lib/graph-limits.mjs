// graph-limits.mjs: how long graph-refresh lets one graphify build run. Its own file so
// scripts/fleet/graph-job.test.mjs can test it without importing graph-refresh (the CI path filter follows
// imports).
const HOUR_MS = 3600 * 1000;

/**
 * An incremental update (a few dozen files) gets one hour: past that something is wrong. A full rebuild
 * (10,740 files) gets three: under a loaded box the 12-02 full ran its whole hour, finished extracting at the
 * last second and was killed before the graph was written, so the hour of work was thrown away.
 */
export function buildTimeoutMs(incremental) {
  return incremental ? HOUR_MS : 3 * HOUR_MS;
}
