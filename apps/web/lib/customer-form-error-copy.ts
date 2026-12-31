import { API_ERROR_CODES } from "@routeflow/types";
import { READ_ONLY_SENTENCE } from "@routeflow/types/read-only-copy";
import { parsePlanGate } from "./plan-gate";
import { safeTextErrorCopy } from "./safe-text-error-copy";

/**
 * B979 (owner rule: no raw strings in the UI): the customer form's error banner shows FIXED copy,
 * chosen by the server's `body.code`, then a closed allow-list of the server sentences that are
 * already product text, then the HTTP status class. It never shows axios's "Request failed with
 * status code …", an unlisted server message, or a camelCase key.
 */

/** B981: the customer-create refusals by `body.code` (the exact sentences below stay as a fallback for an older server). */
export const CUSTOMER_CODE_COPY: Record<string, string> = {
  [API_ERROR_CODES.CUSTOMER_EMAIL_OR_USERNAME_TAKEN]:
    "That email is already in use. Use a different email.",
  [API_ERROR_CODES.CUSTOMER_SALES_AGENT_UNKNOWN]:
    "That sales agent is no longer available. Pick another.",
  // Without the two names below (they come with the answer) this is all there is to say.
  [API_ERROR_CODES.CUSTOMER_NUMBER_TAKEN]: "That customer number belongs to another customer.",
};

/** Exact server sentences (customers.service create/update) that name a fixable cause. */
export const KNOWN_SERVER_SENTENCES: Record<string, string> = {
  "Email or username already taken": "That email is already in use. Use a different email.",
  "Unknown sales agent": "That sales agent is no longer available. Pick another.",
  // Thrown at six places (customers, compliance input, routes, the statement send); one sentence for all of them.
  "Restore the customer first": "This customer has been removed. Restore it first.",
};

const CUSTOMER_CAP_COPY =
  "Your plan's customer limit has been reached. Upgrade your plan to add more customers.";
// SA-776: the owner's sentence, verbatim (shared with mobile); the reason line needs the subscription read.
const READ_ONLY_COPY = READ_ONLY_SENTENCE;
const PLAN_COPY = "This isn't included in your current plan.";
const GENERIC_COPY = "Something went wrong. Please try again.";
const NETWORK_COPY = "We couldn't reach the server. Check your connection and try again.";

function statusCopy(status: number): string {
  if (status === 400) return "Some details aren't valid. Check the form and try again.";
  if (status === 401 || status === 403) return "You don't have permission to do that.";
  if (status === 404) return "This customer no longer exists. Refresh and try again.";
  if (status === 409) return "This customer changed while you were editing. Refresh and try again.";
  if (status >= 500) return "Something went wrong on our side. Please try again.";
  return GENERIC_COPY;
}

export function customerFormErrorCopy(err: unknown): string {
  const refusal = safeTextErrorCopy(err);
  if (refusal) return refusal;
  if (!err || typeof err !== "object") return GENERIC_COPY;
  const response = (err as { response?: { status?: number; data?: unknown } }).response;
  if (!response) return NETWORK_COPY;
  const data = response.data as
    | {
        code?: unknown;
        message?: unknown;
        customerNumber?: unknown;
        businessName?: unknown;
        removed?: unknown;
      }
    | undefined;
  // The shared gate parser (a plan gate only; PLAN_GATE_UNAVAILABLE means the gate service is down,
  // so it falls through to the status copy).
  const gate = parsePlanGate(err);
  if (gate && gate.code !== API_ERROR_CODES.PLAN_GATE_UNAVAILABLE)
    return gate.flag === "meter.customers" ? CUSTOMER_CAP_COPY : PLAN_COPY;
  if (data?.code === API_ERROR_CODES.ADDON_GATE) return PLAN_COPY;
  // RO-1: a blocked write against a READ_ONLY tenant, worded like the read-only toast.
  if (data?.code === API_ERROR_CODES.READ_ONLY) return READ_ONLY_COPY;
  if (
    data?.code === API_ERROR_CODES.CUSTOMER_NUMBER_TAKEN &&
    data.customerNumber &&
    data.businessName
  )
    return `Customer number ${data.customerNumber} belongs to ${data.businessName}${data.removed ? " (removed)" : ""}.`;
  if (
    typeof data?.code === "string" &&
    Object.prototype.hasOwnProperty.call(CUSTOMER_CODE_COPY, data.code)
  )
    return CUSTOMER_CODE_COPY[data.code];
  const message = data?.message;
  if (
    typeof message === "string" &&
    Object.prototype.hasOwnProperty.call(KNOWN_SERVER_SENTENCES, message)
  )
    return KNOWN_SERVER_SENTENCES[message];
  return typeof response.status === "number" ? statusCopy(response.status) : GENERIC_COPY;
}
