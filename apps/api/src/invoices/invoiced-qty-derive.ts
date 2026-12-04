/**
 * B1659 C1 / F2: the ONE writer of `OrderItem.invoicedQty` that derives it from the invoices. An order line's
 * `invoicedQty` is what every non-VOID invoice of the order bills on it, attributed by the ONE pairing rule (`pairOf`:
 * a live link first; else exactly one live line of the same product, or a product-less line to the one custom line of
 * the same name; ambiguous and NSF lines are never attributed).
 *
 * Moved out of update-from-order.ts (behaviour-neutral) so the void and the delete can call it without a circular import
 * (update-from-order.ts imports InvoicesService). It never refuses: a drifted counter is repaired, not argued with.
 */
import { InvoiceStatus } from "@prisma/client";
import { isNsfLine } from "./nsf-line";
import { pairOf } from "./update-from-order.plan";

const num = (v: unknown) => Number(v ?? 0);

/** Sibling lines attributed to live order lines by the ONE pairing rule; a line that pairs two or more is `ambiguous`. */
export function attributeSiblings(siblings: any[], lines: any[]) {
  const order = lines.map((l) => ({
    id: l.id as string,
    productId: (l.productId ?? null) as string | null,
    name: (l.productId ? null : (l.name ?? null)) as string | null,
  }));
  const live = new Set(order.map((o) => o.id));
  const billed = new Map<string, number>();
  let ambiguous = false;
  for (const s of siblings)
    for (const it of s.items) {
      const p = pairOf({ ...it, nsf: isNsfLine(it) }, order, live);
      if (p.ambiguous) ambiguous = true;
      if (p.id) billed.set(p.id, (billed.get(p.id) ?? 0) + num(it.qty));
    }
  return { billed, ambiguous };
}

/** invoicedQty per live order line = what every non-void invoice bills on it, by the same pairing rule as the plan. */
export async function setInvoicedQty(tx: any, order: any) {
  const invoices = await tx.invoice.findMany({
    where: { orderId: order.id, status: { not: InvoiceStatus.VOID } },
    select: {
      items: {
        select: {
          orderItemId: true,
          qty: true,
          productId: true,
          description: true,
          systemKind: true,
        },
      },
    },
  });
  const { billed } = attributeSiblings(invoices, order.lineItems);
  for (const li of order.lineItems)
    if (num(li.invoicedQty) !== (billed.get(li.id) ?? 0))
      await tx.orderItem.update({
        where: { id: li.id },
        data: { invoicedQty: billed.get(li.id) ?? 0 },
      });
}

/**
 * F2 (F-4): after a void or a delete, in the SAME transaction and under the caller's order lock, re-derive the order's
 * counters from the invoices that are left. Call it AFTER the invoice is VOID (or its row is gone): the derivation
 * excludes VOID and deleted invoices. An order-less invoice has nothing to derive.
 */
export async function rederiveInvoicedQty(tx: any, orderId: string | null) {
  if (!orderId) return;
  const lineItems = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, productId: true, name: true, invoicedQty: true },
  });
  await setInvoicedQty(tx, { id: orderId, lineItems });
}
