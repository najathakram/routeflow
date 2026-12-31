import { heldLineDiscount, roundMoney, type LineLeft } from "@routeflow/pricing";
import {
  LINE_DISCOUNT_INCLUDE,
  lessDiscount,
  liveRows,
  orderLineDiscount,
  paidQty,
  recordsDiscount,
  soleBill,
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
  /** The stored row being rebuilt, and the line's other live bills. */
  row?: any;
  others?: ReadonlyArray<any>;
}

/** What an invoice save tells the back-sync: a person typed the discount of an order's line. */
export interface LineDiscounts {
  typed: boolean;
}

/** What the line's amount lacks of its discount: all of it once its bills had two prices, a gap that isn't one giving way. */
const lacks = (li: any, full: number) =>
  new Set((li.invoiceItems ?? []).map((r: any) => Number(r.unitPrice))).size > 1
    ? full
    : takenDiscount(li, full);

/**
 * What a line's other live bills left of it (`lineShare`). Where the discount of the line or of one of them isn't recorded,
 * and on a line with free units, its amount alone is shared, as before W-3647; an old line's one bill says what it gives.
 */
export function leftOfLine(
  li: any,
  others: ReadonlyArray<any>,
  billedQty = 0,
  own?: number | null,
): LineLeft {
  const amount = Number(li.subtotal);
  const sole = others.length || billedQty ? 0 : orderLineDiscount(li);
  if (!sole && !recordsDiscount(li, others)) return { goods: amount, billedQty };
  const full = sole || Number(li.lineDiscount);
  const taken = lacks(li, full);
  const goods = roundMoney(amount + taken);
  // what a discount could take of an amount, less what it took
  const gaveWay = (all: number, off: number, took: number) => Math.min(off, all) - took;
  const left = (all: number, of: (r: any) => number) =>
    Math.max(0, roundMoney(others.reduce((n, r) => n - of(r), all)));
  const worth = (r: any) => Number(r.subtotal) + Number(r.discount);
  let goodsLeft = left(goods, worth);
  const open = Number(li.qty) - billedQty || 1;
  const each = goodsLeft / open;
  const voided = (li.invoiceItems ?? []).filter((r: any) => r.invoice?.status === "VOID");
  const uneven = full > 0 && Math.abs(each * Number(li.qty) - goods) > 0.05;
  const rates = [...voided, ...others].map((r: any) => worth(r) / r.qty);
  const mixed = Math.abs(heldLineDiscount({ ...li, subtotal: 0 }, goods) - goods) > 0.05;
  let atVoided =
    mixed && uneven && each > Math.min(...rates) - 0.005 && each < Math.max(...rates) + 0.005;
  // a live bill's price was changed since: the open pieces go at what they were last billed for
  const [last] = voided.sort((a: any, b: any) => b.invoice.createdAt - a.invoice.createdAt);
  const byHand = !atVoided && mixed && own == null && (uneven || voided.length === 1);
  if (byHand && others.length && last?.qty >= open)
    [atVoided, goodsLeft] = [true, roundMoney((worth(last) / last.qty) * open)];
  return {
    ...{ goods, billedQty, own },
    ...(full && { goodsLeft, atVoided }),
    discountLeft: left(full, (r) => Number(r.lineDiscount)),
    gaveWayLeft: left(gaveWay(goods, full, taken), (r) =>
      gaveWay(worth(r), Number(r.lineDiscount), Number(r.discount)),
    ),
  };
}

/** The same for the next bill of a line, or for the one being rebuilt: a bill of a part keeps its discount. */
export function leftForBill(li: any, opts: BillOpts = {}, billQty = 0): LineLeft {
  const { priorBilledQty = 0, invoiceId, row, others } = opts;
  const rows =
    others ?? (priorBilledQty ? liveRows(li).filter((r) => r.invoiceId !== invoiceId) : []);
  const part = billQty < Number(li.qty) - 0.0005;
  return leftOfLine(
    li,
    rows,
    priorBilledQty,
    part ? (row?.lineDiscount ?? (Number(row?.discount) || null)) : null,
  );
}

/**
 * The lines of an order's invoice for a save that sends its discount without them, where a line gave way to it: so each
 * takes its own back, as on the edit page. Else undefined: the lines stay as they are.
 */
export async function gaveWayLines(
  db: any,
  inv: any,
  discount: unknown,
): Promise<any[] | undefined> {
  if (!inv.orderId || discount == null || Number(discount) === Number(inv.discount)) return;
  const rows: any[] = await db.invoiceItem.findMany({ where: { invoiceId: inv.id } });
  if (!rows.some((r) => Number(r.lineDiscount ?? 0) > Number(r.discount ?? 0))) return;
  return asSent(rows);
}

/** Stored lines as the edit page sends them: each with its discount in full. */
export const asSent = (rows: ReadonlyArray<any>): any[] =>
  rows.map((r) => ({
    ...{ id: r.id, productId: r.productId, description: r.description, notes: r.notes },
    ...(r.unitLabel
      ? { unitLabel: r.unitLabel, qty: Number(r.boxes ?? r.qty) }
      : { qty: Number(r.qty), ...(r.boxes != null && { boxes: r.boxes, pieces: r.pieces ?? 0 }) }),
    ...(r.promoFreeUnits && { promoFreeUnits: r.promoFreeUnits }),
    unitPrice: Number(r.unitPrice),
    discount: Number(r.lineDiscount ?? r.discount ?? 0),
    taxRate: Number(r.taxRate ?? 0),
  }));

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
    if (!line || !(recordsDiscount(line) || soleBill(line))) continue; // else only its amount follows, as before W-3647
    const [now, was] = [Number(bill.lineDiscount), roundMoney(Number(bill.lineDiscount) - typed)];
    const times = paidQty(line) / (paidQty(bill) || 1); // the whole line, in bills like this one
    const full =
      line.lineDiscount != null
        ? Number(line.lineDiscount)
        : orderLineDiscount(line) || heldLineDiscount(line, was * times);
    let rest = Math.max(0, full - was);
    if (led && invoice.status === "DRAFT" && liveRows(line).length === 1 && times > 1)
      rest = was ? (rest * now) / was : now * (times - 1);
    const data = lessDiscount(Number(line.subtotal) + lacks(line, full), roundMoney(rest + now));
    await tx.orderItem.update({ where, data });
    const exempt = await customerIsTaxExempt(tx, invoice.customerId);
    await recomputeLineCategoryTaxes(tx, [{ ...line, ...data }], undefined, exempt);
  }
  return any;
}
