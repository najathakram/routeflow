import { API_ERROR_CODES } from "@routeflow/types";
import { PAYMENT_VOID_NOW_NEEDS_REASON_COPY } from "@routeflow/types/payment-void-reason-copy";
import { apiErrorCodeOf } from "@/lib/api/billing";

/** W-1503 K2w: a 409 VOID_REASON_REQUIRED, the server saying this payment's receipt kept credit since the dialog read it. */
export const isVoidReasonRequired = (err: unknown): boolean =>
  (err as { response?: { status?: number } } | null)?.response?.status === 409 &&
  apiErrorCodeOf(err) === API_ERROR_CODES.VOID_REASON_REQUIRED;

/** The fixed sentence for it, or null for any other error (the caller keeps its own copy). */
export const voidReasonRequiredCopy = (err: unknown): string | null =>
  isVoidReasonRequired(err) ? PAYMENT_VOID_NOW_NEEDS_REASON_COPY : null;
