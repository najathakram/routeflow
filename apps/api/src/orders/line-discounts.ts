import { isDeepStrictEqual } from "util";
import { Prisma } from "@prisma/client";
import {
  computeLineSubtotal,
  heldLineDiscount,
  roundMoney,
  type HeldLineMoney,
  type LineSubtotalInput,
} from "@routeflow/pricing";

/** The invoice rows of an order line, with the figures their own discount is read from. */
export const LINE_INVOICE_ROWS = {
  select: {
    id: true,
    invoiceId: true,
    invoice: { select: { status: true } },
    qty: true,
    boxes: true,
    pieces: true,
    unitsPerBox: true,
    unitPrice: true,
    promoFreeUnits: true,
    subtotal: true,
  },
} as const;

/** What a single-line read needs so `orderLineDiscount` can answer. */
export const LINE_DISCOUNT_INCLUDE = {
  invoiceItems: LINE_INVOICE_ROWS,
  product: { select: { unitsPerBox: true } },
} as const;

export interface HeldOrderLine extends HeldLineMoney {
  invoiceItems?: ReadonlyArray<HeldLineMoney & { invoice?: { status: string } | null }> | null;
  /** What the discount was before it had to give way (`markFullDiscounts`). */
  fullDiscount?: number;
}

/**
 * W-3647: an order line has no discount column; its stored amount holds the discount. A line billed at more than one price
 * keeps the last price beside the sum of its bills, so there the discount is the bills' own.
 */
export function orderLineDiscount(line: HeldOrderLine): number {
  if (line.fullDiscount) return line.fullDiscount;
  const held = heldLineDiscount(line);
  if (!held) return 0;
  const all = line.invoiceItems ?? [];
  const live = all.filter((r) => r.invoice?.status !== "VOID"); // scan-ok: draft-payment-not-void (invoices, not payments)
  const rows = live.length ? live : all;
  const qty = rows.reduce((n, r) => n + Number(r.qty), 0);
  const prices = new Set(rows.map((r) => Number(r.unitPrice)));
  if (prices.size < 2 || Math.abs(qty - Number(line.qty)) > 0.001) return held;
  return roundMoney(
    rows.reduce((n, r) => n + heldLineDiscount({ ...r, product: line.product }), 0),
  );
}

/** An amount less a discount, never below 0. */
export const lessDiscount = (amount: number, off = 0) => Math.max(0, roundMoney(amount - off));

/** The amount of a rewritten line: its new figures less the discount the stored line holds. */
export const keepLineDiscount = (
  held: HeldOrderLine | null | undefined,
  next: LineSubtotalInput,
): number => lessDiscount(computeLineSubtotal(next), held ? orderLineDiscount(held) : 0);

/** One order line as it stands now, with what its discount is read from; `held` is its row from the locked read. */
export async function readHeldLine(tx: Prisma.TransactionClient, held: any) {
  const line = await tx.orderItem.findUnique({
    where: { id: held.id },
    include: LINE_DISCOUNT_INCLUDE,
  });
  return line && { ...line, fullDiscount: held.fullDiscount as number | undefined };
}

/**
 * The discounts of planned or stored lines, with the tax they take off. A check that asks "is this lower than the money or
 * credit on it?" adds them back, so a kept discount never makes it refuse; what stands above the new total is credit.
 */
export const keptDiscounts = (lines: ReadonlyArray<any>, orderRate = 0): number =>
  roundMoney(
    lines.reduce((n, l) => {
      const levy = Number(l.categoryTaxAmount ?? 0) / (Number(l.subtotal) || 1);
      return n + orderLineDiscount(l) * (1 + Number(l.taxRate ?? orderRate) + levy);
    }, 0),
  );
/** An order's total with them added back. */
export const gross = (total: number, tax: number, lines: ReadonlyArray<any>): number =>
  total + keptDiscounts(lines, tax / (lines.reduce((n, l) => n + Number(l.subtotal), 0) || 1));

/** The sentences a save has for the person, on its reply. */
export const noticeOf = (said: readonly string[]) =>
  said.length ? { notice: said.join(" ") } : {};

/** The note a save leaves by line id: the full discount of a line, and the line it belongs to. */
export type FullDiscounts = Record<string, { full: number } & Record<string, unknown>>;
const figuresOf = (l: any) => ({
  productId: l.productId ?? null,
  qty: Number(l.qty),
  unitPrice: Number(l.unitPrice),
  subtotal: Number(l.subtotal),
});

/** What the order's own discount takes beyond the goods of its lines. */
const shortOf = (order: { discountAmount?: unknown }, lines: ReadonlyArray<any>) =>
  roundMoney(lines.reduce((n, l) => n - Number(l.subtotal), Number(order.discountAmount ?? 0)));

/**
 * A discount gives way when its line, or the goods beside the order's own discount, are worth less. The save's History row
 * notes the full one; here it goes back on each held line that still stands as noted, so the next rewrite starts from it.
 */
export async function markFull<T extends { id: string }>(
  tx: any,
  order: { id: string; discountAmount?: unknown },
  held: T[],
): Promise<T[]> {
  const live: any[] = held.filter((l: any) => l.status !== "CANCELLED");
  const short = shortOf(order, live) >= 0;
  if (!live.some((l) => short || Number(l.subtotal) === 0)) return held;
  const last = await tx.orderRevision.findFirst({
    where: { orderId: order.id, snapshot: { path: ["fullDiscounts"], not: Prisma.AnyNull } },
    orderBy: { revisionNumber: "desc" },
    select: { snapshot: true },
  });
  for (const l of live) {
    const { full, ...as } = last?.snapshot.fullDiscounts[l.id] ?? {};
    if (full && isDeepStrictEqual(as, figuresOf(l))) l.fullDiscount = full;
  }
  return held;
}

/**
 * The order's live lines after an edit, each discount at what fits: one that had given way comes back, then the lines give
 * way to the order's own discount, so no edit is refused over them. `said` takes the sentence for the person;
 * `fullDiscounts` goes on the save's History row.
 */
export async function refit(
  tx: any,
  orderId: string,
  order: { discountAmount?: unknown },
  held: ReadonlyArray<any>,
  said: string[],
): Promise<{ activeItems: any[]; fullDiscounts?: FullDiscounts }> {
  const free = held.filter((h) => h.status !== "CANCELLED" && orderLineDiscount(h));
  const activeItems: any[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    include: free.length ? { product: { select: { name: true, unitsPerBox: true } } } : undefined,
  });
  if (!free.length) return { activeItems };
  const ids = new Set(activeItems.map((l) => l.id));
  const pairs = activeItems.flatMap((l) => {
    const was = Number(l.subtotal);
    const own = roundMoney(was + heldLineDiscount(l));
    const less = (h: any) => lessDiscount(own, orderLineDiscount(h));
    const same = free.filter((h) => h.productId === l.productId);
    // a full list re-creates the lines: then it is the one of the same goods whose amount this discount explains
    const h =
      same.find((x) => x.id === l.id) ?? same.find((x) => !ids.has(x.id) && less(x) === was);
    if (!h) return [];
    free.splice(free.indexOf(h), 1);
    if (h.fullDiscount) l.subtotal = less(h);
    return [{ l, h, was, own }];
  });
  let short = shortOf(order, activeItems);
  const fullDiscounts: FullDiscounts = {};
  for (const { l, h, was, own } of pairs) {
    const back = Math.max(0, Math.min(short, own - Number(l.subtotal)));
    short -= back;
    l.subtotal = roundMoney(Number(l.subtotal) + back);
    if (l.subtotal !== was)
      await tx.orderItem.update({ where: { id: l.id }, data: { subtotal: l.subtotal } });
    const [full, now] = [orderLineDiscount(h), roundMoney(own - l.subtotal)];
    if (full <= now || (l.subtotal && !back)) continue; // it did not give way
    fullDiscounts[l.id] = { full, ...figuresOf(l) };
    const words =
      `The $${roundMoney(full).toFixed(2)} discount on “${l.name ?? l.product?.name}” is $${roundMoney(now).toFixed(2)} for now, ` +
      "so nothing goes below $0.00. The rest comes back when the amount goes up.";
    if (now !== heldLineDiscount(h) && !said.includes(words)) said.push(words);
  }
  return { activeItems, fullDiscounts };
}

/** These lines of an order, or of its invoice, with the discount in full: what the edit pages start from. */
export async function withLineDiscounts<R extends { id: string; qty: unknown }>(
  db: any,
  orderId: string | null,
  rows: R[],
): Promise<R[]> {
  const select = { id: true, discountAmount: true, lineItems: { include: LINE_DISCOUNT_INCLUDE } };
  const order = orderId && (await db.order.findUnique({ where: { id: orderId }, select }));
  if (!order?.lineItems) return rows;
  await markFull(db, order, order.lineItems);
  return rows.map((r: any) => {
    const line = order.lineItems.find((l: any) => l.id === (r.orderItemId ?? r.id));
    // a part bill holds its share alone: its page reads that from the row
    if (!line || Number(line.qty) !== Number(r.qty)) return r;
    return { ...r, lineDiscount: orderLineDiscount(line) };
  });
}

/** The same note for merged orders: a folded line's full discount is its parts' (`full` on its write). */
export function mergedNote(
  held: ReadonlyArray<any>,
  writes: ReadonlyArray<{ lineId?: string; full?: number; data: object }>,
  lines: ReadonlyArray<any>,
): FullDiscounts | undefined {
  const notes = lines.flatMap((l) => {
    const made = (w: any) => !w.lineId && isDeepStrictEqual(figuresOf(w.data), figuresOf(l));
    const mine = held.find((h) => h.id === l.id);
    const w = writes.find(mine ? (x) => x.lineId === l.id : made);
    const full = w ? (w.full ?? 0) : mine ? orderLineDiscount(mine) : 0;
    return full > heldLineDiscount(l) ? [[l.id, { full, ...figuresOf(l) }]] : [];
  });
  return notes.length ? Object.fromEntries(notes) : undefined;
}
