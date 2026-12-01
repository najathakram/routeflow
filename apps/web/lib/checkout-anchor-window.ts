import { API_ERROR_CODES } from "@routeflow/types";

/** The window before the 1st with no readable `retryAt`: fixed words, never the server's message. */
export const CHECKOUT_REOPENS_SOON_COPY = "Checkout reopens in a few minutes.";

/**
 * AUTOPAY-1 W2.5 (F3): the words for a checkout refused in the window before the 1st (`CHECKOUT_ANCHOR_WINDOW`), on every
 * surface that opens one. Fixed copy plus the browser-local time of the refusal's `retryAt` FIELD; null for any other error.
 */
export function checkoutAnchorWindowCopy(err: unknown): string | null {
  const body = (err as { response?: { data?: { code?: unknown; retryAt?: unknown } } } | undefined)
    ?.response?.data;
  if (body?.code !== API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW) return null;
  const retryAt = new Date(typeof body.retryAt === "string" ? body.retryAt : NaN);
  return Number.isNaN(retryAt.getTime())
    ? CHECKOUT_REOPENS_SOON_COPY
    : `Checkout reopens at ${retryAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Try again then.`;
}
