import {
  computeLineSubtotal,
  heldLineDiscount,
  keptDiscounts,
  roundMoney,
  type HeldLineMoney,
  type LineSubtotalInput,
} from "@routeflow/pricing";

/** The invoice rows of an order line, with the discount each one records. */
export const LINE_INVOICE_ROWS = {
  select: {
    id: true,
    invoiceId: true,
    invoice: { select: { status: true, createdAt: true } },
    qty: true,
    discount: true,
  },
} as const;

/** What a single-line read needs so `orderLineDiscount` can answer. */
export const LINE_DISCOUNT_INCLUDE = {
  invoiceItems: LINE_INVOICE_ROWS,
  product: { select: { unitsPerBox: true } },
} as const;

export interface HeldOrderLine extends HeldLineMoney {
  invoiceItems?: ReadonlyArray<{
    qty?: unknown;
    discount?: unknown;
    invoice?: { status: string; createdAt?: unknown } | null;
  }> | null;
  /** An invoice row's own: the part really taken off. */
  discount?: unknown;
  /** An order line's own, always in full; null on a line saved before the column. */
  lineDiscount?: unknown;
}

/**
 * W-3647: a line's discount is the one its order line holds. An old line holds none yet: then it is the one its invoice
 * rows recorded. An amount below price x quantity alone proves none (bills at two prices, an old box line). The rows are
 * the live ones, then the newest void ones, until they cover the line; a part bill records its share.
 */
export function orderLineDiscount(line: HeldOrderLine): number {
  const own = line.discount ?? line.lineDiscount;
  if (own != null) return Number(own);
  const gap = heldLineDiscount(line);
  if (!gap) return 0;
  const isVoid = (r: any) => Number(r.invoice?.status === "VOID");
  const at = (r: any) => Number(r.invoice?.createdAt ?? 0);
  const rows = [...(line.invoiceItems ?? [])];
  let [billed, given] = [0, 0];
  for (const r of rows.sort((a, b) => isVoid(a) - isVoid(b) || at(b) - at(a))) {
    if (isVoid(r) && billed >= Number(line.qty)) break;
    billed += Number(r.qty);
    given += Number(r.discount ?? 0);
  }
  if (!given) return 0;
  // more than those bills explain (a cent each way): the rest of the gap is no discount
  return gap <= ((given + 0.01) * Number(line.qty)) / billed ? gap : Math.min(gap, given);
}

/** The part of its discount a line's amount really lacks: all of it, unless the line is worth less. */
export const takenDiscount = (line: HeldOrderLine): number =>
  line.discount != null
    ? Number(line.discount)
    : Math.min(orderLineDiscount(line), heldLineDiscount(line));

/** The two figures every writer of a line's amount writes: the amount less the discount (never below 0), and it in full. */
export const lessDiscount = (amount: number, lineDiscount = 0) => ({
  subtotal: Math.max(0, roundMoney(amount - lineDiscount)),
  lineDiscount,
});

/** A rewritten line: its new figures less the discount the stored line holds. */
export const keepLineDiscount = (held: HeldOrderLine | null | undefined, next: LineSubtotalInput) =>
  lessDiscount(computeLineSubtotal(next), held ? orderLineDiscount(held) : 0);

/** An order's total with its lines' discounts added back: a kept discount never makes a check on paid money refuse. */
export function gross(total: number, tax: number, lines: ReadonlyArray<any>): number {
  const rate = tax / (lines.reduce((n, l) => n + Number(l.subtotal), 0) || 1);
  const withDiscount = (l: any) => ({
    ...l,
    taxRate: l.taxRate ?? rate,
    discount: takenDiscount(l),
  });
  return total + keptDiscounts(lines.map(withDiscount));
}

/**
 * The order's live lines after an edit. Beside a discount of the order's own, its lines give way as far as their goods are
 * worth less than it, so no edit is refused over them; a line that had given way takes its discount back first.
 */
export async function refit(
  tx: any,
  orderId: string,
  order: { discountAmount?: unknown },
  held: ReadonlyArray<any>,
): Promise<any[]> {
  const off = Number(order.discountAmount ?? 0);
  const lines: any[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    include: off > 0 ? { product: { select: { unitsPerBox: true } } } : undefined,
  });
  if (!(off > 0)) return lines;
  /** What the order's discount takes beyond the goods of these lines. */
  const shortOf = (of: ReadonlyArray<any>) =>
    roundMoney(of.reduce((n, l) => n - Number(l.subtotal), off));
  const gaveWay = shortOf(held.filter((h) => h.status !== "CANCELLED")) >= 0;
  const all = lines.map((l) => {
    const full = orderLineDiscount(
      l.lineDiscount == null ? (held.find((h) => h.id === l.id) ?? l) : l,
    );
    const was = Number(l.subtotal);
    const own = roundMoney(was + Math.min(heldLineDiscount(l), full));
    if (gaveWay) l.subtotal = lessDiscount(own, full).subtotal;
    return { l, full, was, own };
  });
  let short = shortOf(lines);
  for (const { l, full, was, own } of all) {
    const back = Math.max(0, Math.min(short, own - Number(l.subtotal)));
    short -= back;
    const subtotal = roundMoney(Number(l.subtotal) + back);
    Object.assign(l, { subtotal, lineDiscount: full });
    if (subtotal !== was)
      await tx.orderItem.update({ where: { id: l.id }, data: { subtotal, lineDiscount: full } });
  }
  return lines;
}

/** These lines of an order, or of its invoice, with the discount in full (a part bill: its share): the edit pages start here. */
export async function withLineDiscounts<R extends { id: string; qty: unknown }>(
  db: any,
  orderId: string | null,
  rows: R[],
): Promise<R[]> {
  const select = { lineItems: { include: LINE_DISCOUNT_INCLUDE } };
  const order = orderId && (await db.order.findUnique({ where: { id: orderId }, select }));
  if (!order?.lineItems) return rows;
  return rows.map((r: any) => {
    const line = order.lineItems.find((l: any) => l.id === (r.orderItemId ?? r.id));
    if (!line) return r;
    const full = orderLineDiscount(line);
    if (Number(line.qty) === Number(r.qty)) return { ...r, lineDiscount: full };
    const share = roundMoney((full * Number(r.qty)) / (Number(line.qty) || 1));
    const left = roundMoney(
      full - liveDiscounts(line.invoiceItems.filter((o: any) => o.id !== r.id)),
    );
    return { ...r, lineDiscount: Math.max(Number(r.discount ?? 0), Math.min(share, left)) };
  });
}

/** What these invoice rows of a line give, on bills that stand. */
export const liveDiscounts = (rows: ReadonlyArray<any>): number =>
  roundMoney(
    rows
      .filter((r) => r.invoice?.status !== "VOID") // scan-ok: draft-payment-not-void (invoices, not payments)
      .reduce((n, r) => n + Number(r.discount ?? 0), 0),
  );

/** Before a new price can cut an old line's discount on its only record, the invoice row: its order line takes it. */
export async function fillLineDiscounts(tx: any, orderId: string): Promise<void> {
  const lines: any[] = await tx.orderItem.findMany({
    where: { orderId, lineDiscount: null, status: { not: "CANCELLED" } },
    include: LINE_DISCOUNT_INCLUDE,
  });
  for (const l of lines) {
    const lineDiscount = orderLineDiscount(l);
    if (lineDiscount) await tx.orderItem.update({ where: { id: l.id }, data: { lineDiscount } });
  }
}

/** A discount a person typed on a draft becomes its order line's, with what the line's other live bills give. */
export async function saveTypedDiscounts(tx: any, orderItemIds: string[]): Promise<void> {
  for (const id of orderItemIds) {
    const rows = await tx.invoiceItem.findMany({
      where: { orderItemId: id },
      select: { discount: true, invoice: { select: { status: true } } },
    });
    await tx.orderItem.update({ where: { id }, data: { lineDiscount: liveDiscounts(rows) } });
  }
}
