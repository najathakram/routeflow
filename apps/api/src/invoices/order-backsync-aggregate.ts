import { round3 } from "@routeflow/pricing";
import { finiteStoredMoney } from "../common/money-invariants.util"; // discount-source: exempt (line aggregation for the order back-sync; reads no mode)
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { resolveProductMatches } from "./finalize-order-recompute";
import { orderLineShape } from "./order-backsync-lines";

/**
 * `recomputeOrderFromInvoices` (the invoice -> order back-sync), step 1, extracted from invoices.service.ts (a
 * size-ratchet-tracked file): which ORDER line each invoice line bills, and what each target aggregates to.
 * Pure (no I/O): the caller supplies the order's lines and its non-void invoices (with `items`).
 *
 * Aggregates billed qty + subtotal, resolving each invoice line to its source order line: prefer the stored
 * `orderItemId`; else first-match by productId (legacy rows); else by (product, category snapshot trio), so a second
 * recompute finds the lines it created and never cancels and re-creates them (row 373). An invoice line with a
 * product but no matching order line becomes a NEW order line (an item added on the invoice). Freeform invoice
 * lines (no product, no orderItemId) can't map to an order line and are reported in `freeformSkipped`.
 */
export interface OrderBacksyncAgg {
  line: any; // existing order line, or null -> create new
  productId: string | null;
  qty: number;
  subtotal: number;
  categoryTax: number; // RF-4: sum of billed category tax for this source line
  freeUnits: number; // BUY_N_GET_M: sum of billed free selling units for this source line
  unitPrice: number;
  n: number; // contributing invoice lines
  itemIds: string[]; // their ids: a target with exactly one is stamped with its order line's link (B1659 B-1)
  packs: Set<number>; // their packs (0 = none), for the shared-pack re-split rule
  sample: any; // an invoice item, for the box/piece + upb snapshot
}

/** The category / subcategory / rate-trio snapshot a line was billed under, as one comparable key. */
export const snapshotKeyOf = (r: any): string =>
  [
    r.trackedCategoryId ?? "",
    r.trackedSubcategoryId ?? "",
    r.categoryTaxType ?? "",
    r.categoryTaxRate != null ? Number(r.categoryTaxRate) : "",
    r.categoryPriceIncludesTax ?? "",
  ].join("|");

export function aggregateInvoiceLines(
  orderLines: any[],
  invoices: any[],
): {
  existingById: Map<string, any>;
  ambiguousLineIds: Set<string>;
  byTarget: Map<string, OrderBacksyncAgg>;
  freeformSkipped: string[];
} {
  const existingById = new Map<string, any>();
  for (const li of orderLines) existingById.set(li.id, li);
  // #1185 round 5, item 2 -- see resolveProductMatches' own doc.
  const { existingByProduct, ambiguousLineIds } = resolveProductMatches(orderLines);
  // (product, snapshot) -> its ONLY active order line (null when two share one): row 373's idempotent match.
  const bySnapshot = new Map<string, any>();
  for (const li of orderLines) {
    if (!li.productId || li.status === "CANCELLED") continue;
    const k = `${li.productId}|${snapshotKeyOf(li)}`;
    bySnapshot.set(k, bySnapshot.has(k) ? null : li);
  }
  const byTarget = new Map<string, OrderBacksyncAgg>();
  const freeformSkipped: string[] = []; // SA-093a rd6: no orderItemId, no productId -- warn, never silent
  for (const inv of invoices) {
    for (const it of inv.items as any[]) {
      const line =
        (it.orderItemId && existingById.get(it.orderItemId)) ||
        (it.productId && existingByProduct.get(it.productId)) ||
        // row 373: a product on several order lines (different snapshots) matches by (product, snapshot).
        (it.productId && bySnapshot.get(`${it.productId}|${snapshotKeyOf(it)}`)) ||
        null;
      if (!line && !it.productId) {
        freeformSkipped.push(it.id);
        continue;
      }
      // A new order line per (product, category, subcategory, trio): invoice lines of one product that were
      // billed under different snapshots must not be summed under the LAST one's (row 373 review).
      const key = line ? `line:${line.id}` : `product:${it.productId}|${snapshotKeyOf(it)}`;
      // SA-816b: every stored money column summed or copied here is refused when non-finite (400), never read as 0.
      const money = (column: string, v: unknown) =>
        finiteStoredMoney(v, `Invoice line ${it.id} ${column}`);
      const unitPrice = money("unit price", it.unitPrice);
      const prev = byTarget.get(key) ?? {
        line,
        productId: it.productId ?? null,
        qty: 0,
        subtotal: 0,
        categoryTax: 0,
        freeUnits: 0,
        unitPrice,
        n: 0,
        itemIds: [] as string[],
        packs: new Set<number>(),
        sample: it,
      };
      prev.n += 1;
      prev.itemIds.push(it.id);
      prev.packs.add(Number(it.unitsPerBox ?? 0));
      prev.qty += money("qty", it.qty);
      prev.subtotal += money("subtotal", it.subtotal);
      prev.categoryTax += money("category tax", it.categoryTaxAmount);
      prev.freeUnits += Math.max(0, Math.trunc(Number(it.promoFreeUnits ?? 0) || 0));
      prev.unitPrice = unitPrice; // most-recent line wins for display
      prev.sample = it;
      byTarget.set(key, prev);
    }
  }
  return { existingById, ambiguousLineIds, byTarget, freeformSkipped };
}

/** W-3342: a plain order line counts packs, an added box row's qty is pieces: count it in packs before they are summed. */
export async function countInLineUnit(
  db: any,
  byTarget: Map<string, OrderBacksyncAgg>,
  invoices: any[],
) {
  const rows = new Map<string, any>(
    invoices.flatMap((inv) => inv.items.map((it: any) => [it.id, it])),
  );
  for (const agg of byTarget.values()) {
    const li = agg.line;
    if (!li?.productId || li.boxes != null || li.pieces != null || li.unitLabel) continue;
    const items = agg.itemIds.map((id) => rows.get(id));
    const boxed = items.filter((it) => it.boxes != null);
    // a linked box row keeps the raw sum: another count would newly refuse Send
    if (agg.n < 2 || !boxed.length || boxed.some((it) => it.orderItemId)) continue;
    const pack = { where: { id: li.productId }, select: { unitsPerBox: true } };
    const size =
      orderLineShape(li, agg).unitsPerBox || (await db.product.findUnique(pack))?.unitsPerBox;
    if (size > 1)
      agg.qty = round3(
        items.reduce((sum, it) => sum + Number(it.qty) / (it.boxes != null ? size : 1), 0),
      );
  }
}

/**
 * B1659 (lens 10:30Z): is this save the sale's ONE live invoice, billed whole, being restated? True when the order has
 * exactly one live (non-VOID) invoice and every active line with qty above the epsilon held `invoicedQty >= qty` BEFORE
 * this sync: the stored counters say that invoice billed the whole sale. Then a cut on it is the sale changing, so the
 * back-sync follows it (the full rewrite), where a partial bill (`createPartialFromOrder`, the order stays the source)
 * and a sale split over several invoices keep today's coverage rule. Pure; decided before `checkOrderCoverage` writes
 * any counter. CANCELLED and zero-qty lines are ignored.
 */
export function isWholeSaleRestatement(
  orderLines: Array<{ status?: unknown; qty?: unknown; invoicedQty?: unknown }>,
  invoices: Array<{ status?: unknown }>,
): boolean {
  if (invoices.filter((inv) => inv.status !== "VOID").length !== 1) return false;
  const live = orderLines.filter(
    (li) => li.status !== "CANCELLED" && Number(li.qty ?? 0) > QTY_EPSILON,
  );
  if (live.length === 0) return false;
  return live.every((li) => Number(li.invoicedQty ?? 0) >= Number(li.qty) - QTY_EPSILON);
}
