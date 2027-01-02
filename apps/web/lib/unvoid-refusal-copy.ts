import {
  API_ERROR_CODES,
  ORDER_BILLING_CHANGED_REASONS,
  UNVOID_BILLING_COPY,
} from "@routeflow/types";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { writtenOffLockedCopy } from "@/lib/written-off-locked";

type Refusal = {
  response?: { status?: number; data?: { code?: unknown; reason?: unknown; periodKey?: unknown } };
};

/**
 * SA-814d: the fixed copy for a refused unvoid (409 ORDER_BILLING_CHANGED), chosen by the body's `reason`, never by
 * matching the message. Null = no known reason (a race refusal, another error): the caller keeps its own copy.
 */
export function unvoidRefusalCopy(err: unknown): string | null {
  const res = (err as Refusal | null | undefined)?.response;
  if (res?.status !== 409 || res.data?.code !== API_ERROR_CODES.ORDER_BILLING_CHANGED) return null;
  const reason = res.data.reason;
  if (reason === ORDER_BILLING_CHANGED_REASONS.OTHER_INVOICE)
    return UNVOID_BILLING_COPY.OTHER_INVOICE;
  if (reason === ORDER_BILLING_CHANGED_REASONS.LINE_REDUCED)
    return UNVOID_BILLING_COPY.LINE_REDUCED;
  return null;
}

/** The order now belongs to another customer: the page's Unvoid offers "Open the order" with the sentence. */
export const isUnvoidOrderMoved = (err: unknown): boolean =>
  (err as Refusal | null | undefined)?.response?.data?.code ===
  API_ERROR_CODES.ORDER_CUSTOMER_CHANGED;

/** The toast fields for a failed unvoid: the order-moved sentence gets an "Open the order" action. */
export function unvoidToastFields(
  err: unknown,
  orderId: string | null | undefined,
  open: (href: string) => void,
) {
  const action =
    isUnvoidOrderMoved(err) && orderId
      ? { label: "Open the order", onClick: () => open(`/orders/${orderId}`) }
      : undefined;
  return {
    title: outcomeUnknown(err)
      ? "We couldn't confirm that the invoice was unvoided"
      : "Failed to unvoid the invoice",
    description: unvoidFailureCopy(err),
    ...(action ? { action } : {}),
  };
}

/**
 * W-1909 PR-2: the sentence for ANY failed unvoid, by status and code, never the server's text (B986). Every refusal
 * names a step the user can take; any other one gets the shared words for its code or status.
 */
export function unvoidFailureCopy(err: unknown): string {
  const known = unvoidRefusalCopy(err) ?? writtenOffLockedCopy(err);
  if (known) return known;
  const res = (err as Refusal | null | undefined)?.response;
  const code = res?.data?.code;
  if (code === API_ERROR_CODES.ORDER_CUSTOMER_CHANGED)
    return "This invoice's order now belongs to another customer, so this invoice can't be restored under the old one. Open the order to bill it for its current customer.";
  if (code === API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY)
    return "This invoice changed while you were working. Reload it, check the customer, then unvoid.";
  if (code === API_ERROR_CODES.ORDER_BILLING_CHANGED)
    return "This invoice changed while you were working. Reload it, then unvoid it again.";
  if (code === API_ERROR_CODES.UNVOID_ORDER_CANCELLED)
    return "This invoice's order is cancelled, so the two come back together. Refresh the page, then press Unvoid again.";
  if (code === API_ERROR_CODES.SELLING_RESTRICTED)
    return "An item on this invoice can't be sold to this customer, so it can't be restored. Create a new invoice without that item.";
  if (code === API_ERROR_CODES.RESTRICTION_OVERRIDE_REASON_INVALID)
    return "The reason for selling anyway wasn't accepted. Unvoid again and give a reason of 3 to 200 characters.";
  // Rows book in the UTC month; a tenant ahead of UTC can have locked it already, for the first hours of a new month.
  if (code === API_ERROR_CODES.LEDGER_PERIOD_LOCKED)
    return `The ${res?.data?.periodKey ?? "last"} filing is locked. Unvoid this invoice again later today.`;
  // The one coded-less refusal: "Only VOID invoices can be unvoided" (400), the invoice was restored while the sheet was open.
  if (res?.status === 400 && !code)
    return "This invoice is no longer void. Reload it to see where it stands.";
  return genericToastCopy(err, "The invoice wasn't unvoided. Refresh to see where it stands.");
}
