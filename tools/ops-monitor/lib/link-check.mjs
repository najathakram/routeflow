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
const BOOKKEEPING_RE = /^(?:docs|chore)(?:\([^)]*\))?: .*\bbookkeeping\b/i;
// Where a body says what the PR is for: "Item W-1, part 1 of 2", "Part of W-1", "Fixes W-1, W-2".
const BODY_LEAD_RE =
  /(?:^[\s>*_#-]*(?:items?|part of)|\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?))\s*:?[\s*]+(W-\d{1,5}(?:(?:\s*(?:,|\/|&|\band\b)\s*)+W-\d{1,5})*)\b/gim;

/**
 * The board items a PR is for, as [{ id, part }]: ids in its title or branch, and body ids where the
 * body says so. Bodies also cite other items as background, and a link can make an item live, so a
 * plain mention counts only when it is the one item named anywhere; else the untracked-pr alarm asks.
 * Bookkeeping, docs, train and revert PRs name items they don't build. `part`: "W-1, part 2".
 */
export function itemsNamedBy({ title, body, branch }, items) {
  if (isNoiseMergedPr({ title, branch }) || isRevertPr({ title, branch })) return [];
  if (BOOKKEEPING_RE.test(title ?? "")) return [];
  const onBoard = (ids) => [...new Set(ids)].filter((id) => items.has(id));
  const branchIds = String(branch ?? "").matchAll(/(?<![a-z0-9])w-?(\d{1,5})(?![a-z0-9])/gi);
  let ids = onBoard([
    ...workIds(title),
    ...[...branchIds].map((m) => `W-${m[1]}`),
    ...[...String(body ?? "").matchAll(BODY_LEAD_RE)].flatMap((m) => workIds(m[1])),
    ...fixLinksFor({ title, body }, new Set(items.keys())),
    ...itemIdsFromBranch(branch), // B-ids only: a bare number in a branch is too weak for a link
  ]);
  if (ids.length === 0) {
    const mentioned = onBoard(workIds(body));
    if (mentioned.length === 1) ids = mentioned;
  }
  const text = `${title ?? ""}\n${body ?? ""}`;
  return ids.map((id) => ({
    id,
    part: new RegExp(
      `\\b${id}\\b[\\s,(*]{1,4}(?:part|PR|slice)\\s+(?:\\d|\\w+\\s+of\\b)|\\bpart(?:\\s+\\w+)?\\s+of\\s+${id}\\b`,
      "i",
    ).test(text),
  }));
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
