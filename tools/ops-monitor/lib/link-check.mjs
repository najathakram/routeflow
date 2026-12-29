// `rf event link` guard: does a PR's title read like the item it is being linked to? A wrong id
// looks like finished work on the wrong item, and nothing else in the monitor can tell.
import { spawnSync } from "node:child_process";
import { GITHUB_REPO } from "./config.mjs";
import { itemIdsFromBranch } from "./ids.mjs";
import { fixLinksFor, isNoiseMergedPr, isRevertPr } from "./reconcile.mjs";

// Words most titles carry, so sharing one proves nothing: commit types, workspaces, small words.
const NOISE = new Set(
  (
    "feat fix chore docs doc test refactor perf build style revert " +
    "web api mobile app " +
    "the and for with from into that this not when add new use all per via out off also only " +
    "make get set show update change remove"
  ).split(" "),
);

/** A title's meaningful words, lower-cased, plurals folded. */
function words(title) {
  const out = new Set();
  for (const raw of String(title ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)) {
    const w = raw.length > 3 && raw.endsWith("s") ? raw.slice(0, -1) : raw;
    if (w.length >= 3 && !NOISE.has(w)) out.add(w);
  }
  return out;
}

/** True when the PR title names the item's id or shares a meaningful word with its title. */
export function linkMatches(item, prTitle) {
  const named = String(prTitle ?? "")
    .toLowerCase()
    .split(/[^a-z0-9-]+/);
  if (named.includes(item.id.toLowerCase())) return true;
  const theirs = words(prTitle);
  return [...words(item.title)].some((w) => theirs.has(w));
}

const workIds = (text) => String(text ?? "").match(/\bW-\d{1,5}\b/g) ?? [];
const ID = "(?:W-|B|rows? )\\d{1,5}(?![\\w-])";
const IDS = `(${ID}(?:(?:,? and |, ?)${ID})*)`;
const CLOSES_RE = new RegExp(`^[ \\t*-]*(?:closes|fixes):?[ \\t]+${IDS}[.*\\s]*$`, "gim");
// HTML comments and code blocks, to their end or the body's.
const HIDDEN_RE = /<!--[^]*?(?:-->|(?![^]))|^[ \t]*(`{3,}|~{3,})[^]*?(?:^[ \t]*\1|(?![^]))/gm;
const NAMES_RE = new RegExp(`^[ \\t*-]*(?:items?|part of|closes|fixes):?[ \\t*]+${IDS}`, "gim");
const BOOKKEEPING_RE = /^(?:docs|chore)(?:\([^)]*\))?: .*\bbookkeeping\b/i;

// Items a PR's body says it finishes, alone on its line: the only words that let auto-status write
// `live`. "Closes W-1 P4b-2 (...)" was one slice of many (#5558).
export const closedBy = (body) =>
  [
    ...String(body ?? "")
      .replace(HIDDEN_RE, "")
      .matchAll(CLOSES_RE),
  ].flatMap((m) => m[1].match(/W-\d+|\d+|B\d+/gi).map((id) => id.toUpperCase()));

/**
 * The board items an open PR is for: ids in its title or branch, and body ids on a line that starts
 * "Item", "Part of", "Closes" or "Fixes" (bodies cite other items as background everywhere else).
 * Bookkeeping, docs, train and revert PRs name items they don't build.
 */
export function itemsNamedBy({ title, body, branch }, items) {
  if (isNoiseMergedPr({ title, branch }) || isRevertPr({ title, branch })) return [];
  if (BOOKKEEPING_RE.test(title ?? "")) return [];
  const branchIds = String(branch ?? "").matchAll(/(?<![a-z0-9])w-?(\d{1,5})(?![a-z0-9])/gi);
  const ids = [
    ...workIds(title),
    ...[...branchIds].map((m) => `W-${m[1]}`),
    ...[...String(body ?? "").matchAll(NAMES_RE)].flatMap((m) => workIds(m[1])),
    ...fixLinksFor({ title, body }, new Set(items.keys())),
    ...itemIdsFromBranch(branch), // B-ids only: a bare number in a branch is too weak for a link
  ];
  return [...new Set(ids)].filter((id) => items.has(id));
}

/** The PR's title from gh (RF_GH_CMD, a JSON argv, replaces it), or null when it cannot be read. */
export function readPrTitle(pr, { env = process.env, run = spawnSync } = {}) {
  const [cmd, ...base] = env.RF_GH_CMD ? JSON.parse(env.RF_GH_CMD) : ["gh"];
  const r = run(
    cmd,
    [...base, "pr", "view", String(pr), "--repo", GITHUB_REPO, "--json", "title", "--jq", ".title"],
    { encoding: "utf8", timeout: 20000, env },
  );
  if (r.error || r.status !== 0) return null;
  return String(r.stdout ?? "").trim() || null;
}
