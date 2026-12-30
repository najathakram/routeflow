import { heldLineDiscount, roundMoney } from "@routeflow/pricing";
import {
  LINE_DISCOUNT_INCLUDE,
  lessDiscount,
  liveRows,
  storedDiscount,
  takenDiscount,
  tookAll,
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
}

/** What an invoice save tells the back-sync about its order lines. */
export interface LineDiscounts {
  /** A person typed the discount of a whole line. */
  typed: boolean;
  /** Order line -> was it whole when the save began (a price of 0.00 leaves no trace on the row). */
  whole?: ReadonlyMap<string, boolean>;
}

/** A bill of the whole line records its discount; a part bill takes its share and records none, as before. After a bill that took it all, the rest carries only what is left of it. */
export function billedShare(
  li: any,
  bill: { qty: number; prior: number; earlier?: ReadonlyArray<any>; invoiceId?: string },
  shareOf: (whole: number) => number,
): { subtotal: number; discount: number } {
  const stored = Number(li.subtotal);
  const full = storedDiscount(li);
  const taken = full && takenDiscount(li, full);
  if (!taken || (!bill.prior && Math.abs(bill.qty - Number(li.qty)) > 0.0005))
    return { subtotal: shareOf(stored), discount: 0 };
  if (!bill.prior) return { subtotal: shareOf(stored), discount: taken };
  const earlier = bill.earlier ?? liveRows(li).filter((r) => r.invoiceId !== bill.invoiceId);
  if (!earlier.some((r) => tookAll(r, li, full))) return { subtotal: shareOf(stored), discount: 0 };
  const left = Math.max(
    0,
    taken - earlier.reduce((n, r) => n + heldLineDiscount(r, Number(r.discount ?? 0)), 0),
  );
  const off = roundMoney((left * bill.qty) / (Number(li.qty) - bill.prior));
  return {
    subtotal: Math.max(0, roundMoney(shareOf(roundMoney(stored + taken)) - off)),
    discount: 0,
  };
}

/** A discount typed on a whole line's draft is that line's, on both its figures. Says whether one was typed. */
export async function saveTyped(
  tx: any,
  invoice: { customerId: string },
  lines: ReadonlyArray<EditedLine>,
): Promise<boolean> {
  let any = false;
  // a part bill edited on its own page: from here its line is as it always was, and holds none
  for (const { typed, data } of lines)
    if (typed === "part" && data.orderItemId)
      await tx.orderItem.updateMany({
        where: { id: data.orderItemId, lineDiscount: { gt: 0 } },
        data: { lineDiscount: null },
      });
  for (const { typed, data: bill } of lines) {
    if (typed !== "whole" || !bill.orderItemId) continue;
    any = true;
    const where = { id: bill.orderItemId };
    const line = await tx.orderItem.findFirst({ where, include: LINE_DISCOUNT_INCLUDE });
    if (!line) continue;
    const data = lessDiscount(
      Number(line.subtotal) + heldLineDiscount(line, Number(line.lineDiscount ?? 0)),
      Number(bill.discount),
    );
    await tx.orderItem.update({ where, data });
    const exempt = await customerIsTaxExempt(tx, invoice.customerId);
    await recomputeLineCategoryTaxes(tx, [{ ...line, ...data }], undefined, exempt);
  }
  return any;
}

/** What a line the back-sync rewrites holds. A whole line keeps its own. A line its one bill now covers whole holds what that bill gave; else it isn't known. */
export function syncedDiscount(line: any, next: any, bills: number, whole: boolean) {
  const same = (k: string) => Math.abs(Number(line[k]) - Number(next[k])) < 0.001;
  if (line.lineDiscount == null || whole || (same("qty") && same("subtotal"))) return {};
  if (bills > 1 || !(next.subtotal > 0)) return { lineDiscount: null };
  return {
    lineDiscount: heldLineDiscount(next, (next.qty / Number(line.qty)) * Number(line.lineDiscount)),
  };
}
