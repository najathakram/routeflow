// The Bookkeeping Option B trailer (owner ruling 2026-09-05), read one way by both gates that check it:
// .claude/hooks/stop.mjs Gates 2/3 (local) and scripts/ci/pr-form.mjs (CI).
//
// WHICH commit (#4727): a "merge master" commit as a branch's HEAD carries no trailer of its own, so a HEAD-only read
// turned every routine master merge red. Both gates read HEAD AND the newest non-merge commit on HEAD's first-parent
// chain (the branch's own last real commit; a merge's second parent is the side that was merged in), and pass when
// either carries the trailer. A merge HEAD that carries it (written by hand) still counts, as before.
//
// HOW (the required trailer block shape): a plain line match anywhere in the message, never git's %(trailers) parser
// or `git interpret-trailers`. git only parses the LAST paragraph as trailers, so a blank line between
// `Bookkeeping-Follow-Up: pending` and `Co-Authored-By:` hides it from that parser; these gates still see it. The
// recommended shape is still one final block with no blank line:
//
//   Bookkeeping-Follow-Up: pending
//   Co-Authored-By: ...
export const TRAILER_RE = /^Bookkeeping-Follow-Up:\s*pending/im;

/** True when any of the messages carries the trailer line. */
export const hasBookkeepingTrailer = (...messages) =>
  messages.some((m) => typeof m === "string" && TRAILER_RE.test(m));

/**
 * The two local messages a gate reads: HEAD's, and the newest non-merge commit's on HEAD's first-parent chain (the
 * same message when HEAD is not a merge). `git(args)` runs one git command in the checkout and returns its stdout,
 * or "" on failure.
 */
export function branchCommitMessages(git) {
  return [
    git(["log", "-1", "--format=%B", "HEAD"]),
    git(["log", "-1", "--no-merges", "--first-parent", "--format=%B", "HEAD"]),
  ];
}

/** Most first-parent merge hops a CI walk follows before giving up (a branch with this many master merges in a row). */
export const MAX_MERGE_HOPS = 20;
