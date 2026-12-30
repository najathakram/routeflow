import { isDeepStrictEqual } from "util";
import { Prisma } from "@prisma/client";
import {
  computeLineSubtotal,
  heldLineDiscount,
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
  /** An invoice row records its own; an order line has no such column. */
  discount?: unknown;
  /** The discount the order's History notes for the line (`markFull`). */
  fullDiscount?: number;
}

/**
 * W-3647: a line's discount is one that was recorded: in the order's History, or on the line's invoice rows. An amount below
 * price x quantity alone proves none (bills at two prices, an old box line). The rows are the live ones, then the
 * newest void ones, until they cover the line; a part bill records its share.
 */
export function orderLineDiscount(line: HeldOrderLine): number {
  if (line.discount != null) return Number(line.discount);
  if (line.fullDiscount) return line.fullDiscount;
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
/** The note of a save under way, by its transaction: the judges read the new lines before its History row is written. */
const underWay = new WeakMap<object, FullDiscounts>();
const figuresOf = (l: any) => ({
  productId: l.productId ?? null,
  qty: Number(l.qty),
  unitPrice: Number(l.unitPrice),
  subtotal: Number(l.subtotal),
});

export const gaveWay = (name: string, full: number, now: number) =>
  `The $${roundMoney(full).toFixed(2)} discount on “${name}” is $${roundMoney(now).toFixed(2)} for now, ` +
  "so nothing goes below $0.00. The rest comes back when the amount goes up.";

/** The note of these lines, each discount in full; `cut` holds the ones a price just cut, by line. */
export const noteOf = (lines: ReadonlyArray<any>, cut?: ReadonlyMap<string, number>) =>
  Object.fromEntries(
    lines.flatMap((l) => {
      const full = cut?.get(l.id) ?? orderLineDiscount(l);
      return full ? [[l.id, { full, ...figuresOf(l) }]] : [];
    }),
  );

/** What the order's own discount takes beyond the goods of its lines. */
const shortOf = (order: { discountAmount?: unknown }, lines: ReadonlyArray<any>) =>
  roundMoney(lines.reduce((n, l) => n - Number(l.subtotal), Number(order.discountAmount ?? 0)));

/**
 * Every save notes its lines' discounts on its History row, in full: one gives way when its line, or the goods beside the
 * order's own discount, are worth less. Here each goes back on a line that still stands as noted.
 */
export async function markFull<T extends { id: string }>(
  tx: any,
  order: { id: string; discountAmount?: unknown },
  held: T[],
): Promise<T[]> {
  const live: any[] = held.filter((l: any) => l.status !== "CANCELLED");
  const short = shortOf(order, live) >= 0;
  if (!live.some((l) => short || Number(l.subtotal) === 0 || heldLineDiscount(l))) return held;
  const last = await tx.orderRevision.findFirst({
    where: { orderId: order.id, snapshot: { path: ["fullDiscounts"], not: Prisma.AnyNull } },
    orderBy: { revisionNumber: "desc" },
    select: { snapshot: true },
  });
  const notes = { ...last?.snapshot.fullDiscounts, ...underWay.get(tx) };
  for (const l of live) {
    const { full, ...as } = notes[l.id] ?? {};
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
    const gap = heldLineDiscount(l);
    const less = (h: any, off = gap) => lessDiscount(was + off, orderLineDiscount(h));
    const same = free.filter((h) => h.productId === l.productId);
    // a full list re-creates the lines: then it is the one of the same goods whose amount this discount explains
    const h =
      same.find((x) => x.id === l.id) ?? same.find((x) => !ids.has(x.id) && less(x) === was);
    if (!h) return [];
    free.splice(free.indexOf(h), 1);
    const off = Math.min(gap, orderLineDiscount(h)); // what more there is stands for something else
    if (h.fullDiscount) l.subtotal = less(h, off);
    return [{ l, h, was, own: roundMoney(was + off) }];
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
    fullDiscounts[l.id] = { full, ...figuresOf(l) };
    if (full <= now || (l.subtotal && !back)) continue; // it did not give way
    const words = gaveWay(l.name ?? l.product?.name, full, now);
    if (now !== heldLineDiscount(h) && !said.includes(words)) said.push(words);
  }
  underWay.set(tx, fullDiscounts);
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
    const mine = held.find((h) => h.id === l.id || (!h.productId && made({ data: h })));
    const w = writes.find(mine ? (x) => x.lineId === mine.id : made);
    const full = w ? (w.full ?? 0) : mine ? orderLineDiscount(mine) : 0;
    return full ? [[l.id, { full, ...figuresOf(l) }]] : [];
  });
  return notes.length ? Object.fromEntries(notes) : undefined;
}
