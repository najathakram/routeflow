import { API_ERROR_CODES } from "./api/error-codes";
import {
  type SavedWithoutInvoice,
  savedWithoutInvoice,
  savedWithoutInvoiceSentence,
} from "./api/saved-without-invoice";

/**
 * Row 485: the ONE retry rule for a sale ring (web counter + New sale, mobile New sale). A sale call
 * (`POST /orders/counter-sale`, `POST /orders/sell`) carries an `Idempotency-Key` that is minted once per
 * attempt and reused on every retry of it; the server then replays the stored order instead of writing a
 * second one (Order has a unique (tenantId, idempotencyKey)). The key is dropped ONLY on a definitive outcome:
 * a success, or a refusal that proves nothing was written. Pure: no React, no DOM, no network.
 */

/** 4xx statuses the guard, the throttler or validation produce BEFORE the handler writes anything. */
const DEFINITIVE_REFUSAL_STATUSES: ReadonlySet<number> = new Set([
  400, 401, 403, 404, 409, 422, 429,
]);

/** 409 codes that mean the order EXISTS (the key was already used): an unknown outcome, never a refusal. */
export const SALE_ORDER_EXISTS_CODES: ReadonlySet<unknown> = new Set([
  API_ERROR_CODES.COUNTER_SALE_ORDER_CHANGED,
  API_ERROR_CODES.IDEMPOTENCY_KEY_OTHER_ORDER,
  API_ERROR_CODES.IDEMPOTENCY_KEY_CART_MISMATCH,
  // The sale is committed BEFORE its tender: a tender dated inside a closed day is refused afterwards, so the sale exists
  // (unpaid). A fresh key would ring it twice; the SAME key finishes it once the close is reopened.
  API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED,
]);

interface ErrorBody {
  code?: unknown;
  invoiceId?: unknown;
  orderId?: unknown;
}
type ApiErrorLike = { response?: { status?: unknown; data?: ErrorBody } } | null | undefined;

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** True when the error body names a committed invoice or order (row 466): the sale EXISTS. */
export function namesCommittedSale(err: unknown): boolean {
  const data = (err as ApiErrorLike)?.response?.data;
  return nonEmpty(data?.invoiceId) || nonEmpty(data?.orderId);
}

/**
 * True only for a 4xx that PROVES nothing was written, and only when the body names no committed order or
 * invoice. Every other failure (5xx, network, timeout, 408, a 409 whose code says the order exists, any body
 * with an orderId/invoiceId) is an UNKNOWN outcome: the key is kept for the retry.
 */
export function isDefinitiveSaleRefusal(err: unknown): boolean {
  const res = (err as ApiErrorLike)?.response;
  if (res?.status === 409 && SALE_ORDER_EXISTS_CODES.has(res.data?.code)) return false;
  if (namesCommittedSale(err)) return false;
  return typeof res?.status === "number" && DEFINITIVE_REFUSAL_STATUSES.has(res.status);
}

/** True for the 409 that says this key's sale exists and was voided, cancelled or written off (W-3296). */
export function isSaleVoided(err: unknown): boolean {
  const res = (err as ApiErrorLike)?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_VOIDED;
}

/** The key held for one sale attempt, bound to the cart/form it was minted for. */
export interface HeldSaleKey {
  key: string;
  fingerprint: string;
}

/**
 * The key to send now. The held key is reused while the cart/form is unchanged (a retry of the same attempt);
 * a different fingerprint, or nothing held, mints a new one (a new attempt).
 */
export function saleAttemptKey(
  held: HeldSaleKey | null,
  fingerprint: string,
  mint: () => string,
): HeldSaleKey {
  return held && held.fingerprint === fingerprint ? held : { key: mint(), fingerprint };
}

/** What to hold after a call settles: nothing on a success or a definitive refusal, else the same key. */
export function heldAfterSale(
  held: HeldSaleKey,
  outcome: { ok: true } | { ok: false; error: unknown },
): HeldSaleKey | null {
  if (outcome.ok) return null;
  return isDefinitiveSaleRefusal(outcome.error) ? null : held;
}

/** A v4-shaped id for the key. `Math.random` is enough (uniqueness per attempt, not secrecy) and works on Hermes. */
export function mintSaleKey(): string {
  const c = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** The plain message both clients show when the server refuses a reused adjustment key (the first call landed). */
export const ADJUSTMENT_KEY_REUSED_COPY =
  "Your earlier adjustment was saved. Check the stock before you save again.";

/** IF-1a: the plain message both clients show when POST /invoices refuses a reused key (the key's first invoice was saved). */
export const INVOICE_CREATE_KEY_REUSED_COPY =
  "Your earlier invoice was saved. Check the invoices list before you create it again.";

/** IF-1a: true for the 409 of POST /invoices when its Idempotency-Key already created a DIFFERENT invoice. */
export function isInvoiceCreateKeyReused(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } })?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT;
}

/** IF-1a R-633d: the plain message both clients show when POST /invoices answers 410: the key's invoice was voided or deleted. */
export const INVOICE_REPLAY_TARGET_REMOVED_COPY =
  "That invoice was voided or deleted. Create it again.";

/**
 * IF-1a R-633d: true for the 410 of POST /invoices when its Idempotency-Key created an invoice that has since been voided
 * or deleted. Nothing was written and no number was reserved; the only way on is a NEW key, so the holder drops it.
 */
export function isInvoiceReplayTargetRemoved(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } })?.response;
  return res?.status === 410 && res.data?.code === API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED;
}

/**
 * IF-1a R-633d2: the ONE fixed copy for POST /invoices' key outcomes, else null. The 409 reused key means the key's first
 * invoice WAS saved (never "try again": that creates a second one); the 410 means that invoice was voided or deleted.
 */
export function invoiceCreateKeyCopy(err: unknown): string | null {
  if (isInvoiceCreateKeyReused(err)) return INVOICE_CREATE_KEY_REUSED_COPY;
  if (isInvoiceReplayTargetRemoved(err)) return INVOICE_REPLAY_TARGET_REMOVED_COPY;
  return null;
}

/**
 * True for the 409 of POST /inventory/movements/adjustment when its Idempotency-Key already recorded a DIFFERENT
 * adjustment (the key's first call landed): `IDEMPOTENCY_KEY_CONFLICT` with reason `ADJUSTMENT_MISMATCH`. The reason
 * keeps an order-scoped CONFLICT from ever being read as an adjustment. The reason is `API_ERROR_CODES.ADJUSTMENT_MISMATCH`;
 * the code string is the existing literal the clients already match (`isPaymentKeyConflict`, buyer-order-conflict).
 */
export function isAdjustmentKeyReused(err: unknown): boolean {
  const res = (
    err as { response?: { status?: unknown; data?: { code?: unknown; reason?: unknown } } }
  )?.response;
  return (
    res?.status === 409 &&
    res.data?.code === "IDEMPOTENCY_KEY_CONFLICT" &&
    res.data?.reason === API_ERROR_CODES.ADJUSTMENT_MISMATCH
  );
}

/**
 * B1415 M1b (SA-1504): the key holder of a plain write that is not a sale (a stock adjustment on the web form and the
 * mobile sheet; IF-1a: POST /invoices on both clients). Mirrors `createSaleKeyHolder`, minus the committed-record bookkeeping.
 *  - `keyFor(fingerprint)`: the held key while the body is unchanged (two taps, a retry), and, while the outcome is
 *    UNKNOWN (network, timeout, 5xx: the call may have landed), whatever the body: an edit sends the old key and the
 *    server refuses it (409 IDEMPOTENCY_KEY_CONFLICT, reason ADJUSTMENT_MISMATCH) instead of applying a second, different adjustment. A new key
 *    otherwise (a changed body after a known outcome, or after a settled attempt).
 *  - `settle(key, outcome)`: only for the key still held (a slow older call cannot clear a newer attempt). A success
 *    clears the key; so does the key-conflict 409 (it proves the first call landed), the invoice-create 410 (the key's
 *    invoice was voided or deleted: only a new key can go on, R-633d) and, when the outcome was known, a
 *    definitive refusal. After an unknown outcome a refusal proves nothing, so the key stays; any other failure marks
 *    the outcome unknown.
 */
export function createAttemptKeyHolder(mint: () => string = mintSaleKey) {
  let held: HeldSaleKey | null = null;
  let unknown = false;
  return {
    keyFor(fingerprint: string): string {
      held = unknown && held ? held : saleAttemptKey(held, fingerprint, mint);
      return held.key;
    },
    settle(key: string, outcome: { ok: true } | { ok: false; error: unknown }): void {
      if (!held || held.key !== key) return;
      const err = outcome.ok ? undefined : outcome.error;
      if (
        outcome.ok ||
        isAdjustmentKeyReused(err) ||
        isInvoiceCreateKeyReused(err) ||
        isInvoiceReplayTargetRemoved(err)
      ) {
        held = null;
        unknown = false;
      } else if (isDefinitiveSaleRefusal(outcome.error)) {
        if (!unknown) held = null;
      } else {
        unknown = true;
      }
    },
    /** The key currently held, or null once a success or a clearing refusal dropped it. */
    peek(): string | null {
      return held ? held.key : null;
    },
  };
}

/**
 * IF-1a: one keyed write under a `createAttemptKeyHolder`: the key for this body (reused on a retry of the same body),
 * then settled by the outcome. `call` sends the key as the `Idempotency-Key` header, never in the body.
 */
export async function withAttemptKey<T>(
  holder: ReturnType<typeof createAttemptKeyHolder>,
  body: unknown,
  call: (key: string) => Promise<T>,
): Promise<T> {
  const key = holder.keyFor(JSON.stringify(body));
  try {
    const out = await call(key);
    holder.settle(key, { ok: true });
    return out;
  } catch (error) {
    holder.settle(key, { ok: false, error });
    throw error;
  }
}

/** What an UNKNOWN sale outcome names, if anything: the committed order and/or invoice (row 466). */
export interface UnknownSale {
  invoiceId: string | null;
  orderId: string | null;
  /** W-2934: the answer proved the order is saved and its invoice missing. */
  missing?: SavedWithoutInvoice;
}

/** Where "open it" goes for an unknown sale: the invoice, else the order, else the recent-orders list. */
export type SaleRecovery =
  { kind: "invoice"; id: string } | { kind: "order"; id: string } | { kind: "recent" };

export function saleRecovery(unknown: UnknownSale): SaleRecovery {
  if (unknown.invoiceId) return { kind: "invoice", id: unknown.invoiceId };
  if (unknown.orderId) return { kind: "order", id: unknown.orderId };
  return { kind: "recent" };
}

/**
 * The ONE copy for an unknown sale outcome, shared by web and mobile so the screens cannot diverge. While the
 * outcome is unknown the cart is locked; the clerk can try again (same key), open what exists, or start a new
 * sale after an explicit confirm (which tells them to check recent orders first).
 */
export const SALE_RECOVERY_COPY = {
  title: "Sale not confirmed",
  /** The lead sentence; the closing clause follows the action offered (see saleRecoveryBody). */
  body: "We couldn't confirm this sale. It may already be recorded, so the cart is locked. Try again to finish it, or",
  bodyOrder: "open the order to check.",
  bodyInvoice: "open the invoice to check.",
  bodyRecent: "check recent orders.",
  tryAgain: "Try again",
  openOrder: "Open order",
  openInvoice: "Open invoice",
  recentOrders: "Check recent orders",
  startNew: "Start a new sale",
  confirmTitle: "Start a new sale?",
  confirmBody:
    "Check recent orders first. If this sale was recorded, starting a new one rings it up twice.",
  confirmKeep: "Keep this sale",
} as const;

/** The full body line, its closing clause matching the one action offered (invoice, order, or recent orders). */
export function saleRecoveryBody(unknown: UnknownSale): string {
  if (unknown.missing) return savedWithoutInvoiceSentence(unknown.missing, true);
  const r = saleRecovery(unknown);
  const end =
    r.kind === "invoice"
      ? SALE_RECOVERY_COPY.bodyInvoice
      : r.kind === "order"
        ? SALE_RECOVERY_COPY.bodyOrder
        : SALE_RECOVERY_COPY.bodyRecent;
  return `${SALE_RECOVERY_COPY.body} ${end}`;
}

const idOrNull = (v: unknown): string | null => (nonEmpty(v) ? v : null);

/**
 * The holder a screen keeps for one sale form.
 *  - `keyFor(fingerprint)`: the held key while the cart/form is unchanged, or while the outcome is UNKNOWN (the
 *    cart is locked then, so a changed fingerprint cannot be a deliberate edit); a new key otherwise.
 *  - `settle(outcome)`: a success or a definitive refusal clears the key and the lock; anything else keeps the
 *    key and LOCKS the sale as unknown, recording the order/invoice the error body names.
 *  - `unknown()`: the lock (null when unlocked). `startNew()`: the clerk confirmed a new sale, so clear both.
 */
export function createSaleKeyHolder(mint: () => string = mintSaleKey) {
  let held: HeldSaleKey | null = null;
  let unknown: UnknownSale | null = null;
  return {
    keyFor(fingerprint: string): string {
      held = unknown && held ? held : saleAttemptKey(held, fingerprint, mint);
      return held.key;
    },
    settle(outcome: { ok: true } | { ok: false; error: unknown }): void {
      if (!held) return;
      // A refusal that follows an UNKNOWN outcome (a timeout or 5xx under this same key) proves nothing about the
      // first call, which may still be committing: keep the key and the lock, or the next ring mints a second sale.
      // Except a voided sale: the server read the dead sale under this very key, so the first call cannot still land.
      if (
        unknown &&
        !outcome.ok &&
        !isSaleVoided(outcome.error) &&
        isDefinitiveSaleRefusal(outcome.error)
      )
        return;
      held = heldAfterSale(held, outcome);
      if (!held || outcome.ok) {
        held = null;
        unknown = null;
        return;
      }
      const data = (outcome.error as ApiErrorLike)?.response?.data;
      const missing = savedWithoutInvoice(outcome.error);
      unknown = {
        invoiceId: idOrNull(data?.invoiceId),
        orderId: idOrNull(data?.orderId),
        ...(missing && { missing }),
      };
    },
    unknown(): UnknownSale | null {
      return unknown;
    },
    /** The clerk came back to a sale that was left unknown: its own key and lock again. */
    resume(key: string, was: UnknownSale): void {
      held = { key, fingerprint: "" };
      unknown = was;
    },
    startNew(): void {
      held = null;
      unknown = null;
    },
    /** The key currently held, or null once a definitive outcome cleared it. */
    peek(): string | null {
      return held ? held.key : null;
    },
  };
}
