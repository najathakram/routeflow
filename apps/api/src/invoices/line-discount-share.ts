import { heldLineDiscount, roundMoney, type LineLeft } from "@routeflow/pricing";
import {
  LINE_DISCOUNT_INCLUDE,
  atShownPrice,
  lessDiscount,
  liveRows,
  orderLineDiscount,
  paidQty,
  takenDiscount,
} from "../orders/line-discounts";
import type { EditedLine } from "./invoice-edit-plan";
import { customerIsTaxExempt } from "../orders/order-totals";
import { recomputeLineCategoryTaxes } from "../orders/recompute-line-category-taxes";

/** How one bill of an order line is copied, beside the line's other bills. */
export interface BillOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  /** The invoice being rebuilt: its own rows are not other bills. */
  invoiceId?: string;
  /** The stored row being rebuilt, with the line's bills made before and after it: it keeps its discount and free units. */
  row?: any;
  before?: ReadonlyArray<any>;
  after?: ReadonlyArray<any>;
}

/** What an invoice save tells the back-sync: a person typed the discount of an order's line. */
export interface LineDiscounts {
  typed: boolean;
}

/**
 * What the open pieces of a line billed at more than one price come to: `left`, the money its live bills leave, if that is
 * at a price those pieces had; else a live bill was changed since, and they go at what they were last billed for. Null: unknown.
 */
function openGoods(li: any, live: ReadonlyArray<any>, row: any, left: number, open: number) {
  const at = (r: any) => Number(r.invoice?.createdAt ?? 0);
  const rate = (r: any) => (Number(r.subtotal) + Number(r.discount ?? 0)) / paidQty(r);
  const voided = (li.invoiceItems ?? []).filter((r: any) => r.invoice?.status === "VOID");
  const held = [...(row ? [row] : []), ...voided.sort((a: any, b: any) => at(b) - at(a))].filter(
    (r) => paidQty(r) > 0,
  );
  let [need, worth] = [open, 0];
  for (const r of held) {
    const part = Math.min(need, paidQty(r));
    worth += rate(r) * part;
    need -= part;
  }
  const covered = need < 0.0005;
  const rates = (covered ? held : [...held, ...live.filter((r) => paidQty(r) > 0)]).map(rate);
  const fits = left > Math.min(...rates) * open - 0.05 && left < Math.max(...rates) * open + 0.05;
  return fits ? left : covered ? roundMoney(worth) : null;
}

/**
 * What a line's other live bills left of it (`lineShare`). A line with no discount, and one with bills none of which recorded
 * theirs, goes by its amount alone, as before W-3647 (`plain`). Else each bill gets its goods as with no discount, less the
 * discount it has (`row`), or its part of what is left.
 */
export function leftOfLine(
  li: any,
  before: ReadonlyArray<any>,
  billedQty = 0,
  { row, after = [], whole = false }: Pick<BillOpts, "row" | "after"> & { whole?: boolean } = {},
): LineLeft {
  const old = li.lineDiscount == null;
  // an old row says what it gives only where its amount lacks just that
  const own = (r: any): number | null =>
    r?.lineDiscount != null
      ? Number(r.lineDiscount)
      : (old && Number(r?.discount) && heldLineDiscount(r, Number(r.discount))) || null;
  const others = [...before, ...after];
  const told = others.filter((r) => own(r) != null);
  const sum = (rows: ReadonlyArray<any>, of: (r: any) => number) =>
    rows.reduce((n, r) => n + of(r), 0);
  const off = sum(told, (r) => own(r)!);
  const said = off + (own(row) ?? 0);
  const full = orderLineDiscount(li) || (old && said ? heldLineDiscount(li, said) : 0);
  const known = told.length === others.length && !old;
  const facts = whole || own(row) != null || told.length > 0 || (known && !others.length);
  if (!facts || !(full || off || own(row)))
    return { goods: Number(li.subtotal), billedQty, discountLeft: 0, known, plain: true };
  const taken = takenDiscount(li, full);
  const goods = roundMoney(Number(li.subtotal) + taken);
  const mixed = Math.abs((atShownPrice(li, goods) ?? goods) - goods) > 0.05;
  const free = (r: any) => Number(r?.promoFreeUnits ?? 0);
  const spare = free(li) - sum(others, free) - free(row);
  const complete = sum([...others, row ?? {}], (r) => Number(r.qty ?? 0)) >= Number(li.qty);
  const less = (all: number, held: number) => Math.max(0, roundMoney(all - held));
  const gaveWay = (r: any) =>
    Math.min(own(r)!, Number(r.subtotal) + Number(r.discount)) - Number(r.discount);
  const goodsLeft = less(
    goods,
    sum(others, (r) => Number(r.subtotal) + Number(r.discount ?? 0)),
  );
  const openPaid = Math.max(0, paidQty(li) - sum(others, paidQty));
  const open = mixed && openPaid ? openGoods(li, others, row, goodsLeft, openPaid) : null;
  return {
    ...{ goods, billedQty, known, own: own(row) },
    ...(before.length ? { freeGiven: sum(before, free), paidBefore: sum(before, paidQty) } : {}),
    ...(open == null ? { goodsLeft } : { goodsLeft: open, openPaid }),
    ...(row && (complete ? spare === 0 : spare >= 0) ? { freeKept: free(row) } : {}),
    discountLeft: less(full, off),
    paidLeft: Math.max(0, paidQty(li) - sum(told, paidQty)),
    gaveWayLeft: less(Math.min(full, goods) - taken, sum(told, gaveWay)),
  };
}

/** The same for the next bill of a line, or for the one being rebuilt. */
export function leftForBill(li: any, opts: BillOpts = {}, billQty = 0): LineLeft {
  const { priorBilledQty = 0, invoiceId, ...rebuilt } = opts;
  const before =
    opts.before ?? (priorBilledQty ? liveRows(li).filter((r) => r.invoiceId !== invoiceId) : []);
  const whole = !before.length && !priorBilledQty && billQty >= Number(li.qty) - 0.0005;
  return leftOfLine(li, before, priorBilledQty, { ...rebuilt, whole });
}

/**
 * A discount typed on a bill moves its order line's by the same difference. Where the invoice leads and this draft is the
 * line's only bill, what isn't billed yet follows in proportion. Says whether one was typed.
 */
export async function saveTyped(
  tx: any,
  invoice: { customerId: string; status: string },
  lines: ReadonlyArray<EditedLine>,
  led: boolean,
): Promise<boolean> {
  let any = false;
  for (const { typed, data: bill } of lines) {
    if (!typed || !bill.orderItemId) continue;
    any = true;
    const where = { id: bill.orderItemId };
    const line = await tx.orderItem.findFirst({ where, include: LINE_DISCOUNT_INCLUDE });
    if (!line) continue;
    const [now, was] = [Number(bill.lineDiscount), roundMoney(Number(bill.lineDiscount) - typed)];
    const times = paidQty(line) / (paidQty(bill) || 1); // the whole line, in bills like this one
    const full = orderLineDiscount(line) || heldLineDiscount(line, was * times);
    let rest = Math.max(0, full - was);
    if (led && invoice.status === "DRAFT" && liveRows(line).length === 1 && times > 1)
      rest = was ? (rest * now) / was : now * (times - 1);
    const data = lessDiscount(
      Number(line.subtotal) + takenDiscount(line, full),
      roundMoney(rest + now),
    );
    await tx.orderItem.update({ where, data });
    const exempt = await customerIsTaxExempt(tx, invoice.customerId);
    await recomputeLineCategoryTaxes(tx, [{ ...line, ...data }], undefined, exempt);
  }
  return any;
}
