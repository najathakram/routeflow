import {
  computeLineSubtotal,
  heldLineDiscount,
  keptDiscounts,
  roundMoney,
  type HeldLineMoney,
  type LineSubtotalInput,
} from "@routeflow/pricing";
import type { TypedLines } from "../invoices/correction/typed-figures";
import { repriced, type PricedLine } from "./priced-at";

/** The invoice rows of an order line, void ones too: they say whether it keeps its discount (`keepsDiscount`). */
export const LINE_INVOICE_ROWS = {
  orderBy: { createdAt: "asc" },
  select: {
    id: true,
    invoiceId: true,
    invoice: { select: { status: true } },
    qty: true,
    promoFreeUnits: true,
    discount: true,
    lineDiscount: true,
  },
} as const;

/** What a single-line read needs so `orderLineDiscount` can answer. */
export const LINE_DISCOUNT_INCLUDE = {
  invoiceItems: LINE_INVOICE_ROWS,
  product: { select: { unitsPerBox: true } },
} as const;

interface LineInvoiceRow {
  qty: unknown;
  promoFreeUnits: unknown;
  discount: unknown;
  lineDiscount?: unknown;
  invoice?: { status: string } | null;
}
export interface HeldOrderLine extends HeldLineMoney, Pick<PricedLine, "pricedAt"> {
  /** Required: they say whether the line keeps its discount (W-3647). */
  invoiceItems: ReadonlyArray<LineInvoiceRow>;
  /** An invoice row's own: the part really taken off. */
  discount?: unknown;
  /** The line's own, or one bill's own, always in full; null where it isn't recorded. */
  lineDiscount?: unknown;
}

const freeUnits = (r: any) => Number(r.promoFreeUnits ?? 0) > 0;
const same = (a: unknown, b: unknown) => Math.abs(Number(a) - Number(b)) <= 0.0005;

/** No void bill and no free units: with either, a line is as before W-3647. */
const plain = ({ invoiceItems: rows = [], ...line }: HeldOrderLine): boolean =>
  !rows.some((r) => r.invoice?.status === "VOID") && ![line, ...rows].some(freeUnits); // scan-ok: draft-payment-not-void (invoices, not payments)

/** The discount a line itself records; null: none is, or it no longer counts. */
export const recordedDiscount = (line: any): number | null =>
  line.lineDiscount != null && plain(line) ? Number(line.lineDiscount) : null;

/**
 * W-3647, the one question: does this line keep its discount? Yes without a bill, or with one live bill of all of it, and
 * none void. Any other line (billed in parts, voided, with free units) is written as before W-3647 (W-3856).
 */
export const keepsDiscount = (line: HeldOrderLine): boolean =>
  (line.invoiceItems ?? []).length <= 1 &&
  plain(line) &&
  (line.invoiceItems ?? []).every((r) => same(r.qty, line.qty));

/** Is a bill of `qty` one of the whole line, beside no other? `mine`: the invoice being rebuilt, no other bill. */
const billsWhole = (line: any, qty: number, mine?: string): boolean =>
  same(qty, line.qty) &&
  keepsDiscount({
    ...line,
    invoiceItems: (line.invoiceItems ?? []).filter((r: any) => !mine || r.invoiceId !== mine),
  });

/** The `lineDiscount` billing `qty` of a line writes: a first bill that isn't of all of it ends it (undefined: left alone). */
export const firstBilled = (line: any, qty: number): null | undefined =>
  Number(line.invoicedQty) > 0 || billsWhole(line, qty) ? undefined : null;

/** The same after a rebuild, for a line its draft now bills only in part. */
export const ended = (rows: ReadonlyArray<any>, id: string): null | undefined =>
  rows.some((r) => r.orderItemId === id && r.lineDiscount == null) ? null : undefined;

/** How one bill of an order line is copied. */
export interface BillOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  /** The invoice being rebuilt. */
  invoiceId?: string;
}

/**
 * What a bill of `qty` takes its part of, and what comes off that part. A bill of the whole line records the line's discount
 * and keeps it while only the line's count moves away from it; the pieces beside it have none. Any other bill has its part
 * of the line's amount, as before W-3647.
 */
export function billShare(
  line: any,
  qty: number,
  { priorBilledQty = 0, invoiceId }: BillOpts = {},
) {
  const own = (line.invoiceItems ?? []).find((r: any) => invoiceId && r.invoiceId === invoiceId);
  const whole = billsWhole(line, qty, invoiceId);
  // what the line has itself comes first: the row being rebuilt may still show free units this save ended
  const recorded = whole ? Number(line.lineDiscount ?? fullDiscount(line)) : recordedDiscount(line);
  const kept =
    whole || recorded == null
      ? recorded
      : own && same(own.qty, qty)
        ? (own.lineDiscount ?? null)
        : null;
  // beside a bill, the line's amount lacks its discount until the next save writes it, void bills or not
  const full = recorded ?? (priorBilledQty > 0 ? Number(line.lineDiscount ?? 0) : 0);
  const taken = kept != null || priorBilledQty > 0 ? takenDiscount(line, full) : 0;
  const goods = roundMoney(Number(line.subtotal) + taken);
  const gaveWay = Math.min(full, goods) - taken; // to the order's own discount
  return {
    goods,
    less: (part: number) => {
      if (kept == null) {
        // the whole line billed again after a void bill, or rebuilt: the box shows the discount its amount lacks, in full at
        // 0.00 and where the line gave way to the order's own
        const bills = line.invoiceItems ?? [];
        const again = bills.some((r: any) => r.invoice?.status === "VOID");
        const was = bills
          .filter((r: any) => (again || r === own) && same(r.qty, line.qty))
          .map((r: any) => Number(r.lineDiscount ?? r.discount ?? 0));
        const had = Number(line.lineDiscount ?? was.findLast((n: number) => n > 0) ?? 0);
        const all = same(qty, line.qty);
        const off = all ? takenDiscount(line, had) : 0;
        const gave = all && off < Number(line.lineDiscount ?? 0);
        return {
          subtotal: part,
          discount: off,
          lineDiscount: gave || (off && off < had && !part) ? had : null,
        };
      }
      const discount = Math.max(0, roundMoney(Math.min(Number(kept), part) - gaveWay));
      return { subtotal: roundMoney(part - discount), discount, lineDiscount: Number(kept) };
    },
  };
}

/**
 * The discount the next save of an order line keeps, or one bill's row has, in full. An old line has what its bill took off,
 * if its amount lacks just that.
 */
export function orderLineDiscount(line: HeldOrderLine | null | undefined): number {
  if (!line || !keepsDiscount(line)) return 0;
  const own = line.lineDiscount ?? line.discount;
  if (own != null) return Number(own);
  const [bill] = line.invoiceItems ?? [];
  const off = Number(bill?.lineDiscount ?? bill?.discount ?? 0);
  return off && heldLineDiscount(line, off) === off ? off : 0;
}

/** The discount a line has now, in full, also while its bill still has the count from before this save. */
export const fullDiscount = (line: HeldOrderLine): number =>
  recordedDiscount(line) ?? orderLineDiscount(line);

/** The part of its discount a line's amount really lacks: all of it, unless the line is worth less. */
export function takenDiscount(line: HeldOrderLine, full = fullDiscount(line)): number {
  if (line.discount != null) return Number(line.discount);
  return full <= 0.01 && Number(line.subtotal) > 0 // `heldLineDiscount` takes a cent for rounding
    ? full
    : Math.min(full, heldLineDiscount(line, full));
}

/** The two figures every writer of a line's amount writes: the amount less the discount (never below 0), and it in full. */
export const lessDiscount = (amount: number, lineDiscount = 0) => ({
  subtotal: Math.max(0, roundMoney(amount - lineDiscount)),
  lineDiscount,
});

/** A rewritten line: its new figures less the discount the stored line keeps. */
export function keepLineDiscount(held: HeldOrderLine | null | undefined, next: LineSubtotalInput) {
  const amount = computeLineSubtotal(next);
  const priced = repriced(held as PricedLine, { unitPrice: next.unitPrice }); // W-3965: and when its price was chosen
  return held && !keepsDiscount(held)
    ? { ...priced, subtotal: amount, lineDiscount: null }
    : { ...priced, ...lessDiscount(amount, orderLineDiscount(held)) };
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
 * `sale`: the discounts typed on its invoice (W-3164), which replace what those lines had.
 */
export async function refit(
  tx: any,
  orderId: string,
  order: { discountAmount?: unknown },
  held: ReadonlyArray<any>,
  was: { discountAmount?: unknown } = order,
  sale?: { typed?: { invoiceId?: string; lines?: TypedLines } },
): Promise<any[]> {
  const typed = sale?.typed?.lines;
  const off = Number(order.discountAmount ?? 0);
  const had = Number(was.discountAmount ?? 0);
  const lines: any[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    include: LINE_DISCOUNT_INCLUDE,
  });
  if (!(off > 0 || had > 0 || typed?.size)) return lines;
  const before = held.filter((h) => h.status !== "CANCELLED");
  const again = roundMoney(before.reduce((n, l) => n + Number(l.subtotal), 0)) <= had;
  const asIs = ![...(typed?.values() ?? [])].some((t) => t.now !== t.before);
  const all = lines.map((l) => {
    const h = held.find((x) => x.id === l.id) ?? l;
    const full = recordedDiscount(l) ?? orderLineDiscount(l.lineDiscount == null ? h : l);
    const was = Number(l.subtotal);
    const { now, before = 0 } = typed?.get(l.id) ?? {};
    if (now === undefined) {
      // one that gave way, on a line that doesn't record it (`keepsDiscount`): its bill has it, unless this edit changed it
      const bill = l.invoiceItems?.find((r: any) => r.invoice?.status !== "VOID"); // scan-ok: draft-payment-not-void (invoices, not payments)
      const gave =
        again &&
        !full &&
        same(bill?.qty, l.qty) &&
        same(l.subtotal, h.subtotal) &&
        Number(bill.lineDiscount) > Number(bill.discount);
      const all = gave ? Number(bill.lineDiscount) : full;
      return { l, full: all, was, own: roundMoney(was + takenDiscount(l, all)) };
    }
    // the goods are worth what the line's count, packs, price and free units give now, whatever its amount was
    const worth = roundMoney(was + heldLineDiscount(l, Math.max(full, before)));
    // the box comes off that; where nobody typed one, a discount every save dropped before W-3164 may go (below)
    const gone = asIs && (h.onlyBilled || !keepsDiscount(h));
    return { l, full: now, was: lessDiscount(worth, now).subtotal, own: worth, typed: true, gone };
  });
  // it goes only where that invoice would be left at 0.00, which can't be saved, as before W-3164
  const on = (l: any, it = true) =>
    l.invoiceItems?.some(
      // scan-ok: draft-payment-not-void (an invoice's status, not a payment's)
      (r: any) => r.invoice?.status !== "VOID" && (r.invoiceId === sale?.typed?.invoiceId) === it,
    );
  const its = lines.some((l) => on(l, false)) ? all.filter((x) => on(x.l)) : all;
  if (roundMoney(its.reduce((n, x) => n + lessDiscount(x.own, x.full).subtotal, -off)) <= 0)
    for (const x of all) if (x.gone) Object.assign(x, { full: 0, was: x.own });
  const to = giveWay(all, off, again);
  for (const [i, { l, full, was, typed }] of all.entries()) {
    const subtotal = to[i];
    const lineDiscount = typed ? full : full || l.lineDiscount;
    Object.assign(l, { subtotal, lineDiscount });
    if (typed || subtotal !== was)
      await tx.orderItem.update({ where: { id: l.id }, data: { subtotal, lineDiscount } });
  }
  return lines;
}

/**
 * `toShare` on the order lines whose next bill has its part of more than their amount (`billShare`): the Split window shows
 * what that bill will come to.
 */
export async function attachToShare(db: any, lines: any[]): Promise<void> {
  const part = lines.filter(
    (l) => Number(l.invoicedQty) > 0 && Number(l.invoicedQty) < Number(l.qty),
  );
  if (!part.length) return;
  const where = { id: { in: part.map((l) => l.id) }, lineDiscount: { gt: 0 } };
  const rows: any[] = await db.orderItem.findMany({ where, include: LINE_DISCOUNT_INCLUDE });
  for (const r of rows) {
    const { goods } = billShare(r, 0, { priorBilledQty: Number(r.invoicedQty) });
    part.find((l) => l.id === r.id).toShare = goods;
  }
}

/** These lines of an order with the discount their next save keeps, in full: its page starts here. */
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
