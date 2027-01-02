import { API_ERROR_CODES } from "@routeflow/types";
import { paidCutAskOf } from "./paid-cut";

/**
 * IF-2.13: the refusals the issued-edit screens word themselves (the review step, the stale notice, the fixed copy
 * map). The app-wide 409 toast stays off for these so the user sees one sentence, not two stacked over each other.
 */
const LOCAL = new Set<string>([
  API_ERROR_CODES.INVOICE_EDIT_REFUSED,
  API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID,
  API_ERROR_CODES.FILED_PERIOD_LOCKED,
  API_ERROR_CODES.INVOICE_STALE,
  API_ERROR_CODES.ORDER_REVISION_STALE,
  API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
]);

/** W-2593: line refusals whose `message` the server writes for people; the editor shows it as sent. */
const SERVER_WORDED = new Set<string>([
  API_ERROR_CODES.INVOICE_SALE_LINE_REFUSED,
  API_ERROR_CODES.INVOICE_SALE_DETAIL_REFUSED,
  API_ERROR_CODES.INVOICE_LINES_NOT_ALLOWED,
  API_ERROR_CODES.INVOICE_LINE_NEEDS_OWN_INVOICE,
  API_ERROR_CODES.ORDER_DISCOUNT_REFUSED, // the order's own discount (W-3627)
  API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE, // shown as sent on a pending mirror only
]);

type Refused = { response?: { status?: number; data?: { code?: unknown } } } | null;

export const isServerWordedEditRefusal = (err: unknown): boolean => {
  const code = (err as Refused)?.response?.data?.code;
  return typeof code === "string" && SERVER_WORDED.has(code);
};

export const isIssuedEditLocalRefusal = (err: unknown): boolean => {
  const res = (err as Refused)?.response;
  return (
    isServerWordedEditRefusal(err) ||
    paidCutAskOf(err) !== null || // W-3353: the review asks it
    (res?.status === 409 && typeof res.data?.code === "string" && LOCAL.has(res.data.code))
  );
};
