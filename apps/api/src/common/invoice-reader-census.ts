/**
 * IF-3c PR 23b: the census of every non-spec file that reads `Invoice` money (prisma findMany / findFirst / aggregate /
 * groupBy / count, or raw SQL FROM/JOIN "Invoice", in a file that names a money field). Each reader declares what an
 * opening-balance invoice (marker `legacyDocumentId`) means to it. A paid-back charge (W-3415, `PAID_BACK_CHARGE_PREFIX`) is
 * the same question with the same answer (owed, never a sale), so the one predicate covers both:
 *   I    include: the customer owes it (receivables, statements, aging, the account block, lists, open balances).
 *   X    exclude: it is not a sale (sales, tax, commission, analytics): EVERY read in the file spreads
 *        EXCLUDE_OPENING_INVOICES(_SQL) inside its own call expression (an import alone does not pass).
 *   N/A  order-bound or by-id: a marked invoice has no order (one "Balance brought forward" line, no product), and these reads act on one known invoice or
 *        on an order's invoices, so it can never be reached. A reason is required.
 *   per-site  a file that mixes: every call site carries `// census: I|X|N/A <why>` within 6 lines above it, and an X
 *        site must spread the predicate inside its own call.
 * The predicate lives in common/invoiced-sales.ts; this file only scans.
 */
import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";

export type Verdict = "I" | "X" | "N/A";
export type Declaration = Verdict | "per-site";

const CALL_SITE =
  /\.invoice\.(?:findMany|findFirst|aggregate|groupBy|count)\s*\(|(?:FROM|JOIN)\s+"Invoice"/g;
const MONEY = /\b(?:total|subtotal|taxAmount|amountPaid|balanceDue)\b/;

export function listSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "testing" || e.name === "node_modules") continue;
        walk(p);
      } else if (
        p.endsWith(".ts") &&
        !/\.(spec|test)\.ts$/.test(p) &&
        !e.name.startsWith("invoice-reader-census") // this scanner names the patterns it looks for
      ) {
        out.push(p);
      }
    }
  };
  walk(root);
  return out;
}

export interface Site {
  /** 0-based line index of the call. */
  line: number;
  /** The call expression, from the call start to its matching close paren; for raw SQL, the 15 lines from the match. */
  text: string;
  /** The 12 lines above the call (a bare `where` argument is resolved there). */
  above: string;
}

export interface Reader {
  /** Path relative to the scanned root, forward slashes. */
  file: string;
  source: string;
  sites: Site[];
}

/** Text of the balanced (...) opening at `open` (the index of the "("), or to the end of the source if unbalanced. */
function balanced(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

export function scanReaders(root: string): { scanned: number; readers: Reader[] } {
  const files = listSourceFiles(root);
  const readers: Reader[] = [];
  for (const f of files) {
    const source = readFileSync(f, "utf8");
    if (!MONEY.test(source)) continue;
    const lines = source.split("\n");
    const sites: Site[] = [];
    for (const m of source.matchAll(CALL_SITE)) {
      const line = source.slice(0, m.index).split("\n").length - 1;
      if (/^\s*(\*|\/\/|\/\*)/.test(lines[line])) continue; // a comment that names a query is not a read
      const text = m[0].endsWith("(")
        ? balanced(source, m.index! + m[0].length - 1)
        : lines.slice(line, line + 16).join("\n");
      sites.push({ line, text, above: lines.slice(Math.max(0, line - 12), line).join("\n") });
    }
    if (sites.length) readers.push({ file: relative(root, f).split(sep).join("/"), source, sites });
  }
  return { scanned: files.length, readers };
}

/** The predicate text a read of verdict X must carry (the spread, or the raw-SQL fragment). */
export const PREDICATE_TEXT = "EXCLUDE_OPENING_INVOICES";

/**
 * A call site is guarded when the predicate sits INSIDE its own call expression, not merely somewhere in the file (an
 * import alone must not pass). A bare `where` argument (`findFirst({ where })`) is resolved to the `where` built in the
 * 12 lines above.
 */
export function siteGuarded(site: Site): boolean {
  if (site.text.includes(PREDICATE_TEXT)) return true;
  const bare = /[{,]\s*where\s*[,}]/.test(site.text);
  return bare && site.above.includes(PREDICATE_TEXT);
}

const DECL = "apps/api/src/common/invoice-reader-census.declarations.ts";

/** Problems in `readers` against `declared`; empty = the census holds. */
export function censusProblems(
  scan: { scanned: number; readers: Reader[] },
  declared: Record<string, { v: Declaration; why: string }>,
): string[] {
  const problems: string[] = [];
  if (scan.scanned === 0 || scan.readers.length === 0) {
    return [
      `the scan read ${scan.scanned} files and found ${scan.readers.length} readers: a vacuous pass is a failure`,
    ];
  }
  const seen = new Set<string>();
  for (const r of scan.readers) {
    seen.add(r.file);
    const d = declared[r.file];
    if (!d) {
      problems.push(
        `${r.file}: reads Invoice money and declares neither include nor exclude. Fix: add a row for it to ${DECL} ` +
          `(I = the customer owes it; X = not a sale, so spread EXCLUDE_OPENING_INVOICES into the read; N/A = order-bound or by id, with a reason).`,
      );
      continue;
    }
    if (!d.why.trim()) problems.push(`${r.file}: a declaration needs a reason (${DECL})`);
    const lines = r.source.split("\n");
    for (const site of r.sites) {
      const at = `${r.file}:${site.line + 1}`;
      const guarded = siteGuarded(site);
      let verdict: Verdict;
      if (d.v === "per-site") {
        const above = lines.slice(Math.max(0, site.line - 6), site.line + 1).join("\n");
        const m = above.match(/\/\/ census: (I|X|N\/A) \S/g);
        if (!m) {
          problems.push(
            `${at}: call site has no "// census: I|X|N/A <why>" marker. Fix: add one on the line above the call, or declare the whole file in ${DECL}`,
          );
          continue;
        }
        verdict = m[m.length - 1].split(" ")[2] as Verdict;
      } else {
        verdict = d.v;
      }
      if (verdict === "X" && !guarded) {
        problems.push(
          `${at}: declared X but this read does not spread EXCLUDE_OPENING_INVOICES inside its own call. Fix: add it to this read's where, ` +
            `or mark this site "// census: I|N/A <why>" and make ${r.file} per-site in ${DECL}`,
        );
      }
      if (verdict !== "X" && guarded) {
        problems.push(
          `${at}: declared ${verdict} but this read applies the exclusion predicate (${DECL})`,
        );
      }
    }
  }
  for (const f of Object.keys(declared)) {
    if (!seen.has(f))
      problems.push(`${f}: declared but no longer a reader (remove its row from ${DECL})`);
  }
  return problems;
}
