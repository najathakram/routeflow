import { roundMoney } from "@routeflow/pricing";
import type { Invoice } from "@/lib/api/invoices";
import type { LineItemState } from "./edit-body";
import { worthOf } from "./totals-line";

/**
 * W-4004: the lines as the save of a sent sale bills them. Where it would leave the invoice at 0.00 and nobody typed a line
 * discount, a line with a new price or count that can't keep its own (`discountEnds`) counts in full: `gone` in `refit`.
 */
export function withoutEnded(
  lines: LineItemState[],
  off: number,
  saved?: Pick<Invoice, "discountEnds" | "items"> | null,
): LineItemState[] {
  const left = (it: LineItemState) => {
    const { own, full } = worthOf(it);
    return it.orderItemId || !it.id ? Math.max(0, own - full) : 0; // a fee isn't goods
  };
  const typed = lines.some((it) => it.keepsDiscount && Number(it.discount) !== it.fullDiscount);
  if (typed || roundMoney(lines.reduce((n, it) => n + left(it), -off)) > 0) return lines;
  return lines.map((it) => {
    const row = it.keepsDiscount && saved?.items?.find((r) => r.id === it.id);
    if (!row || !saved?.discountEnds?.includes(row.id)) return it;
    const count = Number(it.unitLabel ? (row.boxes ?? row.qty) : row.qty);
    const same =
      Number(it.qty) === count && roundMoney(Number(it.unitPrice)) === roundMoney(+row.unitPrice);
    return same ? it : { ...it, discount: 0 };
  });
}
