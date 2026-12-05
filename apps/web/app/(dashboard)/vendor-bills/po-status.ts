import { PURCHASE_ORDER_STATUS_VALUES, type PurchaseOrderStatus } from "@routeflow/types";

/**
 * W-1477 S2b (R-513 LOW): the vendor-bills page's view of a purchase order's status, keyed by the shared status type
 * so a new status does not compile until it has a row here. Before this the page had its own list that knew neither
 * CANCELLED nor the real PARTIAL value (it filtered on PARTIALLY_RECEIVED, a value the server never returns).
 */
const PO_STATUS_LABEL: Record<PurchaseOrderStatus, string> = {
  DRAFT: "Draft",
  SENT: "Sent",
  PARTIAL: "Partial",
  RECEIVED: "Received",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
};

/** Whether a new bill may link to a PO in this status; the server refuses CLOSED and CANCELLED. */
const PO_BILLABLE: Record<PurchaseOrderStatus, boolean> = {
  DRAFT: true,
  SENT: true,
  PARTIAL: true,
  RECEIVED: true,
  CLOSED: false,
  CANCELLED: false,
};

/** The Purchase Orders tab's chips: All, then every status in the shared order. */
export const PO_STATUS_FILTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "All" },
  ...PURCHASE_ORDER_STATUS_VALUES.map((s) => ({ value: s, label: PO_STATUS_LABEL[s] })),
];

/** The POs the bill form's picker offers: the server would refuse a closed or cancelled one. */
export function billablePurchaseOrders<T extends { status?: string | null }>(pos: T[]): T[] {
  return pos.filter((p) => !p.status || PO_BILLABLE[p.status as PurchaseOrderStatus] !== false);
}
