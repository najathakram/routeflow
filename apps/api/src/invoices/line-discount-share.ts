import { heldLineDiscount, roundMoney } from "@routeflow/pricing";
import { orderLineDiscount } from "../orders/line-discounts";

/** How one bill of an order line is copied: what earlier bills took of it. */
export interface BillOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  /** The discount those bills gave; left out, it is read from the line's live invoice rows. */
  priorDiscount?: number;
  /** The invoice being rebuilt: its own rows are not earlier bills. */
  invoiceId?: string;
}

/** The discount an invoice row carries: as recorded, else read from its amount. */
export const rowDiscount = (row: any): number => Number(row.discount ?? 0) || heldLineDiscount(row);

/**
 * W-3647: a bill after earlier ones takes its share of the line before discount, less its share of the discount those
 * bills have not given yet. `shareOf` is the copier's own share of an amount.
 */
export function billedShare(
  li: any,
  bill: { qty: number; prior: number; priorDiscount?: number; invoiceId?: string },
  shareOf: (whole: number) => number,
): number {
  const stored = Number(li.subtotal);
  const discount = bill.prior > 0 ? orderLineDiscount(li) : 0;
  const rest = Number(li.qty) - bill.prior;
  if (!discount || rest <= 0) return shareOf(stored);
  const given =
    bill.priorDiscount ??
    (li.invoiceItems ?? [])
      .filter((r: any) => r.invoice?.status !== "VOID" && r.invoiceId !== bill.invoiceId)
      .reduce((n: number, r: any) => n + heldLineDiscount({ ...r, product: li.product }), 0);
  const left = roundMoney((Math.max(0, discount - given) * bill.qty) / rest);
  return Math.max(0, roundMoney(shareOf(roundMoney(stored + discount)) - left));
}
