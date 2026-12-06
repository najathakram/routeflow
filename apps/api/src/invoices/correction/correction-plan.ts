import { normalizeBoxesPieces, roundMoney } from "@routeflow/pricing";
import type { InvoiceEditPreview, InvoiceEditRoute } from "@routeflow/types";

/**
 * IF-2 (invoice-first, panel record 2026-12-01): the ONE pure decider of how an issued invoice's correction lands, for
 * the "What changes" preview (PR 18) and, later, the save's own entry points. Pure: no database, no lock, no writer
 * (pinned by `invoice-edit-preview.pins.spec.ts`). `invoice-edit-policy.ts` stays the one decider of WHO may correct.
 */

/**
 * Who owns stock for this document (IF-1S seam): the order behind an order-linked invoice, nobody for an order-less one.
 * IF-1S re-points this one function if it gives the invoice a stock role. A billing correction never moves stock itself.
 */
export function stockOwnerFor(doc: { orderId?: string | null }): "order" | "none" {
  return doc.orderId ? "order" : "none";
}

/**
 * The route, in precedence order: an order-linked invoice is corrected through its order (the ruled R1 behaviour); a
 * change in a filed month takes a dated note; a new total below what was paid is a credit note for the excess;
 * otherwise the invoice is edited in place. `newTotal` is null when the route needs no total (through the order).
 */
export function correctionRoute(a: {
  orderId: string | null;
  filedPeriodKey: string | null;
  paid: number;
  newTotal: number | null;
}): { route: InvoiceEditRoute; excess: number } {
  const excess = a.newTotal == null ? 0 : Math.max(0, roundMoney(a.paid - a.newTotal));
  if (a.orderId) return { route: "through_order", excess };
  if (a.filedPeriodKey) return { route: "dated_note", excess };
  if (excess > 0) return { route: "credit_note", excess };
  return { route: "in_place", excess };
}

type StockLine = {
  rowId?: string | null;
  productId?: string | null;
  description?: string | null;
  qty: number;
};

/**
 * Per line whose quantity changes, before and after (a dropped line goes to 0, a new line comes from 0). Never applied:
 * the edit itself moves no stock; `stockOwnerFor` names who would.
 */
export function stockEffectOf(
  storedRows: ReadonlyArray<StoredStockRow>,
  lines: ReadonlyArray<StockLine>,
): InvoiceEditPreview["stockEffect"] {
  return stockEffectDetail(storedRows, lines).map(({ sourceLineId: _s, ...row }) => row);
}

type StoredStockRow = {
  id: string;
  productId?: string | null;
  description?: string | null;
  qty: unknown;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
};

/** The one row walk: `stockEffectOf`'s rows plus the stored line each came from (null for a new line). */
function stockEffectDetail(
  storedRows: ReadonlyArray<StoredStockRow>,
  lines: ReadonlyArray<StockLine>,
): Array<InvoiceEditPreview["stockEffect"][number] & { sourceLineId: string | null }> {
  const out: Array<InvoiceEditPreview["stockEffect"][number] & { sourceLineId: string | null }> =
    [];
  const kept = new Set<string>();
  const push = (
    productId: string | null,
    description: string,
    before: number,
    after: number,
    sourceLineId: string | null,
  ) => {
    const change = after - before;
    if (change !== 0)
      out.push({
        productId,
        description,
        qtyBefore: before,
        qtyAfter: after,
        change,
        applied: false,
        sourceLineId,
      });
  };
  for (const l of lines) {
    const row = l.rowId ? storedRows.find((r) => r.id === l.rowId) : undefined;
    if (row) kept.add(row.id);
    push(
      (l.productId ?? row?.productId ?? null) || null,
      String(l.description ?? row?.description ?? ""),
      row ? Number(row.qty) : 0,
      Number(l.qty),
      row?.id ?? null,
    );
  }
  for (const r of storedRows)
    if (!kept.has(r.id))
      push(r.productId ?? null, String(r.description ?? ""), Number(r.qty), 0, r.id);
  return out;
}

/**
 * W-1722 (IF-2f PR A): display rows for what a below-paid cut removes, for the credit memo's text (the memo itself is an
 * amount: `excess` is the server's figure, so a price-only or line-discount cut lists nothing and a line already credited
 * is still listed). Same row walk as `stockEffectOf` (`stockEffectDetail`), the cut side only; never a second planner.
 * Units: `qty` is the cut in the stored line's own unit (PIECES on a line stored with a box split, BOXES on a boxed line
 * stored without one, as `InvoiceItem.qty` is); `boxes` / `pieces` are that cut split by the line's own `unitsPerBox`
 * (`normalizeBoxesPieces`, only for a line that stores a split), else null. Rounded to the column's 3 places.
 */
export function reductionLinesOf(
  storedRows: ReadonlyArray<StoredStockRow>,
  lines: ReadonlyArray<StockLine>,
): NonNullable<InvoiceEditPreview["reductionLines"]> {
  return stockEffectDetail(storedRows, lines)
    .filter((r) => r.change < 0 && r.sourceLineId)
    .map((r) => {
      const row = storedRows.find((x) => x.id === r.sourceLineId)!;
      const qty = Math.round(-r.change * 1000) / 1000;
      const unitsPerBox = row.unitsPerBox ?? null;
      const split =
        (unitsPerBox ?? 0) > 1 && (row.boxes != null || row.pieces != null)
          ? normalizeBoxesPieces({ qty, unitsPerBox })
          : null;
      return {
        sourceLineId: r.sourceLineId as string,
        productId: r.productId,
        description: r.description,
        qty,
        boxes: split ? split.boxes : null,
        pieces: split ? split.pieces : null,
        unitsPerBox,
      };
    });
}
