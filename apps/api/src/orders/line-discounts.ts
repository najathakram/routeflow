import {
  computeLineSubtotal,
  heldLineDiscount,
  keptDiscounts,
  roundMoney,
  type HeldLineMoney,
  type LineSubtotalInput,
} from "@routeflow/pricing";

/** The invoice rows of an order line, with their money: `tookAll` reads what each one took of the discount. */
export const LINE_INVOICE_ROWS = {
  select: {
    id: true,
    invoiceId: true,
    invoice: { select: { status: true, createdAt: true } },
    qty: true,
    boxes: true,
    pieces: true,
    unitsPerBox: true,
    unitPrice: true,
    promoFreeUnits: true,
    subtotal: true,
    discount: true,
  },
} as const;

/** What a single-line read needs so `orderLineDiscount` can answer. */
export const LINE_DISCOUNT_INCLUDE = {
  invoiceItems: LINE_INVOICE_ROWS,
  product: { select: { unitsPerBox: true } },
} as const;

type LineInvoiceRow = Required<Omit<HeldLineMoney, "product">> & {
  discount: unknown;
  invoice?: { status: string; createdAt?: unknown } | null;
};
export interface HeldOrderLine extends HeldLineMoney {
  /** Required: without its rows, or without their money, a part bill reads as a whole one (W-3647). */
  invoiceItems: ReadonlyArray<LineInvoiceRow>;
  /** An invoice row's own: the part really taken off. */
  discount?: unknown;
  /** An order line's own, always in full; null on a line saved before the column. */
  lineDiscount?: unknown;
}

const covers = (r: any, line: any) => Math.abs(Number(r.qty) - Number(line.qty)) < 0.001;
export const liveRows = (line: HeldOrderLine): any[] =>
  (line.invoiceItems ?? []).filter((r) => r.invoice?.status !== "VOID"); // scan-ok: draft-payment-not-void (invoices, not payments)

/** The column. An old line has none yet: then what its one whole bill (else its newest void one) recorded, if its amount lacks just that. */
export function storedDiscount(line: HeldOrderLine): number {
  if (line.lineDiscount != null) return Number(line.lineDiscount);
  const at = (r: any) => Number(r.invoice?.createdAt ?? 0);
  const live = liveRows(line);
  const rows = live.length
    ? live
    : [...(line.invoiceItems ?? [])].sort((a, b) => at(b) - at(a)).slice(0, 1);
  const recorded = rows.length === 1 && covers(rows[0], line) ? Number(rows[0].discount ?? 0) : 0;
  return recorded && heldLineDiscount(line, recorded) === recorded ? recorded : 0;
}

/** W-3647: did this invoice row take the line's whole discount (or all the row is worth)? A copied part row took a share: no. */
export function tookAll(row: any, line: HeldOrderLine, full = storedDiscount(line)): boolean {
  const gap = heldLineDiscount(row, full);
  // less than all: the row is worth no more, or its line gave way to the order's own discount and the row records just that
  const less = Number(row.subtotal) === 0 || (gap > 0 && gap === Number(row.discount));
  const all = Math.abs(gap - full) < 0.011 || (gap < full && less);
  return all && (covers(row, line) || Number(row.discount) > 0);
}

/** Is the line on no bill, or on one that took its whole discount? Only such a line keeps it; any other is as it was before. */
export const wholeLine = (line: HeldOrderLine): boolean => {
  const live = liveRows(line);
  return !live.length || (live.length === 1 && tookAll(live[0], line));
};

/** A line's discount in full: what every writer of its amount takes off. */
export function orderLineDiscount(line: HeldOrderLine | null | undefined): number {
  if (!line) return 0;
  if (line.discount != null) return Number(line.discount);
  return wholeLine(line) ? storedDiscount(line) : 0;
}

/** The part of its discount a line's amount really lacks: all of it, unless the line is worth less. */
export function takenDiscount(line: HeldOrderLine, full = orderLineDiscount(line)): number {
  return line.discount != null ? full : Math.min(full, heldLineDiscount(line, full));
}

/** The two figures every writer of a line's amount writes: the amount less the discount (never below 0), and it in full. */
export const lessDiscount = (amount: number, lineDiscount = 0) => ({
  subtotal: Math.max(0, roundMoney(amount - lineDiscount)),
  lineDiscount,
});

/** A rewritten line: its new figures less the discount the stored line holds. */
export const keepLineDiscount = (held: HeldOrderLine | null | undefined, next: LineSubtotalInput) =>
  lessDiscount(computeLineSubtotal(next), orderLineDiscount(held));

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
    include: LINE_DISCOUNT_INCLUDE,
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
    const own = roundMoney(was + takenDiscount(l, full));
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
    return !r.orderItemId || wholeLine(line) ? { ...r, lineDiscount: orderLineDiscount(line) } : r;
  });
}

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
