import {
  roundMoney,
  saleTotals,
  type DiscountTaxBase,
  type SaleTotals,
  type SaleTotalsLine,
} from "@routeflow/pricing";
import type { CreateSaleDto } from "@/lib/api/orders";

/** What the New sale screen holds when it builds the POST /orders/sell body. */
export interface SaleDtoInput {
  customerId: string;
  items: CreateSaleDto["items"];
  /** The footer's signed "Adjustment": negative = order discount, positive = surcharge (untaxed shipping fee). */
  adjustment: number;
  deliveredNow: boolean;
  deliveredOn?: string;
  notes?: string;
  orderDate?: string;
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
  send: boolean;
}

export type SaleBody = CreateSaleDto & { paymentTermsLabel?: string };

/**
 * W-1755: the ONE place the New sale request body is made. The submit posts it and the footer prices it
 * (`saleBodyTotals`), so no field can be previewed without being sent. Both Adjustment signs are carried:
 * a discount as `discountAmount`, a surcharge as `shippingFee` (orders.service.ts create() reads both).
 * A sale line has no discount or per-line tax slot (OrderItemDto), so none is ever sent.
 */
export function buildSaleDto(i: SaleDtoInput): SaleBody {
  return {
    customerId: i.customerId,
    items: i.items,
    deliveredNow: i.deliveredNow,
    // The delivery-date picker: replaces deliveredNow's binary on the server
    // (deliveredNow above is still sent for backward compat with older callers).
    ...(i.deliveredOn ? { deliveredOn: i.deliveredOn } : {}), // empty until the tenant's day is known: then nothing is sent
    notes: i.notes,
    ...(i.adjustment < 0 ? { discountAmount: roundMoney(Math.abs(i.adjustment)) } : {}),
    ...(i.adjustment > 0 ? { shippingFee: roundMoney(i.adjustment) } : {}),
    ...(i.orderDate ? { orderDate: i.orderDate } : {}),
    // Only a due date some term actually produced: the operator's pick, their hand-typed date, or the tenant
    // default once it seeded. Otherwise the page's provisional +30 would override the server's default terms.
    ...(i.dueDate ? { dueDate: i.dueDate } : {}),
    terms: i.terms,
    // Structured "Net 30"-style label: the API accepts it, the shared CreateSaleDto type does not list it.
    ...(i.paymentTermsLabel ? { paymentTermsLabel: i.paymentTermsLabel } : {}),
    send: i.send,
  };
}

/**
 * What the server saves for `body`, from the same fields it reads: the order's tax is the tenant rate on EVERY line
 * (orders.service.ts create(), zero for an exempt customer, :849); `discountAmount` (:1130) and the untaxed
 * `shippingFee` (:1132) go through `orderTotalsOf` (:1140), the `sumInvoiceTotals` formula `saleTotals` shares.
 */
export function saleBodyTotals(
  body: Pick<SaleBody, "discountAmount" | "shippingFee">,
  lines: readonly SaleTotalsLine[],
  o: { taxRate: number; isTaxExempt: boolean; discountBase: DiscountTaxBase },
): SaleTotals {
  return saleTotals(lines, {
    taxRate: o.taxRate,
    isTaxExempt: o.isTaxExempt,
    discount: roundMoney(body.discountAmount ?? 0),
    shipping: roundMoney(Math.max(0, Number(body.shippingFee ?? 0))),
    discountBase: o.discountBase,
  });
}
