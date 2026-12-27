import * as React from "react";
import { round3 } from "@routeflow/pricing";
import { archivedMessage, resolveProductByCode } from "@/lib/barcode-resolve";
import { sellableOnly } from "@/lib/product-search-groups";
import type { ProductOption } from "./ProductCombobox";

/**
 * W-2561: one scanned code on a supplier bill. `product` is the exact match, never a guess and never a family.
 * Without one, `miss` says why; `matches` (near ones to offer, maybe none) is set only when the item is unknown.
 */
export async function resolveBillScan(
  code: string,
): Promise<{ product?: ProductOption; matches?: ProductOption[]; miss: string }> {
  const miss = `Item not found: ${code.trim()}`;
  try {
    const result = await resolveProductByCode<ProductOption>(code);
    if (result.archived) return { miss: archivedMessage(result.product) };
    if (result.notFound) return { matches: [], miss };
    const matches = sellableOnly(result.matches ?? [result.product]);
    if (result.ambiguous || matches.length === 0) return { matches, miss };
    return { product: matches[0], miss };
  } catch {
    return { miss: "Scan lookup failed — try again" };
  }
}

/** The scan box's codes not yet on the bill (Save is busy meanwhile), and the lookups the lines run themselves. */
export function useBillScans() {
  const [waiting, setWaiting] = React.useState(0);
  const lines = React.useRef<Promise<unknown>>(Promise.resolve());
  const onLookup = (scan: Promise<unknown>) => {
    lines.current = Promise.allSettled([lines.current, scan]);
  };
  return { waiting, setWaiting, lines, onLookup };
}

let marks = 0;
/** Tells what came first on this screen: a scan, a typed count, a line the scan box counted on. */
export const nextMark = () => ++marks;

/** Screen-only marks on a bill line; never sent. */
export interface ScanMarks {
  /** The scan that first counted on this line: which line it is, whatever its position. */
  boxed?: number;
  /** When its count was last typed in, the same number too (so `onInput`, not `onChange`). */
  typed?: number;
}

/**
 * W-3266: a scan whose product is known: one more on `existing`, else a line of its own (`fresh`). A count typed after
 * the scan (`at`) stands. A stored line total goes: it is count x cost again.
 */
export function placeScan<R extends ScanMarks & { qty: string }>(
  rows: R[],
  existing: number,
  fresh: R,
  at: number,
): R[] {
  if (existing < 0) return [...rows, { ...fresh, boxed: at }];
  return rows.map((r, i) => {
    if (i !== existing || (r.typed ?? 0) > at) return r;
    const qty = String(round3(parseFloat(r.qty || "1") + 1));
    return { ...r, qty, boxed: r.boxed ?? at, lineTotal: null };
  });
}
