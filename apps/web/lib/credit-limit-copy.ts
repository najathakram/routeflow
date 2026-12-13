/** The fixed sentences a CREDIT_LIMIT_REFUSED is told with (no figures); they mirror the api's two copies. */
export const CREDIT_REFUSED_PLACE_COPY =
  "This order can't be placed right now. Please contact your account manager.";
export const CREDIT_REFUSED_EDIT_COPY =
  "This order can't be changed right now. Please contact your account manager.";

/** The sentence for a CREDIT_LIMIT_REFUSED body, picked by its structured `action`; the server's message is never read. */
export function creditRefusedSentence(action: unknown): string {
  return action === "edit" ? CREDIT_REFUSED_EDIT_COPY : CREDIT_REFUSED_PLACE_COPY;
}

const usd = (n: unknown): string | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? `$${n.toFixed(2)}` : null;

/**
 * The fixed sentence for a CREDIT_LIMIT_EXCEEDED refusal (B986): built from the body's STRUCTURED `limit` / `exposure`
 * numbers, never the server's own text. Says what to do: collect a payment, or cancel the change (there is no override).
 */
export function creditLimitSentence(limit: unknown, exposure: unknown): string {
  const l = usd(limit);
  const e = usd(exposure);
  return l && e
    ? `This would put the customer's balance at ${e}, over their ${l} credit limit. Collect a payment to bring it under the limit, or cancel the change.`
    : "This would exceed the customer's credit limit. Collect a payment to bring them under it, or cancel the change.";
}

/**
 * The same refusal at the COUNTER (owner 10-22 #11): the sale was refused before anything was written, and the way
 * out is to take payment on the spot (the gate counts only what stays owed after the tender) or ring it to another
 * customer (never "cancel the change", which is an order-edit idea).
 */
export function creditLimitCounterSentence(limit: unknown, exposure: unknown): string {
  const l = usd(limit);
  const e = usd(exposure);
  return l && e
    ? `Over the credit limit (${e} owed after this sale, limit ${l}): take cash or card now or choose another customer.`
    : "Over the credit limit: take cash or card now or choose another customer.";
}
