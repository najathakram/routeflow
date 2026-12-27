import * as React from "react";
import { round3 } from "@routeflow/pricing";
import { useToast } from "@routeflow/ui/web";
import {
  archivedMessage,
  resolveProductByCode,
  SCAN_LOOKUP_TIMEOUT_MS,
} from "@/lib/barcode-resolve";
import { scanTarget } from "@/lib/bill-case-prefill";
import { sellableOnly } from "@/lib/product-search-groups";
import type { ProductOption } from "./ProductCombobox";

/** A lookup's two calls end by themselves; a sign-in renewal between them has no limit, and Save waits for it. */
const tooLong = () => new Promise<never>((_, fail) => setTimeout(fail, 2 * SCAN_LOOKUP_TIMEOUT_MS));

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
    const result = await Promise.race([resolveProductByCode<ProductOption>(code, opts), tooLong()]);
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
    /** Codes its own field is looking up: their product takes the line, not the scan box's. */
    scanning?: number;
    /** What the box counted on it meanwhile (see editLine). */
    boxed?: number;
  },
>(rows: R[], existing: number, fresh: R, countUp: (row: R, qty: string) => R, always = false) {
  if (existing >= 0) {
    const row = rows[existing];
    const up = countUp(row, String(round3(parseFloat(row.qty || "1") + 1)));
    const line = row.scanning ? { ...up, boxed: (row.boxed ?? 0) + 1 } : up;
    return { rows: rows.map((r) => (r === row ? line : r)), at: existing };
  }
  const last = rows[rows.length - 1];
  // Never a line looking up its own code: that product takes it. `always`: New bill's only line is filled all
  // the same, an unknown code would leave it empty and Create refuses that.
  const mine = last && (!last.scanning || (always && rows.length === 1));
  const bare = mine && !last.productId && !last.description;
  const untouched = bare && !last.unitCost && !last.packSize && last.qty === "1";
  // A bill's only line is filled whatever was typed there: left empty above the scan, it would refuse Create.
  if (!untouched && !(bare && rows.length === 1))
    return { rows: [...rows, fresh], at: rows.length };
  const qty = parseFloat(last.qty) > 0 ? last.qty : fresh.qty;
  // Its key stays, so the cursor stays where someone has it.
  const filled = { ...fresh, qty, key: last.key, scanning: last.scanning };
  return { rows: [...rows.slice(0, -1), filled], at: rows.length - 1 };
}

/** Said while codes are looked up, at the scan box and beside a Save that waits for them. */
export const lookingUp = (n: number) => (n ? `Looking up ${n} ${n === 1 ? "code" : "codes"}…` : "");

/**
 * Save pressed while a scanned code is looked up runs once its answer is on the bill; closing the bill drops it,
 * leaving the page runs it at once. A product with no cost that lands meanwhile is left off that save and named:
 * its line goes as it stood at the press.
 */
export function useSaveAfterScans<
  R extends { key?: string; productId: string; description: string; unitCost: string },
>(open: boolean, rows: R[], save: (anyway: boolean, rows: R[]) => void) {
  const { toast } = useToast();
  const [running, setRunning] = React.useState(0);
  const [held, setHeld] = React.useState<{ anyway: boolean; rows: R[] } | null>(null);
  const run = React.useRef(() => {});
  run.current = () => {
    if (!held || !open) return;
    const before = (row: R) => held.rows.find((h) => h.key === row.key);
    const landed = rows.filter(
      (r) => r.productId && r.unitCost === "" && before(r)?.productId !== r.productId,
    );
    if (landed.length)
      toast({ title: `Not on this bill, no cost: ${landed.map((r) => r.description).join(", ")}` });
    const sent = rows.map((r) => (landed.includes(r) ? before(r) : r));
    save(
      held.anyway,
      sent.filter((r): r is R => !!r && (!!r.productId || rows.includes(r))),
    );
  };
  React.useEffect(() => {
    if (!held || (open && running)) return;
    setHeld(null);
    run.current();
  }, [held, open, running]);
  React.useEffect(() => () => run.current(), []);
  return {
    waiting: !!held,
    why: held ? lookingUp(running) : "",
    running,
    // Pressed again meanwhile: still the bill of the first press.
    press: (anyway = false) =>
      running
        ? setHeld((h) => ({ anyway: anyway || !!h?.anyway, rows: h?.rows ?? rows }))
        : save(anyway, rows),
    onLookup: (scan: Promise<void>) => {
      setRunning((n) => n + 1);
      const done = () => setRunning((n) => n - 1);
      void Promise.race([scan, tooLong()]).then(done, done);
    },
  };
}

/** A scan made in a line's own field, counted on that line (`scanning`) until its own answer, however late. */
export function whileScanning<R extends { key?: string; scanning?: number; boxed?: number }>(
  scan: Promise<void>,
  key: string | undefined,
  setRows: React.Dispatch<React.SetStateAction<R[]>>,
) {
  const count = (n: number) =>
    setRows((prev) =>
      prev.map((r) => {
        const scanning = (r.scanning ?? 0) + n;
        return r.key === key ? { ...r, scanning, boxed: scanning ? r.boxed : undefined } : r;
      }),
    );
  count(1);
  void scan.then(() => count(-1));
}

let lineKey = 0;
/** Which row this is, whatever its position: a lookup can answer after rows moved. Screen-only. */
export const nextLineKey = () => `line-${++lineKey}`;

/**
 * The rows with an edit on one. When a line's own field finds another product, what the box counted on the line meanwhile
 * (`boxed`) moves to a line of its own; a line without a count or a cost of its own goes whole, as it always did.
 */
export function editLine<
  R extends { key?: string; productId: string; qty: string; unitCost: string; boxed?: number },
>(rows: R[], key: string | undefined, edit: (row: R) => R, count: (row: R, qty: string) => R) {
  const was = rows.find((r) => r.key === key);
  if (!was) return rows;
  const now = edit(was);
  const { boxed = 0 } = was;
  const left = round3(parseFloat(was.qty) - boxed);
  const other = now.productId !== was.productId;
  const moves = !!boxed && !!now.productId && other && left > 0 && was.unitCost !== "";
  const line = {
    ...(moves ? count(now, String(left)) : now),
    boxed: other || now.qty !== was.qty ? undefined : was.boxed,
  };
  const next = rows.map((r) => (r === was ? line : r));
  if (!moves) return next;
  const own = { id: undefined, lineTotal: undefined, scanning: undefined, boxed: undefined };
  return [...next, { ...was, ...own, key: nextLineKey(), qty: String(boxed) }];
}

/** A saved bill's Edit rows as `scanTarget` reads them; a locked line is never counted up. */
export const rowsForScan = <
  R extends { productId: string; packSize: string; unitLabel?: string | null; locked?: boolean },
>(
  rows: R[],
) =>
  rows.map((r) => ({
    ...r,
    productId: r.locked ? "" : r.productId,
    packSize: parseInt(r.packSize, 10) || undefined,
    unitLabel: r.unitLabel ?? undefined,
  }));

export const packText = ({ packSize }: { packSize?: number }) => (packSize ? String(packSize) : "");
