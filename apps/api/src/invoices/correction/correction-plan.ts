import { roundMoney } from "@routeflow/pricing";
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
  storedRows: ReadonlyArray<{
    id: string;
    productId?: string | null;
    description?: string | null;
    qty: unknown;
  }>,
  lines: ReadonlyArray<StockLine>,
): InvoiceEditPreview["stockEffect"] {
  const out: InvoiceEditPreview["stockEffect"] = [];
  const kept = new Set<string>();
  const push = (productId: string | null, description: string, before: number, after: number) => {
    const change = after - before;
    if (change !== 0)
      out.push({
        productId,
        description,
        qtyBefore: before,
        qtyAfter: after,
        change,
        applied: false,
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
    );
  }
  for (const r of storedRows)
    if (!kept.has(r.id)) push(r.productId ?? null, String(r.description ?? ""), Number(r.qty), 0);
  return out;
}

/**
 * W-1722 (IF-2f PR A): the quantities a below-paid cut removes, for the credit memo's lines. Derived from the SAME
 * `stockEffectOf` rows the preview already states (a cut or dropped line has a negative change); never a second planner.
 * Quantities only: money stays with the credit memo, so no discount mode can move a line here.
 */
export function reductionLinesOf(
  stockEffect: InvoiceEditPreview["stockEffect"],
): NonNullable<InvoiceEditPreview["reductionLines"]> {
  return stockEffect
    .filter((r) => r.change < 0)
    .map((r) => ({ productId: r.productId, description: r.description, qty: -r.change }));
}
