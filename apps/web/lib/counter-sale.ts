import {
  isCalendarDay,
  mayCompleteAtCounter,
  roundMoney,
  saleTotals,
  type ChargeLine,
  validCustomer,
  validLine,
  type DiscountTaxBase,
} from "@routeflow/pricing";
import { newDocumentDiscountBase } from "./discount-tax-base";
import { formatReceiptMoney } from "./counter-receipt";
import { saleLinesOf, type CartCategory, type CartLine } from "./sale-lines";

export type { CartCategory, CartLine };
import {
  SALE_ORDER_EXISTS_CODES as ORDER_EXISTS_CODES,
  isDefinitiveSaleRefusal,
  mintSaleKey,
} from "@routeflow/types/sale-attempt";
import { ORDER_DATE_REFUSAL_CODES, orderDateRefusalCopy } from "./counter-order-date";
import {
  API_ERROR_CODES,
  COMPLETE_MODE_ERROR_COPY,
  UNSET_FULFILMENT_CAPABILITIES,
  counterCompleteRefusalCopy,
  type CounterSalePaymentMethod,
  type ToCollectMethod,
  type FulfilmentCapability,
} from "@routeflow/types";
import { regulatedAuthErrorCopy } from "@routeflow/types/regulated-auth-copy";
import { creditLimitCounterSentence } from "./credit-limit-copy";
import { sellingRestrictedCopy } from "./selling-restricted-copy";
import { isReadOnlyRefusal, readOnlyRefusalCopy } from "./read-only-refusal";

/**
 * Counter sale (walk-in pickup) — the pure logic behind the one screen. Money goes ONLY through @routeflow/pricing
 * (`saleTotals`, `roundMoney`); there is no ad-hoc rounding here.
 */

export interface CounterSaleGate {
  /** the till is offered: the sidebar leaf, the palette, the settings index and the counter screen */
  showButton: boolean;
  /** "Ship this order instead": only when SHIP is a method of this business */
  offerShipInstead: boolean;
}

const NO_COUNTER: CounterSaleGate = {
  showButton: false,
  offerShipInstead: false,
};

/**
 * A store-only business: PICKUP is its only fulfilment method (no route, no shipping). Read from
 * `capabilities.fulfilment`, never from the profile key; a missing or partial answer is NOT store-only.
 */
export function isStoreOnly(
  cap: Pick<FulfilmentCapability, "methods"> | null | undefined,
): boolean {
  const methods = (cap?.methods ?? []) as readonly string[];
  return methods.length > 0 && methods.every((m) => m === "PICKUP");
}

/** always -> the till, and "Ship this order instead" where SHIP is a method; optional -> the till; off / unknown / loading -> nothing. */
export function counterSaleGate(cap: FulfilmentCapability | null | undefined): CounterSaleGate {
  if (!cap) return NO_COUNTER;
  if (cap.counter === "optional") return { showButton: true, offerShipInstead: false };
  if (cap.counter === "always")
    return {
      showButton: true,
      offerShipInstead: (cap.methods ?? []).includes("SHIP"), // `?? []`: a partial answer must not crash the till
    };
  return NO_COUNTER;
}

/**
 * W-854 (SA-940, A-1.1): what New order does here. The ONE predicate every sale entry reads: the Orders header, both
 * dashboard branches and the `?action=new` intent. A new kind fails to compile at each caller.
 * - `wait`: the gate hasn't answered. Nothing is offered and the URL intent stays.
 * - `none`: a store-only business with the till denied or unknown. The builder's PICKUP path IS the till there (BO-07),
 *   so sending this operator to the builder would hand back what their admin took away.
 * - `builder`: no counter, a counter this operator is denied, or the capability read failed. One option isn't a choice.
 * - `menu`: Counter sale and Regular order, with the business's default (`staffOpensAs`) first.
 */
export type NewOrderEntry =
  | { kind: "wait" }
  | { kind: "none" }
  | { kind: "builder" }
  | { kind: "menu"; first: "counter" | "order" };

export interface NewOrderGate {
  capability?: FulfilmentCapability | null;
  mayUseTill?: boolean;
  permsKnown?: boolean;
  loading?: boolean;
}

export function newOrderEntry(gate: NewOrderGate): NewOrderEntry {
  if (gate.loading) return { kind: "wait" };
  const cap = gate.capability;
  const mayUseTill = gate.mayUseTill === true && gate.permsKnown === true;
  if (isStoreOnly(cap) && !mayUseTill) return { kind: "none" };
  if (!mayUseTill || (cap?.counter !== "always" && cap?.counter !== "optional"))
    return { kind: "builder" };
  return { kind: "menu", first: cap.staffOpensAs === "counter" ? "counter" : "order" };
}

/** What a bare `?action=new` does with that answer. A read-only workspace opens nothing: the screen's hint says why. */
export function newOrderIntent(
  entry: NewOrderEntry,
  readOnly: boolean,
): "wait" | "nothing" | "builder" | "menu" {
  switch (entry.kind) {
    case "wait":
      return "wait";
    case "none":
      return "nothing";
    case "builder":
      return "builder";
    case "menu":
      return readOnly ? "nothing" : "menu";
  }
}

/**
 * SA-940 MUST 4, SA-1069 A-3: the Regular order line in the menu says what the builder will offer: its form methods, plus
 * pickup later where the store hands over. It reads the same capability the builder falls back to (`useFulfilmentCaps`:
 * an inconsistent answer is the UNSET shape), so the sentence stays true. Only ever shown inside the menu, where the
 * till is allowed.
 */
export function regularOrderSubtitle(cap: FulfilmentCapability | null | undefined): string {
  if (isStoreOnly(cap)) return "Pick up later, invoiced";
  const offer = !cap || cap.consistent === false ? UNSET_FULFILMENT_CAPABILITIES : cap;
  const words = [
    ...(offer.methods.includes("ROUTE") ? ["deliver"] : []),
    ...(offer.methods.includes("SHIP") ? ["ship"] : []),
    ...(mayCompleteAtCounter({ mayUseTill: true, methods: offer.methods, counter: offer.counter })
      ? ["pick up later"]
      : []),
  ];
  const last = words[words.length - 1];
  const line =
    words.length > 2
      ? `${words.slice(0, -1).join(", ")}, or ${last}`
      : words.length === 2
        ? `${words[0]} or ${last}`
        : last;
  return line ? line[0].toUpperCase() + line.slice(1) : "";
}

/**
 * Mirrors the server resolver: the CUSTOMER's stored path is used only if it is one of `capability.methods`, otherwise
 * `capability.staffDefault`. A stored ROUTE on a ship-only business therefore preselects SHIP.
 */
export function preselectFulfilment(
  customerPath: string | null | undefined,
  cap: Pick<FulfilmentCapability, "methods" | "staffDefault"> | null | undefined,
): string | null {
  if (!cap) return null;
  if (customerPath && ((cap.methods ?? []) as readonly string[]).includes(customerPath))
    return customerPath;
  return cap.staffDefault;
}

export interface CartTotalsContext {
  /** Tax-exempt customer: $0 of BOTH the sales tax and the levy (RF-079 / RF-4), as on the order and invoice. */
  isTaxExempt?: boolean;
  /** The tenant's regulated categories by id; a line whose category is absent here is not levied. */
  categories?: ReadonlyMap<string, CartCategory>;
  /** SA-1141 R7: the till's sale is a NEW document, so this defaults to the base the server stamps now. */
  discountBase?: DiscountTaxBase;
}

/**
 * The till's cart total: the SAME figure the server writes on the order and the invoice, from the one
 * `saleTotals` (@routeflow/pricing): subtotal = the sum of each line's `computeLineSubtotal`; `tax` = the sales
 * tax; `charges` = the regulated levy (excise / deposit); total = their sum. A line's levy needs `categories`; an
 * exempt customer owes neither tax nor levy.
 */
export function cartTotals(
  lines: readonly CartLine[],
  taxRate: number,
  ctx: CartTotalsContext = {},
): {
  subtotal: number;
  tax: number;
  charges: number;
  total: number;
  /** the levy as named charges, one per regulated category (CQ-08) */
  chargeLines: ChargeLine[];
} {
  const t = saleTotals(saleLinesOf(lines, ctx.categories), {
    taxRate,
    isTaxExempt: ctx.isTaxExempt === true,
    discountBase: ctx.discountBase ?? newDocumentDiscountBase(),
  });
  return {
    subtotal: t.subtotal,
    tax: t.regularTax,
    charges: t.categoryTax,
    total: t.total,
    chargeLines: t.chargeLines,
  };
}

export interface QuickTender {
  label: string;
  amount: number;
  disabled: boolean;
}

/** Exact / $20 / $50 / $100; a bill smaller than the total is disabled. */
export function quickTenderOptions(total: number): QuickTender[] {
  return [
    { label: "Exact", amount: roundMoney(total), disabled: false },
    ...[20, 50, 100].map((amount) => ({
      label: `$${amount}`,
      amount,
      disabled: amount < total,
    })),
  ];
}

/** Change owed for a tender, in cents; never negative. */
export function changeDue(total: number, tendered: number): number {
  return Math.max(0, roundMoney(tendered - total));
}

/**
 * SA-1067 M2b: the largest US bill. A real tender is within one bill of the sale, so a tender this far over it is far more
 * likely a scanner's code than money; Enter on it arms and a second Enter completes.
 */
export const TENDER_ARM_OVER = 100;

/** True when Enter alone must not complete the sale: the tender is `TENDER_ARM_OVER` or more over what's due. */
export function tenderNeedsSecondEnter(total: number, tendered: number): boolean {
  return roundMoney(tendered - total) >= TENDER_ARM_OVER;
}

/** What is still owed for a tender, in cents; never negative. Zero exactly when `changeDue` takes over. */
export function amountDue(total: number, tendered: number): number {
  return Math.max(0, roundMoney(total - tendered));
}

export interface PaymentMethodOption {
  method: CounterSalePaymentMethod;
  label: string;
  disabled: boolean;
}

/**
 * Cash / Card / Check / On account; On account is disabled for a walk-in (no account to charge). `first` is the customer's
 * default tender (SA-933): it is listed first so the default is the first thing the clerk sees and tabs to; the rest keep
 * their order, and a disabled method is never promoted.
 */
export function paymentMethodOptions(
  isWalkIn: boolean,
  first?: CounterSalePaymentMethod | null,
): PaymentMethodOption[] {
  const all: PaymentMethodOption[] = [
    { method: "CASH", label: "Cash", disabled: false },
    { method: "CARD", label: "Card", disabled: false },
    { method: "CHECK", label: "Check", disabled: false },
    { method: "ON_ACCOUNT", label: "On account", disabled: isWalkIn },
  ];
  const at = first ? all.findIndex((m) => m.method === first && !m.disabled) : -1;
  return at > 0 ? [all[at], ...all.slice(0, at), ...all.slice(at + 1)] : all;
}

/** Mirrors the API DTO: a payment amount is at most 1,000,000 and a reference at most 100 characters. */
export const COUNTER_MAX_TENDER = 1_000_000;
export const COUNTER_MAX_REFERENCE_LENGTH = 100;

/** SA-1026 A: the one choice inside the Check tender for a named customer whose check is not in hand. */
export const CHECK_NOT_RECEIVED_LABEL = "Check not received yet";

/**
 * What the screen's tender state sends. "Check not received yet" is not a fifth method: it is On account plus one typed
 * intent (`expectedMethod: "CHECK"`), so the till and the hand-over share ONE mapping, and `validatePayment` judges it as
 * On account (a walk-in is refused by the same rule, with no check number to enter). The flag belongs to Check only: a stale
 * flag under any other method never rides along.
 */
export function resolveTender(
  method: CounterSalePaymentMethod,
  checkNotReceived: boolean,
): { method: CounterSalePaymentMethod; expectedMethod?: ToCollectMethod } {
  return method === "CHECK" && checkNotReceived
    ? { method: "ON_ACCOUNT", expectedMethod: "CHECK" }
    : { method };
}

export type PaymentProblem =
  | "TENDER_SHORT"
  | "TENDER_TOO_LARGE"
  | "CHECK_NUMBER_REQUIRED"
  | "CHECK_NUMBER_TOO_LONG"
  | "WALK_IN_ON_ACCOUNT";

export function validatePayment(input: {
  method: CounterSalePaymentMethod;
  total: number;
  tendered?: number;
  reference?: string;
  isWalkIn: boolean;
}): PaymentProblem | null {
  if (input.method === "ON_ACCOUNT" && input.isWalkIn) return "WALK_IN_ON_ACCOUNT";
  if (input.method === "CASH" && !(Number(input.tendered ?? 0) >= input.total)) {
    // SA-933 S4: an identified customer can pay part now (the rest goes on account); a walk-in pays the full total, and
    // nothing tendered is not a payment at all (SA-1219: both surfaces turn it into On account through `tenderIntent` first).
    if (input.isWalkIn || !(roundMoney(Number(input.tendered ?? 0)) > 0)) return "TENDER_SHORT";
  }
  if (input.method === "CASH" && Number(input.tendered) > COUNTER_MAX_TENDER)
    return "TENDER_TOO_LARGE";
  if (input.method === "CHECK" && !(input.reference ?? "").trim()) return "CHECK_NUMBER_REQUIRED";
  if (
    input.method === "CHECK" &&
    (input.reference ?? "").trim().length > COUNTER_MAX_REFERENCE_LENGTH
  )
    return "CHECK_NUMBER_TOO_LONG";
  return null;
}

/** The short-tender line says what to enter ("Enter at least $18.94."), never what was wrong. */
export const TENDER_SHORT_PREFIX = "Enter at least";
export const tenderShortCopy = (total: number): string =>
  `${TENDER_SHORT_PREFIX} ${formatReceiptMoney(total)}.`;
/** True for the line `tenderShortCopy` made (the screen clears it, and only it, when the tender is fixed). */
export const isTenderShortCopy = (text: string): boolean => text.startsWith(TENDER_SHORT_PREFIX);

export const PAYMENT_PROBLEM_COPY: Record<PaymentProblem, string> = {
  /** the amount-less fallback; callers that know the total use `paymentProblemCopy` */
  TENDER_SHORT: `${TENDER_SHORT_PREFIX} the full total.`,
  TENDER_TOO_LARGE: "The most you can take in one payment is $1,000,000. Enter a smaller amount.",
  CHECK_NUMBER_REQUIRED: "Enter the check number.",
  CHECK_NUMBER_TOO_LONG: "A check number can be at most 100 characters. Shorten it.",
  WALK_IN_ON_ACCOUNT:
    "A walk-in customer can't be charged on account. Pick a customer or another payment method.",
};

/** The line for a payment problem; a short cash tender names the amount to enter. */
export function paymentProblemCopy(problem: PaymentProblem, total: number): string {
  return problem === "TENDER_SHORT" ? tenderShortCopy(total) : PAYMENT_PROBLEM_COPY[problem];
}

/**
 * Interim till guard (owner P0): the one sentence for a check dated after the business's today. It is the inline message on
 * the Check fields AND the refusal copy for the server's 400 COUNTER_CHECK_POSTDATED (a post-dated check is not money yet).
 */
export const COUNTER_CHECK_POSTDATED_COPY =
  "Post-dated check: put this sale on account and record the check when it clears.";

/** A check can only be dated against the business's day, so until that day is known the till says so and waits. */
export const COUNTER_CHECK_ZONE_LOADING_COPY =
  "Still loading the business's day. Try again in a moment.";
export const COUNTER_CHECK_ZONE_FAILED_COPY =
  "Couldn't load the business's day, so a check can't be dated yet.";
/** W-1188 R8: a dated sale waits for the business's day: the day it is dated against is not known yet. */
export const COUNTER_ORDER_DATE_ZONE_FAILED_COPY =
  "Couldn't check today's date. Clear the order date, or try again.";

/** True when `checkDate` names a real YYYY-MM-DD day strictly after `today` (the business's day). Anything else is not post-dated. */
export function isPostdatedCheck(checkDate: string, today: string): boolean {
  return isCalendarDay(checkDate) && isCalendarDay(today) && checkDate > today;
}

/**
 * "2*code" / "2x code" / "2 x code": a 1-3 digit quantity, a star or an x, then the code. A star needs no space; an x needs one
 * after it (or the x is part of the code: "2xCOLA", "12x100"). The code after the prefix has NO spaces (a barcode never does), so a typed name search ("2 x 4 stud", "6 x 330ml can") stays one whole search.
 * Four digits are not a quantity, so "1000*A" stays one code.
 */
const QTY_PREFIX = /^(\d{1,3})\s*(?:\*|[x\u00d7](?=\s))\s*(\S+)$/i;

/**
 * The scan field: 1-3 digits are a QUANTITY to multiply the next scan by; "2*code" / "2x code" is that quantity AND the code
 * in one entry (F01); anything else is a code.
 */
export function parseScanField(
  raw: string,
): { kind: "qty"; qty: number } | { kind: "code"; code: string; qty?: number } {
  const text = raw.trim();
  if (/^\d{1,3}$/.test(text) && Number(text) > 0) return { kind: "qty", qty: Number(text) };
  const prefixed = QTY_PREFIX.exec(text);
  if (prefixed && Number(prefixed[1]) > 0) {
    return { kind: "code", code: prefixed[2].trim(), qty: Number(prefixed[1]) };
  }
  return { kind: "code", code: text };
}

export const COUNTER_SALES_DISABLED_COPY = "Counter sales are not turned on for this business.";

export const COUNTER_NO_ACCESS_COPY =
  "Your admin hasn't turned on the counter till for your account.";

/** CQ-30: shown after a Retry that got no answer either (still offline); the lookup resumes by itself when the network is back. */
export const COUNTER_GATE_STILL_OFFLINE_COPY =
  "Still no answer. It will open by itself when you are back online.";

/** CQ-30: the capability lookup failed (offline, a server error): say so, never "not turned on". Shown with a Retry button. */
export const COUNTER_GATE_CHECK_FAILED_COPY =
  "Couldn't check whether counter sales are on. Check your connection and try again.";

/** Shown under the unknown-outcome banner when "Check sale status" itself failed (anything but a 404 answer). */
export const COUNTER_LOOKUP_FAILED_COPY = "Couldn't check the sale. Try again.";

/** After a 5xx, a network error or a timeout the sale may or may not have been written: say exactly that. */
export const COUNTER_OUTCOME_UNKNOWN_COPY =
  "We couldn't confirm the sale. Check recent sales before trying again.";

/**
 * CQ-29: offline at Complete. Shown in the checkout bar; the form stays usable and the sale can be sent again. It says
 * "recorded", not "charged": a card or check is run on an outside terminal, which may already have taken the money while
 * only the RouteFlow sale is missing, so the line also tells the clerk not to run the card a second time.
 */
export const COUNTER_OFFLINE_COPY =
  "No connection. Nothing was recorded yet. Check your connection and try again. If a card was already charged on the terminal, do not charge it again.";

/**
 * CQ-29: the request got no answer AND the browser already reported itself offline when it was sent. Only that combination
 * proves nothing reached the server, so only it may say "nothing was recorded". Any other no-answer failure (a drop in flight, a
 * timeout, a 5xx) stays an UNKNOWN outcome. The sale keeps its Idempotency-Key for the retry either way.
 */
export function isNotSentOffline(err: unknown, offlineAtSend: boolean): boolean {
  const e = err as { response?: unknown } | null | undefined;
  return offlineAtSend && !!e && !e.response;
}

/** 409 COUNTER_SALE_DAY_CLOSED from the till's sale: the sale is saved, only its payment was refused (the tender's day is closed). */
export const COUNTER_SALE_DAY_CLOSED_TILL_COPY =
  "This day is closed, so no payment was taken. The sale is saved without payment.";

/**
 * True only for a 4xx that PROVES nothing was written (the auth guard, the throttler and validation all reject BEFORE the
 * handler runs), and only for a FIRST attempt: once an attempt has been UNKNOWN, no refusal is definitive (the first try may
 * have committed). The ONE rule lives in `@routeflow/types/sale-attempt` (row 485), shared with the New sale page and mobile.
 */
export const isDefinitiveCounterSaleRefusal = isDefinitiveSaleRefusal;

/** The by-key lookup's one definitive "no": a 404 with COUNTER_SALE_NOT_FOUND. Any other failure proves nothing. */
export function isCounterSaleNotFound(err: unknown): boolean {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown } } } | null | undefined
  )?.response;
  return res?.status === 404 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_NOT_FOUND;
}

/** The one copy for a voided / cancelled counter sale (409 COUNTER_SALE_VOIDED). FINAL: the till never retries it. */
export const COUNTER_SALE_VOIDED_COPY = "Voided — start a new sale";

/** 409 COUNTER_SALE_VOIDED: the sale was voided or cancelled after it was rung. */
export function isCounterSaleVoided(err: unknown): boolean {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown } } } | null | undefined
  )?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_VOIDED;
}

/** The one copy for a sale staff changed after it was rung (409 COUNTER_SALE_CHANGED). FINAL: the till never retries it. */
export const COUNTER_SALE_CHANGED_COPY =
  "This sale was changed after it was rung — check with the office.";

/** 409 COUNTER_SALE_CHANGED: the sale exists but staff changed it after it was rung. */
export function isCounterSaleChanged(err: unknown): boolean {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown } } } | null | undefined
  )?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_CHANGED;
}

/**
 * A message that says something about a sale that EXISTS (voided or changed after it was rung, or saved without payment for a
 * closed day). Unlike a stale refusal it stays when the cart is edited, because editing the cart does not undo it (CQ-18).
 */
export function isFinalSaleMessage(message: string): boolean {
  return (
    message === COUNTER_SALE_VOIDED_COPY ||
    message === COUNTER_SALE_CHANGED_COPY ||
    message === COUNTER_SALE_DAY_CLOSED_TILL_COPY
  );
}

/** The fixed copy of a FINAL answer (voided / changed after it was rung), else null: such a sale is never retried. */
export function finalCounterSaleCopy(err: unknown): string | null {
  if (isCounterSaleVoided(err)) return COUNTER_SALE_VOIDED_COPY;
  if (isCounterSaleChanged(err)) return COUNTER_SALE_CHANGED_COPY;
  return null;
}

/** The by-key lookup's 409 COUNTER_SALE_INCOMPLETE: the sale was half-written, so re-POST with the SAME key to finish it. */
export function isCounterSaleIncomplete(err: unknown): boolean {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown } } } | null | undefined
  )?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_INCOMPLETE;
}

/** POS-5: 403 PRICE_EDIT_NOT_PERMITTED (an edited price from a caller who may not change prices). Nothing was written. */
export const COUNTER_PRICE_EDIT_NOT_PERMITTED_COPY =
  "You can't change prices. Use Reset price on the edited lines, or ask your account admin.";

/**
 * FIXED copy by status (and the one named 403 code); the server's own message is never shown. "Nothing was charged" is
 * said ONLY for a refusal that proves nothing was written; a 5xx / network error / timeout is an unknown outcome.
 */
export function counterSaleErrorCopy(
  err: unknown,
  opts: { walkIn?: boolean; orderDate?: string } = {},
): string {
  const res = (
    err as
      | {
          response?: {
            status?: number;
            data?: { code?: unknown; limit?: unknown; exposure?: unknown; blockedLines?: unknown };
          };
        }
      | null
      | undefined
  )?.response;
  const status = res?.status;
  if (status === 403 && res?.data?.code === API_ERROR_CODES.COUNTER_SALES_DISABLED)
    return COUNTER_SALES_DISABLED_COPY;
  // POS-5: a refused price edit says so (and what to do), before the generic permission copy below.
  if (status === 403 && res?.data?.code === API_ERROR_CODES.PRICE_EDIT_NOT_PERMITTED)
    return COUNTER_PRICE_EDIT_NOT_PERMITTED_COPY;
  // A READ_ONLY workspace's 403: the guard refused before the handler ran (nothing was written), and the permission is fine.
  if (status === 403 && isReadOnlyRefusal(err)) return readOnlyRefusalCopy();
  if (status === 401 || status === 403)
    return "You don't have permission to complete a counter sale.";
  const final = finalCounterSaleCopy(err);
  if (final) return final;
  const dated = orderDateRefusalCopy(err, opts.orderDate); // W-1188: the date chip's two refusals, nothing written
  if (dated) return dated;
  if (status === 409 && res?.data?.code === API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED)
    return COUNTER_SALE_DAY_CLOSED_TILL_COPY;
  if (status === 409 && ORDER_EXISTS_CODES.has(res?.data?.code))
    return COUNTER_OUTCOME_UNKNOWN_COPY; // the order exists
  if (status === 400 && res?.data?.code === API_ERROR_CODES.WALK_IN_NO_ACCOUNT)
    return "A walk-in has no account. Pick a customer to put this sale on account.";
  if (status === 409 && res?.data?.code === API_ERROR_CODES.WALK_IN_OPEN_CREDIT)
    return "This walk-in has open credit. Resolve it on the customer, then ring the sale again.";
  // B1209: a walk-in's cash below the server's total was refused (400, as pickup-complete) BEFORE anything was written.
  if (status === 400 && res?.data?.code === API_ERROR_CODES.COUNTER_TENDER_SHORT)
    return PICKUP_TENDER_SHORT_COPY;
  // Interim till guard: a check dated after the business's today was refused (400) BEFORE anything was written.
  if (status === 400 && res?.data?.code === API_ERROR_CODES.COUNTER_CHECK_POSTDATED)
    return COUNTER_CHECK_POSTDATED_COPY;
  if (status === 409 && res?.data?.code === API_ERROR_CODES.COUNTER_SALE_KEY_CONFLICT)
    return "That sale reference was already used. Ring the sale again.";
  // CQ-06: a license refusal (create()'s regulated guard, before anything is written) says what to fix, not "Something changed".
  const license = regulatedAuthErrorCopy(err, { walkIn: opts.walkIn === true });
  if (license) return `${license} Nothing was charged.`;
  // CQ-06 review: the credit-limit and selling-restriction guards also run in create() before any write; each says what to fix.
  if (status === 409 && res?.data?.code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED) {
    return `${creditLimitCounterSentence(res.data.limit, res.data.exposure)} Nothing was charged.`;
  }
  if (status === 409 && res?.data?.code === API_ERROR_CODES.SELLING_RESTRICTED) {
    return `${sellingRestrictedCopy(res.data.blockedLines)} Nothing was charged.`;
  }
  if (status === 409)
    return "Something changed while you were checking out. Review the sale and try again. Nothing was charged.";
  if (status === 400 || status === 404 || status === 422 || status === 429)
    return "This sale can't be completed as entered. Check the items and payment and try again.";
  return COUNTER_OUTCOME_UNKNOWN_COPY;
}

/** One key per SALE (sent as `Idempotency-Key`): kept until a DEFINITIVE answer, then a new sale gets a new one. */
export const newIdempotencyKey = mintSaleKey;

/** Per-DEVICE preference ("Print receipt automatically"): localStorage only, never tenant data, never throws. */
export const AUTO_PRINT_KEY = "rf.counterSale.autoPrint";
export function readAutoPrint(): boolean {
  try {
    return window.localStorage.getItem(AUTO_PRINT_KEY) === "1";
  } catch {
    return false;
  }
}
export function writeAutoPrint(on: boolean): void {
  try {
    window.localStorage.setItem(AUTO_PRINT_KEY, on ? "1" : "0");
  } catch {
    /* storage unavailable: the toggle simply does not persist */
  }
}

// ─── Pickup complete (order ahead, "Picked up") ───────────────────────────────────────────────────────────

/**
 * What is left to collect at the hand-over, BEFORE the call: the sum of the server's per-invoice `balanceDue` over the
 * order's live (not VOID / WRITTEN_OFF) invoices; with no invoice yet, the order total. The order payload carries no paid figure, so
 * the dialog reads each invoice's detail for `balanceDue`. Cents via `roundMoney`; the server still judges the real
 * balance (it never over-collects), this only decides whether to ask for a tender.
 */
/** Invoices that owe nothing and are never collected on: VOID and WRITTEN_OFF. */
export const PICKUP_DEAD_INVOICE: ReadonlySet<string> = new Set(["VOID", "WRITTEN_OFF"]);

export function pickupBalanceDue(
  orderTotal: number,
  invoices: ReadonlyArray<{ status: string; total: number; balanceDue?: number }>,
): number {
  const live = invoices.filter((inv) => !PICKUP_DEAD_INVOICE.has(inv.status));
  if (live.length === 0) return roundMoney(orderTotal);
  return roundMoney(live.reduce((sum, inv) => sum + (inv.balanceDue ?? inv.total), 0));
}

export const PICKUP_NOT_READY_COPY =
  "This order isn't ready for pickup yet. Confirm it and mark it ready first.";
export const PICKUP_ONLY_COPY = "Only a pickup order can be handed over this way.";
export const PICKUP_GENERIC_COPY = "Couldn't complete the pickup. Check the order and try again.";

/** 409 COUNTER_SALE_DAY_CLOSED from pickup-complete: the hand-over stands, only the payment was refused (the tender's day is closed). */
export const PICKUP_DAY_CLOSED_COPY = "Handed over. Payment is still due.";
/** The same refusal when the dialog knows what is owed: "Handed over. $18.94 still due." */
export const pickupDayClosedCopy = (balanceDue: number): string =>
  `Handed over. ${formatReceiptMoney(balanceDue)} still due.`;
export const PICKUP_PAYMENT_REQUIRED_COPY =
  "A balance is due on this order now. Take payment to finish.";
export const PICKUP_TENDER_SHORT_COPY = "A walk-in customer must pay the full balance.";
export const PICKUP_KEY_CONFLICT_COPY = "Already picked up. Record any payment on the invoice.";
export const PICKUP_INVOICE_MISSING_COPY =
  "The order may be picked up, but its invoice isn't ready yet. Retry to finish.";
/** B1659 (box 3): the hand-over refused because the invoice is missing order lines; nothing was charged or sent. */
export const PICKUP_INVOICE_OUT_OF_STEP_COPY =
  "The invoice doesn't match this order. Nothing was charged or sent. Open the invoice to fix it, then complete the pickup.";
export const PICKUP_WALK_IN_CREDIT_COPY =
  "This walk-in has open credit. Resolve it on the customer before handing over.";

/** The API error code of a failed pickup-complete call, if any. */
export function pickupErrorCode(err: unknown): string | undefined {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return typeof code === "string" ? code : undefined;
}

/** Fixed copy by error code; the server's own message is never shown. `complete`: opened from "Complete at counter". */
export function pickupCompleteErrorCopy(
  err: unknown,
  balanceDue?: number,
  complete = false,
): string {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  // I-120: the refusals before any write (the shared copy), then complete mode's own words for the shared lines
  const refused = counterCompleteRefusalCopy(res?.data, formatReceiptMoney);
  if (refused) return refused;
  if (complete && res?.data?.code === API_ERROR_CODES.PICKUP_NOT_READY)
    return COMPLETE_MODE_ERROR_COPY.notReady;
  if (complete && res?.data?.code === API_ERROR_CODES.PICKUP_KEY_CONFLICT)
    return COMPLETE_MODE_ERROR_COPY.keyConflict;
  if (res?.data?.code === API_ERROR_CODES.PICKUP_PAYMENT_REQUIRED)
    return PICKUP_PAYMENT_REQUIRED_COPY;
  if (res?.data?.code === API_ERROR_CODES.COUNTER_TENDER_SHORT) return PICKUP_TENDER_SHORT_COPY;
  if (res?.data?.code === API_ERROR_CODES.PICKUP_KEY_CONFLICT) return PICKUP_KEY_CONFLICT_COPY;
  if (res?.data?.code === API_ERROR_CODES.PICKUP_INVOICE_MISSING)
    return PICKUP_INVOICE_MISSING_COPY;
  if (res?.data?.code === API_ERROR_CODES.WALK_IN_OPEN_CREDIT) return PICKUP_WALK_IN_CREDIT_COPY;
  if (res?.data?.code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW)
    return complete
      ? PICKUP_INVOICE_OUT_OF_STEP_COPY.replace("complete the pickup", "complete the order")
      : PICKUP_INVOICE_OUT_OF_STEP_COPY;
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED)
    return balanceDue !== undefined && balanceDue > 0
      ? pickupDayClosedCopy(balanceDue)
      : PICKUP_DAY_CLOSED_COPY;
  if (res?.data?.code === API_ERROR_CODES.PICKUP_NOT_READY) return PICKUP_NOT_READY_COPY;
  if (res?.data?.code === API_ERROR_CODES.PICKUP_ONLY) return PICKUP_ONLY_COPY;
  if (res?.data?.code === API_ERROR_CODES.WALK_IN_NO_ACCOUNT)
    return PAYMENT_PROBLEM_COPY.WALK_IN_ON_ACCOUNT;
  if (res?.data?.code === API_ERROR_CODES.COUNTER_CHECK_NUMBER_REQUIRED)
    return PAYMENT_PROBLEM_COPY.CHECK_NUMBER_REQUIRED;
  if (res?.data?.code === API_ERROR_CODES.COUNTER_CHECK_POSTDATED)
    return COUNTER_CHECK_POSTDATED_COPY;
  return complete ? COMPLETE_MODE_ERROR_COPY.generic : PICKUP_GENERIC_COPY;
}

/**
 * The ONE held attempt (Idempotency-Key + body + the cart the clerk rang), kept in sessionStorage while its outcome is
 * UNKNOWN so leaving the screen and coming back restores the locked sale with the same key. Per tab; every access is guarded.
 */
export const HELD_ATTEMPT_KEY = "rf.counterSale.heldAttempt";
export interface HeldAttemptSnapshot {
  key: string;
  dto: unknown;
  next: boolean;
  estimate: { total: number; change: number };
  lines: unknown[];
  customer: unknown;
  method: string;
  tendered: string;
  reference: string;
  /** a check's typed date, so a restored held sale shows it (the retry sends the dto's own) */
  checkDate?: string;
}
/** Shown with the Discard button: the unreadable held sale may already have been written. */
export const COUNTER_DISCARD_COPY =
  "The previous sale may have gone through. Check recent sales before ringing it again.";
/** The storage key for one signed-in tenant + user, or null when either is unknown (then nothing is stored or restored). */
export function heldAttemptKey(tenant?: string | null, userId?: string | null): string | null {
  return tenant && userId ? `${HELD_ATTEMPT_KEY}:${tenant}:${userId}` : null;
}
// The two shape checks live in @routeflow/pricing (the park contract shares them with the API); re-exported so every caller
// of the held-attempt snapshot keeps importing them from here.
export { validLine, validCustomer } from "@routeflow/pricing";
/**
 * The held attempt, null when none is stored, or "corrupt" when something IS stored but is not a valid attempt: the payload is
 * dropped and the caller must keep the sale LOCKED as "outcome unknown" (never silently unlock: a sale may have been written).
 */
export function readHeldAttempt(storeKey: string | null): HeldAttemptSnapshot | "corrupt" | null {
  if (!storeKey) return null;
  try {
    const raw = window.sessionStorage.getItem(storeKey);
    if (!raw) return null;
    let ok = false;
    let v: Partial<HeldAttemptSnapshot> | null = null;
    try {
      v = JSON.parse(raw) as Partial<HeldAttemptSnapshot> | null;
      ok =
        !!v &&
        typeof v.key === "string" &&
        !!v.key &&
        !!v.dto &&
        typeof v.dto === "object" &&
        Array.isArray(v.lines) &&
        v.lines.every(validLine) &&
        typeof v.method === "string" &&
        validCustomer(v.customer);
    } catch {
      ok = false;
    }
    if (ok) return v as HeldAttemptSnapshot;
    // Keep a payload-free marker (never delete): a reload must stay LOCKED until the cashier discards.
    try {
      window.sessionStorage.setItem(storeKey, JSON.stringify({ state: "unknown" }));
    } catch {
      // The marker could not be written: the invalid payload is still stored, so a reload reads it
      // as corrupt again. Never fall through to null (that would unlock the till).
    }
    return "corrupt";
  } catch {
    return null;
  }
}
export function writeHeldAttempt(storeKey: string | null, snap: HeldAttemptSnapshot): void {
  if (!storeKey) return;
  try {
    // Only what the till re-renders: never the customer's email, phone, address or any other field.
    const c = snap.customer as Record<string, unknown> | null | undefined;
    const customer = c
      ? Object.fromEntries(
          (["id", "businessName", "pricingTier", "fulfillPath", "isTaxExempt"] as const)
            .filter((k) => c[k] !== undefined)
            .map((k) => [k, c[k]]),
        )
      : null;
    window.sessionStorage.setItem(storeKey, JSON.stringify({ ...snap, customer }));
  } catch {
    /* storage unavailable: the attempt is still held in memory */
  }
}
export function clearHeldAttempt(storeKey: string | null): void {
  if (!storeKey) return;
  try {
    window.sessionStorage.removeItem(storeKey);
  } catch {
    /* nothing to clear */
  }
}

/** Pickup codes the pickup dialog answers with its own fixed copy: the global error toast stays quiet for these. */
const PICKUP_HANDLED_CODES: ReadonlySet<string> = new Set([
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW, // B1659: the dialog's own sentence + its Open invoice link; no second generic toast
  API_ERROR_CODES.PICKUP_PAYMENT_REQUIRED,
  API_ERROR_CODES.COUNTER_TENDER_SHORT,
  API_ERROR_CODES.PICKUP_KEY_CONFLICT,
  API_ERROR_CODES.PICKUP_INVOICE_MISSING,
  API_ERROR_CODES.WALK_IN_OPEN_CREDIT,
  API_ERROR_CODES.WALK_IN_NO_ACCOUNT,
  API_ERROR_CODES.COUNTER_CHECK_NUMBER_REQUIRED,
  API_ERROR_CODES.PICKUP_NOT_READY,
  API_ERROR_CODES.PICKUP_ONLY,
  API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED,
  API_ERROR_CODES.COUNTER_COMPLETE_DAY_CLOSED,
  API_ERROR_CODES.COUNTER_CHECK_POSTDATED,
  // W-778: the Complete-at-counter refusals are the dialog's own copy too (one message per refusal, never also the generic 409 toast)
  API_ERROR_CODES.COUNTER_COMPLETE_SHIPPED,
  API_ERROR_CODES.COUNTER_COMPLETE_ON_RUN,
  API_ERROR_CODES.COUNTER_COMPLETE_STOP_STARTED,
  API_ERROR_CODES.COUNTER_COMPLETE_DAY_CLOSED,
  API_ERROR_CODES.COUNTER_COMPLETE_UNAVAILABLE,
  API_ERROR_CODES.ORDER_ON_ACTIVE_RUN,
  API_ERROR_CODES.ORDER_RUN_LINK_CHANGED,
]);
/**
 * W-778: refusals no retry from this dialog can fix (nothing was written). The dialog shows only Close (or Reload) and locks
 * the tender controls, so nothing looks ready to retry. COUNTER_COMPLETE_ON_RUN is not here: the clerk can confirm it.
 */
export const COMPLETE_HARD_REFUSAL_CODES: ReadonlySet<string> = new Set([
  API_ERROR_CODES.COUNTER_COMPLETE_SHIPPED,
  API_ERROR_CODES.COUNTER_COMPLETE_STOP_STARTED,
  API_ERROR_CODES.COUNTER_COMPLETE_DAY_CLOSED,
  API_ERROR_CODES.COUNTER_COMPLETE_UNAVAILABLE,
  API_ERROR_CODES.ORDER_ON_ACTIVE_RUN,
  API_ERROR_CODES.ORDER_RUN_LINK_CHANGED,
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW, // B1659: fixed on the invoice page, never from here
]);
/** Counter-sale codes the till answers with its own fixed copy (counterSaleErrorCopy): the global error toast stays quiet. */
const COUNTER_SALE_HANDLED_CODES: ReadonlySet<string> = new Set([
  ...ORDER_DATE_REFUSAL_CODES,
  API_ERROR_CODES.COUNTER_CHECK_POSTDATED,
  API_ERROR_CODES.COUNTER_TENDER_SHORT,
]);
export function isCounterSaleHandledError(err: unknown): boolean {
  const code = pickupErrorCode(err);
  return code !== undefined && COUNTER_SALE_HANDLED_CODES.has(code);
}
export function isPickupHandledError(err: unknown): boolean {
  const code = pickupErrorCode(err);
  return code !== undefined && PICKUP_HANDLED_CODES.has(code);
}

/**
 * The Idempotency-Key of a pickup whose outcome is UNKNOWN, kept in sessionStorage (per tab) so a reload of the order page
 * retries with the SAME key. Scoped to tenant + user + order; every access is guarded and the value is validated on read.
 */
export const HELD_PICKUP_KEY = "rf.pickup.heldKey";
export function heldPickupStoreKey(
  tenant?: string | null,
  userId?: string | null,
  orderId?: string | null,
): string | null {
  return tenant && userId && orderId ? `${HELD_PICKUP_KEY}:${tenant}:${userId}:${orderId}` : null;
}
/** W-3600: the invoice email's answer is held with the key, so a retry after a reload never emails what was turned off. */
export type HeldPickup = { key: string; emailInvoice?: boolean };
export function readHeldPickupKey(storeKey: string | null): HeldPickup | null {
  if (!storeKey) return null;
  try {
    const raw = window.sessionStorage.getItem(storeKey);
    if (!raw) return null;
    const v = JSON.parse(raw) as { key?: unknown; emailInvoice?: unknown } | null;
    if (v && typeof v.key === "string" && v.key.length > 0 && v.key.length <= 200)
      return {
        key: v.key,
        ...(typeof v.emailInvoice === "boolean" && { emailInvoice: v.emailInvoice }),
      };
    window.sessionStorage.removeItem(storeKey);
    return null;
  } catch {
    return null;
  }
}
export function writeHeldPickupKey(storeKey: string | null, held: HeldPickup): void {
  if (!storeKey) return;
  try {
    window.sessionStorage.setItem(storeKey, JSON.stringify(held));
  } catch {
    /* storage unavailable: the key is still held in memory */
  }
}
export function clearHeldPickupKey(storeKey: string | null): void {
  if (!storeKey) return;
  try {
    window.sessionStorage.removeItem(storeKey);
  } catch {
    /* nothing to clear */
  }
}
