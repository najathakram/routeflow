import type { PurchaseOrderStatus } from "@routeflow/types";
import type { POStatus } from "./api/purchase-orders";

/**
 * Pure logic for the operator purchase-order list (`app/(operator)/purchase-orders/index.tsx`),
 * kept out of the screen so it can be unit-tested (mobile Jest is pure-logic only).
 */

export type PoPillVariant = "brand" | "green" | "orange" | "red" | "gray";

export function poStatusPill(status: POStatus): { variant: PoPillVariant; label: string } {
  switch (status) {
    case "DRAFT":
      return { variant: "gray", label: "Draft" };
    case "SENT":
      return { variant: "orange", label: "Sent" };
    case "PARTIAL":
      return { variant: "brand", label: "Partial" };
    case "RECEIVED":
      return { variant: "green", label: "Received" };
    case "CLOSED":
      return { variant: "gray", label: "Closed" };
    case "CANCELLED":
      return { variant: "gray", label: "Cancelled" };
    default:
      return { variant: "gray", label: status };
  }
}

export const PO_FILTERS = [
  { id: "ALL", label: "All" },
  { id: "OPEN", label: "Open" },
  { id: "RECEIVED", label: "Received" },
] as const;

export type PoFilterId = (typeof PO_FILTERS)[number]["id"];

/** The `status` param for the "all POs" query — only the Received chip narrows it. The Open chip
 *  uses its own multi-status query (`useOpenPurchaseOrders`). */
export function poListStatusParam(filter: PoFilterId): POStatus | undefined {
  return filter === "RECEIVED" ? "RECEIVED" : undefined;
}

export function poFilterFromLabel(label: string): PoFilterId {
  return PO_FILTERS.find((f) => f.label === label)?.id ?? "ALL";
}

/**
 * The total to show on a PO row or detail header: #2637 (the lead's condition) moved the ONE rule to
 * @routeflow/pricing (`poDisplayTotal`), shared with web. It prefers the server-stored `totalAmount`
 * (a numeric STRING, coerced and now rounded to cents like web's), else the rounded sum of the lines'
 * STORED totals (B698).
 */
export { poDisplayTotal } from "@routeflow/pricing";

export function formatPoMoney(n: number): string {
  return `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

/**
 * W-1477 S1: which actions a purchase order offers in each status. The same rule as web
 * (`apps/web/app/(dashboard)/purchase-orders/[id]/po-detail-logic.ts` poActions) and the server's
 * close guard: Close is for a PO that was sent (SENT, PARTIAL or RECEIVED), never a DRAFT or a CLOSED one.
 * Keyed by the shared status type, so a new status does not compile until it has a row.
 */
export interface PoActionFlags {
  send: boolean;
  receive: boolean;
  close: boolean;
  /** W-1477 S2b: DRAFT or SENT (nothing received yet); the server also refuses a PO with a live bill. */
  cancel: boolean;
}

const PO_ACTIONS: Record<PurchaseOrderStatus, PoActionFlags> = {
  DRAFT: { send: true, receive: false, close: false, cancel: true },
  SENT: { send: false, receive: true, close: true, cancel: true },
  PARTIAL: { send: false, receive: true, close: true, cancel: false },
  RECEIVED: { send: false, receive: false, close: true, cancel: false },
  CLOSED: { send: false, receive: false, close: false, cancel: false },
  CANCELLED: { send: false, receive: false, close: false, cancel: false },
};

export function poActions(status: POStatus): PoActionFlags {
  return PO_ACTIONS[status];
}

/**
 * W-1477 S2b (R-513 LOW): Cancel is offered only when the status allows it AND no live supplier bill is linked, the
 * same rule as web (`PurchaseOrderDetail` canCancel) and the server (cancel refuses a PO with a non-VOID bill).
 */
export function poCanCancel(po: {
  status: POStatus;
  vendorBill?: { status?: string } | null;
}): boolean {
  const liveBill = !!po.vendorBill && po.vendorBill.status !== "VOID";
  return poActions(po.status).cancel && !liveBill;
}

/**
 * W-1477 S2b (R-513 LOW): the lifecycle stamps read like web's `fmtDate` ("Nov 30, 2026", the viewer's local day),
 * e.g. "Sent Nov 28, 2026 · Cancelled Nov 30, 2026". The stamps are real instants, so local time is right here (not
 * `fmtCalendarDate`, which is for UTC-midnight calendar dates). Stamps a PO from before never got are left out.
 */
export function poLifecycleLine(po: {
  sentAt?: string | null;
  closedAt?: string | null;
  cancelledAt?: string | null;
}): string {
  return [
    { label: "Sent", at: po.sentAt },
    { label: "Closed", at: po.closedAt },
    { label: "Cancelled", at: po.cancelledAt },
  ]
    .flatMap(({ label, at }) => {
      const d = at ? new Date(at) : null;
      if (!d || Number.isNaN(d.getTime())) return [];
      const day = d.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      return [`${label} ${day}`];
    })
    .join(" · ");
}

// W-1477 S3b: Send to supplier / Mark as sent / Share PDF, in SA-C's words shared with web.
export {
  PO_SEND_WORDS,
  poSendConfirm,
  poSendFailure,
  poSendTo,
} from "@routeflow/types/po-send-copy";
