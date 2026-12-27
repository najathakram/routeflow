#!/usr/bin/env node
// Daily upkeep of the ops clone (W-3170). rf runs git with auto gc off, so nothing else packs it and
// every log slows down. `repack -d -l` packs loose objects; unreachable ones are never removed.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { specsDir } from "../lib/config.mjs";

const dir = specsDir();
if (!existsSync(join(dir, ".git"))) {
  console.log(`OK ops-repack: no ops clone at ${dir}`);
} else {
  for (const args of [
    ["repack", "-d", "-l", "-q"],
    ["commit-graph", "write", "--reachable", "--changed-paths", "--split", "--no-progress"],
  ]) {
    const r = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: 110_000,
      windowsHide: true,
    });
    if (r.status !== 0) {
      console.log(`RED ops-repack: git ${args[0]} failed: ${r.stderr?.trim() || r.error?.message}`);
      process.exit(1);
    }
  }
  console.log(`OK ops-repack: ${dir} packed`);
}
