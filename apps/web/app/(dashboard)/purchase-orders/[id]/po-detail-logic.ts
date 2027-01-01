import type { PurchaseOrderStatus } from "@routeflow/types";
import type { POStatus } from "../../inventory/_components/purchase-orders-shared";

export interface PoActions {
  edit: boolean;
  send: boolean;
  /** W-3632: also on a draft, and on a received order (more can arrive). */
  receive: boolean;
  close: boolean;
  /** W-1477 S2b: DRAFT or SENT only (nothing received yet); the server also refuses a PO with a live bill. */
  cancel: boolean;
  /** W-3632: takes back a close or a cancel. */
  reopen: boolean;
}

/**
 * Which actions a purchase order offers in each status — the same rules the list row applies and the server
 * enforces. Keyed by the shared status type, so a new status does not compile until it has a row.
 */
const PO_ACTIONS: Record<PurchaseOrderStatus, PoActions> = {
  DRAFT: { edit: true, send: true, receive: true, close: false, cancel: true, reopen: false },
  SENT: { edit: true, send: false, receive: true, close: true, cancel: true, reopen: false },
  PARTIAL: { edit: true, send: false, receive: true, close: true, cancel: false, reopen: false },
  RECEIVED: { edit: true, send: false, receive: true, close: true, cancel: false, reopen: false },
  CLOSED: { edit: false, send: false, receive: false, close: false, cancel: false, reopen: true },
  CANCELLED: {
    edit: false,
    send: false,
    receive: false,
    close: false,
    cancel: false,
    reopen: true,
  },
};

export function poActions(status: POStatus): PoActions {
  return PO_ACTIONS[status];
}

export interface CreateBillAction {
  label: string;
  href: string;
}

/**
 * SA-1207 P2b (decision item 19): the PO detail offers to create the supplier bill. Only an ordered PO that is
 * not closed and has no live bill (a voided one leaves it billable), and only where the plan has bills. After a
 * partial receive the button says what it bills.
 */
export function createBillAction(
  po: { id: string; status: POStatus; vendorBill?: { status?: string } | null },
  billsVisible: boolean,
): CreateBillAction | null {
  // The same ordered-and-not-closed set `poActions` already names (no second hand-typed status list).
  const billable = poActions(po.status).close;
  const liveBill = !!po.vendorBill && po.vendorBill.status !== "VOID";
  if (!billsVisible || !billable || liveBill) return null;
  return {
    label: po.status === "PARTIAL" ? "Bill what arrived so far" : "Create supplier bill",
    href: `/vendor-bills?tab=inventory&fromPo=${po.id}`,
  };
}
