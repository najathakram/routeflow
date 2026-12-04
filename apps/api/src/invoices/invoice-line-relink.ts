// B1659 (panel 2026-12-04, F1, Bug R3 and R4): the one writer of `InvoiceItem.orderItemId` provenance outside the
// invoice-from-order copiers. C1's "Keep invoice" stamps through it; PR-B adds `relinkExactPairs` here and wires
// both into the back-sync and the resync writer.
//
// Links only: it never moves an amount, never creates an order line and never re-links a line that has one. Callers
// hold the R-1 locks (Order row, then the order's invoices) in their own transaction; a read path never calls it.

export interface OrderItemLink {
  invoiceItemId: string;
  orderItemId: string;
}

/**
 * The links a stamp may write: one invoice line to one order line, each named once. Two invoice lines on one order
 * line (L-426) or one invoice line named twice are never stamped; those pairs are dropped, the rest stand.
 */
export function oneToOneLinks(links: ReadonlyArray<OrderItemLink>): OrderItemLink[] {
  const count = (pick: (l: OrderItemLink) => string) => {
    const seen = new Map<string, number>();
    for (const l of links) seen.set(pick(l), (seen.get(pick(l)) ?? 0) + 1);
    return seen;
  };
  const byInvoiceLine = count((l) => l.invoiceItemId);
  const byOrderLine = count((l) => l.orderItemId);
  return links.filter(
    (l) => byInvoiceLine.get(l.invoiceItemId) === 1 && byOrderLine.get(l.orderItemId) === 1,
  );
}

/**
 * Fill a null `orderItemId` on lines of ONE invoice with a line of that invoice's own order. A link naming another
 * order's line is a programming error and throws before anything is written. Returns how many lines were stamped.
 */
export async function stampOrderItemLinks(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  tx: any,
  invoiceId: string,
  links: ReadonlyArray<OrderItemLink>,
): Promise<number> {
  const pairs = oneToOneLinks(links);
  if (!pairs.length) return 0;
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { orderId: true },
  });
  if (!invoice?.orderId) throw new Error(`stampOrderItemLinks: invoice ${invoiceId} has no order`);
  const wanted = [...new Set(pairs.map((l) => l.orderItemId))];
  const own: Array<{ id: string }> = await tx.orderItem.findMany({
    where: { id: { in: wanted }, orderId: invoice.orderId },
    select: { id: true },
  });
  if (own.length !== wanted.length)
    throw new Error(`stampOrderItemLinks: a link names a line of another order (${invoiceId})`);
  let stamped = 0;
  for (const l of pairs) {
    const res = await tx.invoiceItem.updateMany({
      where: { id: l.invoiceItemId, invoiceId, orderItemId: null },
      data: { orderItemId: l.orderItemId },
    });
    stamped += res.count;
  }
  return stamped;
}
