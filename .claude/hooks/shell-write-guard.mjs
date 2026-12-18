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
import { appendJsonl, contextOut, isEntry, join, main, modeOf, verdict } from "./lib/rf.mjs";
import { segments, words } from "./npm-ci-guard.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";
import { normPath, resolveNorm, wtRootFor, wtTreeOf } from "../../scripts/lib/wt-root.mjs";

export const ID = "shell-write-guard";
export const OPT_OUT = "RF_SHELL_WRITE";

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const NOWHERE = /^(?:\/dev\/null|\$null|nul|~\d)$/i;
// The literal path argument of the write call itself (a variable path cannot be resolved here: it passes).
const PY_WRITES = [
  /\bopen\s*\(\s*(['"])(.+?)\1\s*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]/g,
  /\bPath\s*\(\s*(['"])(.+?)\1\s*\)\s*\.\s*(?:write_text|write_bytes)\s*\(/g,
  /\bPath\s*\(\s*(['"])(.+?)\1\s*\)\s*\.\s*open\s*\(\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]/g,
];
const NODE_WRITES = [/\b(?:write|append)File(?:Sync)?\s*\(\s*(['"`])(.+?)\1/g];
const NET_WRITE = /\[(?:System\.)?IO\.File\]::(?:Write|Append)All\w*\(\s*['"]?([^'",)\s]+)/i;
// sed -i, -ni, -i.bak; perl -i, -pi, -pie. Not perl's -M/-m/-I (their argument may hold an i) or -e.
const SHORT_I = /^-[^MmIeE\W]*i/;
const PS_WRITERS = new Set(["set-content", "add-content", "out-file", "sc", "ac"]);

/** Split heredoc bodies off the command: the lines left are shell, the bodies are code or message text. */
export function splitHeredocs(cmd) {
  const lines = String(cmd ?? "").split("\n");
  const shell = [];
  const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    shell.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(lines[i]);
    // PowerShell here-string: @' ... '@ or @" ... "@, closed by a line that starts with the quote and @
    const hs = m ? null : /@(['"])\s*$/.exec(lines[i]);
    if (!m && !hs) continue;
    if (hs) shell[shell.length - 1] = lines[i].replace(/@(['"])\s*$/, "$1$1");
    const body = [];
    while (
      ++i < lines.length &&
      !(hs ? lines[i].trimStart().startsWith(`${hs[1]}@`) : lines[i].trim() === m[2])
    )
      body.push(lines[i]);
    if (hs && i < lines.length) shell.push(lines[i].trimStart().slice(2));
    bodies.push(body.join("\n"));
  }
  return { shell: shell.join("\n"), bodies };
}

/** Targets of unquoted `>` / `>>` redirects in one segment. `>&N` (fd duplication) is not a file. */
export function redirTargets(seg) {
  const out = [];
  let q = null;
  let test = 0; // inside (( )) or [[ ]]: `>` compares
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"') i++;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (seg.startsWith("((", i) || seg.startsWith("[[", i)) (test++, i++);
    else if (test && (seg.startsWith("))", i) || seg.startsWith("]]", i))) (test--, i++);
    else if (c === ">" && !test && seg[i - 1] !== "-" && seg[i - 1] !== "=") {
      while (seg[i + 1] === ">" || seg[i + 1] === "|") i++;
      if (seg[i + 1] === "&" || seg[i + 1] === "=") continue;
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
  const addCode = (text, patterns, form, env) => {
    for (const re of patterns) for (const m of text.matchAll(re)) add(m[2], form, env);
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
      addCode(code, PY_WRITES, "a python file write", env);
    } else if (head === "node") {
      const inline = args.some((a) => ["-e", "--eval", "-p", "--print", "-"].includes(a));
      const code = seg.includes("<<") ? [seg, ...bodies].join("\n") : seg;
      if (inline || seg.includes("<<")) addCode(code, NODE_WRITES, "a node file write", env);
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
    .filter((h) => h.tree && normPath(h.path).toLowerCase() !== normPath(h.tree).toLowerCase());
  if (!hits.length) return "";
  const blocked = hits.filter((h) => !h.optOut);
  const warn = modeOf(ID, ctx.root) === "warn"; // a count of would-be refusals for the later flip to enforce
  const log = (h, kind) =>
    appendJsonl(join(ctx.home, "shell-write.jsonl"), {
      ts: new Date(ctx.now).toISOString(),
      kind,
      tree: h.tree,
      path: h.path,
      form: h.form,
      reason: h.optOut || null,
      session: p.session_id ?? null,
    });
  for (const h of hits.filter((x) => x.optOut)) log(h, "opt-out");
  if (warn) for (const h of blocked) log(h, "warn-hit");
  if (!blocked.length)
    return contextOut(
      "PreToolUse",
      `SHELL FILE WRITE IN A SESSION TREE (${OPT_OUT} opt-out, logged to ${join(ctx.home, "shell-write.jsonl")}): ` +
        `${hits.map((h) => h.path).join(", ")}.`,
    );
  const b = blocked[0];
  return verdict({
    id: ID,
    what: `write ${b.path} with the Write or Edit tool, not ${b.form}. Opt out (logged): ${OPT_OUT}="WHY" in front of the command, or in PowerShell $env:${OPT_OUT} = "WHY";`,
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
