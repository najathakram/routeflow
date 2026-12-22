// Checks a PR body's capture rows with the runner's own parser and validator (rows.mjs + seed-map.json).
// Usage: node scripts/beta/validate-body.mjs <body file>. Exit 0 = ok or no block; exit 1 = the runner would refuse it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertWidthCoverage, parseRows, validateRows } from "./rows.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRONG_FENCE_RE = /```(?:json|js|javascript)\s*\n([\s\S]*?)\n```/g;

const looksLikeRows = (text) => {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) && v.some((r) => r && typeof r === "object" && "steps" in r);
  } catch {
    return false;
  }
};

/** { ok, rows } | { ok, rows: 0, none } | { ok: false, message }. seedMap defaults to the runner's file. */
export function validateBody(body, seedMap) {
  try {
    const rows = parseRows(body);
    // "No block" is the runner's own test (run-next.mjs): zero rows.
    if (!rows.length) {
      for (const m of (body ?? "").matchAll(WRONG_FENCE_RE))
        if (looksLikeRows(m[1]))
          return {
            ok: false,
            message:
              "capture rows are in a ```json/```js fence; the runner reads only ```beta-captures: change the fence tag.",
          };
      return { ok: true, rows: 0, none: true };
    }
    const map =
      seedMap ??
      JSON.parse(
        readFileSync(process.env.BETA_SEED_MAP ?? path.join(HERE, "seed-map.json"), "utf8"),
      );
    const valid = validateRows(rows, map);
    assertWidthCoverage(valid);
    return { ok: true, rows: valid.length };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/beta/validate-body.mjs <PR body file>");
    process.exit(2);
  }
  const r = validateBody(readFileSync(file, "utf8"));
  if (!r.ok) {
    console.error(r.message);
    process.exit(1);
  }
  console.log(r.none ? "no beta-captures block" : `OK ${r.rows} rows`);
}
