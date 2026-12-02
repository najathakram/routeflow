#!/usr/bin/env node
/**
 * SessionStart hook (LT-4, T2): prints one line with the bytes of standing rules this session loads at start, so the
 * start-load diet can be measured: the global CLAUDE.md, the repo's CLAUDE.md and .claude/CLAUDE.md, and the
 * memory index for this working folder.
 *
 *   [start load] 34.2 KB of standing rules: global CLAUDE.md 9.1 KB, repo CLAUDE.md 11.7 KB, ...
 *
 * FAIL OPEN: any error, CI, or RF_START_LOAD=off -> exit 0 and print nothing. File stats only; no network, no git.
 * RF_START_LOAD_HOME overrides the home folder (tests).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryIndexPath, startLoad } from "../../scripts/brief/lib.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function main() {
  try {
    if (process.env.CI || process.env.RF_START_LOAD === "off") return;
    let payload = {};
    try {
      payload = JSON.parse(readFileSync(0, "utf8") || "{}");
    } catch {
      /* no payload: use the process folder */
    }
    const home = process.env.RF_START_LOAD_HOME || homedir();
    const claudeHome = join(home, ".claude");
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    const r = startLoad([
      { label: "global CLAUDE.md", file: join(claudeHome, "CLAUDE.md") },
      { label: "repo CLAUDE.md", file: join(REPO, "CLAUDE.md") },
      { label: ".claude/CLAUDE.md", file: join(REPO, ".claude", "CLAUDE.md") },
      { label: "memory index", file: memoryIndexPath(cwd, claudeHome) },
    ]);
    if (r.parts.length) console.log(r.line);
  } catch {
    /* a measuring hook never breaks a session */
  }
}

recordFireOnExit("start-load");
main();
process.exit(0);
