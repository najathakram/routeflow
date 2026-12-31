import {
  computeLineSubtotal,
  heldLineDiscount,
  keptDiscounts,
  roundMoney,
  type HeldLineMoney,
  type LineSubtotalInput,
} from "@routeflow/pricing";

/** The invoice rows of an order line, with their money and what each bill gives of the discount. */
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
    lineDiscount: true,
  },
} as const;

/** What a single-line read needs so `orderLineDiscount` can answer. */
export const LINE_DISCOUNT_INCLUDE = {
  invoiceItems: LINE_INVOICE_ROWS,
  product: { select: { unitsPerBox: true } },
} as const;

type LineInvoiceRow = Required<Omit<HeldLineMoney, "product">> & {
  discount: unknown;
  lineDiscount?: unknown;
  invoice?: { status: string; createdAt?: unknown } | null;
};
export interface HeldOrderLine extends HeldLineMoney {
  /** Required: an old line's discount is read from its rows (W-3647). */
  invoiceItems: ReadonlyArray<LineInvoiceRow>;
  /** An invoice row's own: the part really taken off. */
  discount?: unknown;
  /** The line's own, or one bill's own, always in full; null on one saved before the column. */
  lineDiscount?: unknown;
}

export const liveRows = (line: HeldOrderLine): any[] =>
  (line.invoiceItems ?? []).filter((r) => r.invoice?.status !== "VOID"); // scan-ok: draft-payment-not-void (invoices, not payments)

/** What of a line, or of one bill's row, is paid for: its quantity less its free units, a whole box each where it counts boxes. */
export function paidQty(r: any): number {
  const pack = Number(r.unitsPerBox ?? r.product?.unitsPerBox ?? 0);
  const free = Number(r.promoFreeUnits ?? 0) * (r.boxes != null && pack > 0 ? pack : 1);
  return Math.max(0, Number(r.qty ?? 0) - free);
}

const freeUnits = (r: any) => Number(r.promoFreeUnits ?? 0) > 0;

/** An order line saved before the column, whose newest bill isn't of all of it: nothing says what its other pieces give. */
const oldPart = (line: HeldOrderLine): boolean => {
  if (line.lineDiscount != null || line.discount != null || !line.invoiceItems?.length)
    return false;
  const at = (r: any) => Number(r.invoice?.createdAt ?? 0);
  const [last] = [...line.invoiceItems].sort((a, b) => at(b) - at(a));
  return Math.abs(Number(last.qty) - Number(line.qty)) > 0.0005;
};

/**
 * Billed on more than one live invoice, with free units, or an old line billed in part: an edit writes its amount as before
 * W-3647, without a discount.
 */
export const inParts = (line: HeldOrderLine): boolean =>
  liveRows(line).length > 1 || [line, ...liveRows(line)].some(freeUnits) || oldPart(line);

/** Billed on one live invoice, without free units. */
export const soleBill = (line: HeldOrderLine): boolean =>
  liveRows(line).length === 1 && !inParts(line);

/** Is the discount of the line and of each of these bills recorded? Only then is it shared, and moved by one typed on a bill. */
export const recordsDiscount = (
  line: HeldOrderLine,
  bills: ReadonlyArray<any> = liveRows(line),
): boolean => ![line, ...bills].some((r) => r.lineDiscount == null || freeUnits(r));

/**
 * The discount of an order line, or of one bill's row, in full: what every writer of its amount takes off. An old row has
 * what it took off; an old line what its bills (else its newest void one) recorded, if its amount lacks just that.
 */
export function orderLineDiscount(line: HeldOrderLine | null | undefined): number {
  if (!line || inParts(line)) return 0;
  const own = line.lineDiscount ?? line.discount;
  if (own != null) return Number(own);
  const at = (r: any) => Number(r.invoice?.createdAt ?? 0);
  const live = liveRows(line);
  const rows = live.length
    ? live
    : [...(line.invoiceItems ?? [])].sort((a, b) => at(b) - at(a)).slice(0, 1);
  const sum = roundMoney(rows.reduce((n, r) => n + orderLineDiscount(r), 0));
  const billed = rows.reduce((n, r) => n + paidQty(r), 0);
  const all = sum && roundMoney((sum * paidQty(line)) / (billed || 1)); // billed in part: its share recorded
  return [sum, all].find((d) => d && heldLineDiscount(line, d) === d) ?? 0;
}

/** What a line comes to at the price it shows, read the way nearest to `amount`; null where its packs don't say. */
function atShownPrice(line: HeldOrderLine, amount: number): number | null {
  const own = heldLineDiscount({ ...line, subtotal: 0 }, amount);
  return own || !Number(line.unitPrice) ? own : null;
}

/** The part of its discount a line's amount really lacks: all of it, unless the line is worth less. */
export function takenDiscount(line: HeldOrderLine, full = orderLineDiscount(line)): number {
  if (line.discount != null) return Number(line.discount);
  const amount = Number(line.subtotal);
  // bills at a higher price than the line shows: it didn't give way
  if ((atShownPrice(line, amount) ?? amount) < amount - 0.05) return full;
  return full <= 0.01 && amount > 0 // `heldLineDiscount` takes a cent for rounding
    ? full
    : Math.min(full, heldLineDiscount(line, full));
}

/** The two figures every writer of a line's amount writes: the amount less the discount (never below 0), and it in full. */
export const lessDiscount = (amount: number, lineDiscount = 0) => ({
  subtotal: Math.max(0, roundMoney(amount - lineDiscount)),
  lineDiscount,
});

/** A rewritten line: its new figures less the discount the stored line holds: at least what its live bills recorded. */
export function keepLineDiscount(held: HeldOrderLine | null | undefined, next: LineSubtotalInput) {
  const amount = computeLineSubtotal(next);
  if (held && inParts(held)) return { subtotal: amount, lineDiscount: null };
  const billed = held ? liveRows(held).reduce((n, r) => n + Number(r.lineDiscount ?? 0), 0) : 0;
  return lessDiscount(amount, orderLineDiscount(held) || roundMoney(billed));
}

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
 * What each line comes to beside `off`, the order's own discount: lines give way as far as all of them are worth less than
 * it. `own` is a line's worth, `full` its discount; `again`: they had given way, so each takes its discount back first.
 */
export function giveWay(
  lines: ReadonlyArray<{ own: number; full: number; was: number }>,
  off: number,
  again: boolean,
): number[] {
  const to = lines.map((l) => (again ? lessDiscount(l.own, l.full).subtotal : l.was));
  let short = roundMoney(to.reduce((n, t) => n - t, off));
  return to.map((t, i) => {
    const back = Math.max(0, Math.min(short, roundMoney(lines[i].own - t)));
    short -= back;
    return roundMoney(t + back);
  });
}

/**
 * The order's live lines after an edit. Beside a discount of the order's own, its lines give way as far as their goods are
 * worth less than it, so no edit is refused over them; a line that had given way (to `was`) takes its discount back first.
 */
export async function refit(
  tx: any,
  orderId: string,
  order: { discountAmount?: unknown },
  held: ReadonlyArray<any>,
  was: { discountAmount?: unknown } = order,
): Promise<any[]> {
  const off = Number(order.discountAmount ?? 0);
  const had = Number(was.discountAmount ?? 0);
  const lines: any[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    include: LINE_DISCOUNT_INCLUDE,
  });
  if (!(off > 0 || had > 0)) return lines;
  const before = held.filter((h) => h.status !== "CANCELLED");
  const again = roundMoney(before.reduce((n, l) => n + Number(l.subtotal), 0)) <= had;
  const all = lines.map((l) => {
    const full = orderLineDiscount(
      l.lineDiscount == null ? (held.find((h) => h.id === l.id) ?? l) : l,
    );
    const was = Number(l.subtotal);
    return { l, full, was, own: roundMoney(was + takenDiscount(l, full)) };
  });
  const to = giveWay(all, off, again);
  for (const [i, { l, full, was }] of all.entries()) {
    const subtotal = to[i];
    Object.assign(l, { subtotal, lineDiscount: full });
    if (subtotal !== was)
      await tx.orderItem.update({ where: { id: l.id }, data: { subtotal, lineDiscount: full } });
  }
  return lines;
}

/** These lines of an order with their discount in full: its page starts here. */
export async function withLineDiscounts<R extends { id: string }>(
  db: any,
  orderId: string,
  rows: R[],
): Promise<R[]> {
  const select = { lineItems: { include: LINE_DISCOUNT_INCLUDE } };
  const order = await db.order.findUnique({ where: { id: orderId }, select });
  if (!order?.lineItems) return rows;
  const line = new Map<string, any>(order.lineItems.map((l: any) => [l.id, l]));
  return rows.map((r) =>
    line.has(r.id) ? { ...r, lineDiscount: orderLineDiscount(line.get(r.id)) } : r,
  );
}

/** W-3647: the order's lines this save changed (`before`: as it found them): a bill of any other line keeps its own figures. */
export async function changedLines(db: any, orderId: string, before: ReadonlyArray<any>) {
  const figures = (l: any) => [l.unitPrice, l.originalPrice ?? l.unitPrice, l.qty, l.subtotal];
  const key = (l: any) =>
    [
      l.productId ?? l.name,
      l.priceType,
      l.boxes,
      +l.promoFreeUnits,
      ...figures(l).map(Number),
    ].join();
  const less = (a: any, b: any) =>
    a.lineDiscount == null || b.lineDiscount == null || +a.lineDiscount === +b.lineDiscount;
  const now: any[] = await db.orderItem.findMany({ where: { orderId } });
  const same = (l: any) => {
    const own = before.filter((w) => w.id === l.id); // a full list makes its lines again, under new ids
    return (own.length ? own : before).some((w) => key(w) === key(l) && less(w, l));
  };
  return now.filter((l) => !same(l)).map((l): string => l.id);
}
