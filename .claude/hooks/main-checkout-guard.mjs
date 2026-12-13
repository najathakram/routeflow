#!/usr/bin/env node
/**
 * W-2076 main-checkout guard. PreToolUse on Write / Edit / MultiEdit / Bash / PowerShell. App code (apps/, packages/) is
 * built in a worktree under C:/ClaudeCode/wt/, never in the main checkout (a `.git` DIRECTORY; a worktree has a `.git`
 * file). Refuses (per modes.json) a file tool aimed at apps/ or packages/ of a main checkout, and a shell command that
 * has a write verb or redirect and names apps/ or packages/ (relative from a main-checkout cwd, or an absolute
 * `routeflow/apps/` path from anywhere). Reads (git diff/show/log, cat, grep) pass; so do worktrees, local-assets/ and
 * .claude/. The code-map auto PRs run in GitHub Actions, where no hook is installed. Any error exits 0 (main()).
 */
import { statSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { isEntry, join, main, verdict } from "./lib/rf.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

export const ID = "main-checkout-guard";
const APP = /^(?:apps|packages)$/;
const FILE_TOOLS = /^(?:Write|Edit|MultiEdit)$/;
const SHELL_TOOLS = /^(?:Bash|PowerShell)$/;
// Write verbs; read-only git (diff, show, log, status, blame) is deliberately absent.
const VERB =
  /(?:^|[\s;&|(])(?:sed\s+-\S*i|tee|cp|mv|rm|mkdir|touch|truncate|patch|dd|install|(?:npx\s+)?prettier\s+(?:\S+\s+)*--write|eslint\s+(?:\S+\s+)*--fix|git\s+(?:checkout|restore|apply|am|rm|mv|reset|clean|stash)|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item)\b/;
const REDIRECT = />>?\s*([^\s&>|;]+)/g;
const APP_REL = /(?:^|[\s"'=:(])\.?[\\/]?(?:apps|packages)[\\/]/;
const APP_ABS_MAIN = /[\\/]routeflow[\\/](?:apps|packages)[\\/]/i;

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
  const raw = p.tool_input?.file_path ?? p.tool_input?.path;
  if (typeof raw !== "string" || !raw) return "";
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
  const co = checkoutOf(abs);
  if (!co?.main) return "";
  const first = abs.slice(co.root.length + 1).split(sep)[0];
  return APP.test(first) ? abs : "";
}

function shellProblem(p, cwd) {
  const cmd = p.tool_input?.command;
  if (typeof cmd !== "string") return "";
  // Quiet the redirects and arrows that are not writes: > /dev/null, 2>&1, =>, ->.
  const text = cmd.replace(/\d*>\s*\/dev\/null|\d*>&\d|=>|->|\$null/g, " ");
  const inMain = checkoutOf(join(cwd, "x"))?.main;
  const isApp = (t) => APP_ABS_MAIN.test(t) || (inMain && APP_REL.test(" " + t));
  for (const seg of text.split(/[;&|\n]+/)) {
    if (VERB.test(seg) && isApp(seg)) return seg.trim().slice(0, 80);
    for (const m of seg.matchAll(REDIRECT)) if (isApp(m[1])) return seg.trim().slice(0, 80);
  }
  return "";
}

export function run(p, ctx) {
  const tool = String(p.tool_name ?? "");
  const cwd = p.cwd || ctx.cwd;
  const what = FILE_TOOLS.test(tool)
    ? fileProblem(p, cwd)
    : SHELL_TOOLS.test(tool)
      ? shellProblem(p, cwd)
      : "";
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
