import { heldLineDiscount, roundMoney, type LineLeft } from "@routeflow/pricing";
import {
  LINE_DISCOUNT_INCLUDE,
  lessDiscount,
  liveRows,
  orderLineDiscount,
  paidQty,
  takenDiscount,
} from "../orders/line-discounts";
import type { EditedLine } from "./invoice-edit-plan";
import { customerIsTaxExempt } from "../orders/order-totals";
import { recomputeLineCategoryTaxes } from "../orders/recompute-line-category-taxes";

/** How one bill of an order line is copied: what its other bills took of it. */
export interface BillOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  /** The rows of those bills; left out, the line's live invoice rows. */
  others?: ReadonlyArray<any>;
  /** The invoice being rebuilt: its own rows are not other bills. */
  invoiceId?: string;
  /** The discount the bill has already: it keeps it. */
  own?: number;
}

/** What an invoice save tells the back-sync: a person typed the discount of an order's line. */
export interface LineDiscounts {
  typed: boolean;
}

/** Is a line worth its own price? One that holds bills at two prices, or discounts nobody recorded, is not. */
const atOwnPrice = (li: any, goods: number) =>
  [
    heldLineDiscount({ ...li, subtotal: 0 }, goods),
    roundMoney(paidQty(li) * Number(li.unitPrice)),
  ].some((own) => own <= 0 || Math.abs(roundMoney(own - goods)) <= 0.01);

/** Does the line, and every bill it ever had, say what discount it holds? */
const recorded = (li: any) => [li, ...(li.invoiceItems ?? [])].every((r) => r.lineDiscount != null);

/**
 * What a line's other bills (`rows`) left of it: the goods, the discount and the free units (`lineShare`). Only where all
 * of them recorded theirs; any other line is billed by its amount.
 */
export function leftOfLine(
  li: any,
  rows: ReadonlyArray<any>,
  billedQty = 0,
  whole = false,
): LineLeft {
  const full = orderLineDiscount(li);
  if (!whole && !recorded(li)) {
    const sum = (of: string) => rows.reduce((n, r) => n + Number(r[of] ?? 0), 0);
    const left = { goods: Number(li.subtotal), billedQty, discountLeft: 0 };
    // billed by the amounts where they are the line's: its own discount is known and they stand at its price, or it is
    // not worth its price, so its amount is theirs added up
    const atPrice = rows.every((r) => Number(r.unitPrice) === Number(li.unitPrice));
    if (full ? !atPrice : atOwnPrice(li, left.goods)) return { ...left, plain: true };
    const goodsLeft = Math.max(0, roundMoney(left.goods - sum("subtotal")));
    return { ...left, billedQty: sum("qty"), goodsLeft, freeGiven: sum("promoFreeUnits") };
  }
  const taken = full && takenDiscount(li, full);
  const goods = roundMoney(Number(li.subtotal) + taken);
  const gaveWay = roundMoney(Math.min(full, goods) - taken);
  if (!rows.length) return { goods, billedQty, discountLeft: full, gaveWayLeft: gaveWay };
  // a line that holds bills at two prices is not worth its own price: what those bills took counts as it is
  const mixed = !atOwnPrice(li, goods);
  const bills = rows.map((r) => {
    const [amount, off, price] = [r.subtotal, r.discount, r.unitPrice].map((v) => Number(v ?? 0));
    const at = price && !mixed ? Number(li.unitPrice) / price : 1;
    // a bill at 0.00: by what it is paid for
    const byPaid = roundMoney((goods * paidQty(r)) / (paidQty(li) || Number(li.qty) || 1));
    const own = Number(r.lineDiscount);
    return {
      worth: price ? (amount + off) * at : byPaid,
      own,
      gaveWay: Math.min(own, amount + off) - off,
      r,
    };
  });
  const less = (whole: number, of: (b: (typeof bills)[number]) => number) =>
    Math.max(0, roundMoney(bills.reduce((n, b) => n - of(b), whole)));
  return {
    goods,
    billedQty: bills.reduce((n, b) => n + Number(b.r.qty), 0),
    freeGiven: bills.reduce((n, b) => n + Number(b.r.promoFreeUnits ?? 0), 0),
    goodsLeft: less(goods, (b) => b.worth),
    discountLeft: less(full, (b) => b.own),
    gaveWayLeft: less(gaveWay, (b) => b.gaveWay),
  };
}

/** The same for the next bill of a line, or for the one being rebuilt. */
export function leftForBill(li: any, opts: BillOpts = {}, billQty = 0): LineLeft {
  const { priorBilledQty = 0, invoiceId } = opts;
  const others =
    opts.others ?? (priorBilledQty ? liveRows(li).filter((r) => r.invoiceId !== invoiceId) : []);
  const whole = !others.length && !priorBilledQty && billQty >= Number(li.qty) - 0.0005;
  return leftOfLine(li, others, priorBilledQty, whole);
}

/** What a bill of it records: null where the line's own discount, or a bill's, is not known. */
export const discountKnown = (li: any, left: LineLeft) => recorded(li) || left.discountLeft > 0;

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
