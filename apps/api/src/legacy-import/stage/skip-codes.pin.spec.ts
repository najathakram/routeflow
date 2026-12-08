import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { OPEN_ITEM_ISSUE_CODES } from "../opening-balance/open-items-profile";
import { DEFER_TO_HELD_DOCUMENT_CODES, SKIP_CODE_CLASS } from "./skip-codes";
import { STAGE_ISSUE_CODES } from "./stage-types";

/**
 * R-2566 F1 pin: a code legacy-import writes is classified as "defer" (a batch skipped a document another batch holds) or
 * "own" in `skip-codes.ts`. A new code with no entry, or an entry for a code that no longer exists, fails here.
 */
const ROOT = join(__dirname, "..");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "testing" ? [] : walk(p);
    return /\.ts$/.test(f) && !/\.(spec|test)\.ts$/.test(f) ? [p] : [];
  });

describe("legacy-import skip codes are all classified (R-2566 F1)", () => {
  const fromConsts = [
    ...Object.values(STAGE_ISSUE_CODES),
    ...Object.values(OPEN_ITEM_ISSUE_CODES),
  ] as string[];
  const issueType = readFileSync(join(ROOT, "parse", "legacy-issue.ts"), "utf8");
  const union = issueType.slice(
    issueType.indexOf("export type LegacyIssueCode"),
    issueType.indexOf("export interface LegacyIssue"),
  );
  const fromParser = [...union.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!);

  it("every code in the closed lists and the parser's union has an entry", () => {
    const missing = [...new Set([...fromConsts, ...fromParser])].filter(
      (c) => !(c in SKIP_CODE_CLASS),
    );
    expect(missing).toEqual([]);
  });

  it("every entry is a code that still exists", () => {
    const known = new Set([...fromConsts, ...fromParser]);
    expect(Object.keys(SKIP_CODE_CLASS).filter((c) => !known.has(c))).toEqual([]);
  });

  it('a code literal written as `code: "X"` in source is classified too', () => {
    const literals = new Set<string>();
    for (const f of walk(ROOT)) {
      for (const m of readFileSync(f, "utf8").matchAll(/\bcode:\s*"([A-Z][A-Z0-9_]+)"/g)) {
        literals.add(m[1]!);
      }
    }
    // codes of other families (poster holds, refusals, bind errors) are not issue codes: the issue table never gets them
    const otherFamilies = new Set([
      "NO_CUSTOMER",
      "CUSTOMER_REMOVED",
      "AMOUNT_TOO_LARGE",
      "NEGATIVE_AMOUNT",
      "TOTALS_DIFFER",
      "HAS_ERROR_ITEM",
      "MONEY_SINCE_CUTOVER",
      "NOT_IN_BATCH",
      "FAILED",
      "ALREADY_POSTED",
      "BUSY",
      "TIMEOUT",
      "NOT_TRIED",
    ]);
    const missing = [...literals].filter((c) => !(c in SKIP_CODE_CLASS) && !otherFamilies.has(c));
    expect(missing).toEqual([]);
  });

  it("the defer list is the seven skip-because-held codes", () => {
    expect([...DEFER_TO_HELD_DOCUMENT_CODES].sort()).toEqual(
      [
        "DOCUMENT_CHANGED",
        "DOCUMENT_STAGED_CONCURRENTLY",
        "DUPLICATE_DOCUMENT",
        "LINKED_MATCH_CONFLICT",
        "LINKED_MATCH_IN_OTHER_BATCH",
        "OPENING_ITEM_MATCH",
        "OPEN_ITEM_KEY_TAKEN",
      ].sort(),
    );
  });
});
