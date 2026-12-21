import type { OrderDraftPayload } from "@/lib/drafts";

/**
 * The builder fields a draft payload fills, with every absent value defaulted. One read for both the builder's setters
 * and the payload it re-serializes, so the engine's baseline can never drift from what was hydrated.
 */
export function draftFieldsOf<P extends OrderDraftPayload, F>(p: P, fulfillPath: F) {
  return {
    customer: p.customer ?? null,
    lineItems: Array.isArray(p.lineItems) ? p.lineItems : [],
    orderDiscount: p.orderDiscount ?? "",
    shippingFee: p.shippingFee ?? "",
    requestedDeliveryDate: p.requestedDeliveryDate ?? "",
    orderDate: p.orderDate ?? "",
    notes: p.notes ?? "",
    urgent: !!p.urgent,
    floorAcked: p.floorAcked ?? [],
    commissionRatePct: p.commissionRatePct ?? null,
    fulfillPath,
  };
}
