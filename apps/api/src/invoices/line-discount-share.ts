import { heldLineDiscount, roundMoney } from "@routeflow/pricing";
import {
  LINE_DISCOUNT_INCLUDE,
  lessDiscount,
  liveRows,
  orderLineDiscount,
  takenDiscount,
} from "../orders/line-discounts";
import type { EditedLine } from "./invoice-edit-plan";
import { customerIsTaxExempt } from "../orders/order-totals";
import { recomputeLineCategoryTaxes } from "../orders/recompute-line-category-taxes";

/** How one bill of an order line is copied: what earlier bills took of it. */
export interface BillOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  /** The rows of those bills; left out, the line's live invoice rows. */
  earlier?: ReadonlyArray<any>;
  /** The invoice being rebuilt: its own rows are not earlier bills. */
  invoiceId?: string;
  /** The discount the bill has already: it keeps it. */
  own?: number;
}

/** What an invoice save tells the back-sync: a person typed the discount of an order's line. */
export interface LineDiscounts {
  typed: boolean;
}

/**
 * One bill of an order line. Its own discount (`lineDiscount`) is its share of what the line's other bills have left;
 * `discount` is what the goods are worth of that, less what the line gave way to the order's own discount.
 */
export function billedShare(
  li: any,
  bill: BillOpts & { qty: number },
  shareOf: (whole: number) => number,
): { subtotal: number; discount: number; lineDiscount: number | null } {
  const full = orderLineDiscount(li);
  const taken = full && takenDiscount(li, full);
  const own = roundMoney(Number(li.subtotal) + taken);
  const others =
    bill.earlier ??
    (bill.priorBilledQty ? liveRows(li).filter((r) => r.invoiceId !== bill.invoiceId) : []);
  const left = others.reduce((n, r) => n - orderLineDiscount(r), full);
  const rest = others.reduce((n, r) => n - Number(r.qty), Number(li.qty));
  const part = rest > bill.qty ? bill.qty / rest : 1;
  const lineDiscount = bill.own ?? Math.max(0, roundMoney(left * part));
  const worth = shareOf(own);
  const gaveWay = roundMoney(((Math.min(full, own) - taken) * bill.qty) / Number(li.qty));
  const discount = Math.max(0, roundMoney(Math.min(lineDiscount, worth) - gaveWay));
  // an old line whose discount nobody recorded: not known on its bills either
  const known = full > 0 || li.lineDiscount != null;
  return {
    subtotal: roundMoney(worth - discount),
    discount,
    lineDiscount: known ? lineDiscount : null,
  };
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
    const [qty, all] = [Number(bill.qty), Number(line.qty)];
    const full = orderLineDiscount(line) || heldLineDiscount(line, (was * all) / qty);
    let rest = Math.max(0, full - was);
    if (led && invoice.status === "DRAFT" && liveRows(line).length === 1 && qty < all)
      rest = was ? (rest * now) / was : (now * (all - qty)) / qty;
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
