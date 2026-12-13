#!/usr/bin/env node
/**
 * W-2076 main-checkout guard. PreToolUse on Write / Edit / MultiEdit / NotebookEdit. App code (apps/, packages/) is
 * built in a worktree under C:/ClaudeCode/wt/, never in the main checkout (a `.git` DIRECTORY; a worktree has a `.git`
 * file). Refuses (per modes.json) a file tool aimed at apps/ or packages/ of a main checkout, from any cwd, with any
 * separator style. Shell commands are deliberately not parsed (R-3278: prose and copies out of apps/ tripped it).
 * Worktrees, local-assets/ and .claude/ pass. Any error exits 0 (main()).
 */
import { statSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { isEntry, join, main, verdict } from "./lib/rf.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

export const ID = "main-checkout-guard";
const APP = /^(?:apps|packages)$/i;
const FILE_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/;

/** The checkout root above `p` (nearest ancestor holding .git) and whether it is a main checkout (.git is a directory). */
export function checkoutOf(p) {
  for (let d = dirname(resolve(p)); ; d = dirname(d)) {
    try {
      const g = statSync(join(d, ".git"));
      return { root: d, main: g.isDirectory() };
    } catch {
      /* keep walking up */
    }
    if (dirname(d) === d) return null;
  }
}

function fileProblem(p, cwd) {
  const raw = p.tool_input?.file_path ?? p.tool_input?.notebook_path ?? p.tool_input?.path;
  if (typeof raw !== "string" || !raw) return "";
  const abs = resolve(cwd, raw);
  const co = checkoutOf(abs);
  if (!co?.main) return "";
  return APP.test(relative(co.root, abs).split(sep)[0]) ? abs : "";
}

export function run(p, ctx) {
  const tool = String(p.tool_name ?? "");
  const cwd = p.cwd || ctx.cwd;
  const what = FILE_TOOLS.test(tool) ? fileProblem(p, cwd) : "";
  if (!what) return "";
  return verdict({
    id: ID,
    what: `app code is written in the main checkout (${what})`,
    why: "apps/ and packages/ change only in a worktree under C:/ClaudeCode/wt/ (node scripts/fleet/session-tree.mjs <name>); local-assets/ is fine here.",
    home: ctx.home,
    now: ctx.now,
    root: ctx.root,
  });
}

if (isEntry(import.meta.url)) {
  recordFireOnExit("main-checkout-guard");
  main("main-checkout-guard", run);
}
