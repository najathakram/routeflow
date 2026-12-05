import { API_ERROR_CODES } from "@routeflow/types";

/**
 * The words for a refused card checkout, shared by the billing page's checkout and the Pay now confirm (AUTOPAY-1 W1).
 * `useCreateCheckout` keeps the codes it maps here (`isMappedCheckoutError`) out of the global toast, so whoever starts a
 * checkout must say them itself. On W2's landing the anchor-window branch moves to its `lib/checkout-anchor-window.ts`.
 */
export const CHECKOUT_FAILED_COPY =
  "We couldn't start checkout. Nothing was changed. Please try again.";
export const CHECKOUT_REOPENS_SOON_COPY = "Checkout reopens in a few minutes.";

/** The copy for a failed "Complete payment" checkout. A trial tenant refused because of add-ons it
 *  switched on (`ADDON_BILLING_PENDING_CHECKOUT`) is shown that error's own message (the API's
 *  authored copy, "Turn off <add-ons> before adding your card ..."); every other failure is fixed
 *  copy, never the server's text. */
export function checkoutErrorCopy(err: unknown): string {
  const body = (err as { response?: { data?: { code?: unknown; message?: unknown } } } | undefined)
    ?.response?.data;
  if (body?.code === API_ERROR_CODES.ADDON_BILLING_PENDING_CHECKOUT) {
    const text = body.message; // the one deliberate raw-message read on this page (allowlisted)
    // B1143 (W1.8): no fallback advice of our own; an empty message is the plain failure sentence
    return typeof text === "string" && text.trim() ? text : CHECKOUT_FAILED_COPY;
  }
  if (body?.code === API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW) {
    // F3: fixed copy plus the browser-local time of the `retryAt` FIELD (never the server's message).
    const retryAt = new Date(
      typeof (body as { retryAt?: unknown }).retryAt === "string"
        ? (body as { retryAt: string }).retryAt
        : NaN,
    );
    return Number.isNaN(retryAt.getTime())
      ? CHECKOUT_REOPENS_SOON_COPY
      : `Checkout reopens at ${retryAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  }
  return CHECKOUT_FAILED_COPY;
}
