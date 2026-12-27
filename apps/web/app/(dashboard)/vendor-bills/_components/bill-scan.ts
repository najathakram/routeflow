import * as React from "react";
import { round3 } from "@routeflow/pricing";
import {
  archivedMessage,
  resolveProductByCode,
  SCAN_LOOKUP_TIMEOUT_MS,
} from "@/lib/barcode-resolve";
import { scanTarget } from "@/lib/bill-case-prefill";
import { sellableOnly } from "@/lib/product-search-groups";
import type { CaseRow } from "./CasePackHint";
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
    const opts = { timeoutMs: SCAN_LOOKUP_TIMEOUT_MS };
    // Its two calls end by themselves; a sign-in renewal between them has no limit, and Save waits for this.
    const result = await Promise.race([
      resolveProductByCode<ProductOption>(code, opts),
      new Promise<never>((_, fail) => setTimeout(fail, 2 * SCAN_LOOKUP_TIMEOUT_MS)),
    ]);
    if (result.archived) return { miss: archivedMessage(result.product) };
    if (result.notFound) return { matches: [], miss };
    const matches = sellableOnly(result.matches ?? [result.product]);
    if (result.ambiguous || matches.length === 0) return { matches, miss };
    return { product: matches[0], miss };
  } catch {
    return { miss: `Scan lookup failed for ${code.trim()} — try again` };
  }
}

/**
 * W-3266: where a scan lands. `existing` (from `scanTarget`) counts up; otherwise `fresh` fills an untouched
 * empty last row, or is appended. `at` is the line touched.
 */
export function placeScan<
  R extends {
    key?: string;
    productId: string;
    description: string;
    qty: string;
    unitCost: string;
    packSize?: number | string;
    lineTotal?: number | null;
    beforeScans?: CaseRow["beforeScans"];
  },
>(rows: R[], existing: number, fresh: R, countUp: (row: R, qty: string) => R) {
  if (existing >= 0) {
    const row = rows[existing];
    const { qty, lineTotal, beforeScans = { qty, lineTotal } } = row;
    const line = { ...countUp(row, String(round3(parseFloat(qty || "1") + 1))), beforeScans };
    return { rows: rows.map((r) => (r === row ? line : r)), at: existing };
  }
  const last = rows[rows.length - 1];
  const empty = last && !last.productId && !last.description && !last.unitCost && !last.packSize;
  if (!empty || last.qty !== "1") return { rows: [...rows, fresh], at: rows.length };
  // Its key stays, so the cursor stays where someone has it.
  return { rows: [...rows.slice(0, -1), { ...fresh, key: last.key }], at: rows.length - 1 };
}

/** Pack and cost of a line filled by a scan: the unit its code stands for, so a piece code is no case. */
export function scannedUnit(product: ProductOption) {
  const { unitCost, packSize, suspectCost } = scanTarget(product, []).fresh;
  return { unitCost, packSize, suspectCost };
}

/** A line's product field, for the cursor to leave: not while its list is open, the next code is being typed there. */
export const idleField = (field: HTMLInputElement | null) => ({
  get current() {
    return field?.hasAttribute("aria-controls") ? null : field;
  },
});

/** A typed quantity or a hand pick is the person's own: what scans counted before it is forgotten. */
export const countLeaves = (patch: object) =>
  "qty" in patch || "productId" in patch ? { beforeScans: undefined } : {};

/** Save pressed while a scanned code is looked up runs once its answer is on the bill; closing the bill drops it. */
export function useSaveAfterScans(open: boolean, save: (anyway: boolean) => void) {
  const [running, setRunning] = React.useState(0);
  const [held, setHeld] = React.useState<{ anyway: boolean } | null>(null);
  React.useEffect(() => {
    if (!held || (open && running)) return;
    setHeld(null);
    if (open) save(held.anyway);
  }, [held, open, running, save]);
  return {
    waiting: !!held,
    press: (anyway = false) => (running ? setHeld({ anyway }) : save(anyway)),
    onLookup: (scan: Promise<void>) => {
      setRunning((n) => n + 1);
      void scan.finally(() => setRunning((n) => n - 1));
    },
  };
}

let lineKey = 0;
/** Which row this is, whatever its position: a lookup can answer after rows moved. Screen-only. */
export const nextLineKey = () => `line-${++lineKey}`;

/** A saved bill's Edit rows as `scanTarget` reads them; a locked line is never counted up. */
export const rowsForScan = (
  rows: Array<{ productId: string; packSize: string; unitLabel?: string | null; locked?: boolean }>,
) =>
  rows.map((r) => ({
    productId: r.locked ? "" : r.productId,
    packSize: parseInt(r.packSize, 10) || undefined,
    unitLabel: r.unitLabel ?? undefined,
  }));

export const packText = ({ packSize }: { packSize?: number }) => (packSize ? String(packSize) : "");
