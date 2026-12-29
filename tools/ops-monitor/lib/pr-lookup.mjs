// Look up PRs by number, for auto-status. The collector's github source polls only the newest 50 merged
// PRs, so a long item whose early PRs fell out of that window never counted as all-landed (W-2314).
// A MERGED PR never changes, so its facts are cached on disk for good; CLOSED and NOT_FOUND are cached for
// a day; an OPEN PR is never cached. Any error throws: the caller skips the pass (fail open), never guesses.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { closedBy } from "./link-check.mjs";

export const LOOKUP_BATCH = 50;
const FIELDS = "number state title body headRefName baseRefName mergedAt url mergeCommit { oid }";

/** One GraphQL document asking for every number as an alias `p<number>`. */
export function buildLookupQuery(numbers, owner, repo) {
  const aliases = numbers.map((n) => `p${n}: pullRequest(number: ${Number(n)}) { ${FIELDS} }`);
  return `query { repository(owner: "${owner}", name: "${repo}") { ${aliases.join(" ")} } }`;
}

/** CLOSED and NOT_FOUND can change (a reopened PR, a late-created one), so they expire; MERGED never does. */
export const NEGATIVE_TTL_MS = 24 * 3600_000;

/**
 * GraphQL JSON -> cache entries keyed by number. `numbers` are the ones asked for: one that comes back
 * null (an issue number, a typo) is NOT_FOUND. OPEN is never cached. Throws when the repository is absent,
 * so a wholly failed answer is never read as "not found".
 */
export function parseLookup(json, numbers = [], now = Date.now()) {
  const repo = json?.data?.repository;
  if (!repo || typeof repo !== "object") throw new Error("PR lookup returned no repository");
  const out = {};
  for (const num of numbers) {
    const n = repo[`p${num}`];
    if (!n) out[num] = { state: "NOT_FOUND", number: Number(num), at: now };
    else if (n.state === "MERGED")
      out[num] = {
        state: "MERGED",
        number: n.number,
        title: n.title,
        closes: closedBy(n.body),
        branch: n.headRefName,
        base: n.baseRefName ?? null,
        mergedAt: n.mergedAt ?? null,
        mergeSha: n.mergeCommit?.oid ?? null,
        url: n.url ?? null,
      };
    else if (n.state === "CLOSED") out[num] = { state: "CLOSED", number: n.number, at: now };
  }
  return out;
}

const fresh = (c, now) => c && (c.state === "MERGED" || now - (c.at ?? 0) < NEGATIVE_TTL_MS);

function readCache(file) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  } catch {
    return {}; // a torn cache only costs a re-fetch
  }
}

/**
 * `{ merged: [pr], closed: [number] }` for the given PR numbers; `closed` = CLOSED unmerged or NOT_FOUND,
 * both ignored by the plan. `ask(query)` returns the GraphQL JSON (partial data with null aliases is fine).
 * Fresh cached facts are used first; the rest go out in batches, cache written after each batch so a
 * failure part-way keeps the progress. Throws when a batch fails.
 */
export async function lookupPrs({ numbers, ask, cacheFile, owner, repo, now = Date.now() }) {
  const cache = readCache(cacheFile);
  const todo = [...new Set(numbers)].filter((n) => !fresh(cache[n], now));
  for (let i = 0; i < todo.length; i += LOOKUP_BATCH) {
    const batch = todo.slice(i, i + LOOKUP_BATCH);
    const found = parseLookup(await ask(buildLookupQuery(batch, owner, repo)), batch, now);
    Object.assign(cache, found);
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(cache));
  }
  const merged = [];
  const closed = [];
  for (const n of new Set(numbers)) {
    const c = cache[n];
    if (!fresh(c, now)) continue;
    if (c.state === "MERGED") merged.push(c);
    else closed.push(Number(n));
  }
  return { merged, closed };
}
