#!/usr/bin/env node
// janitor.mjs — disk-space reclamation for the RouteFlow dev host.
//
// Report-only by default; nothing is ever deleted unless the caller passes
// --apply. Reclaims in a fixed order, re-checking free space after each step
// and stopping as soon as the target is met, so a light shortfall never
// triggers the more expensive/aggressive later steps.
//
// Order: (1) node_modules in worktrees whose branch is merged into
// origin/master, (2) whole merged+clean+pushed worktrees, (3) orphan dirs
// under .claude/worktrees/ that git no longer lists, (4) Docker BUILD CACHE
// only, (5) npm cache, (6) proof/audit folders older than 7 days, (7) Jest cache entries
// older than JEST_CACHE_AGE_DAYS (#2671: the legacy SHARED OS-temp cache `jest_*`, which grew to
// 8 GB, and each worktree's own per-workspace `.jest-cache`).
//
// NEVER touched, ever: Docker volumes / `docker system prune`, the main
// checkout, a worktree with uncommitted changes, a worktree whose HEAD moved
// in the last RECENT_ACTIVITY_HOURS, PROTECTED_WORKTREE_NAMES, or any branch
// this tool cannot prove is merged. A worktree with unpushed commits keeps its
// checkout (only node_modules may go). Those are reported, never acted on.
//
// "Merged" (B800) needs PROOF THE BRANCH HAD WORK OF ITS OWN: plain ancestry is
// not enough, because a branch just created from master (zero commits) points
// at a mainline master commit and is trivially an ancestor — it used to count
// as merged, so an active lane's fresh worktree could lose its node_modules or
// be removed. A branch is merged when its tip is in origin/master but NOT on
// master's first-parent mainline (it arrived through a merge), or when GitHub
// reports a PR on it MERGED into master (its merge commit on origin/master) with
// the local tip equal to, or an ancestor of, the PR head (#1732: a tip AHEAD of
// the PR head holds unmerged commits and never counts), or when
// `squashPatchId` proves a squash merge WITHOUT `gh` (B748): the branch's own
// combined diff (merge-base..tip) has the same `patch-id --verbatim` as a
// commit on master's first-parent chain since that base. That last proof is
// inference, not direct evidence, so it is the weakest of the three — it runs
// only when the others are silent, and an OPEN PR at the tip vetoes it. Last,
// `cherryAllMatched` (#1732): `git cherry` finds every branch commit already on
// master (cherry-picked or rebase-merged work), under the same veto. A
// fast-forwarded branch is indistinguishable from a fresh one and is left
// alone — a safe false negative.
//
// Safety rule (L-180/L-193): a Windows directory junction must NEVER be
// deleted with a recursive delete that can follow it into its target — that
// is exactly how a scratch worktree's node_modules junction once cascaded
// into a sibling worktree and destroyed ~2,388 of its tracked files. This
// tool never uses PowerShell's `Remove-Item -Recurse` (or Node's
// `fs.rmSync(..., {recursive:true})`, same risk) for anything that might
// contain a junction. It always unlinks every junction under a target with
// a BARE `cmd /c rmdir "<path>"` (no `/s`, which only detaches the reparse
// point) BEFORE running `cmd /c rmdir /s /q "<path>"` on what remains.
//
// Usage (an option not listed here, one written --option=value, a stray word, or a repeated option
// exits 2 before anything runs; values go after a space):
//   node scripts/janitor.mjs                    report-only (default)
//   node scripts/janitor.mjs --apply [--target <gb>]   reclaim, default target 10
//   node scripts/janitor.mjs --preflight <gb>   exit 1 if free space < <gb>
//   node scripts/janitor.mjs --stale-branches   report merged branches still on origin
//   node scripts/janitor.mjs --stale-branches --md|--json
//                                               classify every origin and local branch (read only), list open
//                                               PRs older than 24 h; never deletes, closes or prunes anything
//   node scripts/janitor.mjs --allow-list <file>   also plan removal of LISTED detached/unproven
//                                               worktrees that are clean, on origin/*, idle 24h+
//   node scripts/janitor.mjs --worktrees-only [--apply]   steps 1-3 only: never docker, npm cache,
//                                               proofs or Jest; no free-space target unless given
//   node scripts/janitor.mjs --only <steps> [--apply]     the listed steps only, e.g. `--only 7` for
//                                               stale Jest entries (no tree is evaluated without a
//                                               step 1-3). No free-space target unless given. A
//                                               malformed list stops the run (never "every step").
//   node scripts/janitor.mjs --paths <file> [--apply]     act ONLY on the listed trees (implies
//                                               --worktrees-only). Only they are evaluated; other
//                                               trees are just counted (--report-unlisted reports
//                                               them). Every tree is still scanned for links in.
//                                               A listed DETACHED tree may go on the detached-HEAD
//                                               proof; a listed tree with a missing/damaged index
//                                               or a stale index.lock may go when its HEAD is on
//                                               origin or in master. Removal is a PLAIN
//                                               `git worktree remove` after the junction unlink +
//                                               rescan-to-0: never --force, never a recursive delete.
//   node scripts/janitor.mjs --from-queue <file> [--apply]   the merge desk's prune queue (one JSON line per
//                                               confirmed squash). Each entry becomes a --paths entry only when the
//                                               tree on that branch sits at the PR head or behind it, on this
//                                               machine; then exactly the --paths run. Alone: not with --paths.
//   node scripts/janitor.mjs --paths <file> --modules-only [--apply]   clear ONLY the real node_modules
//                                               (root, apps/*, packages/*) of each listed tree, whatever its
//                                               git state; never source, local-assets or the registration.
//                                               Refuses a tree another tree links into, a locked tree, one a
//                                               running process names (command line, any path form incl.
//                                               Git Bash /c/...), one whose HEAD/index moved in 24h, and,
//                                               at --apply time, one that cannot be renamed (the rename
//                                               probe: a process whose cwd is inside holds it on Windows).
//                                               A rename-back failure or a leftover `.janitor-probe` name
//                                               stops the whole run. Report-first (files per tree; --sizes
//                                               adds exact GB, ~20-45 s a tree); --apply clears tree by
//                                               tree and reports GB freed.
//                                               --idle-hours <n> (default 24, at least 2) shortens that
//                                               window; under 24 a tree must ALSO be clean with every
//                                               commit on the live origin.
//                                               Known limit: on macOS/Linux a rename never fails for a held
//                                               cwd, so only the `lsof` cwd list and the idle window guard there.
//
//   node scripts/janitor.mjs --caches [--paths <file>] [--sizes] [--log <file>] [--apply]   in the session trees
//                                               under the wt root (or the listed ones), idle as --modules-only
//                                               (24h; same refusals), clear apps/*/.next, apps/*/dist,
//                                               packages/*/dist, apps/web/test-results, apps/web/playwright-report,
//                                               coverage and .turbo. Never a link, a tracked file or the main
//                                               checkout. Report-only without --apply; --log appends path + bytes.
//   node scripts/janitor.mjs --nightly [--log <file>] [--apply]   --caches then --modules-only over every idle
//                                               session tree, ending with one line of free GB before and after.
//
// Preflight threshold guidance (enforced for installs by heavy-slot (install class) and install-guard):
//   > 10 GB  normal — proceed with anything
//   6-10 GB  reclaim (this tool, report-only or --apply) BEFORE an npm ci
//   < 6 GB   refuse installs — reclaim first
//   < 3 GB   stop everything and alert a human
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { entryProblem, machineName } from "./fleet/prune-queue.mjs";
import { censusLine, installCensus } from "./lib/wt-install-census.mjs";
import { wtRootFor, wtTreeOf } from "./lib/wt-root.mjs";

export const PROTECTED_WORKTREE_NAMES = new Set(["rf-migrate", "rf-crm-cloud"]);
export const PROTECTED_BRANCHES = new Set(["master", "main"]);
export const STALE_PROOF_AGE_DAYS = 7;
/** #2671: a Jest cache entry untouched this long is dead weight (every worktree path re-keys it). */
export const JEST_CACHE_AGE_DAYS = 3;
/** The per-workspace Jest cache directory every jest config now points at (#2671). */
export const WORKTREE_JEST_CACHE_DIR = ".jest-cache";

/**
 * #2671: Jest's DEFAULT cache directory name in the OS temp dir: `jest_<uid in base 36>` (e.g.
 * `jest_dx` for uid 501), or plain `jest` where there is no uid (Windows).
 */
export function isJestCacheDirName(name) {
  return /^jest(_[a-z0-9]+)?$/i.test(name);
}

/** The cache entries (paths) whose newest mtime is older than `days`. */
export function staleJestCacheEntries(entries, nowMs, days = JEST_CACHE_AGE_DAYS) {
  return entries.filter((e) => nowMs - e.mtimeMs > days * 86_400_000).map((e) => e.path);
}

/**
 * #2671: the refusal reason for deleting `targetReal` as a Jest cache entry, or null. Deliberately
 * narrow (the B815 guard only allows the repo's own trees): the target must be a DIRECT child of
 * one of the planned cache roots, and that root must itself be named like a Jest cache.
 */
export function jestCacheDeleteRefusal(targetReal, rootsReal, { caseInsensitive = false } = {}) {
  const norm = (x) => (caseInsensitive ? x.toLowerCase() : x);
  const parent = dirname(targetReal);
  if (!rootsReal.some((r) => norm(r) === norm(parent)))
    return "not a direct child of a planned Jest cache directory";
  const b = basename(parent);
  if (b !== WORKTREE_JEST_CACHE_DIR && !isJestCacheDirName(b))
    return "its parent is not named like a Jest cache directory";
  return null;
}
export const DEFAULT_TARGET_GB = 10;
export const RECENT_ACTIVITY_HOURS = 24;
/** --modules-only --idle-hours floor (owner 2026-12-01: "no session activity in 2 hours"). */
export const MIN_MODULES_IDLE_HOURS = 2;

// ---------------------------------------------------------------------------
// Pure classification logic — unit-tested with fixtures in
// janitor.self-test.mjs. Nothing in this section touches disk, git, or a
// process; every input is a plain value the caller already gathered.
// ---------------------------------------------------------------------------

/** name is the worktree's directory basename (e.g. "rf-migrate"). */
export function isProtectedWorktreeName(name, protectedNames = PROTECTED_WORKTREE_NAMES) {
  return protectedNames.has(name);
}

export function isProtectedBranch(branch, protectedBranches = PROTECTED_BRANCHES) {
  return protectedBranches.has(branch);
}

/**
 * B800: merged only on proof the branch carried work of its own (see the header).
 * evidence: { tipIsAncestor, tipOnMainline, prMergedAtTip, squashPatchId }
 *
 * `squashPatchId` (B748) is the squash-merge proof that needs no `gh`. It is the most permissive
 * of the three signals — content equality, not ancestry — so mergeEvidence computes it last and
 * only when nothing cheaper already said yes.
 */
export function isMergedEvidence({
  tipIsAncestor,
  tipOnMainline,
  prMergedAtTip,
  squashPatchId,
  cherryMatched,
  keptOnOrigin,
}) {
  if (prMergedAtTip) return true;
  if (keptOnOrigin) return true; // W-1398: a --paths tree whose unmerged work is the origin branch tip
  if (squashPatchId) return true; // B748: squash proof that needs no `gh`
  if (cherryMatched) return true; // #1732: every commit already on master, by patch-id
  return !!tipIsAncestor && !tipOnMainline;
}

/**
 * W-1398: a merged PR at the tip means every commit of the tip is on master, so none is unpushed,
 * even when the branch's own origin ref was deleted at merge. Only that direct proof counts; the
 * patch-id and cherry proofs are inference and keep the unpushed check.
 */
export function unpushedAfterEvidence(hasUnpushed, evidence) {
  return !!hasUnpushed && !evidence?.prMergedAtTip;
}

/**
 * W-1398: a CLOSED (never merged) PR whose head is exactly the local tip AND exactly the same-named
 * origin branch tip: the work is kept on origin, so removing the tree loses nothing. Any other
 * relation (tip ahead of or behind origin, an open PR at the tip, no answer) is not proof.
 */
export function keptOnOriginEvidence({ tip, originTip, closedHeadOids, openAtTip }) {
  if (!tip || !originTip || openAtTip || !Array.isArray(closedHeadOids)) return false;
  return tip === originTip && closedHeadOids.includes(tip);
}

/**
 * B815 guard: may the janitor delete this target? All paths are REAL paths (parent symlinks
 * resolved). Returns a refusal reason, or null when the delete is allowed. The main checkout is
 * never a target, nothing inside it may be deleted except under .claude/worktrees or local-assets,
 * and a node_modules target must lie inside its own worktree. This closes the gap posixRemoveTree
 * cannot see on its own: a symlink in a PARENT folder (lane/apps -> main/apps) that would make
 * "the lane's node_modules" really be the main checkout's.
 */
export function deleteRefusal({
  targetReal,
  mainReal,
  allowedInMainReal = [],
  worktreeReal = null,
  kind,
  caseInsensitive = false,
}) {
  // #1326 review: on Windows paths compare case-insensitively and without the \\?\ prefix.
  const norm = (p) => (caseInsensitive && p ? p.replace(/^\\\\\?\\/, "").toLowerCase() : p);
  targetReal = norm(targetReal);
  mainReal = norm(mainReal);
  allowedInMainReal = allowedInMainReal.map(norm);
  worktreeReal = norm(worktreeReal);
  const within = (child, parent) => child === parent || child.startsWith(parent + sep);
  if (targetReal === mainReal) return "target is the main checkout";
  if (within(targetReal, mainReal) && !allowedInMainReal.some((root) => within(targetReal, root))) {
    return "target resolves inside the main checkout, outside .claude/worktrees and local-assets";
  }
  if (kind === "node_modules" || kind === "cache") {
    // `cache` is a --caches build/test output dir: the same containment rule as node_modules.
    if (!worktreeReal) return `${kind} target without a known worktree`;
    if (worktreeReal === mainReal) return `${kind} of the main checkout`;
    if (!within(targetReal, worktreeReal)) return `${kind} resolves outside its own worktree`;
  }
  return null;
}

/** Recently active = HEAD moved within `hours`. Unknown activity counts as recent (safe side). */
export function isRecentlyActive(lastActivityMs, nowMs, hours = RECENT_ACTIVITY_HOURS) {
  if (lastActivityMs == null || !Number.isFinite(lastActivityMs)) return true;
  return nowMs - lastActivityMs < hours * 60 * 60 * 1000;
}

/**
 * Decide what (if anything) this tool may do to a worktree.
 * info: { name, branch, isMainCheckout, isMerged, isDirty, isRecent, hasUnpushed, isLocked }
 * Returns { nodeModules: "clear"|"skip", worktree: "remove"|"skip", reason }
 */
export function classifyWorktree(info) {
  const { name, branch, isMainCheckout, isMerged, isDirty, isRecent, hasUnpushed, isLocked } = info;
  const linkedFrom = info.linkedFrom === undefined ? [] : info.linkedFrom;
  if (isMainCheckout) return { nodeModules: "skip", worktree: "skip", reason: "main checkout" };
  if (isProtectedWorktreeName(name)) {
    return { nodeModules: "skip", worktree: "skip", reason: "protected worktree" };
  }
  if (isProtectedBranch(branch)) {
    return { nodeModules: "skip", worktree: "skip", reason: "protected branch" };
  }
  if (isLocked) {
    return { nodeModules: "skip", worktree: "skip", reason: "locked worktree — never touched" };
  }
  if (!isMerged) {
    return {
      nodeModules: "skip",
      worktree: "skip",
      reason: "branch not merged into origin/master",
    };
  }
  // B800: a worktree someone may still be working in is never touched at all — not even
  // node_modules, which an active lane needs to run its tests.
  if (isDirty) {
    return { nodeModules: "skip", worktree: "skip", reason: "uncommitted changes — never touched" };
  }
  if (isRecent) {
    return {
      nodeModules: "skip",
      worktree: "skip",
      reason: `HEAD moved in the last ${RECENT_ACTIVITY_HOURS}h (or unknown) — never touched`,
    };
  }
  // Row 719: another worktree's node_modules entries may be symlinks INTO this tree; clearing it
  // (or removing the worktree) would leave those trees with dangling packages.
  if (linkedFrom === null) {
    return {
      nodeModules: "skip",
      worktree: "skip",
      reason: "link scan of the other trees failed (unreadable) — never touched",
    };
  }
  if (linkedFrom.length > 0) {
    return {
      nodeModules: "skip",
      worktree: "skip",
      reason: `other trees link into it (${linkedFrom.length}, e.g. ${linkedFrom[0]}) — never touched`,
    };
  }
  // Merged, clean and idle: node_modules is safe to clear (the checkout survives).
  if (hasUnpushed) return { nodeModules: "clear", worktree: "skip", reason: "unpushed commits" };
  return { nodeModules: "clear", worktree: "remove", reason: "merged, clean, pushed" };
}

/** The node_modules dirs of one tree: the root's plus apps/* and packages/* (as the clear does). */
function nodeModulesCandidates(tree, unknown, readdir = readdirSync) {
  const out = [join(tree, "node_modules")];
  for (const group of ["apps", "packages"]) {
    const groupDir = join(tree, group);
    let names;
    try {
      names = readdir(groupDir);
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") unknown.push(`${groupDir}: ${e?.code}`);
      continue;
    }
    for (const n of names) out.push(join(groupDir, n, "node_modules"));
  }
  return out;
}

/**
 * Row 719: ONE pass over the given trees, recording every symlink found in their node_modules
 * dirs (root, apps/*, packages/*; top level and one @scope level) with its real path. A
 * node_modules dir that is ITSELF a link is recorded as a link. Fail closed (B818): any
 * lstat/readdir/realpath error other than "not there" lands in `unknown`. A broken link (ENOENT)
 * is harmless and ignored. Read-only; never throws.
 * Returns { links: [{ tree, path, real }], unknown: { [tree]: [reason] } }.
 */
export function scanLinkTargets(trees, ops = {}) {
  const lstat = ops.lstat ?? lstatSync;
  const readdir = ops.readdir ?? readdirSync;
  const realpath = ops.realpath ?? realpathSync.native;
  const isLink = (p) => isLinkPath(p, lstat);
  const links = [];
  const unknown = {};
  for (const tree of trees) {
    const bad = [];
    const record = (p) => {
      try {
        links.push({ tree, path: p, real: realpath(p) });
      } catch (e) {
        if (e?.code !== "ENOENT") bad.push(`${p}: ${e?.code}`);
      }
    };
    for (const nm of nodeModulesCandidates(tree, bad, readdir)) {
      let st;
      try {
        st = lstat(nm);
      } catch (e) {
        if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") bad.push(`${nm}: ${e?.code}`);
        continue;
      }
      if (st.isSymbolicLink()) {
        record(nm);
        continue;
      }
      if (!st.isDirectory()) continue;
      let entries;
      try {
        entries = readdir(nm);
      } catch (e) {
        bad.push(`${nm}: ${e?.code}`);
        continue;
      }
      for (const e of entries) {
        const p = join(nm, e);
        let linked;
        try {
          linked = isLink(p);
        } catch (err) {
          bad.push(`${p}: ${err?.code}`);
          continue;
        }
        if (linked) {
          record(p);
        } else if (e.startsWith("@")) {
          let scoped;
          try {
            scoped = readdir(p);
          } catch (err) {
            if (err?.code !== "ENOTDIR") bad.push(`${p}: ${err?.code}`);
            continue;
          }
          for (const c of scoped) {
            try {
              if (isLink(join(p, c))) record(join(p, c));
            } catch (err) {
              bad.push(`${join(p, c)}: ${err?.code}`);
            }
          }
        }
      }
    }
    if (bad.length) unknown[tree] = bad;
  }
  return { links, unknown };
}

/**
 * Row 719: paths in OTHER worktrees' node_modules that link into `candidatePath`. Returns null
 * ("unknown") when any other tree could not be scanned fully; the caller must then skip.
 * `scan` is a scanLinkTargets() result to reuse across candidates.
 */
export function linkedIntoBy(
  candidatePath,
  otherWorktreePaths,
  scan = null,
  platform = process.platform,
) {
  const nativeReal = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  const candReal = nativeReal(candidatePath);
  const isCand = (p) =>
    resolve(p) === resolve(candidatePath) ||
    (samePathOrInside(nativeReal(p), candReal, platform) &&
      samePathOrInside(candReal, nativeReal(p), platform));
  const others = otherWorktreePaths.filter((o) => !isCand(o));
  const sc = scan ?? scanLinkTargets(others);
  if (others.some((o) => sc.unknown[o])) return null;
  const otherSet = new Set(others);
  return sc.links
    .filter((l) => otherSet.has(l.tree) && samePathOrInside(l.real, candReal, platform))
    .map((l) => l.path);
}

export function isStaleByAge(mtimeMs, nowMs, days = STALE_PROOF_AGE_DAYS) {
  return nowMs - mtimeMs > days * 24 * 60 * 60 * 1000;
}

export function meetsThreshold(freeGb, thresholdGb) {
  return freeGb >= thresholdGb;
}

/** listedPaths: worktree paths from `git worktree list`; dirNames: readdir() of .claude/worktrees/. */
/** May an orphan dir under .claude/worktrees be deleted? */
export function orphanEligible({
  hasGitEntry,
  newestMtimeMs,
  nowMs,
  hours = RECENT_ACTIVITY_HOURS,
}) {
  // B820: an orphan (a dir git no longer lists) may still be someone's checkout or scratch work.
  if (hasGitEntry) return false; // a .git file/dir: a repo or worktree git merely lost track of
  return !isRecentlyActive(newestMtimeMs, nowMs, hours); // touched lately, or unreadable: keep
}

export function findOrphanWorktreeDirs(listedPaths, dirNames, worktreesRoot) {
  const listed = new Set(listedPaths.map((p) => resolve(p)));
  return dirNames.filter((name) => !listed.has(resolve(join(worktreesRoot, name))));
}

/**
 * Remote branches merged into origin/master and still on origin. B800: a branch whose tip is
 * on master's mainline (`onMainline`) carries no work of its own — a fresh lane branch — and is
 * never reported as merged.
 */
export function findStaleBranches(
  remoteBranches,
  mergedBranchNames,
  protectedBranches = PROTECTED_BRANCHES,
  onMainline = new Set(),
) {
  return remoteBranches.filter(
    (b) => mergedBranchNames.has(b) && !protectedBranches.has(b) && !onMainline.has(b),
  );
}

// ---------------------------------------------------------------------------
// I-249: the branch hygiene REPORT (read only). Pure classification on facts the IO layer gathers; nothing
// here, or in the code that feeds it, deletes, closes, prunes or comments on anything. A wrong class could lead
// a human to delete unique work, so every rule below fails toward KEEP/REVIEW and is pinned on fixtures.
// ---------------------------------------------------------------------------

export const BRANCH_RECENT_HOURS = 72;
export const OPEN_PR_LIMIT_HOURS = 24;
export const BRANCH_CLASSES = [
  "PROTECTED",
  "CHECKED-OUT",
  "KEEP-OPEN-PR",
  "SAFE-MERGED",
  "NO-REMOTE-UNIQUE",
  "KEEP-RECENT",
  "SAFE-CLOSED-CONTAINED",
  "SAFE-CONTAINED-NOPR",
  "REVIEW-UNIQUE",
];

/**
 * One branch's class. `f`: { name, scope: "remote"|"local", protectedBranch, checkedOut, openPr,
 * mergedPrCoversTip (a MERGED PR covers the tip, via mergedPrCoversTip(): a squash merge keeps the
 * commits looking unique), closedPr, uniqueCount (commits ahead of master by ancestry; null = unknown), unpushedUnique
 * (local only: unique commits no origin ref holds), tipMs }. First match wins:
 *   PROTECTED > CHECKED-OUT (a worktree uses it) > KEEP-OPEN-PR > SAFE-MERGED > NO-REMOTE-UNIQUE
 *   > KEEP-RECENT (72 h) > SAFE-CLOSED-CONTAINED / SAFE-CONTAINED-NOPR (nothing unique) > REVIEW-UNIQUE.
 * A SAFE-* class means "nothing on this branch is missing from master"; it never means "deleted".
 */
export function classifyBranch(f, nowMs, recentHours = BRANCH_RECENT_HOURS) {
  if (f.protectedBranch) return "PROTECTED";
  if (f.checkedOut) return "CHECKED-OUT";
  if (f.openPr) return "KEEP-OPEN-PR";
  if (f.mergedPrCoversTip) return "SAFE-MERGED";
  if (f.unpushedUnique) return "NO-REMOTE-UNIQUE";
  if (!Number.isFinite(f.tipMs) || nowMs - f.tipMs < recentHours * 3_600_000) return "KEEP-RECENT";
  if (f.uniqueCount === 0) return f.closedPr ? "SAFE-CLOSED-CONTAINED" : "SAFE-CONTAINED-NOPR";
  return "REVIEW-UNIQUE"; // unique commits, or the count is unknown (null): a human decides
}

/** Branch names a `git worktree list --porcelain` output has checked out. */
export function parseWorktreeBranches(porcelain) {
  const out = new Set();
  for (const line of String(porcelain).split(/\r?\n/)) {
    const m = line.trim().match(/^branch refs\/heads\/(.+)$/);
    if (m) out.add(m[1]);
  }
  return out;
}

/** Open PRs with no activity inside `hours` (owner rule: land, name a finisher, or close within 24 h). */
export function stalePrs(openPrs, nowMs, hours = OPEN_PR_LIMIT_HOURS) {
  return openPrs
    .map((p) => ({
      number: p.number,
      title: p.title,
      author: p.author?.login ?? "",
      branch: p.headRefName,
      draft: !!p.isDraft,
      ageHours: Math.floor((nowMs - Date.parse(p.createdAt)) / 3_600_000),
      idleHours: Math.floor((nowMs - Date.parse(p.updatedAt)) / 3_600_000),
    }))
    .filter((p) => p.ageHours >= hours)
    .sort((a, b) => b.ageHours - a.ageHours);
}

export function buildBranchReport(rows, openPrs, nowMs) {
  const counts = Object.fromEntries(BRANCH_CLASSES.map((c) => [c, 0]));
  for (const r of rows) counts[r.class] += 1;
  return {
    generatedAt: new Date(nowMs).toISOString(),
    counts,
    branches: rows,
    stalePrs: stalePrs(openPrs, nowMs),
  };
}

/** One screen: counts, the classes a human must look at, and the stale PRs. Lists are capped; --json has all. */
export function renderBranchReportMd(report, cap = 15) {
  const lines = [
    `## Repo hygiene report ${report.generatedAt}`,
    "",
    "Report only: nothing is deleted.",
    "",
  ];
  lines.push("| Class | Branches |", "| --- | ---: |");
  for (const c of BRANCH_CLASSES) lines.push(`| ${c} | ${report.counts[c]} |`);
  const list = (cls, title) => {
    const rows = report.branches.filter((b) => b.class === cls);
    if (!rows.length) return;
    lines.push("", `### ${title} (${rows.length})`);
    for (const b of rows.slice(0, cap)) lines.push(`- ${b.scope}: \`${b.name}\` (${b.ageDays} d)`);
    if (rows.length > cap) lines.push(`- ... ${rows.length - cap} more (run with --json)`);
  };
  list("NO-REMOTE-UNIQUE", "Local commits no remote holds: push or review");
  list("REVIEW-UNIQUE", "Unique commits not on master: a human decides");
  list("SAFE-MERGED", "Merged PR covers the tip: safe to remove by hand");
  list("SAFE-CLOSED-CONTAINED", "Closed PR, nothing unique");
  list("SAFE-CONTAINED-NOPR", "No PR, nothing unique");
  lines.push("", `### Open PRs older than ${OPEN_PR_LIMIT_HOURS} h (${report.stalePrs.length})`);
  for (const p of report.stalePrs.slice(0, cap))
    lines.push(
      `- #${p.number} ${p.title.slice(0, 70)} (${p.author}${p.draft ? ", draft" : ""}): age ${p.ageHours} h, idle ${p.idleHours} h`,
    );
  if (report.stalePrs.length > cap) lines.push(`- ... ${report.stalePrs.length - cap} more`);
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// IO — real git/fs/exec. Kept thin and separate so the logic above can be
// tested without ever touching a real repo or filesystem.
// ---------------------------------------------------------------------------

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts }).trim();
}

// Failure here is an expected, silent fallback (e.g. no upstream configured) —
// stderr is suppressed so a routine "this branch has no remote" doesn't read
// as an error in the plan output.
function trySh(cmd, args, opts = {}) {
  try {
    return sh(cmd, args, { stdio: ["ignore", "pipe", "ignore"], ...opts });
  } catch {
    return null;
  }
}

function isWindows() {
  return process.platform === "win32";
}

/** A stalled disk read must not stall a caller's heartbeat (R-216 LOW-4): the read gives up after this long. */
const FREE_SPACE_TIMEOUT_MS = 20_000;

export function getFreeSpaceGb() {
  if (isWindows()) {
    const out = trySh(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", "(Get-PSDrive -Name C).Free"],
      { timeout: FREE_SPACE_TIMEOUT_MS },
    );
    if (out) return Number(out) / 1024 ** 3;
  }
  const out = sh("df", ["-k", "."], { timeout: FREE_SPACE_TIMEOUT_MS });
  const line = out.split("\n").slice(1).find(Boolean) ?? "";
  const kb = Number(line.trim().split(/\s+/)[3]);
  return kb / (1024 * 1024);
}

/** Read-only detection of Windows directory junctions under `dir` — never deletes anything. */
/** A PowerShell single-quoted literal for `s`. */
export function psLiteral(s) {
  // A single-quoted PS literal doubles its quotes, and PowerShell also treats U+2018-U+201B as
  // single quotes, so those are doubled too.
  return `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
}

/** True when `p` is itself a symlink or junction (Node reports a junction as a symlink). */
function isLinkPath(p, lstat = lstatSync) {
  try {
    return lstat(p).isSymbolicLink();
  } catch (e) {
    // Fail closed: only "nothing there" is a definite no. EPERM/EACCES/EIO must not read as "not a link".
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return false;
    throw e;
  }
}

/**
 * Row 719: is `child` equal to or inside `parent` (both REAL paths)? Case-folded on win32/darwin
 * (case-insensitive file systems), \\?\ prefix stripped on win32, and only at a path boundary
 * (C:\wt\u6 is not a prefix of C:\wt\u60).
 */
export function samePathOrInside(child, parent, platform = process.platform) {
  const fold = platform === "win32" || platform === "darwin";
  const norm = (p) => {
    let x = String(p);
    if (platform === "win32") x = x.replace(/^\\\\\?\\/, "");
    return fold ? x.toLowerCase() : x;
  };
  const c = norm(child);
  const par = norm(parent);
  const sp = platform === "win32" ? "\\" : "/";
  return c === par || c.startsWith(par.endsWith(sp) ? par : par + sp);
}

/**
 * #1326 Windows re-review: is anything at `p`, the link ITSELF included? existsSync follows a link,
 * so a link that survived its unlink but points at a missing target would read as removed.
 */
export function pathPresent(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read-only detection of every Windows junction or symlink under `dir`; never deletes anything.
 * A Node walk over readdir Dirents that NEVER descends into a link: the PowerShell `Get-ChildItem
 * -Recurse` it replaces walked INTO every junction target (a lane's node_modules points at the main
 * checkout's), which took 15+ minutes a tree. A link is reported, not entered, so a link's target
 * (another tree) is neither scanned nor listed.
 *
 * B818 fails CLOSED: any directory that cannot be read, or an entry whose type cannot be settled,
 * makes the whole scan return null, never a partial list that could hide a junction. The walk is
 * iterative, so a very deep tree cannot overflow the stack; Node namespaces long Windows paths.
 * `deps` is for tests; the defaults are the real OS calls.
 */
export function findJunctions(
  dir,
  {
    platform = process.platform,
    exists = existsSync,
    readdir = readdirSync,
    lstat = lstatSync,
  } = {},
) {
  if (platform !== "win32" || !exists(dir)) return [];
  const found = [];
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = readdir(current, { withFileTypes: true });
    } catch {
      return null; // an unreadable folder could hide a junction: we do NOT know there is none
    }
    for (const entry of entries) {
      const full = win32.join(current, entry.name);
      if (entry.isSymbolicLink()) found.push(full);
      else if (entry.isDirectory()) pending.push(full);
      else if (!entry.isFile()) {
        // The file system gave no usable type: settle it with lstat, and fail closed if that fails.
        let st;
        try {
          st = lstat(full);
        } catch {
          return null;
        }
        if (st.isSymbolicLink()) found.push(full);
        else if (st.isDirectory()) pending.push(full);
      }
    }
  }
  return found;
}

/** The real path of `p` with symlinks in its PARENT folders resolved (the last component kept). */
function realParentPath(p) {
  try {
    return join(realpathSync(dirname(p)), basename(p));
  } catch {
    return null;
  }
}

const realOr = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** B815: the refusal reason for deleting `target` in this repo context, or null. */
export function refuseDelete(target, ctx, { kind, worktreePath = null } = {}) {
  const targetReal = realParentPath(target);
  if (!targetReal) return "cannot resolve the target's real path";
  const mainReal = realOr(ctx.mainCheckoutPath);
  return deleteRefusal({
    targetReal,
    mainReal,
    allowedInMainReal: [
      realOr(ctx.worktreesRoot),
      realOr(join(ctx.mainCheckoutPath, "local-assets")),
    ],
    worktreeReal: worktreePath ? realOr(worktreePath) : null,
    kind,
    caseInsensitive: isWindows(),
  });
}

/**
 * B815: remove a tree on macOS/Linux WITHOUT following a symlink inside it. Every entry is lstat'ed: a
 * symlink (to a file OR a directory) and a plain file are unlinked — the link, never its target —
 * and only a real directory is descended into and then rmdir'ed. A lane worktree's node_modules on
 * the MacBook is a symlink into the MAIN checkout; recursing through it would wipe the main
 * checkout's dependencies. (Same rule as the Windows junction handling below, L-180/L-193.)
 */
export function posixRemoveTree(target) {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    return; // already gone
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(target);
    return;
  }
  for (const name of readdirSync(target)) posixRemoveTree(join(target, name));
  rmdirSync(target);
}

/**
 * Safely remove a directory tree that may contain links. Windows: unlink every junction first with
 * a bare `rmdir` (never `/s`, which is the one thing that can follow a reparse point into its
 * target — see file header), THEN `cmd /c rmdir /s /q` what's left. Never PowerShell's
 * Remove-Item -Recurse or Node's fs.rmSync recursive mode. Elsewhere: posixRemoveTree (B815 — the
 * Windows-only `cmd` made every macOS/Linux --apply throw at its first delete).
 */
export function safeRemoveTree(dir) {
  if (!isWindows()) {
    posixRemoveTree(dir);
    return;
  }
  windowsRemoveTree(dir, WINDOWS_DEPS);
}

/** The Windows removal sequence, with its OS calls injected (so it is testable anywhere). */
// #1326 review (HIGH): `cmd /c rmdir` gets an UNQUOTED path (Node quotes only spaces and quotes),
// and cmd splits on & | < > and drops ^, so deleting `wt\a&b` deleted the SIBLING `wt\a`. Any path
// holding a cmd metacharacter is refused before cmd ever sees it; a human deletes it by hand.
// `,` `;` `=` too: for cmd's built-ins they separate arguments exactly like a space (and Node only
// quotes a path containing a space, tab or quote), so `rmdir /s /q wt\a,b` removes `wt\a` and `b`.
// Control characters too: Node does not quote a newline, and cmd stops reading at one.
export const CMD_UNSAFE = /[&|<>^%!"(),;=\x00-\x1f]/;
function assertCmdSafe(p) {
  if (CMD_UNSAFE.test(p)) {
    throw new Error(`refusing a Windows delete of a path with a cmd metacharacter: ${p}`);
  }
}

/**
 * #1326 Windows re-review (REQUIRED): the ONLY way a path reaches cmd. `git worktree list
 * --porcelain` prints forward slashes (`C:/…`) and cmd reads a `/segment` as a switch, so a path of
 * `s`/`q` segments could turn `rmdir /s /q C:/…` into `rd /s /q C:`. So the path must be
 * absolute, either a drive path (`C:\…`) or a UNC path with a server AND a share. A `\\?\` or
 * `\\.\` device prefix is refused; git never prints one. A `.` or `..` segment, or one ending in
 * a dot or a space, is refused too: Win32 strips those, so cmd would delete a different folder
 * than the one the containment guard approved. The path is then backslashed with
 * path.win32.resolve, and a drive or share root is refused.
 */
const refuseCmd = (why, p) => {
  throw new Error(`refusing a Windows delete of ${why}: ${JSON.stringify(p)}`);
};
export function cmdRmdirArgs(p, { recursive = false } = {}) {
  assertCmdSafe(p);
  if (/^[\\/]{2}[?.][\\/]/.test(p)) refuseCmd("a device or long-path prefix", p);
  const drive = /^[A-Za-z]:[\\/]/.test(p);
  const unc = /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+/.test(p);
  if (!drive && !unc) refuseCmd("a non-absolute path", p);
  const segments = p.split(/[\\/]+/).filter((seg, i) => seg && !(drive && i === 0));
  if (segments.some((seg) => seg === "." || seg === ".." || /[. ]$/.test(seg))) {
    refuseCmd("a path with a dot segment or a trailing dot or space", p);
  }
  const abs = win32.resolve(p);
  // A backstop: with the checks above it cannot fire today. It only guards against
  // path.win32.resolve changing behaviour, so keep it even though no test reaches it alone.
  const sameRootKind = drive ? /^[A-Za-z]:\\/.test(abs) : /^\\\\[^\\?.]/.test(abs);
  if (
    abs.includes("/") ||
    !sameRootKind ||
    win32.parse(abs).root === abs ||
    win32.dirname(abs) === abs
  ) {
    refuseCmd("a root or unnormalised path", p);
  }
  return ["/c", "rmdir", ...(recursive ? ["/s", "/q"] : []), abs];
}

/**
 * B818: unlink every junction under `dir` and PROVE it: a failed scan refuses, each unlink is
 * verified, and a re-scan must come back empty. Shared by windowsRemoveTree and unlinkLinksWithin.
 */
export function unlinkJunctionsVerified(dir, { findJunctions: find, unlinkJunction, exists }) {
  const junctions = find(dir);
  if (junctions == null) throw new Error(`junction scan failed for ${dir}: refusing to delete it`);
  junctions.forEach((j) => cmdRmdirArgs(j)); // every junction is checked BEFORE any unlink
  for (const junction of junctions) {
    unlinkJunction(junction);
    if (exists(junction)) throw new Error(`junction ${junction} survived its unlink: refusing`);
  }
  const again = find(dir);
  if (again == null || again.length > 0) {
    throw new Error(`junctions remain under ${dir} after unlinking: refusing to delete it`);
  }
}

/**
 * #1326 review: a target that IS a junction (a lane's node_modules -> main's) must never be
 * scanned — even a fast walk would be reading another tree's files. Unlink the link alone and prove it with
 * deps.exists (lstat-based in WINDOWS_DEPS). Returns true when `dir` was a link. deps.isLink is
 * REQUIRED: a missing one would silently treat every junction target as a plain tree.
 */
function unlinkIfLink(dir, deps, who) {
  if (typeof deps.isLink !== "function") throw new Error(`${who} needs deps.isLink`);
  cmdRmdirArgs(dir); // the whole cmd path contract, before any OS call
  if (!deps.isLink(dir)) return false;
  deps.unlinkJunction(dir);
  if (deps.exists(dir)) throw new Error(`link ${dir} survived its unlink: refusing`);
  return true;
}

export function windowsRemoveTree(dir, deps) {
  if (unlinkIfLink(dir, deps, "windowsRemoveTree")) return;
  // `rmdir /s` follows a junction, so it only ever runs on a tree PROVEN junction-free.
  unlinkJunctionsVerified(dir, deps);
  if (deps.exists(dir)) deps.rmdirS(dir);
}

/** B817 on Windows, with its OS calls injected: unlink every junction in `dir`, following none. */
export function unlinkLinksWindows(dir, deps) {
  if (unlinkIfLink(dir, deps, "unlinkLinksWindows")) return;
  unlinkJunctionsVerified(dir, deps);
}

/** The real Windows OS calls. Every cmd path goes through cmdRmdirArgs; every "gone?" is lstat. */
export const WINDOWS_DEPS = Object.freeze({
  findJunctions,
  isLink: isLinkPath,
  unlinkJunction: (j) => trySh("cmd", cmdRmdirArgs(j)),
  exists: pathPresent,
  rmdirS: (d) => execFileSync("cmd", cmdRmdirArgs(d, { recursive: true })),
});

/**
 * B816: where the janitor operates — the repo's MAIN checkout and its .claude/worktrees root — no
 * matter which worktree it is run from. `git rev-parse --show-toplevel` answers "this worktree",
 * which made a run from a lane worktree treat the real main checkout as an ordinary, removable
 * worktree. `git worktree list` always lists the main worktree first.
 */
export function resolveRepoContext(cwd = process.cwd()) {
  const out = trySh("git", ["-C", cwd, "worktree", "list", "--porcelain"]);
  const first = out?.split("\n").find((l) => l.startsWith("worktree "));
  // #1326 review: never GUESS a main checkout; a janitor that cannot identify it must not run.
  if (!first) throw new Error(`not inside a git repository (git worktree list failed in ${cwd})`);
  const main = first.slice("worktree ".length).trim();
  return {
    repoRoot: main,
    mainCheckoutPath: main,
    worktreesRoot: join(main, ".claude", "worktrees"),
  };
}

function listWorktrees(repoRoot) {
  const out = sh("git", ["-C", repoRoot, "worktree", "list", "--porcelain"]);
  const entries = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) entries.push(cur);
      cur = { path: line.slice("worktree ".length).trim(), branch: null, locked: false };
    } else if (line.startsWith("branch ") && cur) {
      cur.branch = line.slice("branch ".length).replace("refs/heads/", "").trim();
    } else if ((line === "locked" || line.startsWith("locked ")) && cur) {
      cur.locked = true; // `git worktree lock`: someone asked git to keep this one
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

const mainlineCache = new Map();
/** Every commit on `masterRef`'s first-parent chain (cached per repo + resolved master sha). */
export function mainlineCommits(repoRoot, masterRef = "origin/master") {
  // Keyed on the RESOLVED master sha, not the ref name, so a moved master never reads a stale set.
  const head = trySh("git", ["-C", repoRoot, "rev-parse", masterRef]);
  if (!head) return null;
  const key = `${repoRoot}\0${head}`;
  if (!mainlineCache.has(key)) {
    const out = trySh("git", ["-C", repoRoot, "rev-list", "--first-parent", head], {
      maxBuffer: 256 * 1024 * 1024,
    });
    if (out == null) return null; // unreadable: callers fail CLOSED (treat as on the mainline)
    mainlineCache.set(key, new Set(out.split("\n").filter(Boolean)));
  }
  return mainlineCache.get(key);
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// Whether one commit is behind another never changes, so an answer git actually gave about two full
// shas is kept for the run. A ref name can move, and a failed ask (missing object, a spawn that died
// under load) is no answer: neither is ever cached.
const ancestryCache = new Map();

/** Does `ancestor` exist and lie in `descendant`'s history (or equal it)? Any failure: false. */
export function isAncestorOrSelf(repoRoot, ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  const key =
    FULL_SHA.test(ancestor) && FULL_SHA.test(descendant)
      ? `${repoRoot}\0${ancestor}\0${descendant}`
      : null;
  if (key && ancestryCache.has(key)) return ancestryCache.get(key);
  try {
    execFileSync("git", ["-C", repoRoot, "merge-base", "--is-ancestor", ancestor, descendant], {
      stdio: "ignore",
    });
    if (key) ancestryCache.set(key, true);
    return true;
  } catch (e) {
    if (key && e.status === 1) ancestryCache.set(key, false); // exit 1 is git's real "no"
    return false; // not an ancestor, or an object missing locally: not proven
  }
}

const commitOf = (repoRoot, rev) =>
  trySh("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);

/**
 * The commits above `tip` on the way to any of `heads`, from ONE rev-list (--ancestry-path): a head
 * in this set has `tip` in its history. One merge-base per head cost about 3,000 processes per tree.
 * A head with no local object is left out (--ignore-missing). A missing tip or any failure: null.
 */
function commitsAbove(repoRoot, tip, heads) {
  const bottom = commitOf(repoRoot, tip);
  if (!bottom) return null;
  const out = gitRaw(
    repoRoot,
    ["rev-list", "--ancestry-path", "--ignore-missing", "--stdin"],
    Buffer.from(`^${bottom}\n${heads.filter((h) => FULL_SHA.test(h)).join("\n")}\n`),
  );
  return out && new Set(out.toString("utf8").split("\n").filter(Boolean));
}

/**
 * #1732: does one of these MERGED PRs cover this local tip? `prs` is `gh pr list --json
 * headRefOid,mergeCommit` output. A PR covers the tip when
 *   - its merge commit is on `masterRef` (it merged into master, not into some other base), and
 *   - the local tip IS the PR head, or an ANCESTOR of it: every local commit went into that PR.
 * The old rule required `headRefOid === tip` exactly, so a worktree whose branch was pushed on
 * (from another machine, or by the landing coordinator's merge of master) looked unmerged forever.
 * A local tip AHEAD of the PR head is never covered: those extra commits were never merged. A PR
 * head or merge commit whose object is missing locally is not proven either (fails closed).
 */
export function mergedPrCoversTip(repoRoot, tip, prs, masterRef = "origin/master") {
  if (!tip || !Array.isArray(prs)) return false;
  const merged = prs.filter((p) => p?.headRefOid && p?.mergeCommit?.oid);
  if (merged.length === 0) return false;
  // Who holds the tip first (one process for every PR), then "on master?" for those few only.
  const above = commitsAbove(
    repoRoot,
    tip,
    merged.map((p) => p.headRefOid),
  );
  const covering = merged.filter((p) => p.headRefOid === tip || above?.has(p.headRefOid));
  if (covering.length === 0) return false;
  const master = commitOf(repoRoot, masterRef); // a sha, so the answers below are cached
  return covering.some((p) => isAncestorOrSelf(repoRoot, p.mergeCommit.oid, master));
}

/** B800/#1732: GitHub says a MERGED PR on this branch covers this local tip. Any failure: false. */
function ghPrMergedAtTip(repoRoot, branch, tip, masterRef = "origin/master") {
  const out = trySh(
    "gh",
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "merged",
      "--json",
      "headRefOid,mergeCommit",
      "--limit",
      "5",
    ],
    { cwd: repoRoot, timeout: 15_000 }, // a network hang never blocks the report; timeout = not proven
  );
  if (!out) return false;
  try {
    return mergedPrCoversTip(repoRoot, tip, JSON.parse(out), masterRef);
  } catch {
    return false;
  }
}

/** W-1398: head shas of this branch's CLOSED (unmerged) PRs; null when gh cannot answer. */
function ghClosedPrHeads(repoRoot, branch) {
  const out = trySh(
    "gh",
    ["pr", "list", "--head", branch, "--state", "closed", "--json", "headRefOid", "--limit", "5"],
    { cwd: repoRoot, timeout: 15_000 },
  );
  if (!out) return null;
  try {
    return JSON.parse(out).map((p) => p.headRefOid);
  } catch {
    return null;
  }
}

/**
 * Is there an OPEN PR whose head is exactly this tip?
 *
 * A patch-id match says "master carries an identical change", which is NOT the same as "this
 * branch is done". A lane can re-land the same diff (a revert-and-redo, a cherry-pick someone
 * else merged first) while its own PR is still open and under review. An open PR at the tip is
 * the branch's owner saying it is live, so it VETOES the patch-id proof — the ancestry and
 * merged-PR proofs are unaffected, since those are direct evidence rather than inference.
 *
 * Absence of `gh` is not a veto: null/false means "no answer", and the scan proceeds as before.
 */
function ghOpenPrAtTip(repoRoot, branch, tip) {
  const out = trySh(
    "gh",
    ["pr", "list", "--head", branch, "--state", "open", "--json", "headRefOid", "--limit", "5"],
    { cwd: repoRoot, timeout: 15_000 },
  );
  if (!out) return false;
  try {
    return JSON.parse(out).some((p) => p.headRefOid === tip);
  } catch {
    return false;
  }
}

/** The evidence isMergedEvidence() judges. `ghLookup` is injectable so the self-test is hermetic. */
/** The commit a local branch points at (LOW: never a same-named tag). */
export function branchTip(repoRoot, branch) {
  // refs/heads/ explicitly: a bare name resolves a same-named TAG first.
  return trySh("git", [
    "-C",
    repoRoot,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}^{commit}`,
  ]);
}

/**
 * Raw bytes of `git <args>`, NEVER decoded. Buffer, or null on failure.
 *
 * A diff is not text. `sh`/`trySh` decode as UTF-8 and `.trim()`, so any byte sequence that is not
 * valid UTF-8 becomes U+FFFD — two different binary blobs collapse to the same string and would
 * hash alike, and the trim can drop bytes patch-id counts. Everything on the patch-id path stays
 * in Buffers for that reason.
 */
function gitRaw(repoRoot, args, input) {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      ...(input === undefined ? {} : { input }),
      encoding: "buffer",
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      maxBuffer: 512 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Every patch-id in a raw diff stream, in order. `--verbatim`, never `--stable`.
 *
 * `--stable` (and `--unstable`) strip whitespace before hashing, so a change that only re-indents
 * or re-spaces a line hashes identically to not making it at all. That is a DATA-LOSS bug here: a
 * lane whose work was squash-merged, which then pushes an unmerged follow-up that only re-indents
 * a line its own earlier work added, produces a combined diff whose `--stable` id equals the
 * squash commit's — so the janitor would call the branch merged and delete the worktree holding
 * that unpushed commit. `--verbatim` hashes the bytes as they are.
 */
function patchIdsOfDiff(repoRoot, diffBuf) {
  if (!diffBuf || diffBuf.length === 0) return [];
  const out = gitRaw(repoRoot, ["patch-id", "--verbatim"], diffBuf);
  if (!out) return [];
  return out
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean);
}

/**
 * B748: proof WITHOUT `gh` that a squash merge landed this branch's work on master.
 *
 * GitHub's "Squash and merge" replays the branch as ONE new commit, so the tip is not an ancestor
 * and is not on the mainline — every ancestry signal reads "not merged", and `ghPrMergedAtTip` is
 * the only thing that saved it. `gh` is absent on CI runners and on the cloud container, so that
 * proof is unavailable exactly where the janitor runs unattended.
 *
 * The branch's OWN combined change is `merge-base..tip`; a squash commit on master carries that
 * same change, so their patch-ids match. Per-commit matching (`git cherry`) is not enough: a
 * multi-commit branch collapses to one commit whose patch-id equals the COMBINED diff and no
 * individual commit's.
 *
 * Fails CLOSED everywhere — unreadable history, an empty diff (a branch with no work of its own,
 * which B800 says is never merged), or a scan longer than `maxScan` all return false. A false
 * negative leaves disk behind; a false positive deletes someone's work.
 */
export function squashMergedByPatchId(
  repoRoot,
  tip,
  { masterRef = "origin/master", maxScan = 1000 } = {},
) {
  if (!tip) return false;
  const mergeBase = trySh("git", ["-C", repoRoot, "merge-base", masterRef, tip]);
  if (!mergeBase || mergeBase === tip) return false; // nothing of its own to have been squashed

  // BOTH sides must run the SAME command with the SAME options. Porcelain `git diff` applies
  // rename detection and honours the invoking user's diff config; `diff-tree` is plumbing and
  // does neither, so mixing them meant a squash-merged RENAME never matched and its worktree was
  // never reclaimed. Plumbing on both sides, so the comparison cannot depend on who is running it.
  const ownIds = patchIdsOfDiff(
    repoRoot,
    gitRaw(repoRoot, ["diff-tree", "-p", "--binary", mergeBase, tip]),
  );
  // Exactly one patch is expected. Zero = unreadable, or a branch carrying no change of its own
  // (B800: never merged). Anything else is not a shape this can reason about — fail closed.
  if (ownIds.length !== 1) return false;
  const own = ownIds[0];

  const list = trySh("git", [
    "-C",
    repoRoot,
    "rev-list",
    "--first-parent",
    `${mergeBase}..${masterRef}`,
  ]);
  if (list == null) return false; // unreadable mainline: fail closed
  const shas = list.split("\n").filter(Boolean);
  if (shas.length === 0) return false; // nothing on master since the base: nothing to have squashed
  if (shas.length > maxScan) return false; // pathological range: fail closed rather than churn

  // ONE pass over the range, not two processes per commit: rev-list feeds `diff-tree --stdin`,
  // whose whole stream feeds one `patch-id`. Measured on a 187-commit range this is ~5-8s against
  // ~40s for the per-commit loop, per worktree scanned.
  const diffs = gitRaw(
    repoRoot,
    ["diff-tree", "-p", "--binary", "--stdin"],
    Buffer.from(`${shas.join("\n")}\n`),
  );
  if (!diffs) return false; // unreadable: fail closed
  return patchIdsOfDiff(repoRoot, diffs).includes(own);
}

/**
 * #1732: proof WITHOUT `gh` that every commit of this branch is already on master:
 * `git cherry <master> <tip>` lists each commit not in master's history, `-` when an equivalent
 * patch is upstream and `+` when not. At least one line and no `+` line = merged. This covers what
 * the combined-diff proof cannot: a branch whose commits reached master one by one (cherry-picks,
 * a rebase-merge, or a squash of a branch that later merged master in). Like the patch-id proof it
 * is inference, so it runs only when nothing direct proved the merge, and an OPEN PR vetoes it.
 * Zero lines (a branch with no work of its own, B800) or any failure: false.
 */
export function cherryAllMatched(repoRoot, tip, { masterRef = "origin/master" } = {}) {
  if (!tip) return false;
  const out = trySh("git", ["-C", repoRoot, "cherry", masterRef, tip]);
  if (out == null) return false; // unreadable: fail closed
  const lines = out.split("\n").filter(Boolean);
  return lines.length > 0 && lines.every((line) => line.startsWith("- "));
}

export function mergeEvidence(
  repoRoot,
  branch,
  {
    masterRef = "origin/master",
    ghLookup = ghPrMergedAtTip,
    ghOpenLookup = ghOpenPrAtTip,
    ghClosedLookup = ghClosedPrHeads,
    allowKeptOnOrigin = false, // W-1398: only for a tree the owner listed in --paths
  } = {},
) {
  const none = {
    tipIsAncestor: false,
    tipOnMainline: false,
    prMergedAtTip: false,
    squashPatchId: false,
    cherryMatched: false,
    keptOnOrigin: false,
  };
  if (!branch) return none; // detached HEAD — cannot prove merged
  const tip = branchTip(repoRoot, branch);
  if (!tip) return none;
  let tipIsAncestor = false;
  try {
    execFileSync("git", ["-C", repoRoot, "merge-base", "--is-ancestor", tip, masterRef], {
      stdio: "ignore",
    });
    tipIsAncestor = true;
  } catch {
    tipIsAncestor = false; // not in master by ancestry (squash merges land here)
  }
  const mainline = mainlineCommits(repoRoot, masterRef);
  const tipOnMainline = mainline ? mainline.has(tip) : true; // unreadable mainline: fail closed
  // Ancestry through a merge is already proof; only ask GitHub when it is not.
  const proven = tipIsAncestor && !tipOnMainline;
  const prMergedAtTip = proven ? false : !!ghLookup(repoRoot, branch, tip, masterRef);
  // B748: only when nothing cheaper proved it. The patch-id scan walks master since the merge
  // base, so it must never run on the common already-proven paths. An OPEN PR at this tip vetoes
  // it outright — and the veto is checked FIRST, so a live branch never pays for the scan either.
  // #1732: the same veto and ordering gate the `git cherry` proof, which runs last.
  const openAtTip = !proven && !prMergedAtTip && !!ghOpenLookup(repoRoot, branch, tip);
  const inferenceAllowed = !proven && !prMergedAtTip && !openAtTip;
  const squashPatchId = inferenceAllowed
    ? squashMergedByPatchId(repoRoot, tip, { masterRef })
    : false;
  const cherryMatched =
    inferenceAllowed && !squashPatchId ? cherryAllMatched(repoRoot, tip, { masterRef }) : false;
  const keptOnOrigin =
    allowKeptOnOrigin && !proven && !prMergedAtTip && !squashPatchId && !cherryMatched
      ? keptOnOriginEvidence({
          tip,
          originTip: trySh("git", [
            "-C",
            repoRoot,
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/remotes/origin/${branch}^{commit}`,
          ]),
          closedHeadOids: ghClosedLookup(repoRoot, branch),
          openAtTip,
        })
      : false;
  return {
    tipIsAncestor,
    tipOnMainline,
    prMergedAtTip,
    squashPatchId,
    cherryMatched,
    keptOnOrigin,
  };
}

export function isMergedIntoMaster(repoRoot, branch, opts) {
  return isMergedEvidence(mergeEvidence(repoRoot, branch, opts));
}

/** When this worktree's HEAD last moved (commit, checkout, reset, rebase), from its HEAD reflog. */
export function lastActivityMs(worktreePath) {
  const gitDir = trySh("git", ["-C", worktreePath, "rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return null;
  const log = join(gitDir, "logs", "HEAD");
  return existsSync(log) ? statSync(log).mtimeMs : null;
}

// B819: ignored paths that are build output and safe to lose; any OTHER ignored path (a .env, a
// local-assets folder, a scratch note) is someone's data and makes the worktree "dirty". The one
// local-assets exception (verify's own reports only) is decided on disk in readIgnoredStatus.
const REGENERABLE_IGNORED = [
  /(^|\/)node_modules\/?$/,
  // #1326 review: build output only at the top level or a package root — a source folder that
  // happens to be called `build` (apps/api/src/build/) is someone's code, not output.
  /^((apps|packages)\/[^/]+\/)?(dist|build|coverage)\/?$/,
  /(^|\/)\.next\/?$/,
  /(^|\/)\.turbo\/?$/,
  /(^|\/)\.expo\/?$/,
  /(^|\/)test-output\/?$/,
  /\.tsbuildinfo$/,
  /(^|\/)\.DS_Store$/,
  /^\.campaign\/?$/, // regenerable per its own .gitignore comment
  /(^|\/)next-env\.d\.ts$/, // Next regenerates it
  /^\.husky\/_(\/.*)?$/, // husky regenerates it (git lists its files one by one)
  /^\.claude\/settings\.local\.json$/, // per-machine settings copy of a worktree being removed
  // scripts/lib/mailpit-tls.mjs ensureMailpitTls writes both; scripts/local-env.mjs calls it on every local:up.
  /^docker\/mailpit-tls\/(cert|key)\.pem$/,
  /(^|\/)\.jest-cache\/?$/, // #2671's per-workspace Jest cache; step 7 already deletes its entries
];

// apps/api/scripts/data-questions-report.mjs writes one of these into local-assets/ on every verify.
const VERIFY_REPORT_FILE = /^data-questions-report-\d{4}-\d{2}-\d{2}T[\d-]+Z\.txt$/;

/**
 * Is a tree's local-assets folder only verify's own reports and empty folders (bugs.mjs creates an
 * empty local-assets/docs), so losing it loses nothing? listing: { isLink, entries: [{ name, isFile,
 * isEmptyDir }] } read without following links, or null if unreadable. A linked folder, any link,
 * any other file, a folder holding anything but empty folders, or unknown is someone's data.
 */
export function isRegenerableLocalAssets(listing) {
  if (!listing || listing.isLink) return false;
  return listing.entries.every((e) =>
    e.isFile ? VERIFY_REPORT_FILE.test(e.name) : e.isEmptyDir === true,
  );
}

/** A real folder holding nothing but (nested) empty real folders; any file, link or error: false. */
function isEmptyDirTree(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).every(
      (d) => d.isDirectory() && !d.isSymbolicLink() && isEmptyDirTree(join(dir, d.name)),
    );
  } catch {
    return false;
  }
}

function localAssetsListing(worktreePath) {
  const dir = join(worktreePath, "local-assets");
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return { isLink: true, entries: [] };
    const entries = readdirSync(dir, { withFileTypes: true }).map((d) => ({
      name: d.name,
      isFile: d.isFile(),
      isEmptyDir: d.isDirectory() && !d.isSymbolicLink() && isEmptyDirTree(join(dir, d.name)),
    }));
    return { isLink: false, entries };
  } catch {
    return null;
  }
}

/**
 * A tree's `git status --porcelain` and `--ignored=matching` output, the input of both dirty checks
 * (dirtyFromStatus, classifyIgnoredForAllowList). A local-assets folder that holds only verify
 * reports is dropped from the ignored list; anything else there stays and keeps the tree dirty.
 */
export function readIgnoredStatus(worktreePath) {
  const status = trySh("git", ["-C", worktreePath, "status", "--porcelain"]);
  let ignored = trySh("git", ["-C", worktreePath, "status", "--porcelain", "--ignored=matching"]);
  const inLocalAssets = (l) => /^!! local-assets(\/|$)/.test(l);
  if (ignored != null && ignored.split("\n").some(inLocalAssets)) {
    if (isRegenerableLocalAssets(localAssetsListing(worktreePath))) {
      ignored = ignored
        .split("\n")
        .filter((l) => !inLocalAssets(l))
        .join("\n");
    }
  }
  return { status, ignored };
}

/** Is this worktree dirty, from its `git status --porcelain` (and `--ignored`) output? */
export function dirtyFromStatus(statusOut, ignoredOut) {
  // B819: unknown is unsafe — a failed `git status` (null) is dirty, never clean.
  if (statusOut == null || ignoredOut == null) return true;
  if (statusOut.trim().length > 0) return true;
  return ignoredOut
    .split("\n")
    .filter((l) => l.startsWith("!! "))
    .map((l) => l.slice(3).trim())
    .some((path) => !REGENERABLE_IGNORED.some((re) => re.test(path)));
}

/** What orphanEligible needs, read without following links: a .git entry, the newest mtime. */
function orphanFacts(dir) {
  try {
    const top = lstatSync(dir);
    if (!top.isDirectory()) return { hasGitEntry: false, newestMtimeMs: top.mtimeMs };
    let newest = top.mtimeMs;
    let hasGitEntry = false;
    const stack = [[dir, 0]];
    while (stack.length) {
      const [d, depth] = stack.pop();
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = lstatSync(p);
        if (name === ".git") hasGitEntry = true;
        newest = Math.max(newest, st.mtimeMs);
        if (st.isDirectory() && !st.isSymbolicLink() && depth < 3 && name !== "node_modules") {
          stack.push([p, depth + 1]);
        }
      }
    }
    return { hasGitEntry, newestMtimeMs: newest };
  } catch {
    return { hasGitEntry: false, newestMtimeMs: null }; // unreadable: orphanEligible keeps it
  }
}

function isDirty(worktreePath) {
  const { status, ignored } = readIgnoredStatus(worktreePath);
  return dirtyFromStatus(status, ignored);
}

export function hasUnpushedCommits(worktreePath, branch) {
  if (!branch) return true; // detached — treat as unknown/unsafe
  // Every commit is on origin/master, so nothing can be lost, even after a train deleted the branch's
  // own origin ref. Squash-landed tips are not ancestors and fall through to the checks below.
  // Full ref names: a short name could resolve to a same-named tag, or to a local branch called
  // "origin/master", and read an unpushed tip as pushed.
  if (isAncestorOrSelf(worktreePath, `refs/heads/${branch}`, "refs/remotes/origin/master")) {
    return false;
  }
  // A branch pushed with a bare `git push origin <branch>` records no upstream: compare it with the
  // same-named origin branch instead. Neither one is unknown, treated as unsafe.
  const sameName = `refs/remotes/origin/${branch}`;
  // W-1398: every ref that could hold the tip is asked, and one that does settles it. A lane cut
  // from master keeps origin/master as its upstream, which a squash merge never makes contain it.
  const upstream = trySh("git", [
    "-C",
    worktreePath,
    "rev-parse",
    "--symbolic-full-name",
    `${branch}@{u}`,
  ]);
  const hasSameName = trySh("git", [
    "-C",
    worktreePath,
    "rev-parse",
    "--verify",
    "--quiet",
    sameName,
  ]);
  const holders = [upstream, hasSameName ? sameName : null].filter(Boolean);
  if (holders.length === 0) return true; // no upstream and no origin branch of that name — unsafe
  return holders.every((ref) => {
    const ahead = trySh("git", [
      "-C",
      worktreePath,
      "rev-list",
      "--count",
      `${ref}..refs/heads/${branch}`,
    ]);
    return Number(ahead ?? "1") > 0;
  });
}

function findNodeModulesDirs(worktreePath) {
  const candidates = [join(worktreePath, "node_modules")];
  for (const group of ["apps", "packages"]) {
    const groupDir = join(worktreePath, group);
    if (!existsSync(groupDir)) continue;
    for (const name of readdirSync(groupDir)) {
      candidates.push(join(groupDir, name, "node_modules"));
    }
  }
  return candidates.filter((p) => existsSync(p));
}

// ---------------------------------------------------------------------------
// Plan + execute
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// --paths (2026-10-29): the detached-HEAD proof and the broken-index rule. Both apply ONLY to a
// tree listed in --paths, and both end in removeWorktreePlain (junction unlink + rescan-to-0, then
// a plain `git worktree remove`; never --force, never a recursive delete).
// ---------------------------------------------------------------------------

/**
 * Every merged PR (`number,headRefOid,mergeCommit`), whatever its base, in ONE gh call; null when gh
 * can't answer. Being merged proves nothing by itself: mergedPrCoversTip and the tree proof both
 * require the merge commit on origin/master. A cut-off list only proves fewer trees.
 */
export function ghMergedPrs(repoRoot, run = trySh) {
  const out = run(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "merged",
      "--limit",
      "10000",
      "--json",
      "number,headRefOid,mergeCommit",
    ],
    { cwd: repoRoot, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
  );
  try {
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

/**
 * W-1398: the head shas of every OPEN PR, in ONE gh call; null when gh can't answer (the caller
 * then fails closed). A detached tree whose HEAD is an open PR's head is somebody's live work.
 */
export function ghOpenPrHeads(repoRoot, run = trySh) {
  const out = run(
    "gh",
    ["pr", "list", "--state", "open", "--limit", "1000", "--json", "headRefOid"],
    { cwd: repoRoot, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  try {
    return out ? new Set(JSON.parse(out).map((p) => p.headRefOid)) : null;
  } catch {
    return null;
  }
}

/** tree id -> PR, for every merged PR head present locally (ONE `cat-file --batch-check`). */
export function prHeadTreeMap(repoRoot, prs) {
  const map = new Map();
  const heads = (prs ?? []).filter((p) => p?.headRefOid && p?.mergeCommit?.oid);
  if (heads.length === 0) return map;
  const out = gitRaw(
    repoRoot,
    ["cat-file", "--batch-check=%(objectname)"],
    Buffer.from(`${heads.map((p) => `${p.headRefOid}^{tree}`).join("\n")}\n`),
  );
  if (!out) return map;
  const lines = out.toString("utf8").split("\n");
  // One output line per input line; a missing object prints "<input> missing" and never matches.
  heads.forEach((p, i) => {
    const l = (lines[i] ?? "").trim();
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(l) && !map.has(l)) map.set(l, p);
  });
  return map;
}

/**
 * The detached-HEAD proof. A detached tree has no branch for mergeEvidence, so its HEAD is merged
 * when it is in origin/master, is (or is behind) a merged PR head, has the same tree as a merged PR
 * head (byte-equal), or its combined diff is patch-id-equal to a squash on master. Returns the
 * proof's name, or null: not proven, fail closed.
 */
export function detachedMergeProof(
  repoRoot,
  head,
  {
    prs = null,
    prTrees = null,
    openHeads = null,
    originShas = null,
    masterRef = "origin/master",
  } = {},
) {
  if (!head) return null;
  if (isAncestorOrSelf(repoRoot, head, masterRef)) return "HEAD is in origin/master";
  if (prs && mergedPrCoversTip(repoRoot, head, prs, masterRef)) {
    return "HEAD is a merged PR head (or behind one)";
  }
  const tree = trySh("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${head}^{tree}`]);
  const twin = tree ? prTrees?.get(tree) : null;
  if (twin && isAncestorOrSelf(repoRoot, twin.mergeCommit.oid, masterRef)) {
    return `tree equals merged PR #${twin.number}'s head`;
  }
  if (squashMergedByPatchId(repoRoot, head, { masterRef })) {
    return "patch-id equals a squash on origin/master";
  }
  // W-1398: HEAD is reachable from a branch on origin (a closed PR, a pushed WIP): the commits are
  // kept there, so dropping the tree loses nothing. An open PR at HEAD vetoes it; no answer fails closed.
  if (openHeads && !openHeads.has(head) && headOnLiveOrigin(repoRoot, head, originShas)) {
    return "HEAD is on an origin branch (work kept there)";
  }
  return null;
}

/**
 * The state of a worktree's index: "ok", "missing", "damaged" (git cannot read it), "stale-lock"
 * (an index.lock untouched for RECENT_ACTIVITY_HOURS), "live-lock" (a git command may be running)
 * or "unreadable" (no git dir).
 */
function indexState(worktreePath, nowMs) {
  const gitDir = trySh("git", ["-C", worktreePath, "rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return "unreadable";
  const lock = join(gitDir, "index.lock");
  if (existsSync(lock)) {
    return isRecentlyActive(statSync(lock).mtimeMs, nowMs) ? "live-lock" : "stale-lock";
  }
  if (!existsSync(join(gitDir, "index"))) return "missing";
  // Reads (and checksums) the whole index; prints nothing for a path that cannot exist.
  const read = trySh("git", ["-C", worktreePath, "ls-files", "-s", "--", ".janitor-no-such-path"]);
  return read == null ? "damaged" : "ok";
}

/**
 * W-1398: is HEAD in the history of a ref origin holds RIGHT NOW (ls-remote shas)? The cached
 * refs/remotes outlive a branch deleted on GitHub (--paths does not fetch, fetch.prune is off),
 * so they prove nothing here. No live list: false (fail closed).
 */
export function headOnLiveOrigin(repoRoot, head, originShas) {
  if (!head || !Array.isArray(originShas) || originShas.length === 0) return false;
  if (originShas.includes(head)) return true;
  return (commitsAbove(repoRoot, head, originShas)?.size ?? 0) > 0;
}

function headOnOrigin(repoRoot, head) {
  return (
    !!head &&
    !!trySh("git", [
      "-C",
      repoRoot,
      "for-each-ref",
      "--contains",
      head,
      "--count=1",
      "--format=%(refname)",
      "refs/remotes/origin",
    ])?.trim()
  );
}

function headAndPlace(repoRoot, worktreePath) {
  const head = trySh("git", ["-C", worktreePath, "rev-parse", "--verify", "--quiet", "HEAD"]);
  const inMaster = isAncestorOrSelf(repoRoot, head, "origin/master");
  return { head, inMaster, onOrigin: headOnOrigin(repoRoot, head) };
}

function linkReason(linkedFrom) {
  if (linkedFrom === null) return "link scan of the other trees failed (unreadable)";
  if (linkedFrom.length > 0)
    return `other trees link into it (${linkedFrom.length}, e.g. ${linkedFrom[0]})`;
  return null;
}

/** A LISTED tree whose index is missing/damaged or has a stale lock: no status can be read, so HEAD decides. */
function brokenIndexVerdict(repoRoot, wt, idx, { nowMs, linkedFrom }) {
  if (idx === "live-lock")
    return {
      reason: `index.lock touched in the last ${RECENT_ACTIVITY_HOURS}h: a git command may be running`,
    };
  if (idx === "unreadable") return { reason: "no readable git dir" };
  const { head, inMaster, onOrigin } = headAndPlace(repoRoot, wt.path);
  if (!head) return { reason: `index ${idx} and HEAD unreadable` };
  if (!inMaster && !onOrigin)
    return {
      reason: `index ${idx} and HEAD ${head.slice(0, 9)} is neither on origin nor in master`,
    };
  if (isRecentlyActive(lastActivityMs(wt.path), nowMs))
    return {
      reason: `index ${idx}, but HEAD moved in the last ${RECENT_ACTIVITY_HOURS}h (or unknown)`,
    };
  const lr = linkReason(linkedFrom);
  if (lr) return { reason: lr };
  if (idx === "stale-lock") {
    // A stale lock leaves `git status` readable, so it gets the same clean + ignored-path checks
    // as a detached tree (an ignored .env is someone's data), and execute() re-runs them.
    const bad = ignoredStateReason(allowListIgnoredState(wt.path));
    if (bad) return { reason: `stale index.lock, ${bad}` };
    return { action: { brokenIndex: idx, head, strictIgnored: true } };
  }
  return { action: { brokenIndex: idx, head } };
}

/** Why an allow-list ignored state blocks removal, or null: unreadable/dirty, blockers or salvage. */
function ignoredStateReason(ign) {
  if (ign.dirty) return "uncommitted changes (or unreadable status)";
  const kept = [...ign.blockers, ...ign.salvage];
  if (kept.length === 0) return null;
  return `non-regenerable ignored path(s): ${kept.slice(0, 5).join(", ")}${kept.length > 5 ? ` (+${kept.length - 5})` : ""}`;
}

/** A LISTED detached tree: clean, no non-regenerable ignored files, idle, nothing links in, and proven merged. */
function detachedVerdict(repoRoot, wt, { nowMs, linkedFrom, prs, prTrees, openHeads, originShas }) {
  const bad = ignoredStateReason(allowListIgnoredState(wt.path));
  if (bad) return { reason: bad };
  if (isRecentlyActive(lastActivityMs(wt.path), nowMs))
    return { reason: `HEAD moved in the last ${RECENT_ACTIVITY_HOURS}h (or unknown)` };
  const lr = linkReason(linkedFrom);
  if (lr) return { reason: lr };
  const head = trySh("git", ["-C", wt.path, "rev-parse", "--verify", "--quiet", "HEAD"]);
  const proof = detachedMergeProof(repoRoot, head, { prs, prTrees, openHeads, originShas });
  if (!proof) {
    return {
      reason:
        "detached HEAD not merged: not in origin/master, not a merged PR head by sha, tree or patch-id",
    };
  }
  return { action: { detachedProof: proof, strictIgnored: true, head } };
}

export function buildPlan(repoRoot, mainCheckoutPath, worktreesRoot, opts = {}) {
  const worktrees = listWorktrees(repoRoot);
  const actions = [];
  const skipped = [];
  const nowMs = Date.now();
  // --only without a step 1-3 asks nothing about any tree.
  const only = opts.only ?? null;
  const wantTrees = !only || [...WORKTREE_STEPS].some((s) => only.has(s));
  // Row 719: ONE scan of every tree's node_modules links, reused for each candidate below.
  const linkScan = wantTrees ? scanLinkTargets(worktrees.map((w) => w.path)) : null;
  // --paths: only a LISTED tree may use the detached-HEAD proof or the broken-index rule.
  const paths = opts.paths ?? null;
  const isListed = (p) => !!paths && paths.some((x) => samePath(p, x, isWindows()));
  let prs = opts.prs; // merged PRs, fetched once and only when a listed detached tree needs them
  let prTrees = null;
  let openHeads = opts.openHeads; // open PR heads (W-1398), same lazy rule as prs
  let originShas = opts.originShas; // live ls-remote shas (W-1398); null = unlistable, fail closed
  const proofInputs = () => {
    if (originShas === undefined) originShas = listOriginShas(repoRoot);
    if (openHeads === undefined) openHeads = ghOpenPrHeads(repoRoot);
    if (prs === undefined) prs = ghMergedPrs(repoRoot);
    if (prTrees === null) prTrees = prHeadTreeMap(repoRoot, prs);
    return { prs, prTrees, openHeads, originShas };
  };
  if (paths) {
    for (const p of paths) {
      if (!worktrees.some((w) => samePath(w.path, p, isWindows()))) {
        skipped.push({ worktree: p, branch: null, reason: "--paths: not a registered worktree" });
      }
    }
  }

  // --paths acts only on listed trees, so only they are evaluated (each one costs git calls). The
  // link scan above still covers EVERY tree: a link from an unlisted one must protect a listed one.
  const listedOnly = !!paths && !opts.reportUnlisted;
  let candidates = listedOnly ? worktrees.filter((w) => isListed(w.path)) : worktrees;
  if (!wantTrees) {
    candidates = [];
    skipped.push({
      worktree: "(all)",
      branch: "-",
      reason: `${worktrees.length} trees: not evaluated, nor orphan dirs (--only has no step 1-3)`,
    });
  } else if (listedOnly) {
    skipped.push({
      worktree: "(unlisted)",
      branch: "-",
      reason: `${worktrees.length - candidates.length} tree(s) not in --paths: not evaluated, nor orphan dirs, proofs or caches (--report-unlisted reports them)`,
    });
  }

  for (const wt of candidates) {
    const name = wt.path.split(/[\\/]/).pop();
    const isMainCheckout = resolve(wt.path) === resolve(mainCheckoutPath);
    const plainCandidate = !isMainCheckout && !wt.locked && !isProtectedWorktreeName(name);
    if (plainCandidate && isListed(wt.path)) {
      const linkedFrom = linkedIntoBy(
        wt.path,
        worktrees.map((w) => w.path),
        linkScan,
      );
      const idx = indexState(wt.path, nowMs);
      const v =
        idx !== "ok"
          ? brokenIndexVerdict(repoRoot, wt, idx, { nowMs, linkedFrom })
          : !wt.branch
            ? detachedVerdict(repoRoot, wt, { nowMs, linkedFrom, ...proofInputs() })
            : null;
      if (v) {
        if (v.action)
          actions.push({
            step: 2,
            kind: "worktree",
            target: wt.path,
            worktree: name,
            worktreePath: wt.path,
            plain: true,
            ...v.action,
          });
        else skipped.push({ worktree: name, branch: wt.branch, reason: `--paths: ${v.reason}` });
        continue;
      }
    }
    if (plainCandidate && !wt.branch) {
      skipped.push({
        worktree: name,
        branch: null,
        reason: "detached HEAD: acted on only when listed in --paths (the detached-HEAD proof)",
      });
      continue;
    }
    // The patch-id scan walks master's first-parent chain, so it is the most expensive question
    // asked here. classifyWorktree already returns "skip" for a locked, protected-name or
    // protected-branch worktree BEFORE it ever consults isMerged — so computing it for one is
    // pure cost with no effect on the verdict. `null` records "not asked", and reads as falsy at
    // the `!isMerged` branch those cases never reach.
    const skippedBeforeMerge =
      !!wt.locked || isProtectedWorktreeName(name) || isProtectedBranch(wt.branch);
    const evidence =
      isMainCheckout || skippedBeforeMerge
        ? null
        : mergeEvidence(repoRoot, wt.branch, { allowKeptOnOrigin: isListed(wt.path) });
    const isMerged = isMainCheckout ? true : evidence ? isMergedEvidence(evidence) : null;
    const info = {
      name,
      branch: wt.branch,
      isMainCheckout,
      isMerged,
      isLocked: !!wt.locked,
      isDirty: isMainCheckout ? false : isDirty(wt.path),
      isRecent: isMainCheckout ? false : isRecentlyActive(lastActivityMs(wt.path), nowMs),
      hasUnpushed: isMainCheckout
        ? false
        : unpushedAfterEvidence(hasUnpushedCommits(wt.path, wt.branch), evidence),
      // Row 719: only worth scanning for a tree that would otherwise be cleared.
      linkedFrom:
        isMainCheckout || !isMerged
          ? []
          : linkedIntoBy(
              wt.path,
              worktrees.map((w) => w.path),
              linkScan,
            ),
    };
    const verdict = classifyWorktree(info);
    if (verdict.nodeModules === "clear") {
      for (const nm of findNodeModulesDirs(wt.path)) {
        actions.push({
          step: 1,
          kind: "node_modules",
          target: nm,
          worktree: name,
          worktreePath: wt.path,
        });
      }
    }
    if (verdict.worktree === "remove") {
      // #1346: worktreePath, so execute()'s delete-time dirty re-check covers the DESTRUCTIVE
      // removal too, not only the node_modules clear (a worktree action without it skipped the
      // re-check entirely).
      actions.push({
        step: 2,
        kind: "worktree",
        target: wt.path,
        worktree: name,
        worktreePath: wt.path,
      });
    }
    if (verdict.nodeModules === "skip" || verdict.worktree === "skip") {
      skipped.push({ worktree: name, branch: wt.branch, reason: verdict.reason });
    }
  }
  if (listedOnly) return { actions, skipped };

  if (wantTrees && existsSync(worktreesRoot)) {
    const listedPaths = worktrees.map((w) => w.path);
    const dirNames = readdirSync(worktreesRoot);
    for (const orphan of findOrphanWorktreeDirs(listedPaths, dirNames, worktreesRoot)) {
      const target = join(worktreesRoot, orphan);
      // Orphan detection is directories only. A stray FILE (a .log, a .patch, a jest summary
      // json) is not a worktree candidate at all — it gets its own action kind, never
      // "orphan-dir", so the executor never runs a directory rmdir on a plain file. lstat, never
      // follow: a symlink/junction entry is reported only, and is never auto-classified as a
      // "stray file" either — it could be someone's checkout linked in from elsewhere.
      let st;
      try {
        st = lstatSync(target);
      } catch {
        continue; // vanished between the readdir above and this lstat
      }
      if (st.isSymbolicLink()) {
        skipped.push({
          worktree: orphan,
          branch: null,
          reason: "orphan entry is a symlink/junction — reported only, never touched",
        });
        continue;
      }
      if (!st.isDirectory()) {
        // Same recent-activity guard as an orphan dir: a log/patch someone is still writing stays.
        if (orphanEligible({ ...orphanFacts(target), nowMs })) {
          actions.push({ step: 3, kind: "stray-file", target });
        } else {
          skipped.push({
            worktree: orphan,
            branch: null,
            reason: `stray file touched in the last ${RECENT_ACTIVITY_HOURS}h (or unreadable) — never touched`,
          });
        }
        continue;
      }
      const facts = orphanFacts(target);
      const orphanLinks = linkedIntoBy(target, listedPaths, linkScan);
      if (orphanLinks === null || orphanLinks.length > 0) {
        skipped.push({
          worktree: orphan,
          branch: null,
          reason:
            orphanLinks === null
              ? "link scan of the worktrees failed (unreadable) — never touched"
              : `other trees link into it (${orphanLinks.length}, e.g. ${orphanLinks[0]}) — never touched`,
        });
        continue;
      }
      if (orphanEligible({ ...facts, nowMs })) {
        actions.push({ step: 3, kind: "orphan-dir", target });
      } else {
        skipped.push({
          worktree: orphan,
          branch: null,
          reason: facts.hasGitEntry
            ? "orphan dir holds a .git entry — never touched"
            : `orphan dir touched in the last ${RECENT_ACTIVITY_HOURS}h (or unreadable) — never touched`,
        });
      }
    }
  }

  actions.push({ step: 4, kind: "docker-build-cache" });
  actions.push({ step: 5, kind: "npm-cache" });

  const now = Date.now();
  for (const sub of ["local-assets/proofs", "local-assets/handoff"]) {
    const dir = join(mainCheckoutPath, sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory() && isStaleByAge(st.mtimeMs, now)) {
        actions.push({ step: 6, kind: "stale-proof-dir", target: full });
      }
    }
  }

  // #2671: Jest caches. The legacy SHARED default cache in the OS temp dir (every verify from a new
  // worktree path re-keyed it; it reached 8 GB) and each worktree's per-workspace `.jest-cache`.
  // Only entries untouched for JEST_CACHE_AGE_DAYS go; a live run's recent entries stay.
  if (!only || only.has(7)) {
    actions.push(
      ...planJestCacheActions(
        jestCacheRoots(worktrees.map((w) => w.path).concat(mainCheckoutPath)),
        now,
      ),
    );
  }

  return { actions, skipped };
}

/**
 * #2671: the step-7 actions for these Jest cache roots: one per direct entry untouched for
 * JEST_CACHE_AGE_DAYS. A symlink entry is never planned and never followed for its age (its target
 * could be anywhere); a real directory's age is its own and its direct children's newest lstat mtime.
 */
export function planJestCacheActions(roots, nowMs) {
  const actions = [];
  for (const root of roots) {
    const entries = [];
    for (const name of safeReaddir(root)) {
      const full = join(root, name);
      const m = newestMtimeMs(full);
      if (m != null) entries.push({ path: full, mtimeMs: m });
    }
    for (const target of staleJestCacheEntries(entries, nowMs)) {
      actions.push({ step: 7, kind: "jest-cache", target, root });
    }
  }
  return actions;
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** An entry's newest mtime: itself, or for a directory the newest of it and its direct children. */
function newestMtimeMs(p) {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return null; // never follow a link out of a cache dir
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    for (const child of safeReaddir(p)) {
      try {
        newest = Math.max(newest, lstatSync(join(p, child)).mtimeMs);
      } catch {
        /* vanished mid-scan */
      }
    }
  }
  return newest;
}

/** #2671: the Jest cache roots to sweep: the OS-temp shared caches and every worktree's per-workspace ones. */
function jestCacheRoots(worktreePaths) {
  const roots = new Set();
  const temps = new Set(
    [tmpdir(), "/tmp", "/private/tmp"].filter(existsSync).map((t) => realOr(t)),
  );
  for (const t of temps)
    for (const name of safeReaddir(t))
      if (isJestCacheDirName(name) && statSafeIsDir(join(t, name))) roots.add(join(t, name));
  for (const wt of new Set(worktreePaths)) {
    for (const group of ["apps", "packages"]) {
      for (const ws of safeReaddir(join(wt, group))) {
        const dir = join(wt, group, ws, WORKTREE_JEST_CACHE_DIR);
        if (statSafeIsDir(dir)) roots.add(dir);
      }
    }
  }
  return [...roots];
}

function statSafeIsDir(p) {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function describeAction(a) {
  switch (a.kind) {
    case "node_modules":
      return `[1] clear node_modules — ${a.target} (worktree ${a.worktree}, merged)`;
    case "worktree":
      if (a.brokenIndex) {
        return `[2] remove whole worktree — ${a.target} (--paths: index ${a.brokenIndex}, HEAD ${a.head.slice(0, 9)} on origin or in master, idle; plain remove, never forced)`;
      }
      if (a.detachedProof) {
        return `[2] remove whole worktree — ${a.target} (--paths: detached, ${a.detachedProof}; clean, idle; plain remove, never forced)`;
      }
      if (a.plain && !a.allowListed) {
        return `[2] remove whole worktree — ${a.target} (--paths: merged, clean, idle, pushed; plain remove, never forced)`;
      }
      return a.allowListed
        ? `[2] remove whole worktree — ${a.target} (allow-listed: clean, on origin, idle 24h+${a.salvage?.length ? `; would first move ${a.salvage.length} local-assets path(s) to ${a.salvageRoot}` : ""})`
        : `[2] remove whole worktree — ${a.target} (merged, clean, idle, pushed)`;
    case "orphan-dir":
      return `[3] remove orphan worktree dir — ${a.target} (not listed by git worktree)`;
    case "stray-file":
      return `[3] remove stray file — ${a.target} (not a directory; found under .claude/worktrees)`;
    case "docker-build-cache":
      return `[4] docker builder prune -a -f (build cache only, never volumes/system)`;
    case "npm-cache":
      return `[5] npm cache clean --force`;
    case "stale-proof-dir":
      return `[6] remove stale proof/handoff dir — ${a.target} (older than ${STALE_PROOF_AGE_DAYS}d)`;
    case "jest-cache":
      return `[7] remove stale Jest cache entry — ${a.target} (untouched ${JEST_CACHE_AGE_DAYS}d+)`;
    default:
      return `[?] ${a.kind}`;
  }
}

/** The real OS/git calls execute() uses; the self-test injects fakes instead. */
export const EXECUTE_DEPS = {
  refuseDelete: (target, opts) => refuseDelete(target, resolveRepoContext(), opts),
  // #2671: the Jest-cache guard (the B815 guard only allows the repo's own trees).
  refuseJestCacheDelete: (target, root) =>
    jestCacheDeleteRefusal(realOr(target), [realOr(root)], { caseInsensitive: isWindows() }),
  isDirty: (worktreePath) => isDirty(worktreePath),
  isDirtyAllowList: (worktreePath) => {
    const s = allowListIgnoredState(worktreePath);
    return s.dirty || s.blockers.length > 0 || s.salvage.length > 0;
  },
  salvage: (a) => salvageIgnored(a.worktreePath, a.worktree, a.salvage, a.salvageRoot),
  removeTree: (t) => safeRemoveTree(t),
  // Before a whole-tree removal or node_modules clear: a running process that names the tree (the
  // list is read once, at the first removal of the run), then the rename probe (see probeTreeInUse).
  processUse: (t) => processUseRefusal((runProcessPaths ??= { list: listProcessPaths() }).list, t),
  probeTree: (t) => probeTreeInUse(t),
  removeWorktree: (t) => {
    const { repoRoot } = resolveRepoContext();
    removeWorktreeSafely(t, {
      git: (...args) => trySh("git", ["-C", repoRoot, ...args]),
      unlinkLinksWithin,
      exists: pathPresent,
      removeTree: safeRemoveTree,
    });
  },
  removeWorktreePlain: (t) => {
    const { repoRoot } = resolveRepoContext();
    removeWorktreePlain(t, {
      git: (...args) => gitReport(repoRoot, args),
      unlinkLinksWithin,
      exists: pathPresent,
    });
  },
  headOf: (p) => trySh("git", ["-C", p, "rev-parse", "--verify", "--quiet", "HEAD"]),
  run: (cmd, args) => trySh(cmd, args),
  removeFile: (t) => unlinkSync(t),
  // A plain file (not a directory, not a link): lstat, so a link is never followed.
  isPlainFile: (t) => {
    try {
      const st = lstatSync(t);
      return !st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  },
  log: (m) => console.log(m),
};

/**
 * Carry out one planned action. Every delete passes the B815 containment guard first; a refusal
 * skips the action, loudly. A whole worktree goes through removeWorktreeSafely (B817: links first).
 */
export function execute(a, deps = EXECUTE_DEPS) {
  if (
    ["node_modules", "orphan-dir", "stale-proof-dir", "worktree", "stray-file"].includes(a.kind)
  ) {
    const why = deps.refuseDelete(a.target, { kind: a.kind, worktreePath: a.worktreePath });
    if (why) {
      deps.log(`   REFUSED, skipped: ${a.target} (${why})`);
      return "refused";
    }
    // Before ANYTHING under the tree is touched (salvage, link unlink, git, rmdir): a running
    // process that names it, then the rename probe for one that only holds its cwd. A plain
    // `git worktree remove` that fails half way has already emptied files by then (review-a, #4049).
    if (a.kind === "worktree" || a.kind === "node_modules") {
      const tree = a.kind === "worktree" ? a.target : a.worktreePath;
      const held = tree ? (deps.processUse?.(tree) ?? deps.probeTree?.(tree)) : null;
      if (held) {
        deps.log(`   REFUSED, skipped: ${a.target} (${held})`);
        return "refused";
      }
    }
    // B748: the plan (isDirty) is computed once; execute() may run later, or be reordered by a
    // caller. Re-verify RIGHT BEFORE deleting anything under a worktree — a worktree going dirty
    // between plan and execute must never lose uncommitted work to a clear/remove that was
    // decided when it still looked clean.
    if (a.allowListed && a.salvage?.length > 0) {
      // Allow-list mode: move local-assets aside first (never delete); failure skips the worktree.
      const moved = deps.salvage(a);
      if (!moved.ok) {
        deps.log(`   SKIPPED: ${a.target} (${moved.reason})`);
        return "skipped";
      }
    }
    const dirtyNow = a.allowListed || a.strictIgnored ? deps.isDirtyAllowList : deps.isDirty;
    // A broken index: the HEAD the plan proved must still be HEAD. A missing/damaged index has no
    // status to re-read; a stale lock does (strictIgnored), so it is re-checked like any other tree.
    if (a.brokenIndex && deps.headOf(a.worktreePath) !== a.head) {
      deps.log(`   REFUSED, skipped: ${a.target} (HEAD moved since the plan was built)`);
      return "refused";
    }
    if ((!a.brokenIndex || a.strictIgnored) && a.worktreePath && dirtyNow(a.worktreePath)) {
      deps.log(`   REFUSED, skipped: ${a.target} (worktree went dirty since the plan was built)`);
      return "refused";
    }
  }
  if (a.kind === "jest-cache") {
    const why = deps.refuseJestCacheDelete(a.target, a.root);
    if (why) {
      deps.log(`   REFUSED, skipped: ${a.target} (${why})`);
      return "refused";
    }
    // Jest writes plain FILES into its cache roots too (haste-map-*, jest-transform-cache-*, perf-cache-*), and
    // `cmd /c rmdir /s /q <file>` fails ("The directory name is invalid"), so a file is unlinked and only a
    // directory goes through removeTree. The guard above and the age plan are the same for both.
    if (deps.isPlainFile?.(a.target)) {
      try {
        deps.removeFile(a.target);
      } catch (err) {
        // A locked/in-use cache file is a reported skip, never a failed run (exit 1), like a stray file.
        deps.log(`   SKIPPED Jest cache file ${a.target}: ${err.message}`);
        return "skipped";
      }
      return "done";
    }
    deps.removeTree(a.target);
    return "done";
  }
  switch (a.kind) {
    case "node_modules":
    case "orphan-dir":
    case "stale-proof-dir":
      deps.removeTree(a.target);
      return "done";
    case "stray-file":
      try {
        deps.removeFile(a.target);
      } catch (err) {
        // A locked/in-use stray file is a reported skip, never a failed run (exit 1).
        deps.log(`   SKIPPED stray file ${a.target}: ${err.message}`);
        return "skipped";
      }
      return "done";
    case "worktree":
      if (a.plain) deps.removeWorktreePlain(a.target);
      else deps.removeWorktree(a.target);
      return "done";
    case "docker-build-cache":
      deps.run("docker", ["builder", "prune", "-a", "-f"]);
      return "done";
    case "npm-cache":
      deps.run("npm", ["cache", "clean", "--force"]);
      return "done";
    default:
      throw new Error(`unknown janitor action kind: ${a.kind}`);
  }
}

/**
 * Run every planned action in apply mode. Each action is isolated: a thrown error (an OS-level
 * failure like a directory rmdir on a plain file, or a fail-closed refusal that throws instead of
 * returning) is caught, logged as `FAILED <kind> <target>: <message>`, and recorded — the loop
 * always continues to the next action. One bad action must never stop the docker/npm/proof
 * cleanup that follows it. Stops early once the free-space target is met. Returns
 * { ran, failed: [{ action, message }] }; deps are injectable so the self-test never touches real
 * disk/OS.
 */
export function applyActions(actions, target, deps = {}) {
  const {
    getFreeSpaceGb: freeSpace = getFreeSpaceGb,
    execute: doExecute = execute,
    log = (m) => console.log(m),
  } = deps;
  const failed = [];
  let ran = 0;
  let stopped = null;
  for (const a of actions) {
    const free = freeSpace();
    if (meetsThreshold(free, target)) {
      log(`\nTarget reached (${free.toFixed(1)} GB >= ${target} GB) — stopping early.`);
      break;
    }
    log(`→ ${describeAction(a)}`);
    ran++;
    try {
      doExecute(a);
    } catch (err) {
      log(`   FAILED ${a.kind} ${a.target ?? ""}: ${err.message}`);
      failed.push({ action: a, message: err.message });
      if (err instanceof ProbeStuckError) {
        // A tree is sitting under the probe name: nothing else runs until a person has looked.
        stopped = `RUN STOPPED: ${err.message}`;
        log(`\n${stopped}`);
        break;
      }
    }
  }
  if (failed.length) {
    log(`\n${failed.length} of ${ran} action(s) failed.`);
  }
  return { ran, failed, stopped };
}

// ---------------------------------------------------------------------------
// --allow-list <file>: report-first removal of LISTED worktrees that classifyWorktree refuses
// only because the branch is detached / unproven. Qualification is per-worktree and fail-closed;
// removal reuses the existing "worktree" action (execute -> refuseDelete -> removeWorktreeSafely:
// unlink every junction first, remove, prune). There is no second delete loop.
// ---------------------------------------------------------------------------

/** Paths from an allow-list file: column 1 of each line (`|` or tab separated); # and blanks skipped. */
export function parseAllowList(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/[|\t]/)[0].trim())
    .filter(Boolean);
}

/**
 * Does a LISTED worktree qualify for removal? Every condition must hold; unknown is a refusal.
 * info: { name, isMainCheckout, isLocked, isDirty, onOrigin, headMs, indexMs, nowMs, linkedFrom }
 * Returns { ok, reason }.
 */
// Allow-list mode only: ignored dirs that are regenerable caches, at any depth.
const ALLOW_LIST_CACHE_DIRS = [
  ".jest-cache",
  ".turbo",
  ".next",
  "test-results",
  "playwright-report",
  ".expo",
  "node_modules",
];
// dist/build/coverage are NOT here: they stay anchored to the top level / a package root via
// REGENERABLE_IGNORED (#1326), so a source folder like apps/api/src/build/ still blocks.
const SALVAGE_PREFIX = "local-assets/";

/**
 * Sort a worktree's `git status` output for allow-list mode. Tracked/untracked changes (or an
 * unreadable status) are `dirty`; ignored paths are cache (removable), salvage (local-assets/,
 * moved aside first, never deleted) or blockers (anything else, named in the report).
 */
export function classifyIgnoredForAllowList(statusOut, ignoredOut) {
  if (statusOut == null || ignoredOut == null) return { dirty: true, salvage: [], blockers: [] };
  const dirty = statusOut.trim().length > 0;
  const salvage = [];
  const blockers = [];
  for (const raw of ignoredOut.split("\n")) {
    if (!raw.startsWith("!! ")) continue;
    const path = raw.slice(3).trim();
    const bare = path.replace(/\/$/, "");
    if (
      REGENERABLE_IGNORED.some((re) => re.test(path)) ||
      bare.split("/").some((seg) => ALLOW_LIST_CACHE_DIRS.includes(seg))
    ) {
      continue;
    }
    if ((path + (path.endsWith("/") ? "" : "/")).startsWith(SALVAGE_PREFIX)) salvage.push(path);
    else blockers.push(path);
  }
  return { dirty, salvage, blockers };
}

function allowListIgnoredState(worktreePath) {
  const { status, ignored } = readIgnoredStatus(worktreePath);
  return classifyIgnoredForAllowList(status, ignored);
}

/**
 * Move each salvage path to <salvageRoot>/<worktree>/<same relative path>. A rename (no link is
 * followed, nothing copied or deleted); an existing destination or any failure aborts, returning
 * { ok:false, reason } so the caller skips the worktree. Nothing in local-assets is ever removed.
 */
export function salvageIgnored(worktreePath, name, paths, salvageRoot, fs = SALVAGE_FS) {
  const base = join(salvageRoot, name);
  try {
    for (const rel of paths) {
      const from = join(worktreePath, rel);
      const to = join(base, rel.replace(/\/$/, ""));
      if (!fs.exists(from)) continue;
      if (fs.exists(to)) return { ok: false, reason: `salvage target exists: ${to}` };
      fs.mkdirp(dirname(to));
      fs.rename(from, to);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `salvage move failed: ${err.message}` };
  }
}
const SALVAGE_FS = {
  exists: (p) => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  },
  mkdirp: (p) => mkdirSync(p, { recursive: true }),
  rename: (a, b) => renameSync(a, b),
};

export function allowListVerdict(info) {
  const { name, isMainCheckout, isLocked, isDirty, onOrigin, headMs, indexMs, nowMs } = info;
  const no = (reason) => ({ ok: false, reason });
  if (isMainCheckout) return no("main checkout");
  if (isProtectedWorktreeName(name)) return no("protected worktree");
  if (isLocked) return no("locked worktree");
  if (isDirty) {
    const b = info.blockers ?? [];
    return no(
      b.length > 0
        ? `non-regenerable ignored path(s): ${b.slice(0, 5).join(", ")}${b.length > 5 ? ` (+${b.length - 5})` : ""}`
        : "uncommitted or non-build ignored files",
    );
  }
  if (!onOrigin) return no("HEAD is not reachable from any origin/* ref");
  if (isRecentlyActive(headMs, nowMs) || isRecentlyActive(indexMs, nowMs)) {
    return no(`HEAD or index touched in the last ${RECENT_ACTIVITY_HOURS}h (or unknown)`);
  }
  if (info.linkedFrom === null || (info.linkedFrom ?? []).length > 0) {
    return no("another tree links into it (or the link scan failed)");
  }
  return { ok: true, reason: "listed, clean, on origin, idle" };
}

/** mtime of the worktree's index file; null when unreadable (counts as recent). */
function indexMtimeMs(worktreePath) {
  const gitDir = trySh("git", ["-C", worktreePath, "rev-parse", "--absolute-git-dir"]);
  const f = gitDir && join(gitDir, "index");
  return f && existsSync(f) ? statSync(f).mtimeMs : null;
}

/** Path equality; case-insensitive on Windows, so C:/X and c:/x are the same checkout. */
export function samePath(a, b, caseInsensitive) {
  const k = (p) => (caseInsensitive ? resolve(p).toLowerCase() : resolve(p));
  return k(a) === k(b);
}

/** Plan removals for the allow-listed paths. Returns { actions, skipped }; deletes nothing. */
export function buildAllowListActions(repoRoot, mainCheckoutPath, listPaths) {
  trySh("git", ["-C", repoRoot, "fetch", "origin"]);
  const worktrees = listWorktrees(repoRoot);
  const key = (p) => (isWindows() ? resolve(p).toLowerCase() : resolve(p));
  const byPath = new Map(worktrees.map((w) => [key(w.path), w]));
  const linkScan = scanLinkTargets(worktrees.map((w) => w.path));
  const nowMs = Date.now();
  const actions = [];
  const skipped = [];
  for (const listed of new Set(listPaths.map(key))) {
    const wt = byPath.get(listed);
    if (!wt) {
      skipped.push({
        worktree: listed,
        branch: null,
        reason: "allow-list: not a registered worktree",
      });
      continue;
    }
    const name = wt.path.split(/[\/]/).pop();
    const head = trySh("git", ["-C", wt.path, "rev-parse", "HEAD"])?.trim();
    const onOrigin =
      !!head &&
      !!trySh("git", [
        "-C",
        repoRoot,
        "for-each-ref",
        "--contains",
        head,
        "--count=1",
        "--format=%(refname)",
        "refs/remotes/origin",
      ])?.trim();
    const isMainCheckout = samePath(wt.path, mainCheckoutPath, isWindows());
    const ign = isMainCheckout
      ? { dirty: false, salvage: [], blockers: [] }
      : allowListIgnoredState(wt.path);
    const v = allowListVerdict({
      name,
      isMainCheckout,
      isLocked: !!wt.locked,
      isDirty: ign.dirty || ign.blockers.length > 0,
      blockers: ign.blockers,
      onOrigin,
      headMs: lastActivityMs(wt.path),
      indexMs: indexMtimeMs(wt.path),
      nowMs,
      linkedFrom: linkedIntoBy(
        wt.path,
        worktrees.map((w) => w.path),
        linkScan,
      ),
    });
    if (v.ok) {
      actions.push({
        step: 2,
        kind: "worktree",
        target: wt.path,
        worktree: name,
        worktreePath: wt.path,
        allowListed: true,
        salvage: ign.salvage,
        salvageRoot: join(mainCheckoutPath, "local-assets", "worktree-salvage"),
      });
    } else {
      skipped.push({ worktree: name, branch: wt.branch, reason: `allow-list: ${v.reason}` });
    }
  }
  return { actions, skipped };
}

// ---------------------------------------------------------------------------
// The rename probe: the in-use check that needs no process list. A tree with a process whose cwd
// is inside it (an idle shell, `node dist/main.js` run from the tree) shows nothing in a Windows
// command line, but Windows refuses to rename a folder something holds. So immediately before a
// tree is cleared or removed, its root is renamed to a fixed name beside it and straight back:
// any failure to rename AWAY means it is in use (refuse that tree, move on). Failing to rename
// BACK leaves the tree under the probe name, which is the one case that stops the whole run.
// ---------------------------------------------------------------------------

export const PROBE_SUFFIX = ".janitor-probe";

/** A rename-back failure: the tree is under its probe name. Stops the run; never swallowed. */
export class ProbeStuckError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProbeStuckError";
  }
}

export function probeNameFor(tree) {
  return resolve(tree) + PROBE_SUFFIX;
}

/**
 * Probe one tree. Returns null when nothing holds it, or the refusal reason when it is in use (or
 * its probe name is already taken). Throws ProbeStuckError when the tree was renamed away but could
 * not be renamed back: the message names both paths so a person can finish the job by hand.
 */
export function probeTreeInUse(tree, { rename = renameSync, exists = pathPresent } = {}) {
  const from = resolve(tree);
  const probe = probeNameFor(tree);
  if (exists(probe))
    return `leftover probe ${probe} exists beside it; inspect it before anything runs`;
  try {
    rename(from, probe);
  } catch (err) {
    return `in use: it cannot be renamed (${err?.code ?? err?.message})`;
  }
  try {
    rename(probe, from);
  } catch (err) {
    throw new ProbeStuckError(
      `the tree ${from} is now at ${probe} and could not be renamed back ` +
        `(${err?.code ?? err?.message}). Rename it back by hand: ${probe} -> ${from}`,
    );
  }
  return null;
}

/** Probe names still present beside any of `trees` (a run died between its two renames). */
export function leftoverProbes(trees, { exists = pathPresent } = {}) {
  return [...new Set(trees.map(probeNameFor))].filter((p) => exists(p));
}

/** Remove a whole worktree, with its OS/git calls injected (testable anywhere). */
export function removeWorktreeSafely(
  target,
  { git, unlinkLinksWithin: unlinkLinks, exists, removeTree },
) {
  // B817: git's own recursive delete (Git for Windows) can follow a junction into its target, so
  // every link inside the worktree is unlinked FIRST; git then only ever sees plain files.
  unlinkLinks(target);
  git("worktree", "remove", "--force", target);
  if (exists(target)) removeTree(target); // Windows file-lock leftover
  git("worktree", "prune");
}

/**
 * --paths removal: every link inside the tree unlinked and PROVEN gone (unlinkLinksWithin: the
 * junction unlink + rescan-to-0), then a PLAIN `git worktree remove`. Never --force and no
 * recursive-delete fallback: a tree git refuses stays where it is, and the refusal is thrown so
 * applyActions reports it as FAILED.
 */
export function removeWorktreePlain(target, { git, unlinkLinksWithin: unlinkLinks, exists }) {
  unlinkLinks(target);
  const r = git("worktree", "remove", target);
  if (exists(target)) {
    throw new Error(
      `git worktree remove refused ${target}${r?.stderr ? ` (${r.stderr})` : ""}: left in place, never forced`,
    );
  }
  git("worktree", "prune");
}

/** A git call whose failure is reported, not swallowed: { ok, stderr }. */
function gitReport(repoRoot, args) {
  try {
    execFileSync("git", ["-C", repoRoot, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      stderr: String(err.stderr ?? err.message)
        .trim()
        .split("\n")[0],
    };
  }
}

export const WORKTREE_STEPS = new Set([1, 2, 3]);

/**
 * `--only <steps>` ("7" or "1,7"): the set of steps, or null when the flag is absent. Anything unsure
 * throws, because a misread step list must never turn into "every step".
 */
export function parseOnlySteps(argv) {
  const flags = argv.filter((a) => a.startsWith("--only"));
  if (flags.length === 0) return null;
  const value =
    flags.length === 1 && flags[0] === "--only" ? argv[argv.indexOf("--only") + 1] : null;
  if (!/^[1-7](,[1-7])*$/.test(value ?? "")) {
    throw new Error(
      "--only needs one list of steps 1-7, written once, after a space: --only 7 or --only 1,7",
    );
  }
  return new Set(value.split(",").map(Number));
}

/** --paths entries: an absolute path stands; a relative one is the repo root's, never the cwd's. */
export function resolveListedPaths(list, root) {
  return list.map((p) => (isAbsolute(p) ? p : resolve(root, p)));
}

/**
 * Narrow a plan for --only / --worktrees-only / --paths. --only keeps the named steps; the other two
 * keep steps 1-3. Every narrowed whole-tree removal is plain (never --force). --paths also keeps ONLY
 * actions on listed trees, and drops a listed tree's node_modules clear when the tree itself is being
 * removed (git takes it, after the junction unlink). Everything dropped comes back in `reported`, so
 * the report still shows it.
 */
export function scopePlan(
  actions,
  { worktreesOnly = false, paths = null, only = null, caseInsensitive = false } = {},
) {
  const reported = [];
  const report = (a, why) =>
    reported.push({
      worktree: a.worktree ?? a.target ?? a.kind,
      branch: null,
      reason: `${why}, report-only: would ${describeAction(a)}`,
    });
  const kept = [];
  const stepsLimited = worktreesOnly || !!paths;
  for (const a of actions) {
    if (only && !only.has(a.step)) report(a, "--only");
    else if (stepsLimited && !WORKTREE_STEPS.has(a.step))
      report(a, paths ? "--paths" : "--worktrees-only");
    // Every scoped whole-tree removal is plain: never --force, never a recursive fallback.
    else kept.push((stepsLimited || only) && a.kind === "worktree" ? { ...a, plain: true } : a);
  }
  if (!paths) return { actions: kept, reported };
  const isListed = (p) => !!p && paths.some((x) => samePath(p, x, caseInsensitive));
  const removedTrees = new Set(
    kept
      .filter((a) => a.kind === "worktree" && isListed(a.worktreePath ?? a.target))
      .map((a) => a.worktreePath ?? a.target),
  );
  const out = [];
  for (const a of kept) {
    if (!isListed(a.worktreePath ?? a.target)) report(a, "not in --paths");
    else if (a.kind === "orphan-dir" || a.kind === "stray-file") {
      // Its removal is a recursive delete (rmdir /s); --paths never does one.
      report(a, "--paths never removes an orphan dir or stray file");
    } else if (a.kind === "node_modules" && removedTrees.has(a.worktreePath)) continue;
    else out.push(a);
  }
  return { actions: out, reported };
}

// ---------------------------------------------------------------------------
// --from-queue (hygiene program B2, owner boxes 3 and 4 of 2026-12-02). The merge desk queues each merged PR's
// branch (scripts/fleet/prune-queue.mjs); this turns an entry into a --paths entry ONLY when the tree on disk is
// what the queue says. It is the ENTRY check: every path it returns still goes through the --paths pipeline, whose
// apply-time checks (merged PR covers the tip, clean, idle, pushed, no process, no junction) stay the authority.
// ---------------------------------------------------------------------------

/** One queue line per entry; a line that is not JSON is counted, never fatal. */
export function parseQueue(text) {
  const entries = [];
  let garbled = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      garbled++;
    }
  }
  return { entries, garbled };
}

function treeHead(treePath) {
  return trySh("git", ["-C", treePath, "rev-parse", "HEAD"]);
}

function inPrHead(head, prHead, treePath) {
  try {
    sh("git", ["-C", treePath, "merge-base", "--is-ancestor", head, prHead], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {{paths: string[], refused: {pr: *, reason: string}[], skipped: {pr: *, reason: string}[], gone: {pr: *, reason: string}[]}}
 * refused = the queue and the disk disagree (a person should look); skipped = not this machine's or too old;
 * gone = no tree is left on that branch, nothing to do.
 */
export function queuePaths({
  entries,
  worktrees,
  machine,
  nowMs = Date.now(),
  maxAgeDays = 14,
  headOf = treeHead,
  isAncestor = inPrHead,
}) {
  const out = { paths: [], refused: [], skipped: [], gone: [] };
  const ci = isWindows();
  for (const e of entries) {
    const pr = e?.pr ?? "?";
    const refuse = (reason) => out.refused.push({ pr, reason });
    const bad = entryProblem(e);
    if (bad) {
      refuse(`malformed entry: ${bad}`);
      continue;
    }
    if (e.machine !== machine) {
      out.skipped.push({ pr, reason: `queued for machine ${e.machine}, this is ${machine}` });
      continue;
    }
    const atMs = Date.parse(e.at);
    if (Number.isFinite(atMs) && nowMs - atMs > maxAgeDays * 86_400_000) {
      out.skipped.push({ pr, reason: `older than ${maxAgeDays} days` });
      continue;
    }
    if (isProtectedBranch(e.headRef)) {
      refuse(`protected branch ${e.headRef}`);
      continue;
    }
    let wt;
    if (e.path) {
      wt = worktrees.find((w) => samePath(w.path, e.path, ci));
      if (!wt) {
        refuse(`${e.path} is not a registered worktree`);
        continue;
      }
      if (wt.branch !== e.headRef) {
        refuse(`branch ${wt.branch ?? "(detached)"} differs from the queued headRef ${e.headRef}`);
        continue;
      }
    } else {
      wt = worktrees.find((w) => w.branch === e.headRef);
      if (!wt) {
        out.gone.push({ pr, reason: `no tree is on branch ${e.headRef}` });
        continue;
      }
    }
    const head = headOf(wt.path);
    if (!head) {
      refuse(`cannot read HEAD of ${wt.path}`);
      continue;
    }
    if (head !== e.headSha && !isAncestor(head, e.headSha, wt.path)) {
      refuse(
        `${wt.path} HEAD ${head.slice(0, 10)} is ahead of the PR head ${e.headSha.slice(0, 10)}: it holds work the PR never had`,
      );
      continue;
    }
    if (!out.paths.some((p) => samePath(p, wt.path, ci))) out.paths.push(wt.path);
  }
  return out;
}

/** B817: unlink every symlink/junction inside `dir`, following none. Throws when unsure. */
export function unlinkLinksWithin(dir) {
  if (isWindows()) {
    unlinkLinksWindows(dir, WINDOWS_DEPS);
    return;
  }
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) unlinkSync(p);
      else if (st.isDirectory()) walk(p);
    }
  };
  if (existsSync(dir)) walk(dir);
}

// ---------------------------------------------------------------------------
// --paths <file> --modules-only [--apply] (owner 2026-10-31: "Clean up C. There should be a lot of junk there").
// The 24h idle number is the Lead's ruling under the owner's "delete old worktrees as long as their
// work is taken in", not an owner ruling on 24h itself; it is RECENT_ACTIVITY_HOURS, the janitor's one.
// For each LISTED tree it removes the REAL node_modules dirs (root, apps/*, packages/*) and nothing
// else: never source, uncommitted work, local-assets, the worktree registration or `.git`. The
// tree's git state does not matter (node_modules is regenerable); what matters is that nothing is
// using it and nothing else leans on it. A node_modules that is itself a link is left alone.
// Links INSIDE a node_modules are unlinked and proven gone, never followed (findJunctions +
// unlinkJunctionsVerified: rescan-to-0). Every refusal is fail-closed (an unknown is a no).
// ---------------------------------------------------------------------------

/**
 * The refusal reason for clearing a listed tree's node_modules, or null. Dirty is NOT a reason.
 * info: { name, isMainCheckout, isLocked, linkedFrom (array | null = scan failed),
 *         inUseBy (array | null = process scan failed), headMs, indexMs, nowMs }
 */
export function modulesOnlyRefusal(info) {
  if (info.isMainCheckout) return "main checkout";
  if (isProtectedWorktreeName(info.name)) return "protected worktree";
  if (info.isLocked) return "locked worktree";
  if (info.linkedFrom == null) return "the link scan failed, so another tree may lean on it";
  if (info.linkedFrom.length > 0) {
    return `${info.linkedFrom.length} link(s) from other trees point into it (e.g. ${info.linkedFrom[0]})`;
  }
  if (info.inUseBy == null) return "the process scan failed, so something may be using it";
  if (info.inUseBy.length > 0) return `a running process uses it (${info.inUseBy[0]})`;
  const hours = info.idleHours ?? RECENT_ACTIVITY_HOURS;
  const recent = (ms) => isRecentlyActive(ms, info.nowMs, hours);
  if (recent(info.headMs) || recent(info.indexMs)) {
    return `HEAD or index touched in the last ${hours}h (or unknown)`;
  }
  return null;
}

/**
 * `--idle-hours <n>` for --modules-only: RECENT_ACTIVITY_HOURS when absent. Anything unsure throws,
 * as does a value under MIN_MODULES_IDLE_HOURS or the flag on any other kind of run.
 */
export function parseIdleHours(argv) {
  const flags = argv.filter((a) => a.startsWith("--idle-hours"));
  if (flags.length === 0) return RECENT_ACTIVITY_HOURS;
  if (!argv.includes("--modules-only"))
    throw new Error("--idle-hours only works with --modules-only");
  const value =
    flags.length === 1 && flags[0] === "--idle-hours" ? argv[argv.indexOf("--idle-hours") + 1] : "";
  if (!/^[0-9]+$/.test(value ?? "") || Number(value) < MIN_MODULES_IDLE_HOURS) {
    throw new Error(
      `--idle-hours needs one whole number of at least ${MIN_MODULES_IDLE_HOURS}, written once, after a space`,
    );
  }
  return Number(value);
}

/**
 * Every commit id origin holds RIGHT NOW (branches, tags, PR heads); null when it cannot be listed.
 * Never the cached refs/remotes, which outlive a deleted branch. A PR's test-merge ref is left out.
 */
export function listOriginShas(repoRoot, run = trySh) {
  const out = run("git", ["-C", repoRoot, "ls-remote", "origin"], {
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (out == null) return null;
  return out
    .split("\n")
    .map((line) => line.trim().split("\t"))
    .filter(([sha, ref]) => FULL_SHA.test(sha) && ref && !/^refs\/pull\/\d+\/merge$/.test(ref))
    .map(([sha]) => sha);
}

/**
 * Why a tree is not "clean, with every commit on origin", or null. --no-optional-locks because a
 * plain status rewrites the index, whose age is the idle test. Any unknown is a reason.
 */
export function unpushedOrDirtyReason(tree, originShas) {
  const status = trySh("git", [
    "--no-optional-locks",
    "-C",
    tree,
    "status",
    "--porcelain",
    "--untracked-files=normal", // a status.showUntrackedFiles=no config must not hide work
  ]);
  // HEAD is resolved first: --ignore-missing below would drop an unreadable one and count zero.
  const head = commitOf(tree, "HEAD");
  if (status == null || !head) return "its git status or HEAD cannot be read";
  if (status !== "") return "uncommitted changes";
  if (!originShas) return "origin could not be listed, so nothing proves its commits are there";
  const ahead = gitRaw(
    tree,
    ["rev-list", "--count", "--ignore-missing", "--stdin"],
    Buffer.from(`${[head, ...originShas.map((sha) => `^${sha}`)].join("\n")}\n`),
  );
  if (!ahead) return "its commits could not be compared with origin";
  const count = Number(ahead.toString("utf8").trim());
  return count === 0 ? null : `${count} commit(s) not on origin`;
}

let runProcessPaths; // { list } once read: one process listing per janitor run

/** null when no running process names `tree`; else the refusal. An unreadable list (null) refuses. */
export function processUseRefusal(procPaths, tree) {
  if (procPaths == null) return "the process list could not be read, so something may be using it";
  const hit = procPaths.find((p) => mentionsTree(p, tree));
  return hit === undefined ? null : `a running process uses it (${String(hit).slice(0, 120)})`;
}

/**
 * Does `text` (a command line, an exe path or a cwd) name `tree` or anything inside it? Case-folded
 * and slash-normalised, Git Bash's /c/... (and /cygdrive/c/...) read as C:\...; a match must end at
 * a path boundary (C:\wt\u6 is not C:\wt\u60).
 */
export function mentionsTree(text, tree) {
  const norm = (s) =>
    String(s)
      .replace(/^\\\\\?\\/, "")
      // A drive in Git Bash form only where a path can start (line start, space, quote, = ( ; ,),
      // so the `:/x/` inside C:/x/y is never read as a drive.
      .replace(/(^|[\s"'=(;,])\/(?:cygdrive\/)?([a-zA-Z])\//g, "$1$2:/")
      .replace(/\//g, "\\")
      .toLowerCase();
  const hay = norm(text);
  const needle = norm(tree).replace(/\\+$/, "");
  if (!needle) return false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const next = hay[at + needle.length];
    if (next === undefined || !/[a-z0-9._-]/.test(next)) return true;
  }
  return false;
}

/**
 * The node_modules dirs of one tree (root, apps/*, packages/*), split into REAL directories (to
 * remove) and links (left alone). Any error other than "not there" lands in `unknown` and the
 * caller refuses the tree.
 */
export function findModulesDirs(tree, { lstat = lstatSync, readdir = readdirSync } = {}) {
  const dirs = [];
  const links = [];
  const unknown = [];
  for (const nm of nodeModulesCandidates(tree, unknown, readdir)) {
    let st;
    try {
      st = lstat(nm);
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") unknown.push(`${nm}: ${e?.code}`);
      continue;
    }
    if (st.isSymbolicLink()) links.push(nm);
    else if (st.isDirectory()) dirs.push(nm);
  }
  return { dirs, links, unknown };
}

/** Files (links and folders excluded) in a tree, never following a link: one readdir pass, no stat. */
export function countTreeFiles(dir, { readdir = readdirSync } = {}) {
  let files = 0;
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) pending.push(join(current, entry.name));
      else files++;
    }
  }
  return files;
}

/**
 * Apparent size in bytes of a tree, never following a link. Best effort: unreadable parts count 0.
 * One lstat per file, so it costs ~20-45 s for a real 1.7 GB node_modules (a readdir pass is 1.5 s):
 * only --sizes asks for it.
 */
export function treeSizeBytes(dir, { readdir = readdirSync, lstat = lstatSync } = {}) {
  let bytes = 0;
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else {
        try {
          bytes += lstat(full).size;
        } catch {
          /* gone or unreadable */
        }
      }
    }
  }
  return bytes;
}

/**
 * Paths (cwds, executables, command lines) of every running process, for the in-use check; null
 * when they cannot be read, which refuses every tree. Windows exposes no cwd, so a process counts
 * when its command line or executable path names the tree.
 */
export function listProcessPaths() {
  if (isWindows()) {
    const out = trySh(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath; $_.CommandLine }",
      ],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    return out == null ? null : out.split(/\r?\n/).filter(Boolean);
  }
  const out = trySh("lsof", ["-a", "-d", "cwd", "-Fn"], { maxBuffer: 256 * 1024 * 1024 });
  return out == null
    ? null
    : out
        .split("\n")
        .filter((l) => l.startsWith("n"))
        .map((l) => l.slice(1));
}

/**
 * Evaluate ONE listed path. Returns { refused: reason } or { tree: { path, name, dirs, links } }.
 * Reads only; `ops` is { worktrees, linkScan, procPaths, headMs, indexMs, findDirs, nowMs }.
 */
export function planModulesOnlyTree(listed, mainCheckoutPath, ops, caseInsensitive = false) {
  const key = (p) => (caseInsensitive ? resolve(p).toLowerCase() : resolve(p));
  const wt = ops.worktrees.find((w) => key(w.path) === key(listed));
  if (!wt) return { refused: "not a registered worktree" };
  const name = wt.path.split(/[\\/]/).pop();
  const isMainCheckout = samePath(wt.path, mainCheckoutPath, caseInsensitive);
  const linkedFrom = linkedIntoBy(
    wt.path,
    ops.worktrees.map((w) => w.path),
    ops.linkScan,
  );
  const inUseBy =
    ops.procPaths == null ? null : ops.procPaths.filter((p) => mentionsTree(p, wt.path));
  const why = modulesOnlyRefusal({
    name,
    isMainCheckout,
    isLocked: !!wt.locked,
    linkedFrom,
    inUseBy,
    headMs: ops.headMs(wt.path),
    indexMs: ops.indexMs(wt.path),
    nowMs: ops.nowMs,
    idleHours: ops.idleHours,
  });
  if (why) return { refused: why };
  // A shorter idle window covers only work that is safe elsewhere: clean, every commit on origin.
  if ((ops.idleHours ?? RECENT_ACTIVITY_HOURS) < RECENT_ACTIVITY_HOURS) {
    const work = ops.workReason ? ops.workReason(wt.path) : "its git state cannot be read";
    if (work !== null) return { refused: work };
  }
  const found = ops.findDirs(wt.path);
  if (found.unknown.length > 0) {
    return {
      refused: `could not read ${found.unknown.length} ${ops.what ?? "node_modules"} path(s): ${found.unknown[0]}`,
    };
  }
  return { tree: { path: wt.path, name, dirs: found.dirs, links: found.links } };
}

/**
 * Remove the real node_modules dirs of one planned tree. Each dir passes the B815 containment guard
 * (it must resolve inside its OWN worktree), then goes through removeTree (links unlinked and
 * proven gone first, never followed), then must be gone. Every dir is tried; any failure throws once
 * at the end, so one stuck dir never hides the others. Returns the number of dirs removed.
 */
export function removeModulesOnlyTree(
  tree,
  { refuseDelete: refuse, removeTree, exists, kind = "node_modules" },
) {
  const errors = [];
  let removed = 0;
  for (const dir of tree.dirs) {
    try {
      const why = refuse(dir, { kind, worktreePath: tree.path });
      if (why) throw new Error(`REFUSED ${dir}: ${why}`);
      removeTree(dir);
      if (exists(dir)) throw new Error(`${dir} survived its removal`);
      removed++;
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (errors.length > 0) throw new Error(errors.join("; "));
  return removed;
}

const gbOf = (bytes) => bytes / 1024 ** 3;

/**
 * The --modules-only run. Report-first: without --apply it sizes every tree and removes nothing.
 * With --apply each tree is evaluated and cleared in turn (earliest relief), printing progress as it
 * goes, and one failed tree never stops the rest. `io` is for tests.
 */
export function runModulesOnly(
  paths,
  { repoRoot, mainCheckoutPath },
  {
    apply = false,
    sizes = false,
    idleHours = RECENT_ACTIVITY_HOURS,
    what = "node_modules",
    io = {},
  } = {},
) {
  if (!(idleHours >= MIN_MODULES_IDLE_HOURS)) {
    throw new Error(`--idle-hours must be at least ${MIN_MODULES_IDLE_HOURS}`);
  }
  const log = io.log ?? ((m) => console.log(m));
  const now = io.now ?? (() => Date.now());
  const clock = io.clock ?? (() => performance.now());
  const caseInsensitive = io.caseInsensitive ?? isWindows();
  const worktrees = (io.listWorktrees ?? listWorktrees)(repoRoot);
  const t0 = clock();
  const linkScan = (io.scanLinkTargets ?? scanLinkTargets)(worktrees.map((w) => w.path));
  const procPaths = (io.listProcessPaths ?? listProcessPaths)();
  log(
    `scanned ${worktrees.length} worktree(s) for links in ${((clock() - t0) / 1000).toFixed(1)} s; ` +
      `process list ${procPaths == null ? "UNREADABLE (every tree will be refused)" : `${procPaths.length} path(s)`}`,
  );
  // Asked once per run, and only when the short window needs it.
  const originShas = idleHours < RECENT_ACTIVITY_HOURS ? listOriginShas(repoRoot) : null;
  if (idleHours < RECENT_ACTIVITY_HOURS) {
    log(
      `idle window ${idleHours}h: a tree must also be clean with every commit on origin ` +
        `(${originShas ? `${originShas.length} origin refs` : "origin UNLISTABLE: every tree will be refused"})`,
    );
  }
  const ops = {
    what,
    idleHours,
    workReason: (tree) => unpushedOrDirtyReason(tree, originShas),
    worktrees,
    linkScan,
    procPaths,
    headMs: io.headMs ?? lastActivityMs,
    indexMs: io.indexMs ?? indexMtimeMs,
    findDirs: io.findDirs ?? ((tree) => findModulesDirs(tree)),
    nowMs: now(),
  };
  const sizeOf = io.sizeOf ?? ((dirs) => dirs.reduce((sum, d) => sum + treeSizeBytes(d), 0));
  const filesOf = io.filesOf ?? ((dirs) => dirs.reduce((sum, d) => sum + countTreeFiles(d), 0));
  const remove =
    io.removeTree ??
    ((tree) =>
      removeModulesOnlyTree(tree, {
        refuseDelete: (target, opts) => refuseDelete(target, resolveRepoContext(), opts),
        removeTree: (d) => safeRemoveTree(d),
        exists: pathPresent,
        kind: what === "node_modules" ? "node_modules" : "cache",
      }));
  const freeGb = io.freeGb ?? getFreeSpaceGb;
  const probe = (p) => probeTreeInUse(p, io.rename ? { rename: io.rename } : {}); // io.rename: tests only

  // One entry per tree (case-folded on Windows), shown as the caller wrote it.
  const byKey = new Map();
  for (const p of paths) {
    const key = caseInsensitive ? resolve(p).toLowerCase() : resolve(p);
    if (!byKey.has(key)) byKey.set(key, resolve(p));
  }
  const unique = [...byKey.values()];
  const summary = { trees: 0, refused: [], failed: [], bytes: 0, dirs: 0, files: 0, stopped: null };

  // A probe name left by a run that died between its two renames: the tree may be under it. Say
  // so, and (with --apply) change nothing until a person has looked; never guess which is right.
  const leftovers = leftoverProbes([...worktrees.map((w) => w.path), ...unique]);
  for (const p of leftovers) {
    log(
      `LEFTOVER PROBE ${p}: a previous run died between its two renames; the tree may be under ` +
        `this name. Inspect it and rename it back by hand.`,
    );
  }
  if (apply && leftovers.length > 0) {
    summary.stopped = `RUN STOPPED: ${leftovers.length} leftover probe name(s); nothing was changed`;
    log(`\n${summary.stopped}`);
    return summary;
  }
  const freeBefore = apply ? freeGb() : null;
  for (const [i, listed] of unique.entries()) {
    const label = `[${i + 1}/${unique.length}]`;
    const tStart = clock();
    const secs = () => ((clock() - tStart) / 1000).toFixed(1);
    const planned = planModulesOnlyTree(listed, mainCheckoutPath, ops, caseInsensitive);
    if (planned.refused) {
      log(`${label} REFUSED ${listed}: ${planned.refused} (${secs()} s)`);
      summary.refused.push({ worktree: listed, reason: planned.refused });
      continue;
    }
    const tree = planned.tree;
    if (tree.dirs.length === 0) {
      log(
        `${label} ${tree.name}: no real ${what} (${tree.links.length} link(s) left alone) (${secs()} s)`,
      );
      continue;
    }
    if (!apply) {
      const files = filesOf(tree.dirs);
      const bytes = sizes ? sizeOf(tree.dirs) : null;
      summary.trees++;
      summary.dirs += tree.dirs.length;
      summary.files += files;
      if (bytes != null) summary.bytes += bytes;
      if (io.dirNote) for (const d of tree.dirs) io.dirNote(d, false);
      log(
        `${label} ${tree.name}: would clear ${tree.dirs.length} ${what} dir(s), ${files} files${
          bytes == null ? "" : `, ${gbOf(bytes).toFixed(2)} GB`
        } (${secs()} s)`,
      );
      continue;
    }
    const before = freeGb();
    try {
      // Immediately before clearing: something holding the tree (a cwd the process list cannot
      // see, a process that started since the list was read) makes the rename away fail.
      const held = probe(tree.path);
      if (held) {
        log(`${label} REFUSED ${listed}: ${held} (${secs()} s)`);
        summary.refused.push({ worktree: listed, reason: held });
        continue;
      }
      const removed = remove(tree);
      const freed = Math.max(0, freeGb() - before);
      summary.trees++;
      summary.dirs += tree.dirs.length;
      summary.bytes += freed * 1024 ** 3;
      log(
        `${label} ${tree.name}: cleared ${removed ?? tree.dirs.length} dir(s), freed ${freed.toFixed(2)} GB in ${secs()} s`,
      );
    } catch (err) {
      if (err instanceof ProbeStuckError) {
        summary.failed.push({ worktree: tree.path, message: err.message });
        summary.stopped = `RUN STOPPED: ${err.message}`;
        log(`${label} FAILED ${tree.name}: ${err.message}`);
        log(`\n${summary.stopped}\nNo further tree was touched.`);
        break;
      }
      log(`${label} FAILED ${tree.name}: ${err.message} (${secs()} s)`);
      summary.failed.push({ worktree: tree.path, message: err.message });
    }
  }
  log(
    `\n${apply ? "Cleared" : "Would clear"} ${what} in ${summary.trees} tree(s) (${summary.dirs} dir(s)): ` +
      `${apply ? `${gbOf(summary.bytes).toFixed(1)} GB freed` : sizes ? `${gbOf(summary.bytes).toFixed(1)} GB` : `${summary.files} files (add --sizes for GB: slow)`}. ` +
      `Refused ${summary.refused.length}. ${apply ? `Failed ${summary.failed.length}. ` : ""}` +
      `Total ${((clock() - t0) / 1000).toFixed(0)} s.`,
  );
  if (apply) log(`free space: ${freeBefore.toFixed(1)} GB before, ${freeGb().toFixed(1)} GB after`);
  else log("Report-only run (pass --apply to clear). Nothing was changed.");
  return summary;
}

// ---------------------------------------------------------------------------
// --caches / --nightly (owner 2026-12-07): regenerable build and test output in IDLE session trees.
// Same engine as --modules-only (runModulesOnly): the same refusals (main checkout, protected, locked, links
// in, running process, HEAD/index idle 24h, rename probe), report-only unless --apply. Only the dirs differ.
// ---------------------------------------------------------------------------

/** Per-workspace output dirs: [group, dir name] pairs under apps/* and packages/*. */
const CACHE_WORKSPACE_DIRS = [
  ["apps", ".next"],
  ["apps", "dist"],
  ["packages", "dist"],
];
/** Fixed paths relative to a tree root. */
const CACHE_FIXED_DIRS = [
  "apps/web/test-results",
  "apps/web/playwright-report",
  "coverage",
  ".turbo",
];

/** True when git tracks anything at `rel` in `tree`; a git failure counts as tracked (fail closed). */
export function isTrackedPath(tree, rel, run = trySh) {
  const out = run("git", ["-C", tree, "ls-files", "--", rel]);
  return out == null || out.trim() !== "";
}

/**
 * The cache dirs of one tree, split like findModulesDirs: REAL directories (to remove), links (left alone, a
 * junction or symlink is never followed) and `unknown` (an unreadable path refuses the tree). A dir holding any
 * tracked file is skipped: tracked files are never touched.
 */
export function findCacheDirs(
  tree,
  { lstat = lstatSync, readdir = readdirSync, isTracked = isTrackedPath } = {},
) {
  const candidates = CACHE_FIXED_DIRS.map((rel) => rel);
  const unknown = [];
  for (const group of ["apps", "packages"]) {
    let names;
    try {
      names = readdir(join(tree, group));
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR")
        unknown.push(`${join(tree, group)}: ${e?.code}`);
      continue;
    }
    for (const [g, dirName] of CACHE_WORKSPACE_DIRS) {
      if (g === group) for (const n of names) candidates.push(`${group}/${n}/${dirName}`);
    }
  }
  const dirs = [];
  const links = [];
  for (const rel of [...new Set(candidates)]) {
    const full = join(tree, ...rel.split("/"));
    let st;
    try {
      st = lstat(full);
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") unknown.push(`${full}: ${e?.code}`);
      continue;
    }
    if (st.isSymbolicLink()) links.push(full);
    else if (st.isDirectory() && !isTracked(tree, rel)) dirs.push(full);
  }
  return { dirs, links, unknown };
}

/** The registered worktrees under the wt root (never the main checkout). */
export function sessionTreePaths(worktrees, wtRoot) {
  return worktrees.filter((w) => wtTreeOf(w.path, wtRoot) !== null).map((w) => w.path);
}

/**
 * A `--log` writer: one tab-separated line per path and its bytes. Appends. A log that cannot be written is one
 * warning, never an abort: the clear it describes still runs.
 */
export function makePathLog(file, append = appendFileSync, warn = (m) => console.error(m)) {
  let warned = false;
  return (verb, path, bytes) => {
    try {
      append(file, `${new Date().toISOString()}\t${verb}\t${path}\t${bytes}\n`);
    } catch (e) {
      if (!warned) warn(`janitor: cannot write --log ${file}: ${e.message}`);
      warned = true;
    }
  };
}

/** --caches: runModulesOnly over cache dirs. `opts.logFile` records each path and size; `io` is for tests. */
export function runCaches(
  paths,
  ctx,
  { apply = false, sizes = false, logFile = null, io = {} } = {},
) {
  const writeLog = logFile ? makePathLog(logFile, io.appendLog, io.warn) : null;
  const size = io.dirSize ?? ((d) => treeSizeBytes(d));
  const tracked = io.isTracked ?? isTrackedPath;
  const removeDir = io.removeDir ?? ((d) => safeRemoveTree(d));
  const exists = io.exists ?? pathPresent;
  const refuse = io.refuseDelete ?? ((target, o) => refuseDelete(target, resolveRepoContext(), o));
  return runModulesOnly(paths, ctx, {
    apply,
    sizes,
    what: "cache",
    io: {
      ...io,
      findDirs: io.findDirs ?? ((tree) => findCacheDirs(tree, { isTracked: tracked })),
      // Report mode sizes nothing unless --sizes asked (a stat per file takes minutes on a real tree): bytes is "-".
      dirNote: writeLog ? (d) => writeLog("would-clear", d, sizes ? size(d) : "-") : undefined,
      removeTree: (tree) =>
        removeModulesOnlyTree(tree, {
          refuseDelete: refuse,
          removeTree: (d) => {
            const bytes = writeLog ? size(d) : 0;
            try {
              removeDir(d);
              if (exists(d)) throw new Error(`${d} survived its removal`);
            } catch (e) {
              if (writeLog) writeLog("fail", d, bytes);
              throw e;
            }
            if (writeLog) writeLog("clear", d, bytes);
          },
          exists,
          kind: "cache",
        }),
    },
  });
}

/**
 * --nightly: caches, then node_modules, both over the idle session trees, then one summary line of free GB
 * before and after (report-only runs change nothing, so the two numbers match).
 */
export function runNightly(paths, ctx, { apply = false, logFile = null, io = {} } = {}) {
  const freeGb = io.freeGb ?? getFreeSpaceGb;
  const say = io.log ?? ((m) => console.log(m));
  const before = freeGb();
  // io is shared (worktree list, clock, probes); io.cacheIo / io.modulesIo add what only one phase takes (tests).
  const caches = runCaches(paths, ctx, { apply, logFile, io: { ...io, ...io.cacheIo } });
  // A stopped caches phase stops the whole run: the node_modules phase never starts after it.
  const modules = caches.stopped
    ? null
    : runModulesOnly(paths, ctx, { apply, io: { ...io, ...io.modulesIo } });
  const after = freeGb();
  say(
    `nightly: free space ${before.toFixed(1)} GB before, ${after.toFixed(1)} GB after${apply ? "" : " (report-only)"}`,
  );
  return { caches, modules, before, after };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function flagValue(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const FLAGS_PLAIN = new Set([
  "--apply",
  "--worktrees-only",
  "--modules-only",
  "--caches",
  "--nightly",
  "--sizes",
  "--report-unlisted",
  "--stale-branches",
  "--json",
  "--md",
]);
const FLAGS_WITH_VALUE = new Set([
  "--paths",
  "--target",
  "--allow-list",
  "--only",
  "--idle-hours",
  "--from-queue",
  "--log",
]);
const FLAGS_NUMERIC = new Set(["--target", "--preflight"]);

/**
 * A destructive tool refuses what it does not parse (lead 2026-12-01): `--paths=<file> --apply` was an
 * unknown token, so the scope was dropped and the run applied to every tree. Throws on an unknown or
 * mistyped option, on any `--option=value`, on a stray word, on a repeated or valueless value option and
 * on a non-numeric --target / --preflight. `--preflight` takes an optional number.
 */
export function validateCliArgs(argv) {
  const seen = new Set();
  const bad = (msg) => {
    throw new Error(
      `${msg}. Options: ${[...FLAGS_PLAIN, ...FLAGS_WITH_VALUE, "--preflight"].join(" ")}. Nothing was run`,
    );
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a.startsWith("--") && a.includes("="))
      bad(
        `${JSON.stringify(a)}: write the value after a space (${a.split("=")[0]} <value>), not with "="`,
      );
    if (FLAGS_PLAIN.has(a)) continue;
    const takes = FLAGS_WITH_VALUE.has(a) || a === "--preflight";
    if (!takes)
      bad(
        a.startsWith("-")
          ? `unknown option ${JSON.stringify(a)}`
          : `unexpected argument ${JSON.stringify(a)}`,
      );
    if (seen.has(a)) bad(`${a} was given twice`);
    seen.add(a);
    const v = argv[i + 1] === undefined ? undefined : String(argv[i + 1]);
    if (v === undefined || v.startsWith("-")) {
      if (a === "--preflight") continue;
      bad(`${a} needs a value after it`);
    }
    i++;
    if (FLAGS_NUMERIC.has(a) && !/^\d+(\.\d+)?$/.test(v))
      bad(`${a} needs a number, got ${JSON.stringify(v)}`);
  }
}

/** Facts for every origin and local branch, read only. Fetches remote-tracking refs with --no-prune. */
function collectBranchFacts(repoRoot, nowMs) {
  const g = (args) => trySh("git", ["-C", repoRoot, ...args], { timeout: 120_000 }) ?? "";
  if (
    trySh(
      "git",
      [
        "-C",
        repoRoot,
        "fetch",
        "--quiet",
        "--no-prune",
        "origin",
        "+refs/heads/*:refs/remotes/origin/*",
      ],
      { timeout: 300_000 },
    ) === null
  )
    console.error("janitor: fetch failed; the report uses the refs already here");
  const refs = g([
    "for-each-ref",
    "--format=%(refname)\t%(objectname)\t%(committerdate:unix)",
    "refs/heads",
    "refs/remotes/origin",
  ])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"))
    .map(([ref, tip, ts]) => ({ ref, tip, tipMs: Number(ts) * 1000 }))
    .filter((r) => r.ref !== "refs/remotes/origin/HEAD");
  // One pass: every commit a local branch has that no origin ref holds (a local tip in here is unpushed work).
  const notOnOrigin = new Set(
    g(["rev-list", "--branches", "--not", "--remotes=origin"]).split("\n"),
  );
  const merged = new Set(
    g([
      "for-each-ref",
      "--merged",
      "origin/master",
      "--format=%(refname)",
      "refs/heads",
      "refs/remotes/origin",
    ]).split("\n"),
  );
  const checkedOut = parseWorktreeBranches(g(["worktree", "list", "--porcelain"]));
  const prsJson = trySh(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "3000",
      "--json",
      "number,title,headRefName,headRefOid,state,isDraft,author,createdAt,updatedAt,mergeCommit",
    ],
    { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024, timeout: 120_000 },
  );
  if (prsJson === null)
    console.error(
      "janitor: gh could not list PRs; classes that need a PR answer fall to REVIEW-UNIQUE",
    );
  const prs = prsJson ? JSON.parse(prsJson) : [];
  const byBranch = new Map();
  for (const p of prs) byBranch.set(p.headRefName, [...(byBranch.get(p.headRefName) ?? []), p]);
  const rows = refs.map(({ ref, tip, tipMs }) => {
    const local = ref.startsWith("refs/heads/");
    const name = ref.replace(local ? "refs/heads/" : "refs/remotes/origin/", "");
    const mine = byBranch.get(name) ?? [];
    // Commits ahead of master by ancestry (cheap). `git cherry` would also see rebased copies but costs seconds per
    // old branch (too slow for a weekly job); the miss only ever leaves a branch in REVIEW-UNIQUE, never SAFE.
    let uniqueCount = 0;
    if (!merged.has(ref)) {
      const out = trySh("git", ["-C", repoRoot, "rev-list", "--count", `origin/master..${tip}`]);
      uniqueCount = out !== null && /^[0-9]+$/.test(out) ? Number(out) : null;
    }
    const unpushedUnique = local && uniqueCount !== 0 && notOnOrigin.has(tip);
    const f = {
      name,
      scope: local ? "local" : "remote",
      protectedBranch: PROTECTED_BRANCHES.has(name),
      checkedOut: checkedOut.has(name),
      openPr: mine.some((p) => p.state === "OPEN" && p.headRefOid === tip),
      mergedPrCoversTip: mergedPrCoversTip(
        repoRoot,
        tip,
        mine.filter((p) => p.state === "MERGED"),
        "origin/master",
      ),
      closedPr: mine.some((p) => p.state === "CLOSED" || p.state === "MERGED"),
      uniqueCount,
      unpushedUnique,
      tipMs,
    };
    return {
      ...f,
      tip,
      ageDays: Math.floor((nowMs - tipMs) / 86_400_000),
      class: classifyBranch(f, nowMs),
    };
  });
  return { rows, openPrs: prs.filter((p) => p.state === "OPEN") };
}

function runBranchReport(repoRoot, format) {
  const nowMs = Date.now();
  const { rows, openPrs } = collectBranchFacts(repoRoot, nowMs);
  const report = buildBranchReport(rows, openPrs, nowMs);
  console.log(format === "json" ? JSON.stringify(report, null, 2) : renderBranchReportMd(report));
}

function runStaleBranches(repoRoot) {
  sh("git", ["-C", repoRoot, "fetch", "origin", "master"]);
  const remoteOut = trySh("git", ["-C", repoRoot, "branch", "-r"]) ?? "";
  const remoteBranches = remoteOut
    .split("\n")
    .map((l) => l.trim().replace(/^origin\//, ""))
    .filter((b) => b && !b.startsWith("HEAD"));
  const mergedOut =
    trySh("git", ["-C", repoRoot, "branch", "-r", "--merged", "origin/master"]) ?? "";
  const merged = new Set(
    mergedOut
      .split("\n")
      .map((l) => l.trim().replace(/^origin\//, ""))
      .filter(Boolean),
  );
  const mainline = mainlineCommits(repoRoot, "origin/master");
  // Unreadable mainline: report nothing as merged rather than guess (fail closed).
  const onMainline = new Set(
    [...merged].filter(
      (b) => !mainline || mainline.has(trySh("git", ["-C", repoRoot, "rev-parse", `origin/${b}`])),
    ),
  );
  const stale = findStaleBranches(remoteBranches, merged, PROTECTED_BRANCHES, onMainline);
  console.log(`Branches merged into origin/master but still on origin (${stale.length}):`);
  for (const b of stale) console.log(`  - origin/${b}`);
  console.log("Report only — never deletes a remote branch.");
}

function main() {
  const argv = process.argv.slice(2);
  try {
    validateCliArgs(argv);
  } catch (e) {
    console.error(`janitor: ${e.message}`);
    process.exit(2);
  }

  if ((argv.includes("--json") || argv.includes("--md")) && !argv.includes("--stale-branches")) {
    console.error("janitor: --json and --md only work with --stale-branches");
    process.exit(2);
  }
  // --preflight is a free-space check only; it needs no repo context.
  if (argv.includes("--preflight")) {
    const gb = Number(flagValue(argv, "--preflight", "6"));
    const free = getFreeSpaceGb();
    console.log(`free space: ${free.toFixed(1)} GB (threshold ${gb} GB)`);
    process.exit(meetsThreshold(free, gb) ? 0 : 1);
  }
  const { repoRoot, mainCheckoutPath, worktreesRoot } = resolveRepoContext();

  if (argv.includes("--stale-branches")) {
    if (argv.includes("--json") && argv.includes("--md")) {
      console.error("janitor: give --json or --md, not both");
      process.exit(2);
    }
    if (argv.includes("--json") || argv.includes("--md"))
      runBranchReport(repoRoot, argv.includes("--json") ? "json" : "md");
    else runStaleBranches(repoRoot);
    return;
  }

  let only;
  let idleHours;
  try {
    idleHours = parseIdleHours(argv);
    only = parseOnlySteps(argv);
    if (only && argv.includes("--modules-only"))
      throw new Error("--only cannot narrow a --modules-only run");
  } catch (e) {
    console.error(`janitor: ${e.message}`);
    process.exit(2);
  }

  if (argv.includes("--log") && !argv.includes("--caches") && !argv.includes("--nightly")) {
    console.error("janitor: --log only works with --caches or --nightly");
    process.exit(2);
  }
  const apply = argv.includes("--apply");
  const worktreesOnly = argv.includes("--worktrees-only");
  const queueFile = flagValue(argv, "--from-queue", null);
  if (queueFile) {
    const clash = ["--paths", "--allow-list", "--only", "--modules-only", "--worktrees-only"].find(
      (f) => argv.includes(f),
    );
    if (clash) {
      console.error(`janitor: --from-queue cannot be combined with ${clash}`);
      process.exit(2);
    }
  }
  const pathsFile = flagValue(argv, "--paths", null);
  if (argv.includes("--paths") && !pathsFile) {
    console.error("janitor: --paths needs a file (one worktree path per line)");
    process.exit(2);
  }
  let paths = pathsFile
    ? resolveListedPaths(parseAllowList(readFileSync(pathsFile, "utf8")), repoRoot)
    : null;
  if (queueFile) {
    // The desk's prune queue: entries become --paths entries only when the tree matches the queue.
    if (!existsSync(queueFile)) {
      console.log(`queue: ${queueFile} does not exist; nothing queued`);
      return;
    }
    const { entries, garbled } = parseQueue(readFileSync(queueFile, "utf8"));
    const q = queuePaths({
      entries,
      worktrees: listWorktrees(repoRoot),
      machine: machineName(),
    });
    console.log(
      `queue: ${entries.length} entr${entries.length === 1 ? "y" : "ies"} (${garbled} garbled line(s)); ${q.paths.length} tree(s) to check, ${q.gone.length} gone, ${q.skipped.length} skipped, ${q.refused.length} refused`,
    );
    for (const r of q.refused) console.log(`  REFUSED #${r.pr}: ${r.reason}`);
    for (const r of q.skipped) console.log(`  skipped #${r.pr}: ${r.reason}`);
    if (q.paths.length === 0) {
      console.log("queue: no tree to act on");
      return;
    }
    paths = q.paths;
  }
  if (argv.includes("--caches") || argv.includes("--nightly")) {
    const nightly = argv.includes("--nightly");
    const clash = ["--only", "--modules-only", "--worktrees-only", "--from-queue", "--allow-list"]
      .concat(nightly ? ["--caches", "--paths", "--idle-hours"] : [])
      .find((f) => argv.includes(f));
    if (clash) {
      console.error(
        `janitor: ${nightly ? "--nightly" : "--caches"} cannot be combined with ${clash}`,
      );
      process.exit(2);
    }
    const logFile = flagValue(argv, "--log", null);
    const targets = paths ?? sessionTreePaths(listWorktrees(repoRoot), wtRootFor({ repoRoot }));
    const ctx = { repoRoot, mainCheckoutPath };
    const res = nightly
      ? runNightly(targets, ctx, { apply, logFile })
      : runCaches(targets, ctx, { apply, sizes: argv.includes("--sizes"), logFile });
    const runs = nightly ? [res.caches, res.modules].filter(Boolean) : [res];
    if (runs.some((r) => r.failed.length || r.stopped)) process.exit(1);
    return;
  }
  if (argv.includes("--modules-only")) {
    if (!paths) {
      console.error(
        "janitor: --modules-only needs --paths <file> (the trees whose node_modules to clear)",
      );
      process.exit(2);
    }
    const sizes = argv.includes("--sizes");
    const { failed, stopped } = runModulesOnly(
      paths,
      { repoRoot, mainCheckoutPath },
      { apply, sizes, idleHours },
    );
    if (failed.length || stopped) process.exit(1);
    return;
  }
  const scoped = worktreesOnly || !!paths || !!only;
  // A scoped run is not a free-space run: no target unless one is given, so every eligible tree
  // is acted on (a 10 GB default would stop it before the first tree on a roomy disk).
  const target = Number(
    flagValue(argv, "--target", scoped ? "Infinity" : String(DEFAULT_TARGET_GB)),
  );

  const before = getFreeSpaceGb();
  console.log(`free space before: ${before.toFixed(1)} GB (target ${target} GB)`);
  // 12-02: half the session trees were plain npm ci installs (~2 GB each) instead of store links. Say how many.
  const census = installCensus(wtRootFor({ repoRoot }));
  const named = census.plainTrees.slice(0, 10).join(", ");
  console.log(
    `${censusLine(census)}${named ? ` (plain: ${named}${census.plain > 10 ? ", ..." : ""})` : ""}`,
  );

  // A probe name left by a run that died mid-rename: reported at the start in every mode, and an
  // --apply run changes nothing while one exists (never guess where the tree is).
  const leftovers = leftoverProbes(listWorktrees(repoRoot).map((w) => w.path));
  for (const p of leftovers) {
    console.error(
      `LEFTOVER PROBE ${p}: a previous run died between its two renames; the tree may be under ` +
        `this name. Inspect it and rename it back by hand.`,
    );
  }

  const reportUnlisted = argv.includes("--report-unlisted");
  let { actions, skipped } = buildPlan(repoRoot, mainCheckoutPath, worktreesRoot, {
    paths,
    reportUnlisted,
    only,
  });
  const allowFile = flagValue(argv, "--allow-list", null);
  if (allowFile) {
    const al = buildAllowListActions(
      repoRoot,
      mainCheckoutPath,
      parseAllowList(readFileSync(allowFile, "utf8")),
    );
    const planned = new Set(actions.map((a) => a.target));
    for (const a of al.actions) if (!planned.has(a.target)) actions.push(a);
    skipped.push(...al.skipped);
  }
  if (scoped) {
    const sp = scopePlan(actions, { worktreesOnly, paths, only, caseInsensitive: isWindows() });
    actions = sp.actions;
    skipped.push(...sp.reported);
  }

  console.log(`\nPlan (${actions.length} action(s)):`);
  for (const a of actions) console.log(`  ${describeAction(a)}`);
  if (skipped.length) {
    console.log(`\nProtected / not eligible (${skipped.length}) — never touched:`);
    for (const s of skipped)
      console.log(`  - ${s.worktree} (${s.branch ?? "detached"}): ${s.reason}`);
  }

  if (!apply) {
    console.log("\nReport-only run (pass --apply to actually reclaim). Nothing was changed.");
    return;
  }

  if (leftovers.length > 0) {
    console.error(`\nRUN STOPPED: ${leftovers.length} leftover probe name(s); nothing was changed`);
    process.exit(1);
  }

  console.log("\nApplying...");
  const { failed, stopped } = applyActions(actions, target);

  const after = getFreeSpaceGb();
  console.log(`\nfree space after: ${after.toFixed(1)} GB (was ${before.toFixed(1)} GB)`);
  if (failed.length || stopped) process.exit(1);
}

// Guarded: when imported from an inline script there is no argv[1] to compare against.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
