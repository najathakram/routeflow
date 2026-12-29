#!/usr/bin/env node
// Daily upkeep of the ops clone (W-3170). rf runs git with auto gc off, so nothing else packs it and
// every log slows down. Only the loose objects are read, by name: `git repack` walks the whole history
// first and ran out of time on a busy PC (W-3585). Nothing is lost: an unreachable object is packed
// too. It takes no specs lock, and a run cut short leaves less for the next one.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { specsDir } from "../lib/config.mjs";

const dir = specsDir();
const objects = join(dir, ".git", "objects");
const endsAt = Date.now() + 230_000; // the scheduler stops the job at 240 s
if (!existsSync(objects)) {
  console.log(`OK ops-repack: no ops clone at ${dir}`);
} else {
  const loose = readdirSync(objects)
    .filter((d) => /^[0-9a-f]{2}$/.test(d))
    .flatMap((d) => readdirSync(join(objects, d)).map((f) => d + f))
    .filter((id) => /^[0-9a-f]{40}$/.test(id));
  for (const args of [
    ...(loose.length ? [["pack-objects", "-q", join(objects, "pack", "pack")]] : []),
    ["prune-packed", "-q"],
    ["commit-graph", "write", "--reachable", "--changed-paths", "--split", "--no-progress"],
  ]) {
    const r = spawnSync("git", ["-C", dir, ...args], {
      input: args[0] === "pack-objects" ? `${loose.join("\n")}\n` : "",
      encoding: "utf8",
      timeout: Math.max(1, endsAt - Date.now()),
      windowsHide: true,
    });
    if (r.status !== 0) {
      console.log(`RED ops-repack: git ${args[0]} failed: ${r.stderr?.trim() || r.error?.message}`);
      process.exit(1);
    }
  }
  console.log(`OK ops-repack: ${dir} packed`);
}
