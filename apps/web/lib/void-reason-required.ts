import { API_ERROR_CODES } from "@routeflow/types";
import { PAYMENT_VOID_NOW_NEEDS_REASON_COPY } from "@routeflow/types/payment-void-reason-copy";

/** W-1503 K2w: a 409 VOID_REASON_REQUIRED, the server saying this payment's receipt kept credit since the dialog read it. */
export function isVoidReasonRequired(err: unknown): boolean {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.VOID_REASON_REQUIRED;
}

/** The fixed sentence for it, or null for any other error (the caller keeps its own copy). */
export const voidReasonRequiredCopy = (err: unknown): string | null =>
  isVoidReasonRequired(err) ? PAYMENT_VOID_NOW_NEEDS_REASON_COPY : null;
