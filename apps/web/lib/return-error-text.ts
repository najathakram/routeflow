import { API_ERROR_CODES } from "@routeflow/types";
import {
  outcomeUnknown,
  refundErrorMessage,
  RETURN_MIXED_UNIT_PRODUCT_COPY,
  UNCONFIRMED_COPY,
} from "./credit-note-error-copy";
import { orderErrorText } from "./order-error-text";

const CAP_REFUSAL = /^Return qty (exceeds what is left on this line: |\(.+\) exceeds remaining )/;
const RETRY = "Please try again.";

/**
 * The toast text when a new return is refused. The form only knows what was ordered, so the server's cap refusal is the
 * one place that says what earlier returns left, and a retry can never pass it: its sentence is shown as sent, as is the
 * count-shape sentence. A mixed-unit refusal gets fixed copy, coded or plain, because the plain 409 carries a raw product
 * id. Anything else keeps the retry line.
 */
export function createReturnErrorText(err: unknown): string {
  const response = (
    err as { response?: { status?: number; data?: { code?: unknown; message?: unknown } } } | null
  )?.response;
  const code = response?.data?.code;
  if (
    code === API_ERROR_CODES.RETURN_MIXED_UNIT_PRODUCT ||
    (response?.status === 409 && code == null)
  )
    return RETURN_MIXED_UNIT_PRODUCT_COPY;
  const sentence = response?.data?.message;
  if (
    response?.status === 400 &&
    typeof sentence === "string" &&
    (code === API_ERROR_CODES.RETURN_LINE_COUNT_SHAPE || CAP_REFUSAL.test(sentence))
  )
    return sentence;
  return RETRY;
}

/**
 * The toast text when a received return can't be refunded: the fixed copy for its code, else the server's own sentence
 * (`orderErrorText`: 400, 404, 409 and 422 only) and what is true of the goods, which came in before the refund was asked
 * for. A lost answer or a server error may have paid, so it says to check.
 */
export function resolveReturnErrorText(err: unknown): string {
  const coded = refundErrorMessage(err);
  if (coded) return coded;
  if (outcomeUnknown(err)) return UNCONFIRMED_COPY;
  const said = orderErrorText(err);
  return `${said}${/[.!?]$/.test(said) ? "" : "."} Nothing was refunded. The return stays received, and goods already back in stock stay there.`;
}

/** W-3198: the amount a 409 REFUND_AMOUNT_CHANGED answered with (0 too); null for any other refusal. */
export function refundAmountChangedTo(err: unknown): number | null {
  const data = (err as { response?: { data?: { code?: unknown; amount?: unknown } } } | null)
    ?.response?.data;
  return data?.code === API_ERROR_CODES.REFUND_AMOUNT_CHANGED && typeof data.amount === "number"
    ? data.amount
    : null;
}

/** A refusal the form explains itself, so the global mutation toast stands down and does not cover the sentence. */
export const isCreateReturnRefusal = (err: unknown): boolean =>
  createReturnErrorText(err) !== RETRY;
