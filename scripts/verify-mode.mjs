#!/usr/bin/env node
// Prints the verify mode the pre-push hook should run: `static`, `fast` or `full`. One word on stdout, exit 0.
//
// STATIC VERIFY (B1, owner box 2026-12-01 "Yes, move to CI"): the DEFAULT on a feature branch. The push runs
// check-types (api's is the spec type ratchet) and lint for the affected workspaces, and no Jest: every suite runs in
// CI and a merge still needs every CI check green. RF_VERIFY_JEST=1 restores the FAST run below; FULL_VERIFY=1 is full.
//
// FAST VERIFY (opt-in since B1) (owner ruling 2026-10-10, "Fast local check, full in CI"): a feature-branch push runs
// check-types + lint for the affected workspaces and only the Jest tests related to the diff; CI runs
// the full suite on every train/PR. The policy lives in scripts/lib/verify-scope.mjs
// (`wantsFastVerify`): not CI, not FULL_VERIFY=1, not master/main/detached — and the merge-base with
// origin/master must be computable (the related-only filter hangs off it), otherwise `full`.
//
// .husky/pre-push asks this through scripts/verify-mode-current.mjs, which runs the ALWAYS-CURRENT master copy
// (the ops tree) with `--root <the pushing tree>`, so a tree's own old commit can never pick its mode (owner
// 12-03: "run only the required tests; full tests run on GIT"). The hook exports RF_VERIFY_MODE=fast / =static on
// that mode (and unsets it on full), and suffixes the verified-tree marker with the mode. RF_VERIFY_MODE is the one
// explicit switch that verify-turbo.mjs, verify-scope.mjs `decideScope` and campaign-check.mjs read; this script
// is the only writer of the decision.
//
// DETACHED TREES (12-03): fleet trees are `git worktree add --detach` and push `HEAD:refs/heads/<branch>`, so the
// checked-out branch reads "HEAD", which the policy treats as trunk, and every fleet push ran the full suite. With
// `--refs-stdin`, a detached tree is judged by the branch it PUSHES (git's pre-push lines on stdin): a feature ref
// is a feature branch, and a pushed master/main ref stays trunk.
//
// usage: node scripts/verify-mode.mjs [--branch <name>] [--root <tree>] [--refs-stdin]
//   --branch      default: the checked-out branch of --root
//   --root        the tree to judge (default: the tree this script is in)
//   --refs-stdin  read git's pre-push lines `<local ref> <local sha> <remote ref> <remote sha>` from stdin
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { currentBranch, mergeBaseSha, wantsFastVerify } from "./lib/verify-scope.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Pure core (the CLI below only feeds it git facts) so the self-test can pin every branch. */
export function resolveVerifyMode({ env, branch, mergeBase }) {
  if (!wantsFastVerify({ env, branch })) return "full";
  // RF_VERIFY_JEST=1: the pre-B1 related-tests run, opt-in (it needs the merge-base, as before).
  if (env.RF_VERIFY_JEST === "1") return mergeBase ? "fast" : "full";
  // STATIC VERIFY (B1): no merge-base needed; without one decideScope widens to every workspace's types + lint.
  return "static";
}

const ZERO_SHA = /^0+$/;
const TRUNK_NAMES = new Set(["master", "main"]);

/** The branch names a push updates (`refs/heads/<name>` remote refs of non-delete lines), in order. */
export function pushedBranches(refsText) {
  const names = [];
  for (const line of String(refsText ?? "").split("\n")) {
    const [, localSha, remoteRef] = line.trim().split(/\s+/);
    if (!localSha || ZERO_SHA.test(localSha) || !remoteRef?.startsWith("refs/heads/")) continue;
    names.push(remoteRef.slice("refs/heads/".length));
  }
  return names;
}

/**
 * The branch the policy judges. A named checkout is itself. A detached one ("HEAD" or none) is the branch it
 * pushes: a pushed trunk ref wins (so it stays full), else the first pushed branch; no pushed branch keeps "HEAD".
 */
export function effectiveBranch(branch, refsText) {
  if (branch && branch !== "HEAD") return branch;
  const pushed = pushedBranches(refsText);
  return pushed.find((n) => TRUNK_NAMES.has(n)) ?? pushed[0] ?? branch;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i !== -1 ? process.argv[i + 1] : null;
  };
  const root = resolve(arg("--root") ?? ROOT);
  const refs = process.argv.includes("--refs-stdin") ? readFileSync(0, "utf8") : "";
  const branch = effectiveBranch(arg("--branch") ?? currentBranch(root), refs);
  // R-1410: --print-branch prints the branch the push is judged by (the hook exports it as RF_VERIFY_BRANCH).
  if (process.argv.includes("--print-branch")) console.log(branch ?? "");
  else console.log(resolveVerifyMode({ env: process.env, branch, mergeBase: mergeBaseSha(root) }));
}
