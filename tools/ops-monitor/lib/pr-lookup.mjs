// Look up PRs by number, for auto-status. The collector's github source polls only the newest 50 merged
// PRs, so a long item whose early PRs fell out of that window never counted as all-landed (W-2314).
// A MERGED or CLOSED PR never changes, so its facts are cached on disk for good; an OPEN or unknown PR
// is never cached. Any error throws: the caller skips the pass (fail open), never guesses.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const LOOKUP_BATCH = 50;
const FIELDS = "number state title headRefName baseRefName mergedAt url mergeCommit { oid }";

/** One GraphQL document asking for every number as an alias `p<number>`. */
export function buildLookupQuery(numbers, owner, repo) {
  const aliases = numbers.map((n) => `p${n}: pullRequest(number: ${Number(n)}) { ${FIELDS} }`);
  return `query { repository(owner: "${owner}", name: "${repo}") { ${aliases.join(" ")} } }`;
}

/** GraphQL JSON -> cache entries (MERGED and CLOSED only), keyed by number. */
export function parseLookup(json) {
  const repo = json?.data?.repository ?? {};
  const out = {};
  for (const n of Object.values(repo)) {
    if (!n || (n.state !== "MERGED" && n.state !== "CLOSED")) continue;
    out[n.number] =
      n.state === "MERGED"
        ? {
            state: "MERGED",
            number: n.number,
            title: n.title,
            branch: n.headRefName,
            base: n.baseRefName ?? null,
            mergedAt: n.mergedAt ?? null,
            mergeSha: n.mergeCommit?.oid ?? null,
            url: n.url ?? null,
          }
        : { state: "CLOSED", number: n.number };
  }
  return out;
}

function readCache(file) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  } catch {
    return {}; // a torn cache only costs a re-fetch
  }
}

/**
 * `{ merged: [pr], closed: [number] }` for the given PR numbers. `ask(query)` returns the GraphQL JSON.
 * Cached facts are used first; the rest go out in batches, cache written after each batch so a failure
 * part-way keeps the progress. Throws when a batch fails.
 */
export async function lookupPrs({ numbers, ask, cacheFile, owner, repo }) {
  const cache = readCache(cacheFile);
  const todo = [...new Set(numbers)].filter((n) => !cache[n]);
  for (let i = 0; i < todo.length; i += LOOKUP_BATCH) {
    const found = parseLookup(
      await ask(buildLookupQuery(todo.slice(i, i + LOOKUP_BATCH), owner, repo)),
    );
    Object.assign(cache, found);
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(cache));
  }
  const merged = [];
  const closed = [];
  for (const n of new Set(numbers)) {
    const c = cache[n];
    if (c?.state === "MERGED") merged.push(c);
    else if (c?.state === "CLOSED") closed.push(Number(n));
  }
  return { merged, closed };
}
