/**
 * IF-3c PR 23b: the census of every non-spec file that reads `Invoice` money (prisma findMany / findFirst / aggregate /
 * groupBy / count, or raw SQL FROM/JOIN "Invoice", in a file that names a money field). Each reader declares what an
 * opening-balance invoice (marker `legacyDocumentId`) means to it:
 *   I    include: the customer owes it (receivables, statements, aging, the account block, lists, open balances).
 *   X    exclude: it is not a sale (sales, tax, commission, analytics): the file spreads EXCLUDE_OPENING_INVOICES(_SQL).
 *   N/A  order-bound or by-id: a marked invoice has no order and no lines, and these reads act on one known invoice or
 *        on an order's invoices, so it can never be reached. A reason is required.
 *   per-site  a file that mixes: every call site carries `// census: I|X|N/A <why>` within 6 lines above it.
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

export interface Reader {
  /** Path relative to the scanned root, forward slashes. */
  file: string;
  source: string;
  /** 0-based line index of every call site. */
  sites: number[];
}

export function scanReaders(root: string): { scanned: number; readers: Reader[] } {
  const files = listSourceFiles(root);
  const readers: Reader[] = [];
  for (const f of files) {
    const source = readFileSync(f, "utf8");
    if (!MONEY.test(source)) continue;
    const sites: number[] = [];
    for (const m of source.matchAll(CALL_SITE)) {
      sites.push(source.slice(0, m.index).split("\n").length - 1);
    }
    if (sites.length) readers.push({ file: relative(root, f).split(sep).join("/"), source, sites });
  }
  return { scanned: files.length, readers };
}

/** The predicate text a reader of verdict X must carry (the spread, or the raw-SQL fragment). */
export const PREDICATE_TEXT = "EXCLUDE_OPENING_INVOICES";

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
      problems.push(`${r.file}: reads Invoice money and declares neither include nor exclude`);
      continue;
    }
    if (!d.why.trim()) problems.push(`${r.file}: a declaration needs a reason`);
    const lines = r.source.split("\n");
    if (d.v === "per-site") {
      for (const s of r.sites) {
        const above = lines.slice(Math.max(0, s - 6), s + 1).join("\n");
        const m = above.match(/\/\/ census: (I|X|N\/A) \S/g);
        if (!m) {
          problems.push(`${r.file}:${s + 1}: call site has no "// census: I|X|N/A <why>" marker`);
          continue;
        }
        const verdict = m[m.length - 1].split(" ")[2];
        const below = lines.slice(s, s + 16).join("\n");
        if (verdict === "X" && !below.includes(PREDICATE_TEXT)) {
          problems.push(`${r.file}:${s + 1}: declared X but the predicate is not within 15 lines`);
        }
        if (verdict !== "X" && below.includes(PREDICATE_TEXT)) {
          problems.push(`${r.file}:${s + 1}: declared ${verdict} but the predicate is applied`);
        }
      }
    } else if (d.v === "X") {
      if (!r.source.includes(PREDICATE_TEXT))
        problems.push(`${r.file}: declared X but never uses the predicate`);
    } else if (r.source.includes(PREDICATE_TEXT)) {
      problems.push(`${r.file}: declared ${d.v} but uses the exclusion predicate`);
    }
  }
  for (const f of Object.keys(declared)) {
    if (!seen.has(f)) problems.push(`${f}: declared but no longer a reader (remove the row)`);
  }
  return problems;
}
