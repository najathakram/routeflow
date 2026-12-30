import { API_ERROR_CODES, type CreditNoteErrorCode } from "@routeflow/types";
import { REFUND_DAY_CLOSED_COPY } from "./day-closed-copy";
import { formatMoney } from "./format";

/**
 * #2418 U1 (owner rule: no raw server strings in the UI): every credit-note edit / reissue / void
 * refusal is shown as FIXED copy chosen by the server's `body.code` (the closed CREDIT_NOTE_* set).
 * The server `message` is never read here. A missing or unknown code falls back to the caller's
 * generic line. `Record<CreditNoteErrorCode, string>` makes a new code without copy a compile error.
 * apps/mobile/lib/credit-note-error-copy.ts carries the SAME map (a spec pins them equal).
 */
export const CREDIT_NOTE_ERROR_COPY: Record<CreditNoteErrorCode, string> = {
  [API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE]:
    "This credit memo is void, so it can't be changed.",
  [API_ERROR_CODES.CREDIT_NOTE_RETURN_BACKED]:
    "This credit backs a return. Change it from the return instead.",
  [API_ERROR_CODES.CREDIT_NOTE_CREDIT_CONSUMED]:
    "Part of this credit has been used somewhere it can't be taken back from here. Nothing was changed.",
  [API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM]:
    "That amount is more than the source invoice still allows to be credited.",
  // On the CREDIT-NOTE screens this code means editing a note whose invoice was deleted (B949 / #2848); the invoice and order
  // screens, where a restore is refused, show the server's staff message ("Void that credit note first, then try again").
  [API_ERROR_CODES.CREDIT_NOTE_SOURCE_GONE]:
    "This credit memo came from a deleted invoice, so it can't be changed. Void it instead.",
  [API_ERROR_CODES.CREDIT_NOTE_NO_SOURCE_CAP]:
    "A credit without a source invoice can't be increased. Issue a separate credit instead.",
  [API_ERROR_CODES.CREDIT_NOTE_CHANGED_CONCURRENTLY]:
    "This credit memo was changed by someone else at the same time. Nothing was changed. Please try again.",
  [API_ERROR_CODES.CREDIT_NOTE_KEY_REUSED]:
    "This edit was already submitted with different details. Close this window and start again.",
  [API_ERROR_CODES.CREDIT_NOTE_KEY_REQUIRED]:
    "Something went wrong sending this edit. Please try again.",
  [API_ERROR_CODES.CREDIT_NOTE_EXPIRY_PAST]: "The expiry date must be in the future.",
  [API_ERROR_CODES.CREDIT_NOTE_EXPIRY_NOT_EDITABLE]:
    "The expiry can only be changed while the credit memo is still unused.",
  [API_ERROR_CODES.CREDIT_NOTE_LINES_REQUIRED]:
    "This credit is split across invoice lines. Enter an amount for each line.",
  [API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID]:
    "One of the credit lines isn't valid. Check each line amount.",
  [API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE]:
    "A credit memo you picked is no longer available. Remove it and try again.",
  // B921: the Apply refusals.
  [API_ERROR_CODES.CREDIT_NOTE_NOT_APPLICABLE]: "This credit memo can't be applied any more.",
  [API_ERROR_CODES.CREDIT_NOTE_EXPIRED]: "This credit memo has expired, so it can't be applied.",
  [API_ERROR_CODES.CREDIT_NOTE_CUSTOMER_MISMATCH]:
    "This credit memo belongs to a different customer than the invoice.",
  [API_ERROR_CODES.CREDIT_NOTE_INVOICE_NOT_APPLICABLE]:
    "This invoice is already paid, void or written off, so it can't take a credit.",
  [API_ERROR_CODES.CREDIT_NOTE_NOTHING_TO_APPLY]:
    "There's nothing to apply: the credit memo has no balance left, or the invoice is fully paid.",
};

/**
 * SA-1091 (A-1): a credit, refund or inline return that would give back more than the order was billed. The server marks it
 * `orderBound: true` with the room left in `remaining` (a number, never parsed from the message), so the copy can say how much
 * is left and what frees room. null when the body is not that refusal; the fixed copy then stands.
 */
export function orderBoundCopy(data: unknown): string | null {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (d.orderBound !== true || typeof d.remaining !== "number" || !Number.isFinite(d.remaining))
    return null;
  const exit = "To free up room, void a credit memo or cancel a return.";
  return d.remaining >= 0.005
    ? `That is more than this order was billed. ${formatMoney(d.remaining)} is left to give back. ${exit}`
    : `That is more than this order was billed, and none is left to give back. ${exit}`;
}

/**
 * W-1884: a credit memo for "paid beyond this total" that is more than the cash paid beyond it and not yet credited. The server
 * marks it `excessBound: true` with the room left in `remaining` (a number, never parsed from the message). null when the body
 * is not that refusal; the fixed copy then stands.
 */
export function excessBoundCopy(data: unknown): string | null {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (d.excessBound !== true || typeof d.remaining !== "number" || !Number.isFinite(d.remaining))
    return null;
  return `Already credited, ${formatMoney(d.remaining)} left`;
}

/**
 * W-1884: true for the 400 that says the amount is more than the uncredited excess (`excessBound`, `remaining` a number). The
 * caller re-runs the edit preview then, so its screen cap is the server's figure again.
 */
export function isExcessBoundRefusal(err: unknown): boolean {
  const data = (err as { response?: { data?: unknown } } | null | undefined)?.response?.data;
  return (
    (data as { code?: unknown } | undefined)?.code === API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM &&
    excessBoundCopy(data) !== null
  );
}

/** Shown when the request got no response at all (a timeout or a dropped connection): it may have committed. */
export const UNCONFIRMED_COPY =
  "We couldn't confirm whether this went through. Refresh and check before trying again.";

/** W-3715: the same moment on a form whose create carries a one-time key: pressing again is the way to find out. */
export const KEYED_UNCONFIRMED_COPY =
  "We couldn't confirm whether this was saved. Press the button again to check: it won't be saved twice.";

/** The errors of keyed creates (`postWithKey` puts them here), so every form words a lost answer the same way. */
export const keyedErrors = new WeakSet<object>();

export const unconfirmedCopy = (err: unknown): string =>
  keyedErrors.has(err as object) ? KEYED_UNCONFIRMED_COPY : UNCONFIRMED_COPY;

/** A request that left but got no HTTP response (timeout / network error): the server may have committed. */
export function noResponse(err: unknown): boolean {
  const e = err as {
    response?: unknown;
    request?: unknown;
    code?: unknown;
    message?: unknown;
  } | null;
  if (!e || typeof e !== "object" || e.response !== undefined) return false;
  return e.request !== undefined || e.code === "ECONNABORTED" || e.message === "Network Error";
}

/**
 * No answer, 408 or a 5xx without a code: a write may or may not be stored. A coded 5xx was answered on purpose and keeps
 * its own words. Unlike serverDidNotJudge, 429 is out: it wrote nothing.
 */
export function outcomeUnknown(err: unknown): boolean {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return noResponse(err) || res?.status === 408 || ((res?.status ?? 0) >= 500 && !res?.data?.code);
}

/**
 * The fixed copy for an error's `response.data.code`; a timeout / network error (no response, the write
 * may have gone through) is the "couldn't confirm" line; anything else is `fallback`. Never the server message.
 */
export function creditNoteErrorCopy(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { code?: unknown } } } | null | undefined)?.response
    ?.data;
  const code = data?.code;
  if (code === API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM) {
    const bound = orderBoundCopy(data) ?? excessBoundCopy(data);
    if (bound) return bound;
  }
  if (
    typeof code === "string" &&
    Object.prototype.hasOwnProperty.call(CREDIT_NOTE_ERROR_COPY, code)
  )
    return CREDIT_NOTE_ERROR_COPY[code as CreditNoteErrorCode];
  return noResponse(err) ? unconfirmedCopy(err) : fallback;
}

/** The fixed copy for a void-preview `refusalCode`; a missing/unknown code is the generic refusal line. */
export function refusalCopy(code: string | null | undefined): string {
  return creditNoteErrorCopy(
    { response: { data: { code } } },
    "This can't be changed right now. Nothing was changed.",
  );
}

/** SA-628 (B946): the refund of a return that would credit a line past its value (a credit memo or an earlier refund already took part of it). */
export const RETURN_REFUND_OVER_LINE_HEADROOM_COPY =
  "This refund would credit more than the invoice line is worth, because part of it was already credited (by a credit memo or an earlier refund). Give store credit for what is still billable, or cancel the return.";

/** B965: a standard return of a product that was sold on lines with different pack sizes has no single piece count to refund. */
export const RETURN_MIXED_UNIT_PRODUCT_COPY =
  "This product was sold in different units on this order (for example boxes and loose pieces), so RouteFlow can't price this return as one quantity. Credit it per line with an inline return, or cancel the return.";

/** B959: nothing the customer returned was billed on the order. */
export const RETURN_NOTHING_BILLED_COPY =
  "None of the returned items were billed on this order, so there is nothing to refund. Leave the return as received: the goods stay in stock and nothing more is owed.";

/** Amendment 2 (IF-1S): never invoiced, and earlier refunds on the order already cover these items. The return stays received. */
export const RETURN_ALREADY_REFUNDED_COPY =
  "Earlier refunds on this order already cover these items, so there is nothing left to refund. Leave the return as received: the goods stay in stock and nothing more is owed.";

/**
 * SA-740r2 item 2: a recorded (cash / card / check) refund of a STANDARD return needs the order's invoices paid in full. The exits
 * are named: store credit when billable, else cancel the return (never "refund it outside RouteFlow").
 */
export const REFUND_NEEDS_PAID_INVOICE_COPY =
  "A cash, card or check refund needs every invoice for these goods to be paid in full. Give store credit instead, or cancel the return.";

/** SA-737: the order's invoices were voided (or the order cancelled) while the refund was being recorded, so the refund no longer matches what is billed. */
export const RETURN_REFUND_BASIS_CHANGED_COPY =
  "The invoices for this order changed while the refund was being recorded, so nothing was refunded. Review the order and try again, or give store credit or cancel the return.";

/** F4: a sale paid (partly) with store credit goes back as store credit. */
export const REFUND_PAID_WITH_STORE_CREDIT_COPY =
  "This was paid with store credit, so it goes back as store credit. Give store credit instead.";

/** SA-749r2 item 9: a cash refund above the cash taken for the sale (less cash already refunded). */
export const REFUND_EXCEEDS_CASH_PAID_COPY =
  "That is more cash than was taken for this sale, less any cash already refunded. Refund the rest by card or check, or give store credit.";

/**
 * The refund toast text: the fixed copy for REFUND_NEEDS_PAID_INVOICE, REFUND_PAID_WITH_STORE_CREDIT, REFUND_EXCEEDS_CASH_PAID,
 * RETURN_REFUND_OVER_LINE_HEADROOM, RETURN_REFUND_BASIS_CHANGED, RETURN_NOTHING_BILLED, RETURN_ALREADY_REFUNDED, RETURN_MIXED_UNIT_PRODUCT and
 * COUNTER_SALE_DAY_CLOSED (by `response.data.code`), else the
 * caller's own text. Never the server message for these codes.
 */
export function refundErrorMessage(err: unknown, otherwise?: string): string | undefined {
  const data = (err as { response?: { data?: { code?: unknown } } } | null | undefined)?.response
    ?.data;
  const code = data?.code;
  if (code === API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM) {
    const bound = orderBoundCopy(data);
    if (bound) return bound;
  }
  if (code === API_ERROR_CODES.REFUND_NEEDS_PAID_INVOICE) return REFUND_NEEDS_PAID_INVOICE_COPY;
  if (code === API_ERROR_CODES.REFUND_PAID_WITH_STORE_CREDIT)
    return REFUND_PAID_WITH_STORE_CREDIT_COPY;
  if (code === API_ERROR_CODES.REFUND_EXCEEDS_CASH_PAID) return REFUND_EXCEEDS_CASH_PAID_COPY;
  // SA-750r3: a refund dated inside a closed day (a counter sale's register): store credit or a later date.
  if (code === API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED) return REFUND_DAY_CLOSED_COPY;
  if (code === API_ERROR_CODES.RETURN_NOTHING_BILLED) return RETURN_NOTHING_BILLED_COPY;
  if (code === API_ERROR_CODES.RETURN_ALREADY_REFUNDED) return RETURN_ALREADY_REFUNDED_COPY;
  if (code === API_ERROR_CODES.RETURN_REFUND_BASIS_CHANGED) return RETURN_REFUND_BASIS_CHANGED_COPY;
  if (code === API_ERROR_CODES.RETURN_MIXED_UNIT_PRODUCT) return RETURN_MIXED_UNIT_PRODUCT_COPY;
  return code === API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM
    ? RETURN_REFUND_OVER_LINE_HEADROOM_COPY
    : otherwise;
}
