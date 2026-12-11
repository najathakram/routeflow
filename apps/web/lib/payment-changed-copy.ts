import { API_ERROR_CODES } from "@routeflow/types";
import { dayClosedCopy } from "@/lib/day-closed-copy";

/**
 * W-1930: the payment PATCH (edit save, row Void) is refused 409 INVOICE_CHANGED_CONCURRENTLY when the payment moved under
 * the editor. The generic map says "the invoice changed", which names the wrong thing here, so these two surfaces say
 * "this payment changed" (fixed words, never the server text); null for any other failure.
 */
export const PAYMENT_CHANGED_COPY =
  "This payment changed while you were editing it. Refresh the page and try again.";

export function paymentChangedCopy(err: unknown): string | null {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY
    ? PAYMENT_CHANGED_COPY
    : null;
}

/** The payment edit and Void refusals: the payment-changed sentence first, then the closed-day sentence; null otherwise. */
export function payEditCopy(err: unknown): string | null {
  return paymentChangedCopy(err) ?? dayClosedCopy(err);
}
