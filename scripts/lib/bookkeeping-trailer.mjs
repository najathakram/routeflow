// The Bookkeeping Option B trailer (owner ruling 2026-09-05), read one way by both gates that check it:
// .claude/hooks/stop.mjs Gates 2/3 (local) and scripts/ci/pr-form.mjs (CI).
//
// WHICH commits (#4727, R-677): a "merge master" commit as a branch's HEAD carries no trailer of its own, so a
// HEAD-only read turned every routine master merge red. Both gates read the branch's OWN commits only, the ones NOT on
// the base (local: `HEAD ^origin/master`; CI: the compare API between the PR's base and head): HEAD, and the newest
// non-merge commit among them. They pass when either carries the trailer. Master's squash commits carry the trailer
// too, so a read that can reach them (a first-parent walk on a branch merged in reverse order) lets a trailer-less
// branch pass; bounding by the base closes that whatever the merge order. With no base ref (a fixture, a fresh clone
// without origin/master) the read is HEAD's message only.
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

/** The base a local read is bounded by (the remote-tracking master, as the PR's base is in CI). */
export const LOCAL_BASE_REF = "origin/master";

/**
 * The local messages a gate reads: HEAD's and the newest non-merge commit's, both among the commits NOT on
 * `LOCAL_BASE_REF` (none when HEAD is on the base). With no base ref, HEAD's message alone. `git(args)` runs one git
 * command in the checkout and returns its stdout, or "" on failure.
 */
export function branchCommitMessages(git) {
  const base = git(["rev-parse", "--verify", "--quiet", `${LOCAL_BASE_REF}^{commit}`]).trim();
  if (!base) return [git(["log", "-1", "--format=%B", "HEAD"])];
  return [
    git(["log", "-1", "--format=%B", "HEAD", `^${base}`]),
    git(["log", "-1", "--no-merges", "--format=%B", "HEAD", `^${base}`]),
  ];
}

// WHAT counts as a map update (lead ruling on R-726, 2026-12-01): the HAND-written map only. The fleet job
// code-map-refresh owns `.claude/code-map/generated/**` and `_meta.json` (its `generated` block), and its auto PR
// carries nothing else. Counting those let the auto PR's squash commit re-anchor stop.mjs Gate 2b, and a PR whose
// only map change was machine-owned skip the trailer, so code since the last hand landing went unflagged. Both
// gates read this one rule: stop.mjs (isHandMapPath for files, HAND_MAP_PATHSPECS for the `git log` anchor) and
// pr-form.mjs (isHandMapPath).
const MAP_PREFIX = ".claude/code-map/";
const MACHINE_MAP_DIR = ".claude/code-map/generated/";
const MACHINE_MAP_FILE = ".claude/code-map/_meta.json";

/** True for a path in the hand-written code map (not generated/**, not _meta.json). */
export function isHandMapPath(file) {
  const p = String(file).replace(/\\/g, "/");
  return p.startsWith(MAP_PREFIX) && !p.startsWith(MACHINE_MAP_DIR) && p !== MACHINE_MAP_FILE;
}

/** git pathspecs for the same set, e.g. `git log -1 --format=%H -- ...HAND_MAP_PATHSPECS`. */
export const HAND_MAP_PATHSPECS = [
  MAP_PREFIX.slice(0, -1),
  `:(exclude)${MACHINE_MAP_DIR.slice(0, -1)}`,
  `:(exclude)${MACHINE_MAP_FILE}`,
];

/** The newest non-merge commit in a compare API commit list (oldest first): the branch's last real commit. */
export const lastOwnCommit = (commits) =>
  [...(commits ?? [])].reverse().find((c) => (c?.parents?.length ?? 0) <= 1);
