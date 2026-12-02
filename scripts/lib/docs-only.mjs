// The docs-only test for a push: ONE definition, shared by scripts/skip-verify-audit.mjs (a docs-only SKIP_VERIFY push
// needs no reason) and scripts/size-ratchet-gate.mjs (a docs-only push changes nothing the ratchet measures, so it does
// not need jest and a fresh tree with no install can still push bookkeeping; lead 2026-12-01).
//
// Fails CLOSED everywhere: an unknown file list is NOT docs-only. No process.env and no process.argv: callers hand in
// git's pre-push stdin text and their repo root.
import { spawnSync } from "node:child_process";

// Inert paths only. `.claude/` is NOT documentation wholesale: `npm run verify` itself executes
// `.claude/skills/bug-hunt/scripts/scan-signatures.mjs` and `.claude/hooks/stop.mjs` gates turns,
// so those subtrees are code. Only the registry/notes subtrees count as docs, and only for
// non-executable files inside them.
const CLAUDE_DOCS_SUBTREE_RE = /^\.claude\/(code-map|lessons|campaign|pipeline)\//i;
const EXECUTABLE_EXT_RE = /\.(mjs|js|cjs|ts|sh)$/i;
const ZERO_SHA = /^0+$/;

export function isDocsPath(file) {
  if (/^docs\//i.test(file)) return true;
  if (/\.md$/i.test(file)) return true;
  const base = file.split("/").pop() ?? "";
  if (/^(CHANGELOG|README)/i.test(base)) return true;
  if (CLAUDE_DOCS_SUBTREE_RE.test(file) && !EXECUTABLE_EXT_RE.test(file)) return true;
  return false;
}

// An empty list is unknown, not docs-only — `[].every(...)` is vacuously true, which would
// fail open on exactly the case these gates exist to catch.
export const isDocsOnly = (files) => files.length > 0 && files.every(isDocsPath);

export function splitLines(text) {
  return (text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function gitOut(args, cwd) {
  const res = spawnSync("git", args, { encoding: "utf8", shell: false, ...(cwd ? { cwd } : {}) });
  return res.status === 0 ? res.stdout : null;
}

/**
 * The files a pushed sha changes vs what the remote already has: its remote sha when that exists
 * locally, else origin/master. null = unknown (never read as docs-only).
 */
export function changedFilesFor(localSha, remoteSha, cwd) {
  const base =
    remoteSha &&
    !ZERO_SHA.test(remoteSha) &&
    gitOut(["cat-file", "-e", `${remoteSha}^{commit}`], cwd) !== null
      ? remoteSha
      : "origin/master";
  const out = gitOut(["diff", "--name-only", `${base}...${localSha}`], cwd);
  return out === null ? null : splitLines(out);
}

/** One entry per ref in git's pre-push stdin; deletions (a zero local sha) are skipped. files null = unknown. */
export function pushedRefs(refsText, cwd) {
  return splitLines(refsText)
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 4 && !ZERO_SHA.test(parts[1]))
    .map(([localRef, localSha, remoteRef, remoteSha]) => ({
      name: localRef.replace(/^refs\/heads\//, ""),
      remote: remoteRef.replace(/^refs\/heads\//, ""),
      sha: localSha.slice(0, 7),
      files: changedFilesFor(localSha, remoteSha, cwd),
    }));
}

/**
 * True only when git's pre-push stdin names at least one pushed ref and EVERY pushed ref's changed files are known
 * and docs-only. Empty stdin, only deletions, or an uncomputable diff are false (the caller runs its full check).
 */
export function isDocsOnlyPush(refsText, cwd) {
  const refs = pushedRefs(refsText, cwd);
  return refs.length > 0 && refs.every((r) => r.files !== null && isDocsOnly(r.files));
}
