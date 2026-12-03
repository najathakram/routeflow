#!/usr/bin/env node
/**
 * M0 stale-checkout guard. SessionStart: count commits the checkout is behind the last fetched origin/master (no fetch,
 * no network) and, past the threshold, print a loud line with the safe way to read current code.
 */
import { execFileSync } from "node:child_process";
import { contextOut, isEntry, main } from "./lib/rf.mjs";

export const THRESHOLD = 20;

export function behindCount(
  cwd,
  git = (args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }),
) {
  const n = Number.parseInt(git(["rev-list", "--count", "HEAD..origin/master"]).trim(), 10);
  return Number.isFinite(n) ? n : null;
}

export function line(n) {
  return `STALE CHECKOUT: this checkout is ${n} commits behind the last fetched origin/master. Do not trust code, code map, skills or hooks read from disk here. Read current code with: git show origin/master:<path> (set MSYS_NO_PATHCONV=1 in Git Bash), or start a fresh tree from origin/master: node scripts/fleet/session-tree.mjs <name> [--branch <b>] (--no-install for reads).`;
}

export function run(p, ctx, git) {
  if (p.hook_event_name !== "SessionStart") return "";
  let n;
  try {
    n = behindCount(ctx.cwd, git);
  } catch {
    return "";
  }
  return n != null && n > THRESHOLD ? contextOut("SessionStart", line(n)) : "";
}

if (isEntry(import.meta.url)) main("stale-checkout", run);
