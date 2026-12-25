// B1659 (panel 2026-12-04, F1, Bug R3 and R4): the ONE writer of `InvoiceItem.orderItemId` provenance outside the
// invoice-from-order copiers. C1's "Keep invoice" stamps through `stampOrderItemLinks` and replaces a link to a
// cancelled line through `relinkFromNonLiveLines`; the back-sync stamps through `stampBacksyncLink`; the resync
// writer and the partial-coverage back-sync heal exact pairs through `relinkExactPairs`.
//
// Links only: it never moves an amount, never creates an order line and never re-links a line that has one (but
// the cancelled-line replacement). Callers hold the R-1 locks (Order row, then the order's invoices) in their own
// transaction; a read path never calls it (order-lock-callers.guard.spec.ts pins the callers).
import { exactLinkPairs, type LinkInvoiceLine } from "@routeflow/pricing";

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

/**
 * Replace a link that names a CANCELLED line of the same order with its live pair (C1's "Keep invoice" row). The
 * old link must name a non-live line of this order and the new one a live line of this order, else it throws
 * before anything is written; the write only fires while the line still holds that old link.
 */
export async function relinkFromNonLiveLines(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  tx: any,
  invoiceId: string,
  orderId: string,
  links: ReadonlyArray<OrderItemLink>,
): Promise<number> {
  const pairs = oneToOneLinks(links);
  if (!pairs.length) return 0;
  const items: Array<{ id: string; orderItemId: string | null }> = await tx.invoiceItem.findMany({
    where: { invoiceId, id: { in: pairs.map((l) => l.invoiceItemId) } },
    select: { id: true, orderItemId: true },
  });
  const was = new Map(items.map((i) => [i.id, i.orderItemId]));
  const ids = [
    ...new Set([
      ...pairs.map((l) => l.orderItemId),
      ...items.flatMap((i) => (i.orderItemId ? [i.orderItemId] : [])),
    ]),
  ];
  const lines: Array<{ id: string; status: string }> = await tx.orderItem.findMany({
    where: { id: { in: ids }, orderId },
    select: { id: true, status: true },
  });
  const status = new Map(lines.map((l) => [l.id, l.status]));
  let moved = 0;
  for (const l of pairs) {
    const old = was.get(l.invoiceItemId);
    if (
      !old ||
      status.get(old) !== "CANCELLED" ||
      !status.get(l.orderItemId) ||
      status.get(l.orderItemId) === "CANCELLED"
    )
      throw new Error(`relinkFromNonLiveLines: not a cancelled-to-live pair (${invoiceId})`);
    const res = await tx.invoiceItem.updateMany({
      where: { id: l.invoiceItemId, invoiceId, orderItemId: old },
      data: { orderItemId: l.orderItemId },
    });
    moved += res.count;
  }
  return moved;
}

/**
 * The back-sync's stamp (B-2, B-3): an invoice line the back-sync matched to, or created, an order line takes that
 * line's link when it is the ONLY invoice line contributing to it and has no link. `target` is an
 * `aggregateInvoiceLines` entry; `orderItemId` is the order line it wrote (updated or created).
 */
export async function stampBacksyncLink(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  tx: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an aggregateInvoiceLines entry
  target: { itemIds: string[]; sample: any },
  orderItemId: string,
): Promise<number> {
  if (target.itemIds.length !== 1 || target.sample?.orderItemId) return 0;
  return stampOrderItemLinks(tx, target.sample.invoiceId, [
    { invoiceItemId: target.itemIds[0], orderItemId },
  ]);
}

/**
 * Heal exact pairs (R3, R4): every unlinked order-like line of the order's live invoices that is the one invoice
 * line for the one live order line, with quantity, rounded stored subtotal and pack all agreeing
 * (`exactLinkPairs` in @routeflow/pricing), gets its link back. Links only: no amount, no order line, no "create"
 * branch; a pair that disagrees stays unlinked for staff ("Update from order"). Returns how many lines were linked.
 * W-2667 `unlinked` (the rows a full list just took the link from): only those, and a pair of the same pack links whatever
 * its figures.
 */
export async function relinkExactPairs(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  tx: any,
  orderId: string,
  unlinked?: string[],
): Promise<number> {
  const lines = await tx.orderItem.findMany({
    where: { orderId },
    select: {
      id: true,
      productId: true,
      name: true,
      status: true,
      qty: true,
      subtotal: true,
      unitsPerBox: true,
    },
  });
  const invoices: Array<{ id: string; items: Array<{ id: string }> }> = await tx.invoice.findMany({
    where: { orderId, status: { not: "VOID" } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      items: {
        where: unlinked && { id: { in: unlinked } },
        select: {
          id: true,
          productId: true,
          description: true,
          systemKind: true,
          orderItemId: true,
          qty: true,
          subtotal: true,
          unitsPerBox: true,
        },
      },
    },
  });
  const rows = invoices.flatMap((inv) => inv.items as LinkInvoiceLine[]);
  const verdicts = exactLinkPairs(rows, lines);
  // the list has the product on more than one line: its only row takes the one line with the same quantity, money and pack
  for (const v of unlinked ? verdicts.filter((x) => x.verdict === "AMBIGUOUS") : []) {
    const { productId } = rows.find((r) => r.id === v.invoiceItemId)!;
    const row = rows.filter((r) => r.productId === productId);
    const own = lines.filter((l: any) => exactLinkPairs(row, [l])[0]?.verdict === "PAIR");
    if (productId && row.length === 1 && own.length === 1)
      Object.assign(v, { verdict: "PAIR", orderItemId: own[0].id });
  }
  const linkable = unlinked ? ["PAIR", "QTY_DIFF", "LINE_MONEY_DIFF"] : ["PAIR"];
  let linked = 0;
  for (const inv of invoices) {
    const mine = new Set(inv.items.map((i) => i.id));
    const links = verdicts.flatMap((v) =>
      linkable.includes(v.verdict) && v.orderItemId && mine.has(v.invoiceItemId)
        ? [{ invoiceItemId: v.invoiceItemId, orderItemId: v.orderItemId }]
        : [],
    );
    if (links.length) linked += await stampOrderItemLinks(tx, inv.id, links);
  }
  return linked;
}
