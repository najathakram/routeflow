#!/usr/bin/env node
/**
 * npm-ci-guard. PreToolUse on Bash / PowerShell. Refuses `npm ci` / `npm install` (and their aliases) aimed at a
 * session tree under the wt root (C:/ClaudeCode/wt on the PC, ~/code/wt on the Macs, RF_WT_ROOT to move it):
 * those trees take node_modules from the shared store, `node scripts/tree-install.mjs --tree <tree>` (~1.5 min,
 * ~0.1 GB written). A plain npm ci writes ~2 GB per tree: on 12-02, 108 of 208 trees were plain installs and C: fell
 * from 22 GB to 14 GB in 45 minutes.
 *
 * The target folder is the command's cwd, moved by any `cd` / `pushd` / `Set-Location` earlier in the same command
 * (`cd C:/ClaudeCode/wt/x && npm ci`), or npm's own `--prefix`. A global install (-g) is not a tree install.
 * Opt-out, loud and logged: put RF_PLAIN_NPM_CI="<why>" in front of the npm command (or export it earlier in the
 * same command). Each use is appended to <home>/plain-npm-ci.jsonl. The house override (overrides.json, one hour)
 * also works and is logged by verdict(). Mode from .claude/routines/modes.json.
 */
import { appendJsonl, contextOut, isEntry, join, main, verdict } from "./lib/rf.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";
import { resolveNorm, wtRootFor, wtTreeOf } from "../../scripts/lib/wt-root.mjs";

export const ID = "npm-ci-guard";
export const OPT_OUT = "RF_PLAIN_NPM_CI";
const INSTALLS = new Set([
  "ci",
  "clean-install",
  "ic",
  "install-clean",
  "isntall-clean",
  "install",
  "i",
  "in",
  "ins",
  "inst",
  "insta",
  "instal",
  "isnt",
  "isnta",
  "isntal",
  "isntall",
  "add",
  "install-test",
  "it",
  "install-ci-test",
  "cit",
]);

/** Split a command line into segments on && || ; | & and newlines, outside quotes. */
export function segments(cmd) {
  const out = [];
  let cur = "";
  let q = null;
  const s = String(cmd ?? "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < s.length) cur += s[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === "\n" || c === ";" || c === "|" || c === "&") {
      if ((c === "|" || c === "&") && s[i + 1] === c) i++;
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Shell-ish words of one segment: quotes removed, a leading "(" or trailing ")" (subshell) dropped. */
export function words(seg) {
  const s = seg.replace(/^\(\s*/, "").replace(/\s*\)$/, "");
  const out = [];
  let cur = null; // null = between words; "" = an empty quoted word has started
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && '$`"\\'.includes(s[i + 1] ?? "x")) cur += s[++i];
      else cur += c; // a Windows path's backslashes stay as written
    } else if (c === '"' || c === "'") {
      q = c;
      cur ??= "";
    } else if (/\s/.test(c)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? "") + c;
  }
  if (cur !== null) out.push(cur);
  return out;
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const PS_ASSIGN = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i;

/**
 * Walk the segments in order, tracking the folder and exported variables. Returns every npm install found:
 * [{ dir, sub, optOut }] where dir is where npm would install.
 */
export function npmInstalls(cmd, cwd) {
  let dir = cwd;
  const exported = {};
  const found = [];
  for (const seg of segments(cmd)) {
    const w = words(seg);
    const env = { ...exported };
    let i = 0;
    // PowerShell: $env:NAME = "value"  /  $env:NAME="value"
    if (PS_ASSIGN.test(w[0] ?? "") || /^\$env:[A-Za-z_]\w*=/.test(w[0] ?? "")) {
      const [lhs, rhs] = w[0].includes("=")
        ? w[0].split(/=(.*)/s)
        : [w[0], w[1] === "=" ? w[2] : w[1]];
      exported[lhs.slice(5)] = rhs ?? "";
      continue;
    }
    if (w[0] === "export") {
      for (const a of w.slice(1)) {
        const m = ASSIGN.exec(a);
        if (m) exported[m[1]] = m[2];
      }
      continue;
    }
    while (i < w.length && ASSIGN.test(w[i])) {
      const m = ASSIGN.exec(w[i++]);
      env[m[1]] = m[2];
    }
    const head = (w[i] ?? "").toLowerCase();
    const args = w.slice(i + 1);
    if (["cd", "pushd", "set-location", "sl", "chdir"].includes(head)) {
      const target = args.filter((a) => !/^-/.test(a))[0];
      if (target && target !== "~") dir = resolveNorm(dir, target);
      continue;
    }
    if (!/^npm(\.cmd)?$/.test(head)) continue;
    let prefix = null;
    let sub = null;
    let global = false;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (a === "--prefix") prefix = args[++k];
      else if (a.startsWith("--prefix=")) prefix = a.slice(9);
      else if (a === "-g" || a === "--global" || a === "--location=global") global = true;
      else if (!a.startsWith("-") && sub === null) sub = a.toLowerCase();
    }
    if (!sub || !INSTALLS.has(sub) || global) continue;
    found.push({
      dir: prefix ? resolveNorm(dir, prefix) : dir,
      sub,
      optOut: (env[OPT_OUT] ?? "").trim(),
    });
  }
  return found;
}

export function run(p, ctx) {
  const cmd = p.tool_input?.command;
  if (typeof cmd !== "string" || !/\bnpm/i.test(cmd)) return "";
  // ctx.repoRoot/ctx.read: test seams (a Mac checkout tested on the PC); the hook runs with the repo it lives in.
  const wtRoot = wtRootFor({ env: ctx.env, repoRoot: ctx.repoRoot ?? ctx.root, read: ctx.read });
  const hits = npmInstalls(cmd, ctx.cwd)
    .map((h) => ({ ...h, tree: wtTreeOf(h.dir, wtRoot) }))
    .filter((h) => h.tree);
  if (!hits.length) return "";
  const blocked = hits.filter((h) => !h.optOut);
  for (const h of hits.filter((x) => x.optOut))
    appendJsonl(join(ctx.home, "plain-npm-ci.jsonl"), {
      ts: new Date(ctx.now).toISOString(),
      tree: h.tree,
      npm: h.sub,
      reason: h.optOut,
      session: p.session_id ?? null,
    });
  if (!blocked.length)
    return contextOut(
      "PreToolUse",
      `PLAIN NPM ${hits[0].sub.toUpperCase()} IN A SESSION TREE (${OPT_OUT} opt-out, logged to ` +
        `${join(ctx.home, "plain-npm-ci.jsonl")}): ${hits.map((h) => h.tree).join(", ")}. ` +
        `This writes ~2 GB; the store link is node scripts/tree-install.mjs --tree <tree>.`,
    );
  const trees = [...new Set(blocked.map((h) => h.tree))];
  return verdict({
    id: ID,
    what: `npm ${blocked[0].sub} in session tree ${trees.join(", ")}; use node scripts/tree-install.mjs --tree ${trees[0]}`,
    why:
      "Session trees link node_modules from the shared store (~1.5 min, ~0.1 GB); a plain install writes ~2 GB per tree " +
      `(12-02: C: fell from 22 GB to 14 GB). If a plain install is truly needed, prefix the npm command with ${OPT_OUT}="<why>" (logged).`,
    home: ctx.home,
    now: ctx.now,
    root: ctx.root,
  });
}

if (isEntry(import.meta.url)) {
  recordFireOnExit(ID);
  main(ID, run);
}
