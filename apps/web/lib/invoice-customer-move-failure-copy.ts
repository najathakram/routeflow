import { API_ERROR_CODES } from "@routeflow/types";
import { regulatedAuthErrorCopy } from "@routeflow/types/regulated-auth-copy";
import { codedToastCopy } from "./generic-toast-copy";
import { isReadOnlyRefusal, readOnlyRefusalCopy } from "./read-only-refusal";

/**
 * W-1909 PR-2: the sentence for a change-customer request that failed WITHOUT an INVOICE_CUSTOMER_MOVE_REFUSED body, by
 * code and status, never the server's text (B986). Each one names the step the user can take; null is a failure where
 * trying again can work (a 5xx, a dropped connection), and the caller says so.
 */
export function moveFailureCopy(err: unknown, targetName?: string): string | null {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  const code = res?.data?.code;
  if (isReadOnlyRefusal(err)) return readOnlyRefusalCopy(); // a read-only workspace says so, never "no permission"
  if (code === API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY)
    return "This sale changed since you opened it. Check who it's billed to, then try again.";
  if (code === API_ERROR_CODES.SELLING_RESTRICTED)
    return `${targetName ?? "This customer"} can't be sold some items on this invoice. Pick a different customer, or create a new invoice without those items.`;
  if (code === API_ERROR_CODES.AUDIT_REASON_REQUIRED) return codedToastCopy(err); // an older API, mid-deploy
  const licence = regulatedAuthErrorCopy(err); // a person who can't answer the licence question reads it
  if (licence) return licence;
  if (code === API_ERROR_CODES.RESTRICTION_OVERRIDE_REASON_INVALID)
    return "The reason for selling anyway wasn't accepted. Move the invoice again and give a reason of 3 to 200 characters.";
  if (code === API_ERROR_CODES.CHANGE_CUSTOMER_OFF)
    return "Changing the customer is turned off for this business. Ask support to make the change.";
  if (res?.status === 403) return "You can't change an invoice's customer. Ask an admin to do it.";
  if (res?.status === 404)
    return "That customer or invoice is no longer there. Close this, reload the invoice and try again.";
  return null;
}
