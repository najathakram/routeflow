import { API_ERROR_CODES } from "@routeflow/types";

/**
 * B1664: the invoice void and the order cancel (which voids its invoices) are refused with 409
 * INVOICE_HAS_LIVE_RETURN_CREDIT when they would cut the credit memo of a live return. The screen shows fixed copy by
 * code (never the server sentence) and, where the body names the return, a "View return" link to /returns/<id>.
 * A leaf module on purpose: generic-toast-copy.ts imports it, so it must not import that file back.
 */
export const LIVE_RETURN_VOID_COPY =
  "A return on this invoice was refunded as credit. Open the return and undo it, then void the invoice.";
export const LIVE_RETURN_CANCEL_COPY =
  "A return on this order was refunded as credit. Undo the return first, then cancel the order.";

type Refusal = { response?: { status?: number; data?: { code?: unknown; returnId?: unknown } } };

const bodyOf = (err: unknown) => (err as Refusal | null)?.response?.data;

export const isLiveReturnCreditRefusal = (err: unknown): boolean =>
  bodyOf(err)?.code === API_ERROR_CODES.INVOICE_HAS_LIVE_RETURN_CREDIT;

/** The return to link to, or null when the body does not name one. */
export function liveReturnCreditReturnId(err: unknown): string | null {
  if (!isLiveReturnCreditRefusal(err)) return null;
  const id = bodyOf(err)?.returnId;
  return typeof id === "string" && id ? id : null;
}

/** The order cancel's sentence for this refusal, else null (the caller falls back to its usual chain). */
export const cancelLiveReturnCopy = (err: unknown): string | null =>
  isLiveReturnCreditRefusal(err) ? LIVE_RETURN_CANCEL_COPY : null;

/** The toast action for the refusal: "View return", or undefined when there is no return to open. */
export function viewReturnAction(err: unknown, open: (href: string) => void) {
  const id = liveReturnCreditReturnId(err);
  return id
    ? { label: "View return", onClick: () => open(`/returns/${encodeURIComponent(id)}`) }
    : undefined;
}
