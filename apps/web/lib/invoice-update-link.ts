import { API_ERROR_CODES } from "@routeflow/types";

/**
 * B1659: the one place that names the "Update from order" deep link. The invoice page opens its update-from-order sheet
 * when it reads `?update=from-order`; every refusal that sends a person to an out-of-step invoice builds its link here,
 * so the writer and the reader cannot drift apart (the pickup dialog today, the order badge and the invoice reader in C2).
 */
export const UPDATE_FROM_ORDER_PARAM = "update=from-order";

export const invoiceUpdateFromOrderHref = (invoiceId: string): string =>
  `/invoices/${invoiceId}?${UPDATE_FROM_ORDER_PARAM}`;

/**
 * `meta.localErrorToast` predicate for a surface that words the out-of-step refusal (409 ORDER_INVOICES_NEED_REVIEW) itself:
 * the invoice page's Send and the pickup dialog. The app-wide generic toast ("Open the invoice and update it from the order")
 * stays quiet for this code there, so the clerk sees ONE message, and still shows for every other error.
 */
export const isOutOfStepRefusal = (err: unknown): boolean =>
  (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code ===
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;
