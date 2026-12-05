import { API_ERROR_CODES } from "@routeflow/types";

/**
 * B1659 (SA chair N4): a buyer's order edit refused 409 ORDER_INVOICES_NEED_REVIEW. The global copy for that code names
 * the office's next step (open the invoice, update it), which a buyer cannot take, so the portal shows this one fixed
 * sentence instead (never the server's text). Web only.
 */
export const BUYER_EDIT_INVOICES_NEED_REVIEW_COPY =
  "We couldn't change this order. Contact your supplier to update it.";

/** The buyer order page shows these two refusals itself; the mutation must not toast the global copy on top. */
export function buyerEditOwnsToast(err: unknown): boolean {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return (
    code === API_ERROR_CODES.ORDER_REVISION_STALE ||
    code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW
  );
}
