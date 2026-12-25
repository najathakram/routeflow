import { API_ERROR_CODES } from "@routeflow/types";
import { outcomeUnknown } from "./credit-note-error-copy";

/**
 * The create-order idempotency refusals that mean "this submit already made an order": the key
 * already belongs to an order (with a different cart, or as a draft). The body may carry that
 * order's `orderId`; the buyer-facing copy below is fixed and never the server's message.
 * (The server scrubs `orderId` when the key is held by another customer's order.)
 */
const CONFLICT_CODES: ReadonlySet<string> = new Set([
  "IDEMPOTENCY_KEY_CONFLICT",
  API_ERROR_CODES.IDEMPOTENCY_KEY_CART_MISMATCH,
  API_ERROR_CODES.IDEMPOTENCY_KEY_DRAFT_MISMATCH,
]);

export const BUYER_ORDER_CONFLICT_COPY = "Your order was already placed. Open it.";
export const BUYER_ORDER_CONFLICT_NO_ID_COPY =
  "Your order may already be placed. Check your orders.";

/** W-2762: the answer was the order an earlier press had already made. */
export const BUYER_ORDER_REPLAYED_COPY =
  "Your earlier order had already gone through. Nothing was added twice. A note or delivery choice you changed since then was not saved.";
/** W-2762: the key already made an order and this cart may not be it: changed since, a refused order, or emptied. */
export const BUYER_ORDER_EDITED_COPY =
  "Your earlier order went through with what was in your cart then. Nothing more was sent.";
export const BUYER_ORDER_CANCELLED_COPY =
  "Your earlier order was cancelled. This cart was not sent.";
export const BUYER_ORDER_TOO_HINT =
  "This orders everything in the cart again, on top of your earlier order.";
export const BUYER_ORDER_NOT_SENT_COPY = "Your order was not sent. Your cart is unchanged.";
export const BUYER_ORDER_BUSY_COPY =
  "We're still saving an earlier change to your orders. Wait a moment, then press the button again.";

/** `{ orderId? }` when `err` is one of those refusals, otherwise `null`. */
export function buyerOrderConflict(err: unknown): { orderId?: string } | null {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown; orderId?: unknown } } } | null
  )?.response;
  if (res?.status !== 409 || typeof res.data?.code !== "string") return null;
  if (!CONFLICT_CODES.has(res.data.code)) return null;
  const id = res.data.orderId;
  return typeof id === "string" && id ? { orderId: id } : {};
}

/**
 * W-2762: every refusal the buyer's order key can get, decided here and only here.
 * `changed` / `draft`: the key already made an order, and this cart was not sent. `notSent`: the key is taken by
 * someone else's order, so a new key sends the cart. `busy`: another write held the lock; the same key is right.
 * `placed`: an uncategorised key conflict. `cancelled`: the earlier order was cancelled.
 */
export type BuyerKeyRefusal = {
  kind: "changed" | "cancelled" | "draft" | "notSent" | "busy" | "placed";
  orderId?: string;
};

/** The changed-cart box over a cancelled earlier order is the cancelled box. */
export function buyerRefusalForOrder(
  refusal: BuyerKeyRefusal,
  status: string | undefined,
): BuyerKeyRefusal {
  return refusal.kind === "changed" && status === "CANCELLED"
    ? { ...refusal, kind: "cancelled" }
    : refusal;
}

/**
 * The box a replayed answer gets instead of "Order already placed", with the cart and the key kept: the order is
 * cancelled or refused, or the buyer emptied the cart since (`emptied`), so this may be a new buy. `null` otherwise.
 */
export function buyerReplayBox(result: unknown): BuyerKeyRefusal | null {
  const r = result as
    { replayed?: boolean; status?: string; id?: string; emptied?: boolean } | null | undefined;
  if (!r?.replayed) return null;
  if (r.status === "CANCELLED") return { kind: "cancelled", orderId: r.id };
  return r.status === "REFUSED" || r.emptied ? { kind: "changed", orderId: r.id } : null;
}

export function buyerKeyRefusal(err: unknown): BuyerKeyRefusal | null {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } } | null)
    ?.response;
  const { code, reason, message } = res?.data ?? {};
  if (code === API_ERROR_CODES.MERGE_IN_PROGRESS || code === API_ERROR_CODES.LOCK_UNAVAILABLE) {
    return { kind: "busy" };
  }
  if (res?.status !== 409) return null;
  // The new-order path's code, and the fold's insert race, which the server sends with no code at all.
  const takenMessage = "Idempotency-Key already used for a different order";
  if (code === API_ERROR_CODES.IDEMPOTENCY_KEY_OTHER_ORDER || message === takenMessage) {
    return { kind: "notSent" };
  }
  // A replayed fold whose order has since been dispatched and part-billed: nothing was written.
  if (code === "IDEMPOTENCY_REPLAY_NEEDS_RECONCILE") {
    const id = res.data?.orderId;
    return { kind: "changed", ...(typeof id === "string" ? { orderId: id } : {}) };
  }
  const found = buyerOrderConflict(err);
  if (!found) return null;
  if (reason === "HELD_BY_OTHER_ORDER") return { kind: "notSent" };
  if (code === API_ERROR_CODES.IDEMPOTENCY_KEY_DRAFT_MISMATCH) return { kind: "draft", ...found };
  // Both paths' "not the same cart": the new-order code, and the folded order's reason.
  const changed =
    code === API_ERROR_CODES.IDEMPOTENCY_KEY_CART_MISMATCH || reason === "CART_MISMATCH";
  return { kind: changed ? "changed" : "placed", ...found };
}

/** W-2977: the answer is unknown and carries no words of its own (none, or the API's stock plain-500 body). */
export function orderUnconfirmed(err: unknown): boolean {
  const data: unknown = (err as { response?: { data?: unknown } } | null)?.response?.data;
  // Presence only, the words are never read: a worded refusal carries `error` beside them, the stock body does not.
  const worded =
    typeof data === "object" &&
    data !== null &&
    "message" in data &&
    !("statusCode" in data && data.statusCode === 500 && !("error" in data));
  return outcomeUnknown(err) && !worded;
}
