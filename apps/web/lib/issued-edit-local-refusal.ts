import { API_ERROR_CODES } from "@routeflow/types";

/**
 * IF-2.13: the refusals the issued-edit screens word themselves (the review step, the stale notice, the fixed copy
 * map). The app-wide 409 toast stays off for these so the user sees one sentence, not two stacked over each other.
 */
const LOCAL = new Set<string>([
  API_ERROR_CODES.INVOICE_EDIT_REFUSED,
  API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID,
  API_ERROR_CODES.FILED_PERIOD_LOCKED,
  API_ERROR_CODES.INVOICE_STALE,
]);

export const isIssuedEditLocalRefusal = (err: unknown): boolean => {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && typeof res.data?.code === "string" && LOCAL.has(res.data.code);
};
