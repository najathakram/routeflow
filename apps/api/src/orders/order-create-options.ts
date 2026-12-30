import { BadRequestException } from "@nestjs/common";
import type { FulfillPath } from "@prisma/client";
import type { OfflineQuote } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { SourceLines } from "./source-line";
import type { OrderItemAuthorChannel } from "./line-author-channel";

/** What `beforeWrite` receives: create()'s own server-priced figures (B1209 `total`; SA-1172 K1 adds the rest). */
export interface PricedForWrite {
  total: number;
  subtotal: number;
  tax: number;
  categoryTax: number;
  isTaxExempt: boolean;
}

/** The ORIGINAL order a replay hands back (create()'s replay lookup includes its lines). */
export interface ReplayedOrder {
  id: string;
  status?: string;
  counterSale?: boolean;
  /** W-1188: the stored business day (midnight UTC), null when the sale was not dated. */
  orderDate?: Date | string | null;
  lineItems?: ReadonlyArray<{
    productId?: string | null;
    position?: number | null;
    status?: string | null;
    unitPrice?: unknown;
    overriddenBy?: string | null;
    /** SA-1040 B4a: the stored unit of a unit line (a Case); null on a pack line. */
    unitLabel?: string | null;
  }> | null;
}

/** SA-1047: the request lines as the replay compare saw them (a pack-resolving unit line comes back with `unitLabel` null). */
export type ReplayedCart = ReadonlyArray<{
  productId?: string | null;
  unitLabel?: string | null;
  unitPrice?: number | null;
}> | null;

/**
 * SA-1124: the internal form of a staff `offline` create (offline/offline-create.ts). ONLY the controller builds it, after
 * its role and quote checks; the service never reads `dto.offline`.
 */
export interface OfflineCreateOption {
  /** What the device showed (the controller proved its lines index into `items`). Display evidence for the drift flag. */
  quote: OfflineQuote;
  /** Device time (display only); null when the device sent none. */
  createdAt: Date | null;
  /** The customer's open DRAFT/PENDING order the controller found (never merged into); null when none. */
  openOrderId: string | null;
}

/**
 * `OrdersService.create`'s third argument. Every field is INTERNAL (never a request DTO field).
 *  - `fulfillPath` (SA-655): PICKUP is not a writable DTO value (writable-fulfill-paths.ts), so a counter
 *    sale can only arrive here. It beats `dto.fulfillPath` and the customer default.
 *  - `counterSale` (SA-672e): persisted as Order.counterSale; ONLY the counter-sale POST sets it, and GET
 *    by-key matches on it.
 *  - `onReplay` (SA-655): called with the ORIGINAL order from both Idempotency-Key replay exits (the
 *    pre-check and the concurrent-race P2002), so a caller that chains more writes after create() knows
 *    it is resuming, not creating. The key lookup itself does NOT filter on Order.counterSale (keys are
 *    client UUIDs per tenant, a pre-existing property), so the counter POST's onReplay guard is what
 *    refuses a key that belongs to an ordinary staff/buyer order. Existing callers pass neither.
 *  - `priceEditAllowed` (POS-5): ONLY the counter sale sets it, to `mayEditPrice(role, <the operator's denied groups>)`. `false` refuses a line
 *    that WOULD be a real staff price override (DISCOUNTED / MANUAL, judged against the server's own tier price)
 *    with 403 PRICE_EDIT_NOT_PERMITTED, before anything is written; a typed price within 1/2 cent of the server's
 *    is no override and passes. `undefined` (every other caller) and `true` change nothing.
 *  - `beforeWrite` (B1209): called with the SERVER-computed order total right after pricing and before any
 *    stock lock or transaction (never on a replay, never for a draft); a throw refuses with nothing written.
 *  - `creditPaidNow` (S1, C42): ONLY the counter sale sets it: given the SERVER total, how much is paid at the till
 *    by this request's tender (`clearedTenderNow`). The B585 credit gate then judges `total - paid` (what stays owed),
 *    not the whole total. Absent (every other caller) = the whole total, unchanged.
 *  - `offline` (SA-1124): the staff offline create; the three gates turn into a saved DRAFT plus flags, price drift and an
 *    open order are flagged, and a resend of a key whose first press was saved as a DRAFT still replays.
 *  - `internalCustomerDraft` (F1 ii): INTERNAL only, never a DTO field. create() refuses a DRAFT from a CUSTOMER
 *    principal (ORDER_DRAFT_STAFF_ONLY); the one caller that drafts under the buyer pseudo-user on purpose is the
 *    not-on-truck change-request approval (a next-delivery draft), which sets this.
 */
export interface CreateOrderOptions {
  skipAutoMerge?: boolean;
  /** W-762 / SA-923: created apart from a discounted merge target this once; `skipAutoMerge` is NOT persisted. */
  separateOnce?: boolean;
  internalCustomerDraft?: boolean;
  allowArchived?: boolean;
  /** INTERNAL, only the buyer's cart and staff's Merge whose day's order refused its license: the waiting order it would have joined before days were kept apart (W-3578). It is judged as a change to that order. */
  besideOrder?: { id: string; lineItems: ReadonlyArray<{ productId: string | null }> };
  sourceLines?: SourceLines;
  fulfillPath?: FulfillPath;
  counterSale?: boolean;
  /** IF-1S.7 7b: the order begins as an invoice-first draft; create() writes its origin marker (audit row) in its own transaction. Only the draft wrapper sets it; never a DTO field. */
  invoiceFirstDraft?: true;
  /** W-2860: with `invoiceFirstDraft`, the sale was saved as "deliver later" (PENDING, its goods out of stock). */
  deliverLater?: true;
  /**
   * The author marker every line of this create() is stamped with, instead of the acting principal's. Only the
   * not-on-truck change-request rollover sets it: its draft is created as the buyer pseudo-user, but the line is the
   * REQUESTER's (SA ruling #3418). Never a DTO field.
   */
  lineAuthor?: OrderItemAuthorChannel;
  priceEditAllowed?: boolean;
  onReplay?: (order: ReplayedOrder, cart?: ReplayedCart) => void;
  /** W-3296: a keyed sale. A cancelled order then answers "voided" before the carts are compared: its lines are all cancelled. */
  saleReplay?: true;
  beforeWrite?: (priced: PricedForWrite) => void | Promise<void>;
  /**
   * SA-1172 K2: the buyer cart quote (order-quote.ts is the ONLY setter; never a DTO field). create() prices as for a
   * real order, hands the figures to `beforeWrite` (which throws the quote's private sentinel), and skips the SA-982
   * line census. A fence right after the hook refuses if the hook ever does not throw, so a quote writes nothing.
   */
  quote?: true;
  creditPaidNow?: (total: number) => number;
  offline?: OfflineCreateOption;
}

/**
 * F1(ii): a CUSTOMER principal never starts a DRAFT order. A draft skips the selling-restrictions check until it
 * is promoted, so a buyer-started one would be judged only at the promoter's channel. Called FIRST in
 * `OrdersService.create`, the choke point no caller (controller, buyer module, internal caller) can go around.
 * The buyer DTO already forbids `status: DRAFT`; the two internal callers that draft under the buyer pseudo-user
 * on purpose (the change-request approval; a cart refused beside a draft, W-3578) pass `internalCustomerDraft`.
 */
export function assertCustomerMayNotDraft(
  status: string | null | undefined,
  role: string | null | undefined,
  options: CreateOrderOptions,
): void {
  if (status !== "DRAFT" || role !== "CUSTOMER" || options.internalCustomerDraft) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.ORDER_DRAFT_STAFF_ONLY,
    message: "Only staff can save an order as a draft.",
  });
}
