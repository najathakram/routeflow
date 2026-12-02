// How many reads a PR needs, and the path rules behind it: ONE rule for the merge desk (merge-desk.mjs) and the
// review queue (review-queue.mjs), so the queue never shows "complete" on a PR the desk still refuses.
// No database client and no review-tier import, so importing this never puts a file in the live-target guard's scope.
import { isDocsOnly as noCodeOnly } from "../lib/docs-only.mjs";
import { registrySource } from "../lib/registry-root.mjs";

export const startsAny = (f, prefixes = []) => prefixes.some((p) => f.startsWith(p));

/** The bug register feeds campaign-check, so a PR touching it is never docs-only, even a .md file. */
export const isRegisterPath = (f, prefix = registrySource().prefix) =>
  f === prefix || f.startsWith(`${prefix}/`);

/** Tiny glob: "**.md" or "**" + "/*.md" (suffix), "dir/**" (prefix), or an exact path. */
export const globMatch = (f, g) => {
  if (g.startsWith("**/*")) return f.endsWith(g.slice(4));
  if (g.startsWith("**")) return f.endsWith(g.slice(2));
  if (g.endsWith("/**")) return f.startsWith(g.slice(0, -2));
  return f === g;
};
export const matchesAny = (f, globs = []) => globs.some((g) => globMatch(f, g));

/** All PR files from the REST files API (gives previous_filename for renames), paginated. */
export function listFiles(gh, repo, n) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/pulls/${n}/files?per_page=100`,
    "--jq",
    '.[] | [.filename, (.previous_filename // ""), .status, .additions, .deletions] | @json',
  ]);
  return String(out)
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const [filename, previous, status, additions, deletions] = JSON.parse(l);
      return { filename, previous: previous || null, status, additions, deletions };
    });
}

/** Every path a PR touches: the new AND the previous path of each renamed file. */
export const prPaths = (files) => [
  ...new Set(files.flatMap((f) => [f.filename, f.previous].filter(Boolean))),
];

/** Docs-only: every path (old and new) matches docsGlobs and none is under the bug register. */
export const isDocsOnly = (paths, config) =>
  paths.length > 0 && paths.every((f) => matchesAny(f, config.docsGlobs) && !isRegisterPath(f));

/**
 * The trailer ("Bookkeeping-Follow-Up: pending") says a code follow-up bookkeeping PR is owed. A PR with no code owes
 * none, so it needs no trailer: docs-only (above), or no code at all by the push gates' own definition
 * (scripts/lib/docs-only.mjs), which counts the bug register's data files (non-executable files under the register prefix) as docs.
 * Reads and tested-base freshness do NOT follow this: a register PR stays off the docs-only shortcuts (campaign-check
 * in CI reads the register), only the trailer is waived. Fails closed: an empty path list needs the trailer.
 */
export const trailerExempt = (paths, config) => isDocsOnly(paths, config) || noCodeOnly(paths);

/** Reads needed. Anything but tier 2 (tier 1, unknown, classifier error) needs 2; tier-2 docs need 1; other
 * tier-2 PRs follow trustedClassifier, except paths under untrustedPrefixes. */
export function marksNeeded({ tier, docsOnly, paths, config }) {
  if (tier !== 2) return 2;
  if (docsOnly) return 1;
  const untrusted = paths.some((f) => startsAny(f, config.untrustedPrefixes));
  return config.trustedClassifier && !untrusted ? 1 : 2;
}

/**
 * A UI file: anything under config.uiCapturePrefixes (web app/components, mobile app/components) that is not a test
 * (*.test.*, *.spec.*, or any __tests__/ or e2e/ segment). House rule: a UI PR needs captures at 1440/768/390 from
 * one host before it merges (the desk refuses it without them, ui-captures).
 */
export const isUiPath = (f, config) =>
  startsAny(f, config.uiCapturePrefixes) &&
  !/\.(test|spec)\.[cm]?[jt]sx?$/i.test(f) &&
  !/(^|\/)(__tests__|e2e)\//i.test(f);
