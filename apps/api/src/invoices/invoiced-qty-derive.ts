/**
 * B1659 C1 / F2: the ONE writer of `OrderItem.invoicedQty` that derives it from the invoices. An order line's
 * `invoicedQty` is what every non-VOID invoice of the order bills on it, attributed by the ONE pairing rule (`pairOf`:
 * a live link first; else exactly one live line of the same product, or a product-less line to the one custom line of
 * the same name; ambiguous and NSF lines are never attributed).
 *
 * Moved out of update-from-order.ts so the void and the delete can call it without a circular import (update-from-order.ts
 * imports InvoicesService). It never refuses: a drifted counter is repaired, not argued with.
 *
 * Ambiguity (lens-1556 D1): C1 refuses an ambiguous order before it writes. A void or a delete never refuses, so it must
 * not write a lower counter than a live invoice bills. A line in an AMBIGUOUS GROUP (the lines an ambiguous remaining line
 * could pair to) keeps today's release instead: its counter minus the voided or deleted invoice's own qty on it, clamped
 * (`planInvoicedQtyAdjustment(-1)`). Every other line takes the derived value.
 */
import { InvoiceStatus } from "@prisma/client";
import { isNsfLine } from "./nsf-line";
import { CLAIM_ITEMS, CLAIM_LINE_QUERY, planInvoicedQtyAdjustment } from "./unvoid-billing-claim";
import { pairGroup, pairingLines, pairOf } from "./update-from-order.plan";

const num = (v: unknown) => Number(v ?? 0);

/**
 * Sibling lines attributed to live order lines by the ONE pairing rule. A line that pairs two or more is `ambiguous`,
 * and `grouped` holds the live lines such a line could pair to (`pairGroup`: asked of `pairOf` itself, one candidate at a time).
 */
export function attributeSiblings(siblings: any[], lines: any[]) {
  const order = pairingLines(lines);
  const live = new Set(order.map((o) => o.id));
  const billed = new Map<string, number>();
  const grouped = new Set<string>();
  let ambiguous = false;
  for (const s of siblings)
    for (const it of s.items) {
      const line = { ...it, nsf: isNsfLine(it) };
      const p = pairOf(line, order, live);
      if (p.ambiguous) {
        ambiguous = true;
        for (const id of pairGroup(line, order)) grouped.add(id);
      }
      if (p.id) billed.set(p.id, (billed.get(p.id) ?? 0) + num(it.qty));
    }
  return { billed, ambiguous, grouped };
}

/**
 * invoicedQty per live order line = what every non-void invoice bills on it, by the same pairing rule as the plan.
 * `leaving` (F2): the invoice being voided or deleted. It is left out of the sum, and the lines of an ambiguous group keep
 * the release of ITS qty instead of a derived value.
 */
export async function setInvoicedQty(tx: any, order: any, leaving?: string) {
  const invoices = await tx.invoice.findMany({
    where: {
      orderId: order.id,
      status: { not: InvoiceStatus.VOID },
      ...(leaving ? { id: { not: leaving } } : {}),
    },
    select: { items: { select: CLAIM_ITEMS } },
  });
  const { billed, grouped } = attributeSiblings(invoices, order.lineItems);
  const released = new Map<string, number>();
  if (leaving && grouped.size) {
    const own = await tx.invoiceItem.findMany({
      where: { invoiceId: leaving },
      select: CLAIM_ITEMS,
    });
    const plan = planInvoicedQtyAdjustment(own, order.lineItems, -1, billed);
    if ("writes" in plan) for (const w of plan.writes) released.set(w.id, w.invoicedQty);
  }
  for (const li of order.lineItems) {
    // a grouped line keeps today's release, but never below what live invoices bill on it by link (R-1579 M1)
    const want =
      leaving && grouped.has(li.id)
        ? Math.max(billed.get(li.id) ?? 0, released.get(li.id) ?? num(li.invoicedQty))
        : (billed.get(li.id) ?? 0);
    if (num(li.invoicedQty) !== want)
      await tx.orderItem.update({ where: { id: li.id }, data: { invoicedQty: want } });
  }
}

/**
 * F2 (F-4): in the SAME transaction and under the caller's order lock, re-derive the order's counters from the invoices
 * that are left, `leaving` excluded by id (so it runs after the VOID claim and before the delete's row delete alike; a
 * delete must call it BEFORE the invoice's lines go, the ambiguous-group release reads them). An order-less invoice has
 * nothing to derive.
 */
export async function rederiveInvoicedQty(tx: any, orderId: string | null, leaving: string) {
  if (!orderId) return;
  const lineItems = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    ...CLAIM_LINE_QUERY,
  });
  await setInvoicedQty(tx, { id: orderId, lineItems }, leaving);
}
