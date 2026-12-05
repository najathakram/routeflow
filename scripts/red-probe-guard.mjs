#!/usr/bin/env node
// Pre-push refusal of a fix-revert probe's marker line.
//
// WHY: on 2026-12-02 a probe's `return;` carrying the marker survived the 22:20Z reboot in a builder's
// tree and switched off a credit floor. Only luck caught it before the push. Every source edit a probe
// makes carries the marker (bug-pipeline / dev-pipeline probe step), so a marker in the outgoing
// change is a probe that was never restored.
//
// It refuses a push whose NET outgoing change ADDS a line containing the marker, and prints each
// file:line. A removed marker line, and one already on the base, pass. The judgment is the pushed
// commit's tree against the base tree (net, not per commit): the danger is the code that ships, and a
// probe added then undone on the branch ships nothing. Markdown is not judged, so a doc or a skill may
// name the marker; a probe never edits Markdown.
//
// Base: hook mode (stdin = git's pre-push lines `<local ref> <local sha> <remote ref> <remote sha>`)
// compares each pushed sha with refs/remotes/origin/master, so a merge of master never counts master's
// own lines; `--base <rev> --head <rev>` (tests, ad hoc) names both ends. A branch delete pushes no
// lines and passes.
//
// There is no override: take the marker line out (restore the probed file) and push again.
// Exit: 0 pass, 1 refused, 2 the range could not be resolved (fails CLOSED).
//
// The marker is built from two parts so this file never carries it whole.
import { spawnSync } from "node:child_process";
import fs from "node:fs";

export const MARKER = ["RED", "PROBE"].join("-");
const ZERO = /^0+$/;
const MASTER = "refs/remotes/origin/master";

function git(args) {
  return spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Pure: every added marker line in a `git diff -U0` text, as `{ file, line, text }`. */
export function markerHits(diffText) {
  const hits = [];
  let file = null;
  let next = 0;
  // `---`/`+++` are headers only between `diff --git` and the file's first hunk; inside a hunk an
  // added line whose own text starts with "++ " must not be read as a header.
  let inHeader = false;
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHeader = true;
      file = null;
      continue;
    }
    if (inHeader && raw.startsWith("+++ ")) {
      const target = raw.slice(4);
      file = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      inHeader = false;
      next = Number(hunk[1]);
      continue;
    }
    if (inHeader || !file || /\.md$/i.test(file)) continue;
    if (raw.startsWith("+")) {
      if (raw.includes(MARKER)) hits.push({ file, line: next, text: raw.slice(1).trim() });
      next += 1;
    }
  }
  return hits;
}

function hitsBetween(base, head) {
  const diff = git([
    "diff",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    base,
    head,
    "--",
  ]);
  if (diff.status !== 0)
    throw new Error(`could not diff ${base} against ${head}: ${diff.stderr.trim()}`);
  return markerHits(diff.stdout);
}

function parseArgs(argv) {
  const o = { base: null, head: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") o.base = argv[++i];
    else if (argv[i] === "--head") o.head = argv[++i];
  }
  return o;
}

function rangesToCheck(opts) {
  if (opts.base && opts.head) return [{ base: opts.base, head: opts.head, label: opts.head }];
  const input = process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8");
  const out = [];
  for (const line of input.split("\n")) {
    const [localRef, localSha] = line.trim().split(/\s+/);
    if (!localSha || ZERO.test(localSha)) continue; // a deletion pushes no lines
    out.push({ base: null, head: localSha, label: localRef });
  }
  return out;
}

function main() {
  const ranges = rangesToCheck(parseArgs(process.argv.slice(2)));
  const hits = [];
  for (const r of ranges) {
    let base = r.base;
    if (!base) {
      const m = git(["rev-parse", "--verify", "--quiet", `${MASTER}^{commit}`]);
      if (m.status !== 0 || !m.stdout.trim()) {
        console.error(
          `red-probe-guard: cannot check ${r.label}: no ${MASTER} to compare with. Fetch origin, then push again.`,
        );
        process.exit(2);
      }
      base = m.stdout.trim();
    }
    try {
      for (const h of hitsBetween(base, r.head)) hits.push({ ...h, label: r.label });
    } catch (e) {
      console.error(`red-probe-guard: cannot check ${r.label}: ${e.message}`);
      process.exit(2);
    }
  }
  if (hits.length === 0) process.exit(0);
  const lines = hits.map((h) => `    ${h.file}:${h.line}  ${h.text}`);
  console.error(
    `red-probe-guard: refusing this push. It adds ${hits.length} line(s) carrying the fix-revert probe marker ${MARKER}:\n` +
      `${lines.join("\n")}\n\n` +
      "  A probe edit was never restored. Restore the probed file (take the marker line out), commit, and push again.",
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
