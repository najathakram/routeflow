import { roundMoney } from "@routeflow/pricing";
import type { CreateSaleDto } from "@/lib/api/orders";

/** What the New sale screen holds when it builds the POST /orders/sell body. */
export interface SaleDtoInput {
  customerId: string;
  items: CreateSaleDto["items"];
  /** The footer's signed "Adjustment": negative = order discount, positive = surcharge (untaxed shipping fee). */
  adjustment: number;
  referenceNumber?: string;
  subject?: string;
  deliveredNow: boolean;
  deliveredOn?: string;
  notes?: string;
  orderDate?: string;
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
  send: boolean;
  /** W-2627: save a draft invoice (no stock moves); absent on every other sale. */
  asDraft?: boolean;
}

export type SaleBody = CreateSaleDto & {
  paymentTermsLabel?: string;
  referenceNumber?: string;
  subject?: string;
};

/**
 * The ONE mapping of the builder's signed "Adjustment" onto the wire: negative = an order or invoice discount,
 * positive = a surcharge (an untaxed shipping fee, orders.service.ts create() :1130 and :1132). Rounded to cents,
 * never negative. New sale and the standalone invoice both post it; the sale footer reads the posted body.
 */
export function adjustmentWire(adjustment: number): {
  discountAmount?: number;
  shippingFee?: number;
} {
  return {
    ...(adjustment < 0 ? { discountAmount: roundMoney(Math.abs(adjustment)) } : {}),
    ...(adjustment > 0 ? { shippingFee: roundMoney(adjustment) } : {}),
  };
}

/**
 * W-1755: the ONE place the New sale request body is made. The submit posts it and the footer prices it
 * (`saleTotals` over the posted `discountAmount` and `shippingFee`), so no field can be previewed without being sent. Both Adjustment signs are carried:
 * a discount as `discountAmount`, a surcharge as `shippingFee` (orders.service.ts create() reads both).
 * A sale line has no discount or per-line tax slot (OrderItemDto), so none is ever sent.
 */
export function buildSaleDto(i: SaleDtoInput): SaleBody {
  const referenceNumber = i.referenceNumber?.trim();
  const subject = i.subject?.trim();
  return {
    customerId: i.customerId,
    items: i.items,
    deliveredNow: i.deliveredNow,
    // The delivery-date picker: replaces deliveredNow's binary on the server
    // (deliveredNow above is still sent for backward compat with older callers).
    ...(i.deliveredOn ? { deliveredOn: i.deliveredOn } : {}), // empty until the tenant's day is known: then nothing is sent
    notes: i.notes,
    ...(referenceNumber ? { referenceNumber } : {}),
    ...(subject ? { subject } : {}),
    ...adjustmentWire(i.adjustment),
    ...(i.orderDate ? { orderDate: i.orderDate } : {}),
    // Only a due date some term actually produced: the operator's pick, their hand-typed date, or the tenant
    // default once it seeded. Otherwise the page's provisional +30 would override the server's default terms.
    ...(i.dueDate ? { dueDate: i.dueDate } : {}),
    terms: i.terms,
    // Structured "Net 30"-style label: the API accepts it, the shared CreateSaleDto type does not list it.
    ...(i.paymentTermsLabel ? { paymentTermsLabel: i.paymentTermsLabel } : {}),
    send: i.send,
    ...(i.asDraft ? { asDraft: true } : {}),
  };
}
