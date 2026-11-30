/**
 * W-1485 R7 (SA-1308): headings over an invoice's STORED line order. Presentation, not money: no money helper imports it.
 *
 * An invoice is frozen at create with `lineGrouping` ("category" or null); each line carries a snapshotted
 * `productCategoryLabel`. Renderers hand this function the lines already in stored order (`position`) and print the
 * sections it returns. It NEVER sorts (no comparator, no `localeCompare`; SA-874), never mutates its input, and returns new
 * arrays, so the send fingerprint that hashes lines in array order cannot move.
 *
 *   - `grouping` other than "category" (null, undefined, anything else): returns `null`; the caller renders as it always did.
 *   - Sections follow the FIRST appearance of their label in the input; lines keep input order inside a section.
 *   - A label matches by `trim().toLowerCase()` ("Beverages" and "beverages " are one section); the title is the first-seen
 *     trimmed spelling.
 *   - A null, empty or blank label goes to ONE "Other items" section, always last, present only when it has lines. Inside it
 *     the NSF bounce-fee line moves to the end (relative order kept), so a fee never sits above manual charges.
 */
import type { InvoiceItemSystemKind } from "@routeflow/types";

export const OTHER_ITEMS_TITLE = "Other items";

/** The `systemKind` the NSF bounce-fee line carries: the only system kind this grouping moves (IMPORTED_SUMMARY stays in place). */
const NSF_FEE_KIND: InvoiceItemSystemKind = "NSF_FEE";

/** The Other section's key: starts with a NUL, which a trimmed real label can never produce. */
const OTHER_KEY = "\u0000other";

export interface GroupableLine {
  productCategoryLabel?: string | null;
  systemKind?: string | null;
}

export interface InvoiceLineSection<T> {
  key: string;
  title: string;
  lines: T[];
  other: boolean;
}

export function groupInvoiceLines<T extends GroupableLine>(
  orderedLines: readonly T[],
  grouping: string | null | undefined,
): InvoiceLineSection<T>[] | null {
  if (grouping !== "category") return null;

  const sections: InvoiceLineSection<T>[] = [];
  const byKey = new Map<string, InvoiceLineSection<T>>();
  const other: T[] = [];

  for (const line of orderedLines) {
    const title = (line.productCategoryLabel ?? "").trim();
    if (title === "") {
      other.push(line);
      continue;
    }
    const key = title.toLowerCase();
    let section = byKey.get(key);
    if (!section) {
      section = { key, title, lines: [], other: false };
      byKey.set(key, section);
      sections.push(section);
    }
    section.lines.push(line);
  }

  if (other.length > 0) {
    const isNsf = (line: T) => line.systemKind === NSF_FEE_KIND;
    sections.push({
      key: OTHER_KEY,
      title: OTHER_ITEMS_TITLE,
      lines: [...other.filter((line) => !isNsf(line)), ...other.filter(isNsf)],
      other: true,
    });
  }

  return sections;
}
