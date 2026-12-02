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
// .husky/pre-push calls this, exports RF_VERIFY_MODE=fast / =static on that mode (and unsets it otherwise), and
// suffixes the verified-tree marker with the mode. RF_VERIFY_MODE is the one explicit switch that
// verify-turbo.mjs, verify-scope.mjs `decideScope` and campaign-check.mjs read; this script is the
// only writer of the decision.
//
// usage: node scripts/verify-mode.mjs [--branch <name>]   (default: the checked-out branch)
import { dirname, join } from "node:path";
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf("--branch");
  const branch = i !== -1 ? process.argv[i + 1] : currentBranch(ROOT);
  console.log(resolveVerifyMode({ env: process.env, branch, mergeBase: mergeBaseSha(ROOT) }));
}
