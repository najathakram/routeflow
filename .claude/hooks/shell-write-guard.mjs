#!/usr/bin/env node
/**
 * shell-write-guard (W-2392). PreToolUse on Bash / PowerShell. A builder changes tracked files with the Write and Edit
 * tools only: a shell write (sed -i, a redirect, tee, python or node writing a file, Set-Content) skips the Edit
 * tool's exact-match check, so a garbled replace lands silently (12-18: four builders, #5721 #5728 #5732 #5733).
 * Refuses such a command only when its write target is INSIDE a session tree under the wt root (C:/ClaudeCode/wt on
 * the PC, ~/code/wt on the Macs, RF_WT_ROOT to move it). The scratchpad, /tmp, local-assets/ and the main checkout
 * pass (main-checkout-guard owns the main checkout). Reads, git commit -F -, gh --body-file, redirects to
 * /dev/null and prettier/eslint --write pass.
 *
 * Target folder: the command's cwd, moved by any cd / pushd / Set-Location earlier in the same command; absolute
 * paths are taken as written. Opt-out, loud and logged: RF_SHELL_WRITE="<why>" in front of the command (or exported
 * earlier in it), appended to <home>/shell-write.jsonl. The house override (overrides.json, one hour) also works.
 * Mode from .claude/routines/modes.json. Shape copied from npm-ci-guard.
 */
import { appendJsonl, contextOut, isEntry, join, main, verdict } from "./lib/rf.mjs";
import { segments, words } from "./npm-ci-guard.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";
import { normPath, resolveNorm, wtRootFor, wtTreeOf } from "../../scripts/lib/wt-root.mjs";

export const ID = "shell-write-guard";
export const OPT_OUT = "RF_SHELL_WRITE";

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const NOWHERE = /^(?:\/dev\/null|\$null|nul|~\d)$/i;
const PY_WRITE =
  /\bopen\s*\([^)]*,\s*['"][^'"]*[wax+][^'"]*['"]|\bmode\s*=\s*['"][^'"]*[wax+]|\.write_text\s*\(|\.write_bytes\s*\(/;
const NODE_WRITE = /\b(?:write|append)File(?:Sync)?\b/;
const NET_WRITE = /\[(?:System\.)?IO\.File\]::(?:Write|Append)All\w*\(\s*['"]?([^'",)\s]+)/i;
const SHORT_I = /^-[A-Za-z]*i/; // sed -i, -ni, -i.bak; perl -i, -pi, -pie
const PS_WRITERS = new Set(["set-content", "add-content", "out-file", "sc", "ac"]);

/** Split heredoc bodies off the command: the lines left are shell, the bodies are code or message text. */
export function splitHeredocs(cmd) {
  const lines = String(cmd ?? "").split("\n");
  const shell = [];
  const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    shell.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(lines[i]);
    if (!m) continue;
    const body = [];
    while (++i < lines.length && lines[i].trim() !== m[2]) body.push(lines[i]);
    bodies.push(body.join("\n"));
  }
  return { shell: shell.join("\n"), bodies };
}

/** Targets of unquoted `>` / `>>` redirects in one segment. `>&N` (fd duplication) is not a file. */
export function redirTargets(seg) {
  const out = [];
  let q = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"') i++;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === ">") {
      while (seg[i + 1] === ">" || seg[i + 1] === "|") i++;
      if (seg[i + 1] === "&") continue;
      const w = words(
        seg
          .slice(i + 1)
          .trimStart()
          .replace(/[<>].*$/s, ""),
      )[0];
      if (w) out.push(w);
    }
  }
  return out;
}

const lastPath = (args) => args.filter((a) => !a.startsWith("-")).at(-1);

function psTarget(args) {
  let prev = "";
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (/^-(?:file)?path$|^-literalpath$/i.test(a)) return args[k + 1];
    if (!a.startsWith("-") && !prev.startsWith("-")) return a;
    prev = a;
  }
  return undefined;
}

/**
 * Walk the segments in order, tracking the folder and exported variables. Returns every shell file write found:
 * [{ path, form, optOut }]; path is absolute (or a code-text path for python/node).
 */
export function shellWrites(cmd, cwd, wtRoot) {
  const { shell, bodies } = splitHeredocs(cmd);
  let dir = cwd;
  const exported = {};
  const found = [];
  const add = (target, form, env) => {
    if (typeof target !== "string" || !target || NOWHERE.test(target) || /^[$~]/.test(target))
      return;
    found.push({ path: resolveNorm(dir, target), form, optOut: (env[OPT_OUT] ?? "").trim() });
  };
  const addCode = (text, form, env) => {
    // the code's own paths decide; with none, the folder it runs in
    const cands = text.match(/[A-Za-z]:[\\/][^\s'"`)]+|\/[^\s'"`)]+/g) ?? [];
    const inTree = cands.map((c) => resolveNorm(dir, c)).find((p) => wtTreeOf(p, wtRoot));
    found.push({ path: inTree ?? dir, form, dir: !inTree, optOut: (env[OPT_OUT] ?? "").trim() });
  };
  for (const seg of segments(shell.replace(/>&(\d|-)/g, ">~$1"))) {
    const w = words(seg);
    const env = { ...exported };
    let i = 0;
    if (/^\$env:[A-Za-z_]\w*/i.test(w[0] ?? "")) {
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
    const head = (w[i] ?? "").toLowerCase().replace(/\.exe$/, "");
    const args = w.slice(i + 1);
    if (["cd", "pushd", "set-location", "sl", "chdir"].includes(head)) {
      const target = args.filter((a) => !/^-/.test(a))[0];
      if (target && target !== "~") dir = resolveNorm(dir, target);
      continue;
    }
    for (const t of redirTargets(seg)) add(t, "shell redirection (>)", env);
    if (head === "tee") for (const a of args.filter((x) => !x.startsWith("-"))) add(a, "tee", env);
    else if (head === "sed" && args.some((a) => SHORT_I.test(a) || a.startsWith("--in-place")))
      add(lastPath(args), "sed -i", env);
    else if (head === "perl" && args.some((a) => SHORT_I.test(a)))
      add(lastPath(args), "perl -i", env);
    else if (PS_WRITERS.has(head)) add(psTarget(args), `PowerShell ${w[i]}`, env);
    else if (/^(?:python3?|py)$/.test(head)) {
      const code = seg.includes("<<") ? [seg, ...bodies].join("\n") : seg;
      if (PY_WRITE.test(code)) addCode(code, "a python file write", env);
    } else if (head === "node") {
      const inline = args.some((a) => ["-e", "--eval", "-p", "--print", "-"].includes(a));
      const code = seg.includes("<<") ? [seg, ...bodies].join("\n") : seg;
      if ((inline || seg.includes("<<")) && NODE_WRITE.test(code))
        addCode(code, "a node file write", env);
    }
    const net = NET_WRITE.exec(seg);
    if (net) add(net[1], "[IO.File] write", env);
  }
  return found;
}

export function run(p, ctx) {
  const cmd = p.tool_input?.command;
  if (typeof cmd !== "string" || !cmd) return "";
  const wtRoot = wtRootFor({ env: ctx.env, repoRoot: ctx.repoRoot ?? ctx.root, read: ctx.read });
  const hits = shellWrites(cmd, ctx.cwd, wtRoot)
    .map((h) => ({ ...h, tree: wtTreeOf(h.path, wtRoot) }))
    // a FILE target must sit below the tree folder; a file named like one directly under the root is no tree write
    .filter(
      (h) => h.tree && (h.dir || normPath(h.path).toLowerCase() !== normPath(h.tree).toLowerCase()),
    );
  if (!hits.length) return "";
  const blocked = hits.filter((h) => !h.optOut);
  for (const h of hits.filter((x) => x.optOut))
    appendJsonl(join(ctx.home, "shell-write.jsonl"), {
      ts: new Date(ctx.now).toISOString(),
      tree: h.tree,
      path: h.path,
      form: h.form,
      reason: h.optOut,
      session: p.session_id ?? null,
    });
  if (!blocked.length)
    return contextOut(
      "PreToolUse",
      `SHELL FILE WRITE IN A SESSION TREE (${OPT_OUT} opt-out, logged to ${join(ctx.home, "shell-write.jsonl")}): ` +
        `${hits.map((h) => h.path).join(", ")}.`,
    );
  const b = blocked[0];
  return verdict({
    id: ID,
    what: `write ${b.path} with the Write or Edit tool, not ${b.form}. Opt out (logged): ${OPT_OUT}="WHY" in front of the command`,
    why: "A shell write skips the Edit tool's exact-match check, so a garbled replace lands silently (12-18: #5721 #5728 #5732 #5733).",
    home: ctx.home,
    now: ctx.now,
    root: ctx.root,
  });
}

if (isEntry(import.meta.url)) {
  recordFireOnExit(ID);
  main(ID, run);
}
