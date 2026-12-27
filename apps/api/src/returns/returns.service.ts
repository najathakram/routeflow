import { billedAtSoldSize } from "../products/billed-at-sold-size";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";

// PR-1c: exported so InlineReturnsService (inline-returns.service.ts) shares the SAME
// reason set and restock default instead of a second hand-typed copy (L-072-class risk) —
// the values/text stay byte-identical, so returns-restock-parity.spec.ts's scan of this
// exact declaration (it matches from `const NO_RESTOCK_REASONS` onward, `export` prefix and
// all) still passes unchanged.
export const VALID_RETURN_REASONS = [
  "DAMAGED",
  "WRONG_ITEM",
  "CUSTOMER_REFUSED",
  "QUALITY_ISSUE",
  "EXCESS_ORDER",
] as const;

// Reasons where the returned goods are physically unsellable never restock by
// default; the rest go back into stock unless the caller says otherwise.
export const NO_RESTOCK_REASONS = new Set(["DAMAGED", "QUALITY_ISSUE"]);
import {
  LINE_NAME_PRODUCT_SELECT,
  ORDER_LINE_NAME_SELECT,
  dropForeignParents,
  lineDisplayName,
} from "../invoices/invoice-line-name";
import { numberYear } from "../common/number-year";
import { SYSTEM_RECORDER } from "../invoices/payment-row-writer";
import { MovementType, Prisma } from "@prisma/client";
import { lockProductsForStock } from "../common/product-locks";
import { applyStockMovements } from "../inventory/stock-movements";
import type { UnbilledReturnItem } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService, type FiledPeriod } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { lockOrderRow } from "../credit-notes/credit-note-locks";
import { assertCreditCustomerNotWalkIn } from "../credit-notes/walk-in-credit-guard";
import { creditNoteRemaining } from "../customers/available-credit";
import {
  addCredits,
  toHeadroomLine,
  loadLineCredits,
  loadOrderPool,
  loadOrderRefundRoom,
  orderRoomRefusal,
  piecesPerQtyOf,
  pooledRefundRefusal,
  type HeadroomLine,
  type LineCredit,
  type OrderPool,
  type RefundItem,
} from "../credit-notes/line-credit-headroom";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isLockUnavailableError } from "../common/db-locks";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import {
  INLINE_REFUND_AUDIT_ACTION,
  INLINE_STORE_CREDIT_AUDIT_ACTION,
} from "./inline-return-refund";
import {
  EXTERNAL_REFUND_METHOD,
  isRefundPending,
  loadInvoiceRefundState,
  lockRefundInvoices,
  lockRefundOrders,
  refundSourcesRefusal,
  resolveRefundInvoiceIds,
  type RefundTender,
} from "./inline-return-refund";
import { assertCashRefundWithinCap } from "./cash-refund-cap";
import {
  NOTHING_CREDITABLE_MESSAGE,
  REFUND_LOCK_TIMEOUT_MS,
  REFUND_TX_TIMEOUT_MS,
  isTransactionExpired,
  isNothingBilledRefusal,
  pricedNothingBilled,
  REFUND_ALREADY_RESOLVED_MESSAGE,
  refundAlreadyResolved,
  refundBasisChanged,
  refundBusy,
  refundClaimWhere,
} from "./standard-refund-claim";
import {
  dbClockNow,
  lockCounterClose,
  tillRegisterOfSale,
  tillRegisterStampedUnderLock,
} from "./counter-close-lock";
import { assertCounterWindowOpen } from "./counter-close-window";
import { refundTenderData, refundTenderOfColumn } from "./refund-tender";
import { roundMoney, scaleFrozenSplit, unitWords } from "@routeflow/pricing";
import type { ProcessRefundDto } from "./dto/process-refund.dto";
import { CREDIT_SOURCE_EXCLUDED, OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import type { RefundCreditApplied } from "@routeflow/types";
import { IdempotencyService } from "../common/idempotency.service";
import { NumberingService } from "../import/numbering.service";
import {
  PACK_LINE_SELECT,
  capBasis,
  leftAtTheDoor,
  returnedPiecesByLine,
  returnedPiecesByProduct,
  shippedQtyOf,
  soldQtyForProduct,
  returnPricingAxis,
  standardPackBases,
  standardPackBasesForOrders,
  standardReturnPieces,
  bookedOutByProduct,
  shelfGapByProduct,
  shelfPiecesOf,
  type ReturnedCount,
} from "./returns-pieces.util";
import {
  assertLineCaps,
  groupInvoiceItems,
  lineOfItem,
  nameUnnamedLines,
  refundGroups,
  returnGroupKey,
  resolveLineItems,
  withLines,
} from "./return-line-items";
import { restockReturnItems } from "./returns-restock.util";
import { boxIntrosOf, introsAfter, packFactor, type BoxIntro } from "../products/pack-intro-undo";
import {
  NO_SPLIT,
  addSplit,
  billedLinesOf,
  priceProductSlice,
  refundSourceInvoice,
  refundTaxOpts,
  splitOfItems,
  splitTotal,
  toRefundableInvoice,
  type RefundSplit,
} from "./standard-refund-pricing";
import {
  basisKeyOf,
  noLiveLineProducts,
  standardRestockResolver,
  type ProductPackBasis,
  packCleared,
} from "./returns-restock-pieces";
import { ledgerDocumentTargets, lockLedgerDocumentRows } from "../regulated/ledger-locks";
import { lockReturnCustomer } from "./return-customer-lock";
import { deliveredBasisByLine } from "../invoices/delivered-basis-by-line";
import {
  billedPart,
  takesNeverBilledFirst,
  neverDeliveredMessage,
  splitReturnItems,
  overDeliveryLeft,
} from "./never-billed-split";
import {
  freezeFromGap,
  gapFactorOf,
  readNeverBilledGap,
  unbilledFirstItems,
  neverBilledOwnLines,
} from "./never-billed-gap";
import { NO_PRIOR_BILLED, priorBilledOnOrder, type PriorBilled } from "./prior-billed";
import {
  CHARGE_ITEM_SELECT,
  chargedByProductOf,
  droppedReturnable,
  returnableProducts,
  type DroppedFigure,
} from "./returns-returnable";
import { openNeverInvoicedPool, takeFromPool } from "./never-invoiced-pool";

/** The order-line columns `create()` reads: the pack evidence the piece-axis cap reads (SA-158), price, and the line's name. */
const RETURN_CREATE_LINE_SELECT = {
  ...PACK_LINE_SELECT,
  unitPrice: true,
  subtotal: true,
  name: true,
  product: { select: { unitsPerBox: true, ...LINE_NAME_PRODUCT_SELECT } }, // R-920 MINOR 2: a catalog line stores no name of its own; W-2424: nor its family's
} as const;

/**
 * B1531: a product's name for a message the office reads, from the order lines already read (no query): the catalog name,
 * else the line's own (R-920 MINOR 2: `OrderItem.name` is null on a catalog line). Never a product id.
 */
export const lineNameOf = (lines: any[] | undefined, productId: string): string => {
  const mine = (lines ?? []).filter((l) => l.productId === productId);
  const live = mine.find((l) => l.product?.name);
  return (live ? lineDisplayName(live) : null) ?? mine.find((l) => l.name)?.name ?? "This product";
};

/**
 * B1531b: the create cap of a product with no live line, in pieces (`droppedReturnable`), with the box-2 words naming the
 * product. Beyond what is returnable: the part a creditable invoice charges is 409 RETURN_DROPPED_PART_BILLED (a credit note
 * takes it back), anything more is the over-limit 400. `used` carries what earlier items of this payload took.
 */
function capDroppedItem(f: DroppedFigure, qty: number, used: Map<string, number>, name: string) {
  const unresolved = (message: string) =>
    new ConflictException({ code: API_ERROR_CODES.RETURN_BASIS_UNRESOLVED, message });
  if (f.unresolvedReason === "NO_STOCK_RECORD")
    throw unresolved(
      `${name} was not taken from stock on this order, so there is nothing to put back. If it is on the shelf, adjust stock in Inventory.`,
    );
  if (f.unresolvedReason)
    throw unresolved(
      `${name}: Can't be returned here. This product is sold in boxes, and the order no longer shows how it was counted.`,
    );
  const taken = used.get(f.productId) ?? 0;
  const left = Math.max(0, Math.round((f.returnablePieces - taken) * 1000) / 1000);
  if (qty > left + 1e-6) {
    if (f.charged > 1e-6 && qty <= left + f.charged + 1e-6)
      throw new ConflictException({
        code: API_ERROR_CODES.RETURN_DROPPED_PART_BILLED,
        message: `${name}: ${Math.round(f.charged * 1000) / 1000} of these were billed. Record them with a credit memo.`,
      });
    throw new BadRequestException(
      `${name}: you can return up to ${left} pcs. That is what left on this order and has not come back yet.`,
    );
  }
  used.set(f.productId, taken + qty);
}

/** B1458: the billed part of each item, an item with none left out (`splitReturnItems(...).billed`). */
const billedItemsOf = (items: any[]): any[] => splitReturnItems(items ?? []).billed;

/** M6/§2.3: every standard-path method refuses an INLINE-kind return — it has its own
 * endpoints and state machine (PR-1c/1d). Thrown the moment a `kind` is known to be INLINE. */
const INLINE_RETURN_USE_INLINE_ENDPOINTS = API_ERROR_CODES.INLINE_RETURN_USE_INLINE_ENDPOINTS;

/**
 * SA-840 A-2: the ONE pricing that reads no credits. `findAll` prices a whole list page and must never issue a per-row query
 * (G6), so its estimate is priced as if every line were uncredited: exact for a line with no prior credit, an upper bound
 * otherwise. Every other `priceReturn` caller passes what `creditsForPricing` read.
 */
const NO_CREDITS: ReadonlyMap<string, LineCredit> = new Map();
/** R-738: the Return a set of its own ReturnItem rows belongs to (the refund paths hand in the items, never the row). */
const ownReturnIdOf = (items: readonly any[]): string | undefined =>
  items.find((it) => typeof it?.returnId === "string")?.returnId;
/** Amendment 2 rule 6: the never-invoiced pool is used up by earlier refunds. The return stays RECEIVED (B959 precedent). */
const ALREADY_REFUNDED_MESSAGE =
  "Earlier refunds on this order already cover these items, so there is nothing left to refund. " +
  "Leave the return as received: the goods stay in stock and nothing more is owed.";
const alreadyRefundedRefusal = () =>
  new BadRequestException({
    code: API_ERROR_CODES.RETURN_ALREADY_REFUNDED,
    message: ALREADY_REFUNDED_MESSAGE,
  });
const isAlreadyRefundedRefusal = (err: unknown): boolean =>
  ((err as { getResponse?: () => any } | null)?.getResponse?.() as { code?: unknown } | undefined)
    ?.code === API_ERROR_CODES.RETURN_ALREADY_REFUNDED;

/**
 * SA-840: the invoice columns `refundableLineShare` prices from, spread into ALL THREE reads that feed the pricer
 * (processRefund, findAll, findOne) so a refund, its list estimate and its detail estimate can never disagree.
 */
const INVOICE_TAX_SELECT = { taxAmount: true, discount: true } as const;
const INVOICE_ITEM_TAX_SELECT = {
  taxRate: true,
  categoryTaxAmount: true,
  systemKind: true,
  description: true,
} as const;

/** SA-737: the return read (before the locks, and again under them) that the refund basis is priced from. */
const REFUND_RETURN_INCLUDE = {
  items: true,
  order: {
    select: {
      // `id` feeds the order-scoped headroom aggregate in billedBasisFor.
      id: true,
      orderNumber: true,
      // SA-740r2 item 6: a counter order's refund takes the counter-close lock on its register
      counterSale: true,
      registerKey: true,
      // W-829: a Store pickup sale handed over at a till (stamped register) is a till sale too
      fulfillPath: true,
      // F08 B53: the creditable/VOID decision must be made IN CODE
      // (billedBasisFor), never as a DB-level status filter here — excluding
      // VOID/WRITTEN_OFF at the query makes a VOID-only order indistinguishable
      // from a never-invoiced order (both come back with zero rows), which
      // would silently take the legacy order-line fallback instead of refusing.
      // Fetch every invoice with enough to price + rank it.
      invoices: {
        select: {
          id: true,
          // The remaining-room refusal below names this invoice to the operator
          // (billedBasisFor → the toast description), so the HUMAN number has to
          // travel with the row: without it the message degrades to a raw UUID.
          invoiceNumber: true,
          status: true,
          total: true,
          ...INVOICE_TAX_SELECT,
          createdAt: true,
          items: {
            select: {
              id: true,
              orderItemId: true,
              productId: true,
              qty: true,
              subtotal: true,
              ...INVOICE_ITEM_TAX_SELECT,
              boxes: true,
              unitsPerBox: true,
              pieces: true,
              product: { select: { unitsPerBox: true } },
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }], // deterministic fill order (SA-628)
          },
        },
      },
      lineItems: {
        select: {
          ...PACK_LINE_SELECT, // B965: the pack evidence the mixed-unit gate reads (id, split, unit label, product pack)
          unitPrice: true,
          subtotal: true,
        },
      },
    },
  },
} as const satisfies Prisma.ReturnInclude;

/** The shape `create` returns — reused to type a replayed (idempotent) result. */
type CreatedReturn = Prisma.ReturnGetPayload<{ include: { items: true } }>;

/** The priced refund of a STANDARD return (`billedBasisFor` / `externalRefundBasis`), as the claim and the mint read it. */
type RefundBasis = {
  amount: number;
  invoiceId?: string;
  otherInvoiceIds?: string[];
  items?: RefundItem[];
  pooledRefund?: Array<{ productId: string; orderItemId: string | null; qty: number }>;
  unbilledItems?: UnbilledReturnItem[];
  refusal?: string;
  /** B1458: every returned piece was never billed, so the 0.00 is the real answer (a cash refund skips the paid-in-full gate). */
  neverBilledOnly?: boolean;
  /** SA-840: net / tax / category tax of the refund, frozen on the Return in the claim; `amount` is their total. */
  split?: RefundSplit;
};

/** F08 B166/B75: options object for `findAll`/`findAllForUser` — `search` narrows by
 * return/order number or customer name; everything else is unchanged filtering. */
export interface FindAllReturnsOptions {
  orderId?: string;
  customerId?: string;
  /** B221: scopes to returns on orders assigned to this driver's route run. */
  driverId?: string;
  status?: string;
  reason?: string;
  search?: string;
  /** #2406: STANDARD (default, unchanged list) | INLINE | ALL (no kind filter). Validated by
   * the controller's whitelist before it ever reaches here. */
  kind?: "STANDARD" | "INLINE" | "ALL";
  /** SA-727b: only INLINE returns captured for a REFUND whose refund is not recorded yet (RECEIVED, EXTERNAL_REFUND stored,
   * refundedAt null, no credit note). Overrides `kind` and `status`. */
  pendingRefund?: boolean;
  /** SA-1060 PR-1: only returns held for one of these reasons (the controller whitelists them). */
  holdReason?: string[];
  page?: number;
  limit?: number;
}

/** The two reads `refundActorName` makes, typed by what it uses. */
interface RefundActorDb {
  auditLog: { findFirst(args: unknown): Promise<{ userId: string | null } | null> };
  user: {
    findFirst(args: unknown): Promise<{ username: string | null; deletedAt: Date | null } | null>;
  };
}

/** SA-1101 §2.5: DELIVERED is returnable by anyone who may return; REFUSED only by staff (how refused goods go back to stock). */
export function isReturnable(status: string, userRole: string | undefined | null): boolean {
  return (
    status === "DELIVERED" || (status === "REFUSED" && userRole != null && userRole !== "CUSTOMER")
  );
}

/**
 * SA-1553: the refusals `applyToInvoice` gives for a reason the refund expects (the source became paid, void or forgiven, the note
 * was spent by a racing apply or expired, nothing is owed, or the order has an open price review). A refund that meets one keeps
 * its credit as store credit and logs a warning; any other failure logs an error. Neither fails the refund.
 */
const REFUND_APPLY_EXPECTED_REFUSALS: ReadonlySet<string> = new Set([
  API_ERROR_CODES.CREDIT_NOTE_NOT_APPLICABLE,
  API_ERROR_CODES.CREDIT_NOTE_INVOICE_NOT_APPLICABLE,
  API_ERROR_CODES.CREDIT_NOTE_NOTHING_TO_APPLY,
  API_ERROR_CODES.CREDIT_NOTE_EXPIRED,
  API_ERROR_CODES.ORDER_REVIEW_REQUIRED,
]);

@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: RouteFlowGateway,
    private readonly ledger: RegulatedLedgerService,
    private readonly creditNotes: CreditNotesService,
    private readonly numbering: NumberingService,
    // Provided by the @Global CommonModule in every running app. Declared
    // @Optional so the four existing ReturnsService spec suites (which predate
    // it and provide no mock) still resolve; a request carrying no
    // Idempotency-Key never touches it, which is the no-header regression pin.
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  private readonly logger = new Logger(ReturnsService.name);

  // DAMAGED/QUALITY_ISSUE goods are unsellable and must not restock by default;
  // WRONG_ITEM/CUSTOMER_REFUSED/EXCESS_ORDER goods are fine and go back to stock.
  private defaultRestockForReason(reason: string | undefined): boolean {
    return !NO_RESTOCK_REASONS.has(reason ?? "");
  }

  // B353: the last-six-digits-of-Date.now() scheme collided every ~16.7
  // minutes (1e6 ms). RETURN's DocumentNumberType/DEFAULTS entry was seeded
  // for exactly this call (see numbering.service.ts). Runs on the caller's
  // OWN transaction (`opts.tx`) — this is always invoked from inside
  // `create()`'s `tenantTransaction`, and reserving standalone here would be
  // a nested transaction (numbering.service.ts's `reserveNext` doc comment).
  private async generateReturnNumber(tx: Prisma.TransactionClient): Promise<string> {
    const tenantId = this.prisma.getTenantId() ?? undefined;
    const year = await numberYear(tx, tenantId);
    return this.numbering.reserveNext("RETURN", { year, tenantId, tx });
  }

  async create(dto: any, userId: string, userRole?: string, idempotencyKey?: string) {
    if (!VALID_RETURN_REASONS.includes(dto.reason)) {
      throw new BadRequestException(
        `Invalid reason. Must be one of: ${VALID_RETURN_REASONS.join(", ")}`,
      );
    }
    // POST /returns binds `@Body() dto: any`, so nothing validates the payload
    // shape — without this a body with no `items` reached the validation loop
    // below and surfaced as a 500 ("dto.items is not iterable") instead of a 400.
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException("At least one return item is required");
    }

    // F1 (independent review round 1, PR-2): the scope used to be tenant+orderId alone, so two
    // DIFFERENT submitters (two drivers, or a driver and a customer-portal user) reusing the
    // same orderId+client-generated key collided onto one submitter's cached result — scope now
    // also includes the submitting user. The per-ATTEMPT half of F1 (the SAME submitter's own
    // retry-vs-genuinely-new-return distinction) lives in the nonce the caller bakes into the
    // key itself (`apps/mobile/lib/return-submit-key.ts`), not in this scope string. tenantId is
    // a required positional argument on `check`/`save` now (F6), so it can never be folded into
    // a hand-built scope string a caller forgets.
    const idemScopeSuffix = `returns.create:${userId}:${dto.orderId}`;
    const tenantId = this.prisma.getTenantId();

    // Cumulative-qty validation and the create must share one transaction: two
    // concurrent requests previously read the same snapshot, both passed the
    // remaining-qty check, and both committed — over-returning the order and
    // (once each was refunded) paying the customer twice for the same goods.
    const { ret, replayed, order } = await this.prisma.tenantTransaction(async (tx) => {
      // F5 round 2 (N1, independent review round 2, PR-2): check-then-create-then-save is a
      // check-then-act race — two concurrent replays of the same key both miss the check
      // (neither has saved yet) and both create a return. Round 1 closed this with a SEPARATE
      // session-level advisory lock on its own dedicated connection pool; the review judged that
      // pool an unjustified extra failure surface. `acquireLock` instead takes a
      // TRANSACTION-scoped `pg_advisory_xact_lock` on THIS transaction's own connection — no
      // extra connection, auto-released at commit/rollback. `check`/`save` run on this same
      // connection too, so the return row and its idempotency-key cache entry commit or roll
      // back TOGETHER — see idempotency.service.ts's class docstring for the full savepoint
      // reasoning, and for why `acquireLock` itself is the one method here that fails CLOSED.
      //
      // Round 3 (independent review round 3, PR-2): the replay check runs BEFORE the order
      // lookup/DELIVERED/ownership validation below, not after — those checks read MUTABLE
      // order state that can legitimately differ between a submission's first attempt and a
      // later retry (the order's status can change for reasons that have nothing to do with
      // this return, e.g. a separate workflow). A retry must return what was already recorded
      // regardless of the order's CURRENT state, never a 404/400 for state that moved out from
      // under an already-successful attempt.
      if (idempotencyKey && this.idempotency) {
        const lockHash = this.idempotency.hashFor(idempotencyKey, tenantId, idemScopeSuffix);
        await this.idempotency.acquireLock(lockHash, tx);
        const cached = await this.idempotency.check<CreatedReturn>(
          idempotencyKey,
          tenantId,
          idemScopeSuffix,
          tx,
        );
        if (cached) return { ret: cached, replayed: true as const, order: undefined };
      }

      // tx is already tenant-scoped (tenantTransaction wraps it with the same forTenant()
      // extension) — this is the identical read `this.prisma.forTenant().order.findUnique(...)`
      // used to be, just now sharing the lock/check's connection and transaction.
      const order = await tx.order.findUnique({
        where: { id: dto.orderId },
        include: {
          customer: { select: { id: true, businessName: true } },
          // status/position feed returns-pieces.util.ts's CANCELLED exclusion and
          // position-ordered axis pick (fix-round: these were missing, so both were
          // silently no-ops against a real query — see returns-overreturn.spec.ts's
          // CANCELLED-line probe, which only caught this because it mocked fields the
          // real query never selected).
          lineItems: { select: RETURN_CREATE_LINE_SELECT },
          invoices: { select: { id: true } },
        },
      });
      if (!order) throw new NotFoundException("Order not found");
      // SA-1101 §2.5: staff may also record a return on a REFUSED order (how the refused goods go back to stock,
      // SA-1098 A-1). A buyer may not: they get the same message as for any undelivered order.
      if (!isReturnable(order.status, userRole))
        throw new BadRequestException("Returns can only be submitted for delivered orders");

      // Customers can only create returns for their own orders
      if (userRole === "CUSTOMER") {
        const customer = await tx.customer.findFirst({ where: { userId } });
        if (!customer || order.customerId !== customer.id) {
          throw new ForbiddenException("You can only submit returns for your own orders");
        }
      }

      // §5: serialize every return against this CUSTOMER (not just this order) —
      // the (PR-1c/1d) INLINE capture flow shares the same prior-returned accounting
      // (returnedPiecesByProduct) across a customer's orders, so two concurrent
      // returns — one STANDARD, one INLINE, on different orders for the same
      // customer's same product — must not both read the same stale "remaining"
      // snapshot. Placed after the idempotency lock/check and the unlocked order
      // read (source of customerId) above, before the order-row FOR UPDATE below.
      await lockReturnCustomer(
        tx,
        { customerId: order.customerId, tenantId: order.tenantId ?? null },
        this.idempotency,
      );

      // The transaction ALONE does not close the race: tenantTransaction runs at
      // Postgres' default READ COMMITTED, so two concurrent creates would each
      // take a snapshot without the other's uncommitted insert, both pass the
      // remaining-qty check, and both commit. Lock the order row first so they
      // serialize here — mirrors the FOR UPDATE idiom in invoices.service.ts
      // recordPayment() and routes.service.ts dispatch.
      await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${dto.orderId} FOR UPDATE`;
      // SA-1101 A-3 N1: the status read above was taken BEFORE this lock. A Deliver again that committed in between
      // moved the order out of REFUSED, and a return recorded on it now would be restocked on goods that went out again.
      // B1531: the lines too, so every cap below (and the shelf gap) reads them under the lock, not the unlocked read above.
      const lockedStatus = await tx.order.findUnique({
        where: { id: dto.orderId },
        select: {
          status: true,
          customerId: true, // W-1854: a customer move writes Order.customerId under this lock
          lineItems: { select: RETURN_CREATE_LINE_SELECT },
          // B1531b C1: what the invoices charge a product with no live line, read under the lock like the lines
          invoices: { select: { status: true, items: { select: CHARGE_ITEM_SELECT } } },
        },
      });
      if (!lockedStatus || !isReturnable(lockedStatus.status, userRole))
        throw new BadRequestException("Returns can only be submitted for delivered orders");
      // W-1854: the customer was read (and its returns lock taken) BEFORE the Order lock. A move that committed in between
      // left this return on the old customer's books; refuse it, nothing written.
      if (lockedStatus.customerId !== order.customerId)
        throw new ConflictException({
          code: API_ERROR_CODES.ORDER_CUSTOMER_CHANGED,
          message:
            "This order was moved to another customer while you were returning it. Reload and try again.",
        });
      if (lockedStatus.lineItems) order.lineItems = lockedStatus.lineItems;

      // B4/m-6: prior-returned pieces per product, shared with the (PR-1c/1d) INLINE
      // capture flow — sums STANDARD Return rows AND (once they exist) INLINE
      // ReturnItem rows sourced from this order. See returns-pieces.util.ts.
      // SA-158: cap, prior-returned and remaining are all in PIECES; the pack basis is resolved once
      // per order (only ambiguous lines query) and shared, so a mixed or unknown basis refuses (409)
      // before anything is written.
      const packBases = await standardPackBases(tx, dto.orderId, order.lineItems as any);
      const counts: ReturnedCount[] = []; // W-3008: every return as it was counted, this payload's items added as they pass
      const alreadyReturned = await returnedPiecesByProduct(tx, dto.orderId, packBases, counts);
      // B1531: both caps also hold each product's shelf gap (pieces its SALE rows booked out beyond what its lines say), so a
      // draft saved after delivery (which lowers lines to what was billed) never shrinks what may come back below what left
      // the shelf. Read under the Order lock above.
      const bookedOut = await bookedOutByProduct(tx, dto.orderId);
      const shelf = shelfGapByProduct(order.lineItems as any[], bookedOut, packBases);
      // B1531b: a product with NO live line (dropped from the draft) returns in PIECES from its SALE rows, less prior returns,
      // less what any creditable invoice charges for it (the figure the office read lists).
      const dropped = droppedReturnable(
        order.lineItems as any[],
        bookedOut,
        shelf,
        alreadyReturned,
        chargedByProductOf(lockedStatus.invoices),
      );
      const droppedUsed = new Map<string, number>();
      const door = (productId: string, lineId: string | null, sold: number) =>
        leftAtTheDoor(counts, packBases, bookedOut, productId, lineId, sold);
      const took = (i: any, pieces: number | null) =>
        counts.push({
          productId: i.productId,
          lineId: i.sourceOrderItemId ?? null,
          inline: false,
          qty: Number(i.qty),
          pieces,
        });
      // W-3008: what a line can still take, in its own unit
      const leftOn = (line: any): number => {
        const key = basisKeyOf(packBases, line.productId, line.id);
        const cap = capBasis(packBases, key);
        const size = (cap.mode === "pieces" ? cap.factor : cap.size) ?? 1;
        const p = alreadyReturned[key];
        const back = !p ? 0 : "unknown" in p ? p.lineUnits * size + p.inlinePieces : p.pieces;
        const sold = shippedQtyOf(line) * size;
        const atDoor = Math.floor(door(line.productId, line.id, sold) / size + 1e-9);
        return Math.max((sold - back) / size, atDoor);
      };
      const live = lockedStatus.invoices?.filter((i) => !CREDIT_SOURCE_EXCLUDED.includes(i.status));
      const billed = new Set(live?.flatMap((i) => (i.items ?? []).map((it) => it.orderItemId)));
      const lines = order.lineItems as any[];
      const sent = nameUnnamedLines<any>(dto.items, lines, packBases, leftOn, billed);

      // SA-1042 B9b: an item may name its order line. Resolve the line and the count (the stored qty is in the line's own
      // unit, so the pool cap below runs unchanged), then cap each line on its own pieces. Pooled items pass through.
      const lineItems = resolveLineItems(order as any, sent, packBases);
      const resolvedAt = new Map(lineItems.map((r) => [r.index, r]));
      if (lineItems.length)
        assertLineCaps(
          lineItems,
          order as any,
          await returnedPiecesByLine(
            tx,
            [...new Set(lineItems.flatMap((r) => (r.orderItemId ? [r.orderItemId] : [])))],
            packBases,
          ),
          packBases,
          shelf,
          door,
        );
      // SA-1042 A-2: the row's line key is the resolver's, never the DTO's (a legacy single-unit item is pooled: null).
      const items: any[] = sent.map((it: any, i: number) => {
        const r = resolvedAt.get(i);
        return r
          ? { ...it, qty: r.qty, sourceOrderItemId: r.orderItemId }
          : { ...it, sourceOrderItemId: null };
      });

      // Validate return qty does not exceed ordered qty per item (cumulative)
      for (const item of items) {
        if (!item.qty || item.qty <= 0)
          throw new BadRequestException("Return item quantity must be greater than zero");
        // The ITEM-level reason overrides dto.reason when deciding restock below, and
        // defaultRestockForReason treats every string outside NO_RESTOCK_REASONS as
        // sellable — so an unvalidated "damaged" (lower-case) or any typo would restock
        // unsellable goods, which is exactly the B61 defect. The body binds as
        // `@Body() dto: any`, so no class-validator layer catches it: validate here.
        if (item.reason != null && !VALID_RETURN_REASONS.includes(item.reason))
          throw new BadRequestException(
            `Invalid reason for product ${item.productId}. Must be one of: ${VALID_RETURN_REASONS.join(", ")}`,
          );
        // B4/m-6: sold pieces = the SUM of the product's non-CANCELLED lines on this
        // order (not just the first one `.find()` happened to match) — see
        // returns-pieces.util.ts. A product absent from every live line still 400s,
        // matching the pre-fix "not in the original order" behaviour.
        // B1531b (amends SA-158 (a) here only): a product with no live line must say its count is pieces; no other may
        const gone = dropped.get(item.productId);
        if (item.unit != null || gone) {
          if (!gone || item.unit !== "PIECES")
            throw new ConflictException({
              code: API_ERROR_CODES.RETURN_UNIT_REQUIRED,
              message: gone
                ? `${lineNameOf(order.lineItems, item.productId)}: it has no line on this order any more, so send its count in pieces (unit "PIECES").`
                : `${lineNameOf(order.lineItems, item.productId)} is on this order: send its count without a unit.`,
            });
          capDroppedItem(
            gone,
            Number(item.qty),
            droppedUsed,
            lineNameOf(order.lineItems, item.productId),
          );
          continue;
        }
        // W-3008: on a product whose lines share no size, the named line is counted by itself
        const key = basisKeyOf(packBases, item.productId, item.sourceOrderItemId);
        const own =
          key === item.productId
            ? null
            : order.lineItems.find((l: any) => l.id === item.sourceOrderItemId);
        const soldLineUnits = own
          ? shippedQtyOf(own as any)
          : soldQtyForProduct(order as any, item.productId);
        if (soldLineUnits <= 0 && !(shelfPiecesOf(shelf, item.productId) > 0))
          throw new BadRequestException(`Product ${item.productId} was not in the original order`);
        const cap = capBasis(packBases, key); // 409: mixed / no line / half-resolvable
        const prior = alreadyReturned[key];
        if (own || cap.mode === "lineUnit") {
          // B1531: an order that booked this product out, on lines no pack converts, hides any gap a saved draft left. A
          // truck return freezes never-billed pieces from that gap (and would price them as billed), so it is refused, never
          // paid; an office return is billed first and keeps the line-unit cap below.
          const gap = shelf.get(item.productId);
          if (
            gap &&
            "unresolved" in gap &&
            takesNeverBilledFirst({ kind: "STANDARD", capturedRole: userRole })
          )
            throw new ConflictException({
              code: API_ERROR_CODES.RETURN_BASIS_UNRESOLVED,
              message: `${lineNameOf(order.lineItems, item.productId)}: this order's pack for it is not known, so a driver cannot record this return. Ask the office to record it.`,
            });
        }
        if (cap.mode === "lineUnit") {
          // SA-161: a legacy line whose pack cannot be resolved. Typed and sold share the line's own unit,
          // so the cap is exact with no pack (master's arithmetic); nothing is guessed or written. The one
          // honest refusal: a prior INLINE return (pieces) cannot be netted against line units.
          const inlinePieces = prior ? ("unknown" in prior ? prior.inlinePieces : prior.pieces) : 0;
          if (inlinePieces > 0 && !cap.size)
            throw new ConflictException(
              `Product ${item.productId}: cannot reconcile a piece-based return with this line's unit; return it inline instead.`,
            );
          const returnedUnits =
            (prior && "unknown" in prior ? prior.lineUnits : 0) +
            (cap.size ? inlinePieces / cap.size : 0); // W-3008: a known size counts them
          const size = cap.size ?? 1;
          const sold = soldLineUnits + shelfPiecesOf(shelf, item.productId) / size; // B1531: plus the shelf gap
          const atDoor = door(item.productId, own?.id ?? null, sold * size) / size;
          // the shelf gap is the product's: its lines share what is left of what was booked out
          const back = counts.reduce(
            (n, c) => n + (c.productId === item.productId ? (c.pieces ?? 0) : 0),
            0,
          );
          const left = shelfPiecesOf(shelf, item.productId)
            ? ((bookedOut.get(item.productId) ?? 0) - back) / size
            : Infinity;
          const remainingUnits = Math.min(
            left,
            Math.max(sold - returnedUnits, Math.floor(atDoor + 1e-9)),
          );
          took(item, cap.size ? Number(item.qty) * cap.size : null);
          if (Number(item.qty) > remainingUnits)
            throw new BadRequestException(
              `Return qty (${Number(item.qty)}) exceeds remaining returnable qty (${remainingUnits}) for ${lineNameOf(order.lineItems, item.productId)}. Already returned: ${returnedUnits} of ${sold}.`,
            );
          alreadyReturned[key] = {
            unknown: true,
            reason: prior && "unknown" in prior ? prior.reason : "legacy line unit",
            lineUnits: returnedUnits + Number(item.qty),
            inlinePieces: 0,
          };
          continue;
        }
        if (prior && "unknown" in prior) throw new ConflictException(prior.reason);
        const { pieces: returnPieces, toLineUnit } = standardReturnPieces(
          packBases,
          key,
          Number(item.qty),
        );
        const orderedQty = soldLineUnits * cap.factor + shelfPiecesOf(shelf, item.productId);
        const previouslyReturned = prior?.pieces ?? 0;
        const remaining = Math.max(
          orderedQty - previouslyReturned,
          door(item.productId, own?.id ?? null, orderedQty),
        );
        took(item, returnPieces);
        if (returnPieces > remaining)
          throw new BadRequestException(
            `Return qty (${toLineUnit(returnPieces)}) exceeds remaining returnable qty (${toLineUnit(remaining)}) for ${lineNameOf(order.lineItems, item.productId)}. Already returned: ${toLineUnit(previouslyReturned)} of ${toLineUnit(orderedQty)}.`,
          );
        // Count this line against the running total too: a single payload that
        // lists the same productId twice previously validated every line against
        // the same pre-request snapshot, so 2 × qty 10 against 10 ordered both
        // passed and over-returned with no concurrency involved at all.
        alreadyReturned[key] = { pieces: previouslyReturned + returnPieces };
      }

      const returnNumber = await this.generateReturnNumber(tx);
      const created = await tx.return.create({
        data: {
          returnNumber,
          orderId: dto.orderId,
          customerId: order.customerId,
          reason: dto.reason,
          notes: dto.notes,
          photoUrls: dto.photoUrls ?? [],
          status: "PENDING",
          kind: "STANDARD",
          // B1458 (SA-1328): the ONE stored origin. A return created in the DRIVER role came back on the truck, so its receive
          // takes never-billed pieces first (`takesNeverBilledFirst`); every other role is billed first. From the JWT, never the body.
          capturedById: userId,
          capturedRole: userRole ?? null,
          items: {
            create: items.map((i: any) => ({
              productId: i.productId,
              qty: i.qty,
              sourceOrderItemId: i.sourceOrderItemId ?? undefined, // SA-1042: a line item records its line (the resolver's)
              reason: i.reason,
              condition: i.condition ?? undefined,
              notes: i.notes ?? undefined,
              restock: i.restock ?? this.defaultRestockForReason(i.reason ?? dto.reason),
              tenantId: this.prisma.getTenantId(), // nested creates bypass forTenant() extension
            })),
          },
        },
        include: { items: true },
      });

      // Saved INSIDE this same transaction — the row and its idempotency-key cache entry commit
      // or roll back together (round 1 saved AFTER the transaction committed, on a separate
      // connection, leaving a narrow crash window with no cache entry for an already-created row).
      if (idempotencyKey && this.idempotency) {
        await this.idempotency.save(idempotencyKey, tenantId, idemScopeSuffix, created, tx);
      }

      return { ret: created, replayed: false as const, order };
    });

    // Stored/replayed inside the transaction above, so a replay never reaches here having
    // re-run any of the writes it replayed — but it DOES still need to skip the emit below, or
    // a replayed return.created would light up the operator dashboard twice. `order` is only
    // ever undefined on the replayed branch (round 3: order lookup now happens AFTER the replay
    // check, so a cache hit never reaches it) — exactly when this block is skipped.
    if (!replayed) {
      this.gateway.emitReturnCreated(tenantId, {
        returnId: ret.id,
        customerId: order.customerId,
        customerName: order.customer.businessName,
        orderId: dto.orderId,
        reason: dto.reason,
      });
    }

    return ret;
  }

  async findAllForUser(user: JwtPayload, options: FindAllReturnsOptions = {}) {
    if (user.role === "CUSTOMER") {
      const customer = await this.prisma
        .forTenant()
        .customer.findFirst({ where: { userId: user.sub } });
      // A CUSTOMER user with no Customer row must see NOTHING — passing
      // `customerId: undefined` through would drop the scoping filter entirely and
      // hand them the tenant-wide list (mirrors credit-notes' findAllForUser guard).
      if (!customer) {
        const page = options.page ?? 1;
        const limit = options.limit ?? 20;
        return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
      }
      return this.findAll({ ...options, customerId: customer.id });
    }
    // B221: findAll's own tenant scoping (forTenant()) is not USER scoping — a
    // driver with no branch here saw every return in the tenant, not just
    // returns on orders assigned to their own route runs.
    if (user.role === "DRIVER") {
      const driver = await this.prisma
        .forTenant()
        .driver.findFirst({ where: { userId: user.sub } });
      if (!driver) {
        const page = options.page ?? 1;
        const limit = options.limit ?? 20;
        return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
      }
      return this.findAll({ ...options, driverId: driver.id });
    }
    return this.findAll(options);
  }

  /**
   * F08 B166: `search` narrows the list by return number, order number, or
   * customer business name (case-insensitive contains) — ANDed with the
   * existing filters, so a CUSTOMER's `customerId` scoping still applies.
   * F08 B75: each row carries `refundEstimate`, priced by the SAME pure
   * `priceReturn` helper `processRefund`/`findOne` price from — never a
   * client-side `qty × unitPrice` re-derivation, and never the mint-time
   * `billedBasisFor` (that one is a money GATE: it hits the DB per row and
   * refuses). A row whose basis is not creditable reports 0 WITH
   * `refundEstimateReason`, so a real $0 is distinguishable from a refusal.
   */
  async findAll(options: FindAllReturnsOptions = {}) {
    const {
      orderId,
      customerId,
      driverId,
      status,
      reason,
      search,
      kind = "STANDARD",
      pendingRefund = false,
      holdReason,
      page = 1,
      limit = 20,
    } = options;
    const skip = (page - 1) * limit;
    // M6/§2.3, extended by #2406: the default (STANDARD) keeps this the post-delivery RMA
    // surface only, unchanged. `kind: "INLINE"` or `"ALL"` is opt-in (the order-detail panel,
    // SA-484c) — an INLINE row's money is already resolved at capture (ReturnItem.unitPrice/
    // subtotal), so it SKIPS the priceReturn()/billedBasisFor() enrichment below entirely.
    const where: any = {};
    if (kind !== "ALL") where.kind = kind;
    if (orderId) where.orderId = orderId;
    if (customerId) where.customerId = customerId;
    // A relation filter, not a scalar FK — Return carries no driverId of its
    // own (RETURN → orderId → Order.routeRunId → RouteRun.driverId). An order
    // with no route run assigned (routeRunId null) can never match, which is
    // correct: it was never on any driver's route.
    if (driverId) where.order = { routeRun: { driverId } };
    if (status) where.status = status;
    if (pendingRefund) {
      // SA-727b: the "Pending refunds" list (one definition: `isRefundPending`, inline-return-refund.ts)
      where.kind = "INLINE";
      where.status = "RECEIVED";
      where.refundMethod = EXTERNAL_REFUND_METHOD;
      where.refundedAt = null;
      where.creditNoteId = null;
    }
    if (holdReason?.length) where.holdReason = { in: holdReason };
    if (reason) where.reason = reason;
    if (search) {
      where.OR = [
        { returnNumber: { contains: search, mode: "insensitive" } },
        { order: { orderNumber: { contains: search, mode: "insensitive" } } },
        { customer: { businessName: { contains: search, mode: "insensitive" } } },
      ];
    }
    const [data, total] = await Promise.all([
      this.prisma.forTenant().return.findMany({
        where,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              invoices: {
                select: {
                  id: true,
                  status: true,
                  total: true,
                  ...INVOICE_TAX_SELECT,
                  createdAt: true,
                  items: {
                    select: {
                      id: true,
                      orderItemId: true,
                      productId: true,
                      qty: true,
                      subtotal: true,
                      ...INVOICE_ITEM_TAX_SELECT,
                      boxes: true,
                      unitsPerBox: true,
                      pieces: true,
                      product: { select: { unitsPerBox: true } },
                    },
                    orderBy: [{ createdAt: "asc" }, { id: "asc" }], // deterministic fill order (SA-628)
                  },
                },
              },
              lineItems: {
                select: {
                  ...PACK_LINE_SELECT, // B969: the pack evidence the pieces-basis price reads
                  unitPrice: true,
                  subtotal: true,
                },
              },
            },
          },
          customer: { select: { id: true, businessName: true } },
          items: { include: { product: { select: ORDER_LINE_NAME_SELECT } } },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: limit,
      }),
      this.prisma.forTenant().return.count({ where }),
    ]);
    // B969: ONE invoice-item read for the whole page (only for lines whose pack needs evidence), never one per row.
    const packBasesByOrder = await standardPackBasesForOrders(
      this.prisma.forTenant(),
      data.filter((ret: any) => ret.kind !== "INLINE").map((ret: any) => ret.order),
    );
    const enriched = dropForeignParents(data).map((ret: any) => {
      // The invoice graph above is fetched ONLY to price a STANDARD row — it never crosses
      // the wire (GET /returns is readable by DRIVER/CUSTOMER roles). The response's
      // `order` keeps exactly the { id, orderNumber } shape it had before B75.
      const { order, ...rest } = ret;
      const strippedOrder = order ? { id: order.id, orderNumber: order.orderNumber } : order;
      // #2406: an INLINE row's money was already resolved at capture (refundAmount, on `rest`
      // via the ReturnItem/order graph) — it never calls priceReturn, and reports its refusal
      // as "INLINE" so a client can tell it apart from a STANDARD row's real refusal/estimate.
      if (ret.kind === "INLINE") {
        return {
          ...rest,
          items: withLines(rest.items, order),
          order: strippedOrder,
          refundEstimate: null,
          refundEstimateReason: "INLINE",
          // SA-727b: a return captured for a refund that is not recorded yet (the POS "pending" state)
          refundPending: isRefundPending(ret),
        };
      }
      // Pure, DB-free pricing: the read path must never issue a per-row query (the
      // list is fetched with limit 500 for the KPI tile) and must never swallow a
      // refusal into a silent $0 — the reason travels with the row instead.
      const { amount, refusal } = this.priceReturn(
        ret.items ?? [],
        ret.order ?? undefined,
        packBasesByOrder.get(ret.order?.id) ?? new Map(),
        NO_CREDITS,
        // R-738: the list never queries per row, like NO_CREDITS; the detail (findOne) and the mint read the earlier returns
        NO_PRIOR_BILLED,
      );
      return {
        ...rest,
        items: withLines(rest.items, order),
        order: strippedOrder,
        refundEstimate: amount,
        refundEstimateReason: refusal ?? null,
      };
    });
    return { data: enriched, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async approve(id: string) {
    const ret = await this.prisma.forTenant().return.findUnique({ where: { id } });
    if (!ret) throw new NotFoundException("Return not found");
    if (ret.kind === "INLINE") throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
    if (ret.status !== "PENDING")
      throw new BadRequestException("Only PENDING returns can be approved");
    return this.prisma.forTenant().return.update({ where: { id }, data: { status: "APPROVED" } });
  }

  async reject(id: string) {
    const ret = await this.prisma.forTenant().return.findUnique({ where: { id } });
    if (!ret) throw new NotFoundException("Return not found");
    if (ret.kind === "INLINE") throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
    if (ret.status !== "PENDING")
      throw new BadRequestException("Only PENDING returns can be rejected");
    return this.prisma.forTenant().return.update({ where: { id }, data: { status: "REJECTED" } });
  }

  async markInTransit(id: string) {
    const ret = await this.prisma.forTenant().return.findUnique({ where: { id } });
    if (!ret) throw new NotFoundException("Return not found");
    if (ret.kind === "INLINE") throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
    if (ret.status !== "APPROVED")
      throw new BadRequestException("Only APPROVED returns can be marked in transit");
    return this.prisma.forTenant().return.update({ where: { id }, data: { status: "IN_TRANSIT" } });
  }

  /** B1531b: `GET /returns/returnable?orderId=`, the products with no live line and what may still come back of each. */
  returnable(orderId: string) {
    return this.prisma.tenantTransaction((tx) => returnableProducts(tx, orderId));
  }

  async receive(id: string, userId: string, opts?: { restock?: boolean }) {
    const ret = await this.prisma
      .forTenant()
      .return.findUnique({ where: { id }, include: { items: true } });
    if (!ret) throw new NotFoundException("Return not found");
    if (ret.kind === "INLINE") throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
    if (!["APPROVED", "IN_TRANSIT"].includes(ret.status))
      throw new BadRequestException("Only APPROVED or IN_TRANSIT returns can be received");

    return this.prisma.tenantTransaction(async (tx) => {
      // Concurrency guard: atomically CLAIM the APPROVED/IN_TRANSIT→RECEIVED transition
      // before any restock or ledger reversal. A racing receive() (double-click,
      // retry, or two operators) matches 0 rows here and aborts, so the goods
      // can't be double-restocked or double-reversed. Under READ COMMITTED the
      // second writer re-checks the WHERE after the row lock, so exactly one wins.
      const claimed = await tx.return.updateMany({
        where: { id, status: { in: ["APPROVED", "IN_TRANSIT"] } },
        data: { status: "RECEIVED" },
      });
      if (claimed.count === 0) {
        throw new BadRequestException("Only APPROVED or IN_TRANSIT returns can be received");
      }
      // B848 (a sibling of SA-737): the Order row lock, in the house order Return (the claim above) -> Order, BEFORE the restock
      // and the ledger reversal. The reversal is pro-rated from the order's per-line remaining balances; two receives on one
      // order, or a receive beside a void, a cancel or a refund of it, must not read the same balance. Row lock only.
      if (ret.orderId) await lockOrderRow(tx, this.prisma.getTenantId(), ret.orderId);

      // B1458 (W-1447, SA-1536 #4): freeze the never-billed split ONCE, here, under the claim and the Order lock (G4: the
      // remaining gap and the splits other returns froze are read under the same lock, so two receives on one line cannot both
      // take it; no lock is added, B958's order is unchanged). Only a truck return takes never-billed pieces first (SA-1328).
      // B1531b ruling 3: a product with NO live line was never billed, for every role: any other return freezes those items
      // alone (products with a live line stay billed first), and one that cannot be frozen whole is refused.
      const items = ret.orderId
        ? await this.freezeNeverBilledSplit(tx, ret, { droppedOnly: !takesNeverBilledFirst(ret) })
        : ret.items;

      if (opts?.restock === false) {
        // "We are not keeping these goods": skip restocking entirely, and persist
        // restock=false on every item so a later cancel() — which decrements stock
        // for every item whose restock flag is true — stays symmetric with what was
        // actually put back on the shelf (nothing).
        await tx.returnItem.updateMany({ where: { returnId: id }, data: { restock: false } });
      } else {
        // PR-1c: shared with InlineReturnsService.capture() — see returns-restock.util.ts.
        // B665: a STANDARD return is typed in the line's own unit; stock is in pieces.
        // SA-1093 A-1: and a line sold before a Boxes answer restocks in today's pieces.
        await restockReturnItems(
          tx,
          ret,
          userId,
          standardRestockResolver(tx, ret.orderId, { inTodaysPieces: true }),
        );
      }
      // W5c: reverse the regulated sales ledger for the returned goods (pro-rated,
      // idempotent per return). Independent of `restock` — a returned regulated
      // sale must reverse for tax even if the goods aren't put back in stock.
      // B1458: only the BILLED part reverses: a never-billed piece was never booked as a SALE (stock above still moves in full).
      // W-3008: a line that is counted by itself reverses its own sale, never the older line's (`basisKeyOf`).
      const lineItems = items.some((i: any) => i.sourceOrderItemId)
        ? await tx.orderItem.findMany({ where: { orderId: ret.orderId }, select: PACK_LINE_SELECT })
        : [];
      const packBases = await this.packBasesOf({ id: ret.orderId, lineItems }, tx);
      const returnedByProduct = new Map<string, number>();
      for (const item of items.map(billedPart)) {
        if (!(Number(item.qty) > 0)) continue;
        const key = basisKeyOf(packBases, item.productId, item.sourceOrderItemId);
        returnedByProduct.set(key, (returnedByProduct.get(key) ?? 0) + Number(item.qty));
      }
      await this.ledger.reverseReturnEntries({
        returnId: ret.id,
        orderId: ret.orderId,
        returnedByProduct,
        // The STANDARD path's ReturnItem.qty mirrors OrderItem.qty (returns-pieces.util.ts
        // converts to pieces only for the cap, never on disk) — the line's OWN unit,
        // never pieces (live production regression, B661/B671 fix round 2).
        returnedUnit: "LINE_UNIT",
        db: tx,
      });
      // Status already flipped to RECEIVED by the claim above; return the record.
      return tx.return.findUnique({ where: { id } });
    });
  }

  /**
   * B1458: writes each item's `neverBilledQty` for a truck return and returns the items carrying it. The gap is the order's
   * live lines' never-CHARGED pieces (SA-1420: `lineNeverBilled`, the delivered basis and the creditable invoices) less the
   * splits other live STANDARD returns on the order already froze. Read through the receive's transaction, after its Order
   * lock (every invoice insert and billing writer takes that row first, SA-760 R-1). Writes only items that take a piece.
   */
  private async freezeNeverBilledSplit(
    tx: any,
    ret: { id: string; orderId: string | null; items: any[] },
    { droppedOnly = false }: { droppedOnly?: boolean } = {},
  ) {
    const orderId = ret.orderId as string;
    // PACK_LINE_SELECT carries `deliveredQty` (IF-1S PR 2). B1531b: the products with no live line (`noLiveLineProducts`, the
    // one predicate); an office return freezes only those, and with none in scope nothing else is read.
    const rawLines: any[] = await tx.orderItem.findMany({
      where: { orderId },
      select: PACK_LINE_SELECT,
    });
    const gone = noLiveLineProducts(rawLines ?? []);
    // F8: the ONE read of the order's gap, shared with the INLINE capture (`readNeverBilledGap`): the delivered basis, the
    // creditable invoices, the B1531 shelf gap, and the splits other live returns of either door froze (not this one's own).
    const gap = await readNeverBilledGap(tx, orderId, { excludeReturnId: ret.id, lines: rawLines });
    const over = overDeliveryLeft(
      rawLines ?? [],
      gap.others,
      (p) => gapFactorOf(gap, p),
      gap.basis,
    );
    // W-3157: more coming back than is still billed: the unbilled pieces come first
    const first = droppedOnly ? unbilledFirstItems(gap, ret.items) : new Set<string>();
    const scope = droppedOnly
      ? ret.items.filter(
          (it) => gone.has(it.productId) || (over.get(it.productId) ?? 0) > 0 || first.has(it.id),
        )
      : ret.items;
    const ownLines = neverBilledOwnLines(gap, ret.items, !droppedOnly);
    if (scope.length === 0 && ownLines.size === 0) return ret.items;
    if (droppedOnly)
      for (const productId of [...gap.offLine.keys()])
        if (
          !gone.has(productId) &&
          !ret.items.some((i) => i.productId === productId && first.has(i.id))
        )
          gap.offLine.delete(productId);
    const frozen = freezeFromGap(gap, scope, droppedOnly, first);
    // B1531b F3b: a product with no live line is wholly never billed or refused, so no billed piece of it reaches the
    // LINE_UNIT reversal. The throw rolls the claim back: the return stays as it was, stock +0.
    for (const it of scope) {
      const short = Number(it.qty) - (frozen.get(it.id) ?? 0);
      if (!gone.has(it.productId) || !(short > 1e-6)) continue;
      const product = await tx.product.findUnique({
        where: { id: it.productId },
        select: { name: true },
      });
      throw new ConflictException({
        code: API_ERROR_CODES.RETURN_BASIS_UNRESOLVED,
        message: `${product?.name || "This product"}: ${Math.round(short * 1000) / 1000} of these were billed. Record them with a credit memo.`,
      });
    }
    const out: any[] = [];
    for (const it of ret.items) {
      const take = Math.max(frozen.get(it.id) ?? 0, ownLines.get(it.id) ?? 0);
      if (take > 0) {
        await tx.returnItem.update({ where: { id: it.id }, data: { neverBilledQty: take } });
        out.push({ ...it, neverBilledQty: take });
      } else out.push(it);
    }
    return out;
  }

  /**
   * B1458 (SA-C W-1447 §A + A1): the readable line for an item's never-billed pieces, in the item's own unit words. The stock
   * sentence is said only when the receive actually restocked the item: its `restock` flag held and it was not parked.
   */
  private async neverDeliveredLines(items: any[], db: any): Promise<UnbilledReturnItem[]> {
    if (items.length === 0) return [];
    const ids = [...new Set(items.map((i) => i.productId))];
    const itemIds = items.map((i) => i.id).filter((id): id is string => typeof id === "string");
    const [names, parked]: [
      Array<{ id: string; name: string | null }>,
      Array<{ returnItemId: string }>,
    ] = await Promise.all([
      db.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
      itemIds.length > 0 && db.returnParkedRestock
        ? db.returnParkedRestock.findMany({
            where: { returnItemId: { in: itemIds }, resolvedAt: null }, // SA-1420: a resolved one is back in stock
            select: { returnItemId: true },
          })
        : [],
    ]);
    const nameById = new Map((names ?? []).map((p) => [p.id, p.name]));
    const parkedIds = new Set((parked ?? []).map((p) => p.returnItemId));
    return items.map((it) => {
      const qty = Number(it.qty);
      const name = nameById.get(it.productId) ?? "this product"; // SA-C LOW-1: mid-sentence, lower case
      const unit = unitWords({ packLabel: it.packLabel, baseUnitLabel: it.baseLabel }).baseFor(qty);
      const restocked = it.restock !== false && !parkedIds.has(it.id);
      return {
        productId: it.productId,
        name,
        qty,
        message: neverDeliveredMessage({ qty, name, unit, restocked }),
      };
    });
  }

  /**
   * F08 B53: prices a refund from what was actually BILLED — the order's
   * "creditable" (non-VOID/non-WRITTEN_OFF) invoices — instead of re-deriving it
   * from the order line. A single creditable invoice sources the credit directly;
   * 2+ mint against the invoice the fill touched LAST (SA-1051) so create()'s per-invoice cap
   * still applies, gated by a headroom check against what's already been credited
   * on those invoices; none creditable (invoices exist but all excluded) refuses
   * rather than silently falling back; an order with zero invoice rows at all
   * (never invoiced) keeps the legacy order-line basis. Refund qty is capped at
   * the billed qty (`min(returned, billed)`); narrowing that further by what was
   * already DELIVERED needs a `ReturnItem.deliveredQty` column (migration), so
   * the B53 x B128 composition is filed separately rather than half-built here.
   */
  private async billedBasisFor(
    returnItems: any[],
    order?: any,
    // SA-737: the claim transaction's client when the basis is recomputed under the locks; the plain tenant client otherwise
    db: any = this.prisma.forTenant(),
  ): Promise<{
    amount: number;
    invoiceId?: string;
    otherInvoiceIds?: string[];
    items?: RefundItem[];
    pooledRefund?: Array<{ productId: string; orderItemId: string | null; qty: number }>;
    unbilledItems?: UnbilledReturnItem[];
    /** SA-840: net / tax / category tax of `amount`, frozen on the Return by the claim. */
    split: RefundSplit;
  }> {
    // B1458 (W-1447): only the BILLED part of each item is priced, gated and minted; the frozen never-billed part is named
    // (SA-C §A: never a silent $0). A return that is wholly never billed refunds 0.00 with its lines, and closes.
    const { billed, neverBilled } = splitReturnItems(returnItems);
    const neverDelivered = await this.neverDeliveredLines(neverBilled, db);
    if (billed.length === 0 && neverDelivered.length > 0)
      return { amount: 0, split: NO_SPLIT, unbilledItems: neverDelivered };
    const id = ownReturnIdOf(returnItems);
    const basis = await this.billedBasisOfBilled(billed, order, db, id).catch(async (err) => {
      // W-3157: a driver's goods part never billed, the rest on a dead bill: settled at 0.00, as on master
      if (!id || !neverDelivered.length || !isNothingBilledRefusal(err)) throw err;
      const ret = await db.return.findUnique({ where: { id } });
      if (!takesNeverBilledFirst(ret)) throw err;
      return { amount: 0, split: NO_SPLIT, unbilledItems: [] };
    });
    if (neverDelivered.length === 0) return basis;
    return { ...basis, unbilledItems: [...neverDelivered, ...(basis.unbilledItems ?? [])] };
  }

  /** `billedBasisFor` on items that are wholly billed (B1458 split already applied). */
  private async billedBasisOfBilled(
    items: any[],
    order: any,
    db: any,
    ownReturnId: string | undefined,
  ): Promise<{
    amount: number;
    invoiceId?: string;
    otherInvoiceIds?: string[];
    items?: RefundItem[];
    pooledRefund?: Array<{ productId: string; orderItemId: string | null; qty: number }>;
    unbilledItems?: UnbilledReturnItem[];
    split: RefundSplit;
  }> {
    // B969: the pack basis is loaded FIRST: the price below and the itemiser count in PIECES with it, the same converters the
    // preview (`findOne`/`findAll`) uses, so preview == mint.
    const packBases = await this.packBasesOf(order, db);
    // SA-840 A-2: what the lines already carry is read FIRST (under the claim's locks when SA-737 recomputes), so the price, the
    // itemiser and the pooled refusal below all read the same credits.
    const { credited, pool } = await this.creditsForPricing(order, db);
    const priced = this.priceReturn(
      items,
      order,
      packBases,
      credited,
      await this.priorBilledFor(order, db, ownReturnId),
    );
    const { invoiceId, creditable, refusal, unresolvedProductId } = priced;
    let { amount, split } = priced;
    if (refusal === "NOTHING_CREDITABLE") {
      throw new BadRequestException(NOTHING_CREDITABLE_MESSAGE);
    }
    // B965 (SA-628l): a STANDARD return's qty is in its order line's OWN unit, so a product sold on lines with different pack
    // factors (2 boxes of 12 on one line, 12 loose pieces on another) has no single piece count: every line-unit sum below
    // would add boxes to pieces. create() already refuses to record one (SA-158); this is the refund door's safety net for
    // legacy RECEIVED rows, refused BEFORE the claim and BEFORE the never-invoiced shortcut (its order-line pricing adds boxes to
    // pieces and mints with no cap). EXTERNAL_REFUND (priceReturn only) stays the escape hatch.
    for (const { productId, sourceOrderItemId } of items) {
      const basis = packBases.get(basisKeyOf(packBases, productId, sourceOrderItemId));
      if (basis && ("mixed" in basis || ("unknown" in basis && !basis.singleUnit)))
        throw this.mixedUnitRefusal(productId);
    }
    // B969: a product with no live order line whose billed items count in different units has no single axis either.
    if (refusal === "UNIT_UNRESOLVED" && unresolvedProductId)
      throw this.mixedUnitRefusal(unresolvedProductId);

    // Amendment 2 rule 6: never invoiced and earlier refunds used the pool up: 400, the return stays RECEIVED (no claim, no note)
    if (refusal === "ALREADY_REFUNDED") throw alreadyRefundedRefusal();

    // No invoice rows at all: the amount came from the legacy order-line basis and
    // there is no source invoice for create() to cap against, so nothing to gate.
    if (creditable.length === 0) return { amount, invoiceId, split };

    // B959: which returned products have NO billed line (qty > 0) on any creditable invoice. A billed $0 (free) line IS billed.
    // Nothing billed at all => refuse (a $0 REFUNDED return with no credit note was a silent under-credit); a MIXED return refunds
    // the billed part and reports the rest as readable "not billed, no refund" lines.
    const billedProducts = new Set<string>();
    const billedLines = new Set<string>(); // SA-1042: a line item is billed only if ITS line was
    for (const inv of creditable)
      for (const it of inv.items ?? [])
        if (Number(it.qty) > 0) {
          billedProducts.add(it.productId);
          if (it.orderItemId) billedLines.add(it.orderItemId);
        }
    const groups = refundGroups(items, creditable, packBases, credited);
    const isBilled = (it: any) =>
      it.sourceOrderItemId // W-3008: billed too when its goods count on the product's other lines, so its group is gone
        ? billedLines.has(it.sourceOrderItemId) || !groups.has(returnGroupKey(it))
        : billedProducts.has(it.productId);
    const returned = items.filter((it: any) => Number(it.qty) > 0);
    const unbilledQty = new Map<string, number>();
    for (const it of returned)
      if (!isBilled(it))
        unbilledQty.set(it.productId, (unbilledQty.get(it.productId) ?? 0) + Number(it.qty));
    if (returned.length > 0 && returned.every((it: any) => !isBilled(it))) {
      // R-738 MINOR 2: never advise "cancel the return". B1531b T10 (box-2 words): once any item was restocked and not
      // parked, say a cancel would take the goods out of stock again; with nothing restocked the sentence is as it was.
      const ids = returned.map((it: any) => it.id).filter((v: unknown) => typeof v === "string");
      const parked: Array<{ returnItemId: string }> =
        ids.length > 0 && db.returnParkedRestock
          ? await db.returnParkedRestock.findMany({
              where: { returnItemId: { in: ids }, resolvedAt: null },
              select: { returnItemId: true },
            })
          : [];
      const parkedIds = new Set((parked ?? []).map((p) => p.returnItemId));
      const restocked = returned.some((it: any) => it.restock !== false && !parkedIds.has(it.id));
      throw new BadRequestException({
        code: API_ERROR_CODES.RETURN_NOTHING_BILLED,
        message:
          "None of the returned items were billed on this order, so there is nothing to refund. " +
          (restocked
            ? "The goods are back in stock. Cancelling this return would take them out again."
            : "Leave the return as received: the goods stay in stock and nothing more is owed."),
      });
    }
    let unbilledItems: UnbilledReturnItem[] | undefined;
    if (unbilledQty.size > 0) {
      const names: Array<{ id: string; name: string | null }> =
        (await db.product.findMany({
          where: { id: { in: [...unbilledQty.keys()] } },
          select: { id: true, name: true },
        })) ?? [];
      const nameById = new Map(names.map((p) => [p.id, p.name]));
      unbilledItems = [...unbilledQty].map(([productId, qty]) => {
        const name = nameById.get(productId) ?? "This item";
        return {
          productId,
          name,
          qty,
          message: `${name} was not billed on this order, so no refund was given for it.`,
        };
      });
    }

    // The credit is always minted against ONE invoice — the only creditable one, or
    // the invoice the fill touched last of 2+ (picked by priceReturn, SA-1051) — because a standalone (invoiceId:
    // undefined) credit would skip create()'s per-invoice cap entirely. Both shapes
    // are gated BEFORE the caller's RECEIVED→REFUNDED claim: 2+ invoices additionally
    // get an order-wide headroom check (the source invoice alone is not the order's
    // ceiling), and EVERY shape gets the source invoice's OWN remaining-room check,
    // which is what create() actually caps against.
    const source = creditable.find((inv: any) => inv.id === invoiceId);

    if (creditable.length >= 2) {
      const room = await this.roomOverInvoices(order, creditable, db);
      if (amount > room + 0.001) {
        if (room <= 0.001)
          throw new BadRequestException(
            "Refund exceeds the remaining headroom on this order's billed invoices",
          );
        split = scaleFrozenSplit(split, room);
        amount = splitTotal(split);
      }
    }

    // create() caps against the SOURCE invoice alone (`existing credits on it +
    // amount <= its total`), so an amount that clears the order-wide headroom can
    // still be rejected there — after the claim has committed. Refuse here instead.
    // This runs for a SINGLE creditable invoice too: create()'s cap does not care how
    // many invoices the order has, so a lone invoice that already carries a credit
    // note (an earlier partial return, or an operator-issued credit) would otherwise
    // sail past this method and throw inside create() after the claim had committed.
    // SA-628 (B946): a single-invoice refund is ITEMISED against that invoice's lines under the SAME per-line headroom
    // credit notes use, so a credit note and a return refund can never together exceed a line's value. 2+ creditable
    // invoices keep the lump-sum credit minted against the source invoice (v1: a refund is one credit note, and a credit
    // note's items must belong to its one invoice). B947: the refund is still CHECKED against the older invoices' lines too (pooled).
    // Done BEFORE the invoice-room check so that check reads the amount that will actually be minted.
    // SA-840: the itemised rows carry the NET slice with its tax shares beside it; what is paid out is their total.
    let refundItems: RefundItem[] | undefined;
    let effectiveAmount = amount;
    let effectiveSplit = split;
    // the pack changed since the sale: the goods are in, so they credit what is left on the live bills, 0.00 too (W-3068, W-3157)
    const upToRoom = (id: string) => packCleared(packBases, id);
    if (creditable.length === 1 && source) {
      const itemised = await this.itemiseRefund(items, source, packBases, credited, upToRoom);
      if (itemised.length > 0) {
        refundItems = itemised;
        effectiveSplit = splitOfItems(itemised);
        effectiveAmount = splitTotal(effectiveSplit);
      }
    }

    // B947: 2+ creditable invoices keep the lump sum minted on the source invoice, but the refund is checked against the SAME
    // per-line headroom across ALL the creditable invoices (a line on an older invoice was invisible to it). SA-1042 A-2: per
    // GROUP, on the lines the group was priced on (a line group on its own line's invoice items, a pooled group on the
    // product's). REFUSES (409), never clips, before the claim; create() re-checks it under the locks at the mint (`pooledRefund`).
    let pooledRefund:
      Array<{ productId: string; orderItemId: string | null; qty: number }> | undefined;
    if (creditable.length >= 2 && pool) {
      pooledRefund = [];
      for (const group of refundGroups(items, creditable, packBases, credited).values()) {
        // priced only when billed (qty > 0) on the group's own lines: an unbilled line group was priced 0 (B959), nothing to check
        if (!groupInvoiceItems<HeadroomLine>(group, pool.lines).some((l) => Number(l.qty) > 0))
          continue;
        // B967: the pool and the mint count in PIECES; a standard qty is in the line's unit, so it is converted here, once.
        const qty = this.poolPieces(packBases, pool, group);
        const refused = pooledRefundRefusal(pool, group, qty);
        if (refused && !upToRoom(group.productId))
          throw new ConflictException({
            code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
            message:
              "This refund would credit more than the order's invoice lines are worth: part of it was already credited " +
              "(by a credit memo or an earlier refund). Give store credit for what is still billable, or cancel the return.",
            productId: group.productId,
            orderItemId: group.orderItemId,
            requested: refused.requestedAmount,
            remaining: refused.remainingAmount,
            requestedQty: refused.requestedQty,
            remainingQty: refused.remainingQty,
            qtyUnit: refused.qtyUnit,
          });
        pooledRefund.push({
          productId: group.productId,
          orderItemId: group.orderItemId,
          qty: refused?.remainingQty ?? qty,
        });
      }
    }

    const sourceAgg = await db.creditNote.aggregate({
      where: { status: { not: "VOID" }, invoiceId },
      _sum: { amount: true },
    });
    const sourceRoom = Number(source?.total ?? 0) - Number((sourceAgg as any)?._sum?.amount ?? 0);
    // 2+ invoices: one memo for all of them, held by the room over the order above (create() checks it again under the locks)
    if (creditable.length === 1 && effectiveAmount > sourceRoom + 0.001) {
      // The operator reads this string verbatim, so it names the invoice the way the
      // UI does. `invoiceNumber` is selected by every caller that can reach this line
      // (processRefund's query); the `?? invoiceId` fallback covers only the impossible
      // case of a row that lost the field, and a UUID there is a bug, not a label.
      throw new BadRequestException(
        `Refund ${effectiveAmount} exceeds the remaining room ${roundMoney(sourceRoom)} on invoice ` +
          `${source?.invoiceNumber ?? invoiceId}; give store credit for what is still billable, or cancel the return`,
      );
    }
    return {
      amount: effectiveAmount,
      invoiceId,
      split: effectiveSplit,
      ...(refundItems ? { items: refundItems } : {}),
      ...(pooledRefund
        ? { pooledRefund, otherInvoiceIds: priced.touched?.filter((id) => id !== invoiceId) }
        : {}),
      ...(unbilledItems ? { unbilledItems } : {}),
    };
  }

  /** What 2+ invoices of one order can still give back together: their total less every credit and refund on them. */
  private async roomOverInvoices(order: any, creditable: any[], db: any): Promise<number> {
    const billed = creditable.reduce((sum: number, inv: any) => sum + Number(inv.total ?? 0), 0);
    // Scope the credited side by the ORDER, not just by invoice id: an unsourced
    // credit note (invoiceId null — exactly what the pre-fix code minted for a
    // 2+-invoice order) is linked to the order through OrderCreditNote, and must
    // still reduce the headroom.
    const creditedScope: any[] = [{ invoiceId: { in: creditable.map((inv: any) => inv.id) } }];
    if (order?.id) creditedScope.push({ orderLinks: { some: { orderId: order.id } } });
    const agg = await db.creditNote.aggregate({
      where: {
        status: { not: "VOID" },
        OR: creditedScope,
      },
      _sum: { amount: true },
    });
    const alreadyCredited = Number((agg as any)?._sum?.amount ?? 0);
    const given = await loadOrderRefundRoom(db, { orderId: order?.id });
    return roundMoney(Math.min(billed - alreadyCredited, given?.room ?? Infinity));
  }

  /**
   * A STANDARD return's qty (the order line's own unit) in PIECES for the order pool (B967). One factor: the order lines'
   * (`standardReturnPieces`). Anything else is REFUSED fail-closed (409 RETURN_MIXED_UNIT_PRODUCT), never converted: an unknown
   * basis (a box-unaware line with no pack proof, or billed across several invoice items) has an order-line unit the pool's own
   * factor cannot vouch for, so a box-unaware line on 2+ invoices is refused; so are invoice lines with different factors. Only
   * a product with no live order line at all (the pre-line / fixture shape) takes the pool's single factor.
   */
  private poolPieces(
    bases: Map<string, ProductPackBasis>,
    pool: OrderPool,
    group: Parameters<typeof groupInvoiceItems>[0] & { qty: number },
  ): number {
    const { productId, orderItemId, qty } = group;
    const key = basisKeyOf(bases, productId, orderItemId);
    const basis = bases.get(key);
    if (basis && "factor" in basis) return standardReturnPieces(bases, key, qty).pieces;
    // An UNKNOWN basis (a boxed line with no pack proof, or billed across several invoice items) has an order-line unit the
    // pool's own factor cannot vouch for: refused, never converted. Only a product with no live order line at all (the
    // fixture / pre-line shape) takes the pool's own single factor.
    // W-3008: a line whose size is known was billed in its own unit, so its own billed lines give the factor.
    const sized = !!basis && "unknown" in basis && basis.size != null;
    const lines = sized ? groupInvoiceItems<HeadroomLine>(group, pool.lines) : pool.lines;
    const factors = new Set(
      lines.filter((l) => l.productId === productId && l.qty > 0).map((l) => l.piecesPerQty ?? 1),
    );
    if (sized && factors.size > 1) return qty;
    if ((basis && "unknown" in basis && !sized) || factors.size > 1)
      throw new ConflictException({
        code: API_ERROR_CODES.RETURN_MIXED_UNIT_PRODUCT,
        message:
          "This product's quantity cannot be priced as one unit across this order's invoices. " +
          "Credit it per line via an inline return, or cancel the return.",
        productId,
      });
    return qty * ([...factors][0] ?? 1);
  }

  /** The pack basis of every product on the order's live lines (B969: the axis a STANDARD return is priced on). */
  private async packBasesOf(
    order?: any,
    db: any = this.prisma.forTenant(),
  ): Promise<Map<string, ProductPackBasis>> {
    return order?.id && (order.lineItems?.length ?? 0) > 0
      ? standardPackBases(db, order.id, order.lineItems)
      : new Map<string, ProductPackBasis>();
  }

  /**
   * R-738 MINOR 1: what the order's EARLIER live STANDARD returns took of the billed qty (`priorBilledOnOrder`), read only when the
   * order has no invoice row at all (the never-invoiced branch of `priceReturn` is its one reader). `db` is the claim transaction
   * under the mint's locks, the plain tenant client for the detail estimate.
   */
  private async priorBilledFor(order: any, db: any, ownReturnId?: string): Promise<PriorBilled> {
    if (!order?.id || (order.invoices ?? []).length > 0) return NO_PRIOR_BILLED;
    return priorBilledOnOrder(db, order.id, ownReturnId);
  }

  /**
   * SA-840 A-2 (F1): what the creditable invoices' lines already carry, read ONE way for the mint, the recorded refund and the
   * detail estimate. 2+ creditable invoices: the order pool (every earlier refund lump replayed over the lines in fill order,
   * with the pool itself returned for the pooled refusal); one invoice: that invoice's line credits; none: nothing to read.
   * `own` leaves a return's own refund out (its detail estimate after it was resolved).
   */
  private async creditsForPricing(
    order: any,
    db: any,
    own?: { returnId: string; creditNoteId?: string | null },
  ): Promise<{ credited: Map<string, LineCredit>; pool?: OrderPool }> {
    const creditable: any[] = (order?.invoices ?? []).filter(
      (inv: any) => !CREDIT_SOURCE_EXCLUDED.includes(inv.status as any),
    );
    await billedAtSoldSize(
      db,
      creditable.flatMap((inv: any) => inv.items ?? []),
    );
    const exclude = {
      excludeReturnId: own?.returnId,
      ...(own?.creditNoteId ? { excludeCreditNoteId: own.creditNoteId } : {}),
    };
    if (creditable.length >= 2 && order?.id) {
      const pool = await loadOrderPool(db, order.id, exclude);
      return { credited: pool.credited, pool };
    }
    if (creditable.length === 1) {
      const lines: HeadroomLine[] = (creditable[0].items ?? []).map(toHeadroomLine);
      // an item with no id (never the real query) cannot carry a credit: it prices as a lump, uncredited
      if (lines.length === 0 || lines.some((l) => !l.id)) return { credited: new Map() };
      return { credited: await loadLineCredits(db, creditable[0].id, lines, exclude) };
    }
    return { credited: new Map() }; // nothing creditable: priceReturn reads no credits
  }

  /**
   * EXTERNAL_REFUND mints nothing, so it prices with the PURE helper and skips the mint-time gates, EXCEPT a return with no
   * single pricing axis (B969): that has no refund amount to record, and a recorded $0 would feed net sales silently. Refused
   * 409 RETURN_MIXED_UNIT_PRODUCT, like the mint.
   */
  private async externalRefundBasis(items: any[], order?: any, db: any = this.prisma.forTenant()) {
    // B1458 (R-404 MINOR 4): the never-billed part is named (SA-C §A, never a silent $0); a wholly never-billed return is 0.00
    const { billed, neverBilled } = splitReturnItems(items);
    const neverDelivered = await this.neverDeliveredLines(neverBilled, db);
    if (billed.length === 0 && neverDelivered.length > 0)
      return {
        amount: 0,
        creditable: [],
        split: NO_SPLIT,
        unbilledItems: neverDelivered,
        neverBilledOnly: true,
      };
    const { credited } = await this.creditsForPricing(order, db);
    const priced = this.priceReturn(
      billed,
      order,
      await this.packBasesOf(order, db),
      credited,
      await this.priorBilledFor(order, db, ownReturnIdOf(items)),
    );
    if (priced.refusal === "UNIT_UNRESOLVED" && priced.unresolvedProductId)
      throw this.mixedUnitRefusal(priced.unresolvedProductId);
    // Amendment 2 rule 6, for the recorded refund too: a used-up pool is refused, never a recorded 0.00 that closes the return
    if (priced.refusal === "ALREADY_REFUNDED") throw alreadyRefundedRefusal();
    return neverDelivered.length > 0 ? { ...priced, unbilledItems: neverDelivered } : priced;
  }

  private mixedUnitRefusal(productId: string): ConflictException {
    return new ConflictException({
      code: API_ERROR_CODES.RETURN_MIXED_UNIT_PRODUCT,
      message:
        "This product was sold in different units on this order (for example boxes and loose pieces), so the return " +
        "cannot be priced as one quantity. Credit it per line via an inline return, or cancel the return.",
      productId,
    });
  }

  /**
   * SA-628: the refund as per-line items against `invoice`, filled in line order under what each line still has (qty AND
   * net amount, after item-bearing credit notes and the legacy itemless-refund term). REFUSES (409
   * RETURN_REFUND_OVER_LINE_HEADROOM), never clips, when a returned product has more qty than its lines can still absorb.
   * An invoice whose items carry no id (never the real query) stays a lump sum.
   *
   * B969 (SA-628p): the returned qty is in the ORDER line's unit and an invoice line counts its own (a box-split item counts
   * pieces, a selling-unit item counts boxes), so the lines are planned in PIECES (the `toPiecesPool` shape, the SAME axis
   * `priceReturn` prices on) and each item's qty is written back in its own line's axis (pieces / pieces-per-qty).
   */
  private async itemiseRefund(
    returnItems: any[],
    invoice: any,
    packBases: Map<string, ProductPackBasis>,
    // what the invoice's lines already carry (`creditsForPricing`: the same read the price used)
    creditedBefore: ReadonlyMap<string, LineCredit>,
    upToRoom: (productId: string) => boolean = () => false,
  ): Promise<RefundItem[]> {
    const lines: HeadroomLine[] = (invoice?.items ?? []).map(toHeadroomLine);
    if (lines.length === 0 || lines.some((l) => !l.id)) return [];
    returnItems = billedItemsOf(returnItems); // B1458: the billed part only
    let credited: ReadonlyMap<string, LineCredit> = creditedBefore;
    const out: RefundItem[] = [];
    const refundable = toRefundableInvoice(invoice);
    // SA-1042 rule 7: a line group is credited against the invoice items billed from its line, a pooled group against the product's.
    for (const group of refundGroups(returnItems, [invoice], packBases, credited).values()) {
      const { productId, qty: returnedQty } = group;
      const billed = groupInvoiceItems<any>(group, invoice.items ?? []);
      const billedIds = new Set(billed.map((it: any) => it.id));
      const mine = lines.filter((l) => billedIds.has(l.id));
      const key = basisKeyOf(packBases, productId, group.orderItemId);
      const axis = returnPricingAxis(packBases, key, returnedQty, billed);
      if ("unresolved" in axis) throw this.mixedUnitRefusal(productId);
      // SA-840: the qty FILL and its refusals are planProductRefund's; every figure paid out is refundableLineShare's
      const { items, refusal } = priceProductSlice({
        lines: mine,
        invoiceOf: () => refundable,
        credited,
        productId,
        axis,
        mode: upToRoom(productId) ? "count" : "refund",
      });
      if (refusal) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
          message:
            "This refund would credit more than the invoice line is worth: part of it was already credited " +
            "(by a credit memo or an earlier refund). Give store credit for what is still billable, or cancel the return.",
          productId,
          requested: refusal.requestedAmount,
          remaining: refusal.remainingAmount,
          requestedQty: refusal.requestedQty,
          remainingQty: refusal.remainingQty,
          qtyUnit: axis.pieces ? "pieces" : refusal.qtyUnit,
        });
      }
      out.push(...items);
      credited = addCredits(credited, items);
    }
    return out;
  }

  /**
   * F08 B75: the PURE half of the billed basis — the money figure only, with no
   * DB round trip and no refusal thrown. Read paths (`findAll`, `findOne`) price
   * from this; `billedBasisFor` wraps it with the mint-time gates (refusal +
   * headroom) that only the write path may apply. `refusal` reports why an
   * amount is 0 so a caller can tell "nothing creditable" from a genuine $0.
   */
  private priceReturn(
    items: any[],
    order: any,
    packBases: Map<string, ProductPackBasis>,
    // SA-840 A-2: REQUIRED, so the compiler finds every caller: what the lines already carry (`creditsForPricing`), or NO_CREDITS
    credited: ReadonlyMap<string, LineCredit>,
    // R-738 MINOR 1: REQUIRED for the same reason: what earlier returns took of the billed qty (`priorBilledFor`), or NO_PRIOR_BILLED
    priorBilled: PriorBilled,
  ): {
    amount: number;
    invoiceId?: string;
    creditable: any[];
    /** The invoices whose lines the refund was priced on (2+ creditable invoices only). */
    touched?: string[];
    refusal?: "NOTHING_CREDITABLE" | "NOTHING_BILLED" | "UNIT_UNRESOLVED" | "ALREADY_REFUNDED";
    /** B969: the first returned product with no single pricing axis (mixed units); set with `UNIT_UNRESOLVED`. */
    unresolvedProductId?: string;
    /** SA-840: net / tax / category tax of `amount` (what the claim freezes on the Return). */
    split: RefundSplit;
  } {
    // B1458: every pricer (list, detail, external refund, the mint) prices the BILLED part only (idempotent on billed items)
    items = billedItemsOf(items);
    const allInvoices = order?.invoices ?? [];

    if (allInvoices.length === 0) {
      // Never invoiced (or its invoice rows are gone) — legacy order-line basis.
      // PR-1a fix-round (Opus review F1): create()'s over-return cap now sums a
      // product's qty across every non-CANCELLED line (soldQtyForProduct), but this
      // basis used to price off a SINGLE `.find()`-matched line's per-unit rate against
      // the full (now-pooled) returned qty — a product split across two lines priced
      // the whole return at one line's rate, over-crediting whenever the lines differ
      // in price. Pool qty/subtotal per product the same way the invoiced branch below
      // already does, so the cap and the price always agree.
      // Amendment 2: ONE pool engine (`never-invoiced-pool.ts`) prices this branch. The order's earlier refunds are replayed
      // through it in refund order (`priorBilled`), then this return is priced from what is left: line groups first at their own
      // line's rate (SA-1042 rule 7), pooled items at the sold average (SA-628b), each product's money clipped at what is left.
      const lines = order?.lineItems ?? [];
      const pool = openNeverInvoicedPool(lines);
      for (const refunded of priorBilled.refunded)
        takeFromPool(pool, lines, refunded, { prior: true });
      const { amount, listValue } = takeFromPool(pool, lines, items);
      const net = roundMoney(amount);
      return {
        amount: net,
        invoiceId: undefined,
        creditable: [],
        // Amendment 2 rule 6: worth something, priced 0.00 = earlier refunds used the pool up (the mint refuses it)
        ...(listValue > 0 && net <= 0 ? { refusal: "ALREADY_REFUNDED" as const } : {}),
        split: { ...NO_SPLIT, net },
      };
    }

    const creditable = allInvoices.filter(
      (inv: any) => !CREDIT_SOURCE_EXCLUDED.includes(inv.status as any),
    );
    if (creditable.length === 0) {
      // Invoices exist but none of them can source a credit (all VOID/WRITTEN_OFF).
      // Pricing reports it; only the mint path (billedBasisFor) turns it into a refusal.
      return {
        amount: 0,
        invoiceId: undefined,
        creditable,
        refusal: "NOTHING_CREDITABLE",
        split: NO_SPLIT,
      };
    }

    // SA-1042 rule 7: price per GROUP (product + line when named): a line group's billed items are the creditable invoice items
    // billed from that order line, a pooled group's are all of the product's (SA-628b, the pooled average, unchanged).
    const billedAll: any[] = creditable.flatMap((inv: any) => inv.items ?? []);
    const groups = refundGroups(items, creditable, packBases, credited);
    const billedQtyOf = (g: { productId: string; orderItemId: string | null }) =>
      groupInvoiceItems<any>(g, billedAll).reduce((t: number, it: any) => t + Number(it.qty), 0);
    // SA-840: each returned group is FILLED over its billed lines by `planProductRefund` (the same fill the mint uses) and every
    // filled line is priced by `refundableLineShare` on its own invoice: net after its discount share, plus the tax the invoice
    // charged on it. The old pooled average ignored all of that (B704). The function stays pure and DB-free: its callers read the
    // credits (`creditsForPricing`) and pass them in, so the preview, the mint and the recorded refund price against the same ones.
    // B969 (SA-628p): the fill runs in PIECES on both sides (`returnPricingAxis`: the returned qty through
    // `standardReturnPieces`, each billed item through `piecesPerQtyOf`) so 1 box of a 2-box line billed as 24 pieces refunds
    // 12 x (120 / 24), not 1 x (120 / 24).
    let split = NO_SPLIT;
    let unresolvedProductId: string | undefined;
    const touched = new Set<string>(); // SA-1051: the invoices whose lines the priced slices took qty from
    for (const g of groups.values()) {
      const billedItems = groupInvoiceItems<any>(g, billedAll);
      if (billedQtyOf(g) <= 0) continue;
      const key = basisKeyOf(packBases, g.productId, g.orderItemId);
      const axis = returnPricingAxis(packBases, key, g.qty, billedItems, {
        pooled: creditable.length >= 2,
      });
      if ("unresolved" in axis) {
        unresolvedProductId ??= g.productId;
        continue;
      }
      // SA-840 prices the slice over the group's OWN billed lines (selection first, then pricing): a line group is sliced over
      // the invoice items billed from its line, a pooled group over the product's.
      const billed = billedLinesOf(creditable, g.productId);
      const { items: priced } = priceProductSlice({
        lines: groupInvoiceItems<HeadroomLine>(g, billed.lines),
        invoiceOf: billed.invoiceOf,
        credited,
        productId: g.productId,
        axis,
        mode: "count",
      });
      split = addSplit(split, splitOfItems(priced));
      for (const it of priced) {
        const invoiceId = billed.invoiceIdOf(it.invoiceItemId);
        if (it.qty > 0 && invoiceId) touched.add(invoiceId);
      }
    }
    let amount = splitTotal(split);

    // B959: nothing the customer returned was billed on any creditable invoice (a billed $0 line is billed): the preview says
    // so (amount 0 WITH a reason) and billedBasisFor refuses it, instead of a plain $0.
    const nothingBilled = groups.size > 0 && [...groups.values()].every((g) => billedQtyOf(g) <= 0);
    // B969: if ANY returned product has no single pricing axis the WHOLE preview is $0 WITH a reason, because the mint refuses
    // the whole return (409). Never make this a partial sum of the products that did resolve.
    const why = unresolvedProductId
      ? { refusal: "UNIT_UNRESOLVED" as const, unresolvedProductId }
      : nothingBilled
        ? { refusal: "NOTHING_BILLED" as const }
        : {};
    if (unresolvedProductId) {
      amount = 0;
      split = NO_SPLIT;
    }

    if (creditable.length === 1) {
      return { amount, invoiceId: creditable[0].id, creditable, split, ...why };
    }

    // 2+ creditable invoices (SA-1051): the source is the invoice the fill touched LAST, so create()'s per-invoice cap still
    // applies, on the invoice the goods were billed on. billedBasisFor gates it.
    return {
      amount,
      invoiceId: refundSourceInvoice(creditable, touched),
      touched: [...touched],
      creditable,
      split,
      ...why,
    };
  }

  async processRefund(id: string, dto?: ProcessRefundDto, actor?: JwtPayload) {
    const method = dto?.method ?? "CREDIT_NOTE";
    // Row 59: a refund is a money write on one tenant's return; a tenantless session is refused before any read.
    if (!this.prisma.getTenantId()) {
      throw new ForbiddenException({
        code: API_ERROR_CODES.REFUND_NOT_ALLOWED,
        message: "A refund needs a tenant: open the tenant first",
      });
    }
    // SA-740r2 item 4: the tender belongs to a recorded refund only; store credit has none.
    if (dto?.tender && method !== "EXTERNAL_REFUND") {
      throw new BadRequestException("A tender only applies to a cash, card or check refund");
    }

    const ret = await this.prisma.forTenant().return.findUnique({
      where: { id },
      include: REFUND_RETURN_INCLUDE,
    });
    if (!ret)
      throw new NotFoundException({
        code: API_ERROR_CODES.RETURN_ALREADY_RESOLVED,
        message: "Return not found",
      });
    if (ret.kind === "INLINE") throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
    if (ret.status !== "RECEIVED")
      throw new BadRequestException({
        code: API_ERROR_CODES.RETURN_ALREADY_RESOLVED,
        message: REFUND_ALREADY_RESOLVED_MESSAGE,
      });
    // W-913: store credit on the walk-in account is refused before the claim (the credit note writer refuses it too)
    if (method !== EXTERNAL_REFUND_METHOD)
      await assertCreditCustomerNotWalkIn(this.prisma.forTenant(), ret.customerId);

    // F08 B53: refund value is priced from what was actually BILLED (the order's
    // creditable invoices), not re-derived from the order line — see billedBasisFor.
    // EXTERNAL_REFUND mints nothing, so it prices with the PURE helper and skips the mint-time headroom gates. Whether the money
    // may go back is decided separately, under locks, by claimRefund (the order's invoices paid in full, SA-740r2).
    // SA-737: this first figure only refuses early (the same 400/409 as ever, before any lock is taken). It is NEVER claimed:
    // claimRefund recomputes the basis from the locked rows and claims from that.
    const firstBasis =
      method === EXTERNAL_REFUND_METHOD
        ? await this.externalRefundBasis(ret.items ?? [], ret.order ?? undefined)
        : await this.billedBasisFor(ret.items ?? [], ret.order ?? undefined);

    // SA-737: ONE claim transaction for both methods (SA-740r2 / R20-2 for the recorded refund): Return, Order, invoices locked in
    // house order, the basis recomputed under them, then the RECEIVED→REFUNDED claim carrying the amount. The mint below is not in it.
    const claim = await this.claimRefund(ret, method, dto?.tender, firstBasis, actor);
    if (method === EXTERNAL_REFUND_METHOD) {
      // B1458: the never-delivered lines travel with the recorded refund too (never a silent $0)
      const named = claim.basis.unbilledItems;
      return named && named.length > 0 && claim.row
        ? { ...claim.row, unbilledItems: named }
        : claim.row;
    }
    const {
      amount: refundAmount,
      invoiceId: sourceInvoiceId,
      otherInvoiceIds,
      items: refundItems,
      pooledRefund,
      unbilledItems,
      split: refundSplit,
    } = claim.basis;
    const updated = claim.row;
    // B959: a mixed return says WHICH item got no refund, in the same response (never a silent $0)
    const withUnbilled = <T>(r: T): T | (T & { unbilledItems: UnbilledReturnItem[] }) =>
      unbilledItems && unbilledItems.length > 0 && r ? { ...r, unbilledItems } : r;

    if (refundAmount <= 0.001) return withUnbilled(updated);

    // Sequential, NOT nested (the claim transaction above has committed): create() opens its own Serializable tx and books NO
    // regulated reversal for a lump-sum credit (no items) — the returned regulated
    // goods were already reversed at receive(). billedBasisFor already picked the
    // single creditable invoice, or the source invoice of 2+ after a headroom check, or
    // undefined for a zero-invoice (legacy) or VOID-sourced order.
    let cn: Awaited<ReturnType<CreditNotesService["create"]>>;
    try {
      cn = await this.creditNotes.create(
        {
          customerId: ret.customerId,
          invoiceId: sourceInvoiceId,
          amount: refundAmount,
          reason: `Refund for return ${ret.returnNumber ?? ret.id.slice(0, 8)}`,
          // SA-628: an ITEMISED credit (trackedCategoryId null on its rows, so no second ledger reversal: receive() already
          // reversed the returned regulated goods) counted by the shared per-line headroom.
          ...(refundItems && refundItems.length > 0
            ? {
                items: refundItems.map((it) => ({
                  invoiceItemId: it.invoiceItemId,
                  amount: it.amount,
                  qty: it.qty,
                })),
              }
            : {}),
        },
        // receive() already reversed the returned regulated goods in the ledger: the refund rows must not reverse them again
        {
          ledgerReversedByReturn: true,
          // SA-1091 piece 2 (row 333a): the link is written INSIDE the mint's transaction, on every refund (not only a pooled one), so a
          // crash between the commit and a later update can never leave a live note with no link. create() locks this Return first.
          returnId: id,
          ...(pooledRefund ? { pooledRefund } : {}),
          // SA-840: the rows carry NET; the regular tax and the per-line levy slices make the note total the gross refund
          ...refundTaxOpts(refundItems, refundSplit),
        },
      );
    } catch (err) {
      // F08 B68: the RECEIVED→REFUNDED claim above already committed. A failed mint
      // must not strand the return in REFUNDED with no credit note — compensate the
      // claim back to RECEIVED (only if the mint truly never landed: creditNoteId is
      // still null) so the return can be re-attempted, then rethrow the original error.
      this.logger.error(
        `Refund mint failed for return ${id} (amount ${refundAmount}, invoice ${sourceInvoiceId ?? "none"}): ${(err as Error)?.message}`,
      );
      try {
        await this.prisma.forTenant().return.updateMany({
          where: { id, status: "REFUNDED", creditNoteId: null },
          data: {
            status: "RECEIVED",
            refundMethod: null,
            refundAmount: null,
            refundedAt: null,
            creditSubtotal: null,
            creditTax: null,
            creditCategoryTax: null,
          },
        });
        this.logger.warn(
          `Return ${id} bounced REFUNDED→RECEIVED after the failed mint (amount ${refundAmount}, invoice ${sourceInvoiceId ?? "none"})`,
        );
      } catch (compErr) {
        // The compensation itself failed — the row may be stranded in REFUNDED with no
        // credit note. Log it, but NEVER let this error replace the real cause below.
        this.logger.error(
          `Compensation failed for return ${id} (amount ${refundAmount}, invoice ${sourceInvoiceId ?? "none"}): ${(compErr as Error)?.message}`,
        );
      }
      // SA-628: a racing credit note / refund that took the line's headroom between the pre-check and the mint is the SAME
      // refusal (409 RETURN_REFUND_OVER_LINE_HEADROOM), never the credit note's own over-headroom 400.
      const code = (err as { getResponse?: () => { code?: string } })?.getResponse?.()?.code;
      const pooledRefusal =
        (err as { getResponse?: () => { pooled?: boolean } })?.getResponse?.()?.pooled === true;
      // SA-1091: the credit note's order-wide bound (a lump note, a recorded refund or an inline return took the room) is the
      // same refusal, with the room left in its message
      const bound = (
        err as {
          getResponse?: () => { orderBound?: boolean; message?: string; remaining?: number };
        }
      )?.getResponse?.();
      if (bound?.orderBound === true) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
          message: bound.message,
          orderBound: true,
          remaining: bound.remaining,
        });
      }
      if (
        (refundItems &&
          (code === API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM ||
            code === API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID)) ||
        (pooledRefund && pooledRefusal) // B947: the pool's own refusal; the invoice-total cap keeps its own wording
      ) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
          message:
            "This refund would credit more than the invoice line is worth: part of it was already credited " +
            "(by a credit memo or an earlier refund). Give store credit for what is still billable, or cancel the return.",
        });
      }
      throw err;
    }
    // SA-1553 + r1 (row 28): the credit lands on its own source invoice, in its own transaction after the mint (never nested).
    // Goods billed on several invoices: what is left of the memo then pays the return's other invoices.
    let creditApplied: RefundCreditApplied | null = null;
    for (const invoiceId of [sourceInvoiceId, ...(otherInvoiceIds ?? [])])
      creditApplied = (await this.applyRefundCreditToSource(id, cn.id, invoiceId)) ?? creditApplied;
    return withUnbilled({ ...updated, creditNoteId: cn.id, creditApplied });
  }

  /**
   * SA-1553 + r1 (W-1494, row 28): apply a STANDARD return's freshly minted store credit to its OWN source invoice, so an
   * unpaid $100 sale with a $40 return owes $60 with no stray $40 (the INLINE path already settles its credit on its source).
   * Runs after the claim and the mint have committed, through the public `CreditNotesService.applyToInvoice` (its own locks,
   * Serializable, retried), with no amount: it applies min(note, balance). Only a SENT, VIEWED, PARTIAL or OVERDUE source
   * (OPEN_INVOICE_STATUSES): a DRAFT is rebuilt by the delivered reconcile, and a paid, void or forgiven one has nothing to take.
   * Never the customer's other invoices (that is the send-time sweep's job, SA-436).
   *
   * It NEVER fails the refund: an expected refusal (nothing to apply, an open price review, a note a racing apply spent) logs a
   * warning, anything else logs an error, and both leave the note as store credit (today's state). Returns what was applied,
   * or null when nothing was.
   */
  private async applyRefundCreditToSource(
    returnId: string,
    creditNoteId: string,
    sourceInvoiceId: string | undefined,
  ): Promise<RefundCreditApplied | null> {
    if (!sourceInvoiceId) return null;
    const where = `return ${returnId}, credit note ${creditNoteId}, invoice ${sourceInvoiceId}`;
    try {
      const source = await this.prisma.forTenant().invoice.findUnique({
        where: { id: sourceInvoiceId },
        select: { status: true },
      });
      if (!source || !(OPEN_INVOICE_STATUSES as readonly string[]).includes(source.status)) {
        return null;
      }
      const inv = await this.creditNotes.applyToInvoice(
        creditNoteId,
        sourceInvoiceId,
        SYSTEM_RECORDER,
      );
      if (!inv) return null;
      const applied = roundMoney(
        (inv.payments ?? [])
          .filter(
            (p) =>
              p.creditNoteId === creditNoteId && p.method === "CREDIT_NOTE" && p.status === "PAID",
          )
          .reduce((sum, p) => sum + Number(p.amount), 0),
      );
      if (applied <= 0) return null;
      return {
        invoiceNumber: inv.invoiceNumber,
        applied,
        balanceDue: confirmedBalance(inv.total, inv.payments),
        kept: await this.keptAfterApply(creditNoteId, where),
      };
    } catch (err) {
      const code = (err as { getResponse?: () => { code?: string } })?.getResponse?.()?.code;
      const message = `${(err as Error)?.message ?? err}`;
      if (code && REFUND_APPLY_EXPECTED_REFUSALS.has(code)) {
        this.logger.warn(
          `Refund credit not applied, kept as credit (${code}): ${where}: ${message}`,
        );
      } else {
        this.logger.error(`Refund credit apply failed, kept as credit: ${where}: ${message}`);
      }
      return null;
    }
  }

  /**
   * W-1575 D: "kept as credit" is the note's own credit left after the apply (available-credit.ts, SA-1208 D7). The apply
   * has already committed, so this read never throws (#4700 R-592 M1): a failed read shows 0 kept and logs a warning,
   * and the refund still reports the credit as applied.
   */
  private async keptAfterApply(creditNoteId: string, where: string): Promise<number> {
    try {
      const note = await this.prisma.forTenant().creditNote.findUnique({
        where: { id: creditNoteId },
        select: { amount: true, amountUsed: true, status: true, expiresAt: true },
      });
      return note ? creditNoteRemaining(note, new Date()) : 0;
    } catch (err) {
      this.logger.warn(
        `Refund credit applied; its kept-as-credit figure was not read: ${where}: ${(err as Error)?.message ?? err}`,
      );
      return 0;
    }
  }

  /**
   * SA-737 (+ SA-740r2 for the recorded refund): the ONE claim transaction of a STANDARD return's refund, both methods.
   * House lock order: counter-close (a counter order's recorded refund), Return `FOR UPDATE` (tenant-bound), the order's row,
   * then the order's creditable invoices id-sorted (the same rows a void and an order cancel take, Order first). Only then is
   * the basis recomputed from the locked rows: a void or a cancel that committed while this waited is seen, and nothing billed
   * left is 409 RETURN_REFUND_BASIS_CHANGED, never a claim from the first figure. EXTERNAL_REFUND then needs the order's
   * creditable invoices paid in full (409 REFUND_NEEDS_PAID_INVOICE; paid with store credit is 409
   * REFUND_PAID_WITH_STORE_CREDIT, the inline refund's resolver and predicate) and fits the cash cap. The claim (RECEIVED ->
   * REFUNDED) is a CAS on `refundedAt` / `creditNoteId` too and carries the amount, the method and, for a recorded refund, the
   * database-clock `refundedAt` and the optional tender (`Return.refundTender`; omitted -> null).
   *
   * The CREDIT_NOTE mint is NOT here: `creditNotes.create` opens its own Serializable transaction and runs after this commits.
   * A lock wait past `REFUND_LOCK_TIMEOUT_MS` is a retryable 409 CONCURRENT_UPDATE; nothing was written.
   */
  private async claimRefund(
    ret: {
      id: string;
      orderId?: string | null;
      order?: {
        id?: string;
        counterSale?: boolean | null;
        registerKey?: string | null;
        fulfillPath?: string | null;
      } | null;
    },
    method: string,
    tender: RefundTender | undefined,
    firstBasis: object,
    actor?: JwtPayload,
  ): Promise<{ row: any; basis: RefundBasis }> {
    const id = ret.id;
    const tenantId = this.prisma.getTenantId();
    const external = method === EXTERNAL_REFUND_METHOD;
    // SA-740r2 item 6: the shared counter-close lock is the FIRST statement (a counter order's refund counts in the drawer)
    const registerKey = external ? tillRegisterOfSale(ret.order) : null;
    try {
      return await this.prisma.tenantTransaction(
        async (tx: any) => {
          // The wait bound comes FIRST so the counter-close wait is bounded too; it takes no lock, so the close lock is still the
          // first LOCK the transaction acquires (counter-close -> Return -> Order -> invoices).
          await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(REFUND_LOCK_TIMEOUT_MS)}, true)`;
          if (registerKey && tenantId) await lockCounterClose(tx, tenantId, registerKey);
          await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${id} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) FOR UPDATE`;
          const fresh = await tx.return.findFirst({
            where: { id },
            select: { id: true, status: true, kind: true },
          });
          if (!fresh) throw new NotFoundException("Return not found");
          if (fresh.kind === "INLINE")
            throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
          // The first read (above the locks) is 400 "Only RECEIVED returns can be refunded", as ever. This re-read, under the Return lock,
          // is 409 with the same text: the return was RECEIVED a moment ago, so another request resolved it while this one waited
          // (the loser of two refunds). Lead ruling: 400 before the lock, 409 in it.
          if (fresh.status !== "RECEIVED") throw refundAlreadyResolved();
          const orderId = ret.order?.id ?? ret.orderId;
          if (orderId) await lockRefundOrders(tx, tenantId, [orderId]);
          // W-829: a pickup stamped by a hand-over while this waited for the Order lock needs the close lock first: retry
          if (external && orderId && (await tillRegisterStampedUnderLock(tx, orderId, registerKey)))
            throw refundBusy();
          const resolved = await resolveRefundInvoiceIds(tx, {
            kind: "ORDER",
            orderId: orderId ?? "",
          });
          await lockRefundInvoices(tx, tenantId, resolved.invoiceIds);

          // the order, its invoices and their lines as they are NOW, under the locks
          const locked = await tx.return.findUnique({
            where: { id },
            include: REFUND_RETURN_INCLUDE,
          });
          if (!locked) throw new NotFoundException("Return not found");
          const basis = await this.basisUnderLock(method, locked, tx, firstBasis);
          const refundAmount = roundMoney(basis.amount);

          if (external) {
            const state = await loadInvoiceRefundState(tx, resolved);
            const refusal = refundSourcesRefusal(state);
            // B1458 (R-404 MINOR 4): a 0.00 recorded refund moves no money, so the paid-in-full gate does not apply to it
            // only a wholly never-billed return is exempt: a VOID-only order also prices 0.00 and stays refused (SA-740r2)
            if (refusal && !(basis.neverBilledOnly && refundAmount <= 0.001)) throw refusal;
            // SA-749r2 item 9: a CASH refund may not exceed the cash applied to the order minus earlier cash refunds on it
            if (orderId) {
              await assertCashRefundWithinCap(tx, {
                returnId: id,
                tender,
                counterOrder: registerKey != null,
                perOrder: new Map([[orderId, refundAmount]]),
              });
            }
            // SA-1091 (row 631): the order-wide bound, under the locks above. The line basis clips per line and cannot see a lump
            // credit note, so the order may not give back more than its creditable invoices billed (refused, never clipped).
            const orderRoom = await loadOrderRefundRoom(
              tx,
              { orderId, invoiceId: resolved.invoiceIds[0] },
              { excludeReturnId: id },
            );
            const roomRefusal = orderRoomRefusal(orderRoom, refundAmount);
            if (roomRefusal)
              throw new ConflictException({
                code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
                message: roomRefusal.message,
                orderBound: true,
                requested: refundAmount,
                remaining: roomRefusal.left,
              });
            // A WRITE, not just a lock: a lump credit note's Serializable transaction took its snapshot before it waited on these
            // invoices, and only a new row version makes it re-read (40001, then its bounded retry) and see this refund.
            if (resolved.invoiceIds.length > 0)
              await tx.$executeRaw`UPDATE "Invoice" SET "updatedAt" = now() WHERE id IN (${Prisma.join(resolved.invoiceIds)}) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId})`;
          }

          // SA-758 CR-2: a recorded refund's refundedAt is the DATABASE clock, read after the close lock
          const refundedAt = external ? await dbClockNow(tx) : new Date();
          // SA-750r3: a recorded refund dated inside a closed window is refused (a closed day's totals never move). A plain read
          // under the close lock already held (registerKey is null for store credit), so it adds no lock: counter-close ->
          // Return -> Order -> invoices stays the whole order. It runs after the basis/cash-cap refusals and before the claim.
          if (registerKey && tenantId)
            await assertCounterWindowOpen(tx, tenantId, registerKey, refundedAt);
          const claimed = await tx.return.updateMany({
            where: refundClaimWhere(id),
            data: {
              status: "REFUNDED",
              refundMethod: method,
              refundAmount,
              refundedAt,
              // SA-840: the frozen split of the refund (net / tax / category tax), on both methods
              ...(basis.split
                ? {
                    creditSubtotal: basis.split.net,
                    creditTax: basis.split.tax,
                    creditCategoryTax: basis.split.categoryTax,
                  }
                : {}),
              ...(external ? refundTenderData(tender) : {}),
            },
          });
          if (claimed.count === 0) throw refundAlreadyResolved();
          // SA-737 (parity with the inline refund's M5): cash leaving with no audit row is a gap; AWAITED, in this transaction,
          // so no audit row means no refund
          if (external) {
            await tx.auditLog.create({
              data: {
                userId: actor?.sub ?? null,
                impersonatedBy: actor?.impersonatedBy ?? null,
                action: AUDIT_ACTIONS.STANDARD_REFUND_RECORDED,
                entityType: "Return",
                entityId: id,
                meta: {
                  returnId: id,
                  returnNumber: locked.returnNumber ?? null,
                  orderId: orderId ?? null,
                  customerId: locked.customerId,
                  invoiceIds: resolved.invoiceIds,
                  amount: refundAmount,
                  tender: tender ?? null,
                  actor: actor?.sub ?? null,
                  impersonatedBy: actor?.impersonatedBy ?? null,
                },
              },
            });
          }
          const row = await tx.return.findUnique({ where: { id } });
          // one tender vocabulary (SA-740r2 item 8): answered like the inline refund, read back from the stored column
          return {
            row:
              external && row
                ? { ...row, refundTender: refundTenderOfColumn(row.refundTender) }
                : row,
            basis: { ...basis, amount: refundAmount },
          };
        },
        { timeout: REFUND_TX_TIMEOUT_MS },
      );
    } catch (err) {
      // a lock wait past its bound (55P03) or a transaction that ran out of budget (P2028): nothing was written, safe to retry
      if (isLockUnavailableError(err) || isTransactionExpired(err)) throw refundBusy();
      throw err;
    }
  }

  /**
   * SA-737: the refund basis from the rows read under the locks. A STANDARD refund whose first figure existed but whose locked
   * rows bill nothing of what was returned (every invoice voided, or the order cancelled, while it waited) is 409
   * RETURN_REFUND_BASIS_CHANGED. Any other refusal of the recomputed basis (headroom, mixed units) is that refusal, as before.
   */
  private async basisUnderLock(
    method: string,
    locked: { items?: any[]; order?: any },
    tx: any,
    firstBasis: object,
  ): Promise<RefundBasis> {
    let basis: RefundBasis;
    try {
      basis =
        method === EXTERNAL_REFUND_METHOD
          ? await this.externalRefundBasis(locked.items ?? [], locked.order ?? undefined, tx)
          : await this.billedBasisFor(locked.items ?? [], locked.order ?? undefined, tx);
    } catch (err) {
      // Amendment 2 rule 7: the first figure existed (it was not refused), so a pool used up while it waited changed the basis
      if (isNothingBilledRefusal(err) || isAlreadyRefundedRefusal(err)) throw refundBasisChanged();
      throw err;
    }
    // the recorded refund prices with the PURE helper, which reports "nothing billed" instead of throwing it
    if (pricedNothingBilled(basis) && !pricedNothingBilled(firstBasis)) throw refundBasisChanged();
    // A recorded (cash) refund is handed over against the figure the operator saw: a different figure under the locks is
    // refused, never recorded silently (the drawer would drift from the books). Store credit claims the locked figure.
    if (
      method === EXTERNAL_REFUND_METHOD &&
      roundMoney(Number((firstBasis as { amount?: number }).amount ?? 0)) !==
        roundMoney(basis.amount)
    )
      throw refundBasisChanged("AMOUNT");
    return basis;
  }

  async cancel(id: string, user: JwtPayload) {
    const ret = await this.prisma.forTenant().return.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!ret) throw new NotFoundException("Return not found");
    // M6/§2.3: refused for every caller, CUSTOMER included — an INLINE return cancels
    // through its own endpoint (PR-1c/1d), never this one.
    if (ret.kind === "INLINE") throw new BadRequestException(INLINE_RETURN_USE_INLINE_ENDPOINTS);
    // SECURITY (F2-001): a CUSTOMER may only cancel their OWN return. Without this
    // check any customer could cancel a tenant-mate's return and reverse stock.
    if (user.role === "CUSTOMER") {
      const customer = await this.prisma
        .forTenant()
        .customer.findFirst({ where: { userId: user.sub } });
      if (!customer || ret.customerId !== customer.id) {
        throw new ForbiddenException("You can only cancel your own returns");
      }
    }
    if (ret.status === "CANCELLED") throw new BadRequestException("Return is already cancelled");
    if (ret.status === "REFUNDED")
      throw new BadRequestException("Refunded returns cannot be cancelled");

    return this.prisma.tenantTransaction(async (tx) => {
      // B69: the pre-transaction `ret` read above can be stale by the time we get
      // here (e.g. a concurrent receive() committed RECEIVED after our read but
      // before this transaction started). Lock the row for the rest of the
      // transaction, then re-read it fresh IN-TX — the undo decision below keys
      // off `fresh`, never the stale outer `ret`.
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${id} FOR UPDATE`;
      const fresh = await tx.return.findUnique({ where: { id }, include: { items: true } });
      // SA-839 F3: then the Orders and Invoices this return's ledger rows sit on (Return -> Order ->
      // Invoice, id order), so a concurrent void of the source invoice serialises with this undo and
      // the invoice status the ledger settle reads below is the committed one.
      await lockLedgerDocumentRows(
        tx,
        this.prisma.getTenantId(),
        await ledgerDocumentTargets(tx, { returnId: id }),
      );
      // B1660 (PR-2a test 20): a return that still carries a live credit memo (a legacy PROCESSED row) would be
      // cancelled here with its memo left live. Refused on the locked re-read, before the claim, so nothing is written.
      if (
        fresh?.creditNoteId &&
        (await tx.creditNote.count({
          where: { id: fresh.creditNoteId, status: { not: "VOID" } },
        })) > 0
      ) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_HAS_CREDIT_USE_UNDO,
          message: "This return has a credit memo, so it can't be cancelled. Nothing was changed.",
        });
      }

      // Concurrency guard: claim the →CANCELLED transition atomically so two
      // concurrent cancels can't both run the stock/ledger undo (double-decrement).
      // The loser matches 0 rows and aborts.
      const claimed = await tx.return.updateMany({
        where: { id, status: { notIn: ["CANCELLED", "REFUNDED"] } },
        data: { status: "CANCELLED" },
      });
      if (claimed.count === 0) {
        throw new BadRequestException("Return can no longer be cancelled");
      }
      // Reverse stock movements if items were already received into stock.
      // F2 (independent review, PR-2): B348 removed the PROCESSED arm on the theory that no
      // writer in this service ever sets it — true for CODE, not for DATA. PROCESSED is a
      // legacy ReturnStatus: the enum member is retained in sales.prisma specifically because
      // rows already sitting in that state predate whatever retired the writer, and cancelling
      // one of THOSE must still undo its stock/ledger effects. Restored unconditionally rather
      // than gated on a prod check — retire this arm only after a prod
      // `GROUP BY status` count shows zero PROCESSED rows.
      let amendedPeriod: FiledPeriod | null = null; // SA-839 §3: the undo corrected a filed month
      if (fresh.status === "RECEIVED" || fresh.status === "PROCESSED") {
        amendedPeriod = (await this.undoReturnStockAndLedgerInTx(tx, fresh, user)).amendedPeriod;
      }
      const cancelled = await tx.return.findUnique({ where: { id } });
      return cancelled ? { ...cancelled, amendedPeriod } : cancelled;
    });
  }

  /**
   * B1660 PR-2a: the stock and regulated-ledger undo of a STANDARD return, moved out of cancel() line for line so the
   * staff undo (return-undo.ts) runs the same code. cancel() calls it for RECEIVED or PROCESSED; the undo always. The
   * caller holds the Return lock and the return's ledger Orders and Invoices, and has already claimed the row CANCELLED.
   */
  async undoReturnStockAndLedgerInTx(
    tx: any,
    fresh: { id: string },
    user: JwtPayload | undefined,
  ): Promise<{ amendedPeriod: FiledPeriod | null; undo: Map<string, number> }> {
    const returnRef = `RET-${fresh.id.slice(0, 8)}`;
    // A restock still parked for this return is void once the return is cancelled.
    //
    // This DELETE runs BEFORE the movement scan below, and the order is load-bearing. The parked row
    // is the lock a concurrent `ParkedRestockResolutionService.resolve()` claims, so:
    //   - resolve claimed first: this DELETE blocks on its row lock until resolve commits, then
    //     matches 0 rows (resolvedAt is set) — and the movement scan below, a LATER statement with a
    //     fresh snapshot, therefore SEES the movement resolve just booked and undoes it.
    //   - this DELETE wins: the row is gone, so resolve's conditional claim matches 0 rows and books
    //     nothing at all.
    // Scanning the movements FIRST would let a resolve that commits in between book a movement this
    // cancel has already looked past, leaving an orphan RET-<id> row and stock permanently inflated
    // by the resolved pieces, with no second cancel to undo it.
    await tx.returnParkedRestock.deleteMany({
      where: { returnId: fresh.id, resolvedAt: null },
    });
    const undo = await this.restockPiecesToUndo(tx, returnRef, true);
    // B562 PR-2 (SA-136 §2): nothing deletes a movement. The undo APPENDS one reversing RETURN row
    // per product (negative quantity, same reference, notes RETURN_CANCELLED), so the reference nets
    // to zero and the history stays. SA-927: through the one writer (stockAfter from the locked read).
    const undoProductIds = [...undo.entries()].filter(([, q]) => q !== 0).map(([id]) => id);
    await applyStockMovements(
      tx,
      this.prisma.getTenantId() as string,
      (locked) =>
        undoProductIds.map((productId) => ({
          productId,
          type: MovementType.RETURN,
          quantity: new Prisma.Decimal(undo.get(productId) as number).neg(),
          unitCost: locked.get(productId)?.averageCost ?? null,
          average: "keep" as const,
          reference: returnRef,
          notes: "RETURN_CANCELLED",
          performedById: user?.sub ?? null,
        })),
      { productIds: undoProductIds },
    );
    // W5c: undo the regulated ledger reversal written at receive() (symmetric
    // to reversing the stock movements above). cancel() blocks REFUNDED returns; the staff undo (B1660) reaches
    // one, whose refund memo booked no second reversal (ledgerReversedByReturn). SA-839 (B705): counter-entries for this
    // return's rows (the claim above already flipped it), and a VOID or deleted source
    // invoice is netted to 0 again.
    const settled = await this.ledger.settleRegulatedLedger(tx, {
      kind: "ADJUSTMENT_UNDONE",
      returnId: fresh.id,
    });
    return { amendedPeriod: settled?.amendedPeriod ?? null, undo };
  }

  /**
   * B1660 PR-2a: the pieces to take back out of stock per product, read from the return's own RET-<id> movements (moved
   * from cancel(); the undo preview reads it too, without the stock lock). `lockStock` is true on every write path.
   */
  async restockPiecesToUndo(
    tx: any,
    returnRef: string,
    lockStock: boolean,
  ): Promise<Map<string, number>> {
    // B665: undo EXACTLY what receive() restocked (in PIECES), read from its own RET-<id>
    // movements, never recomputed from the typed qty (a box-unaware line's qty counts BOXES). A parked
    // or restock:false item has no movement, so there is nothing to undo for it.
    const moved: any[] = await tx.stockMovement.findMany({
      where: { reference: returnRef, type: "RETURN" },
      select: { productId: true, quantity: true, createdAt: true },
    });
    // SA-1093 Rule 4: each row counted in its own day's units, and stock has been converted since a later Boxes answer.
    // G5: read inside the stock lock, so an answer still open has committed first. The writer below re-locks (a no-op).
    const movedIds = [...new Set(moved.map((m) => m.productId as string))];
    if (lockStock) await lockProductsForStock(tx, this.prisma.getTenantId(), movedIds);
    const introsOf = new Map<string, BoxIntro[]>();
    for (const productId of movedIds) {
      introsOf.set(productId, await boxIntrosOf(tx, productId));
    }
    const undo = new Map<string, number>();
    for (const m of moved) {
      const factor = packFactor(introsAfter(introsOf.get(m.productId) ?? [], m.createdAt));
      const pieces = Number(new Prisma.Decimal(m.quantity).mul(factor));
      undo.set(m.productId, (undo.get(m.productId) ?? 0) + pieces);
    }
    return undo;
  }

  /** RF-081: Fetches a return by ID with ownership enforcement for CUSTOMER role. */
  async findOneForUser(id: string, user: JwtPayload) {
    // A buyer's read never carries the refunding staff member (and asks nothing to resolve them).
    const ret = await this.findOne(id, user);
    if (user.role === "CUSTOMER") {
      const customer = await this.prisma
        .forTenant()
        .customer.findFirst({ where: { userId: user.sub } });
      if (!customer || ret.customerId !== customer.id) {
        throw new ForbiddenException("You can only view your own returns");
      }
    }
    return ret;
  }

  /**
   * Row 257: who made the refund, by name, read from the STORED refund actor: the user on the awaited audit row every refund
   * path writes in the refund's own transaction. Null while the return is not refunded, and for a refund with no such row, a
   * system actor, or a user who has since been removed (the client prints nothing rather than a guess).
   */
  private async refundActorName(
    db: RefundActorDb,
    ret: { id: string; status?: string | null; refundedAt?: Date | null },
    tenantId: string | null | undefined,
  ): Promise<string | null> {
    if (ret.status !== "REFUNDED" && !ret.refundedAt) return null;
    // Both reads name the tenant themselves (an audit row or a user of another tenant never names the refunder).
    if (!tenantId) return null;
    const audit = await db.auditLog.findFirst({
      where: {
        tenantId,
        entityType: "Return",
        entityId: ret.id,
        action: {
          in: [
            INLINE_REFUND_AUDIT_ACTION,
            INLINE_STORE_CREDIT_AUDIT_ACTION,
            AUDIT_ACTIONS.STANDARD_REFUND_RECORDED,
          ],
        },
      },
      orderBy: { createdAt: "desc" },
      select: { userId: true },
    });
    if (!audit?.userId) return null;
    const user = await db.user.findFirst({
      where: { id: audit.userId, tenantId },
      select: { username: true, deletedAt: true },
    });
    return user && !user.deletedAt ? (user.username ?? null) : null;
  }

  async findOne(id: string, viewer?: { role?: string | null }) {
    const ret = await this.prisma.forTenant().return.findUnique({
      where: { id },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            // SA-740r2: the web requires a refund tender for a COUNTER order (the cash cap treats no tender as cash)
            counterSale: true,
            // F08 B53: same creditable-invoice shape as processRefund, so
            // refundEstimate below is priced by the same billedBasisFor helper.
            invoices: {
              select: {
                id: true,
                status: true,
                total: true,
                ...INVOICE_TAX_SELECT,
                createdAt: true,
                items: {
                  select: {
                    id: true,
                    orderItemId: true,
                    productId: true,
                    qty: true,
                    subtotal: true,
                    ...INVOICE_ITEM_TAX_SELECT,
                    boxes: true,
                    unitsPerBox: true,
                    pieces: true,
                    product: { select: { unitsPerBox: true } },
                  },
                  orderBy: [{ createdAt: "asc" }, { id: "asc" }], // deterministic fill order (SA-628)
                },
              },
            },
            lineItems: {
              select: {
                ...PACK_LINE_SELECT, // B969: the pack evidence the pieces-basis price reads
                unitPrice: true,
                subtotal: true,
              },
            },
          },
        },
        // isWalkIn: the Resolve dialog offers a walk-in return a refund only (W-913)
        customer: { select: { id: true, businessName: true, isWalkIn: true } },
        items: { include: { product: { select: ORDER_LINE_NAME_SELECT } } },
      },
    });
    if (!ret) throw new NotFoundException("Return not found");
    dropForeignParents(ret); // W-2424 / B1211
    // #2406 (SA-484c): findOne now RENDERS an INLINE row (the order-detail panel links to
    // it) — only the standard-path mutation endpoints (approve/reject/markInTransit/receive/
    // processRefund/cancel, above) still refuse INLINE with INLINE_RETURN_USE_INLINE_ENDPOINTS.
    // An INLINE row's pricing was already resolved at capture (refundAmount), so it skips the
    // priceReturn() re-derivation below, same as findAll.

    // Enrich each return item with orderedQty from the original order. `orderedQty`
    // uses the same pooled-across-lines basis as create()'s cap (soldQtyForProduct,
    // fix-round: the pre-fix single-line `.find()` here could show an operator a cap
    // lower than what create() actually enforces); `unitPrice` stays a single line's
    // rate — display-only — since a pooled per-unit rate has no one line to attribute
    // it to.
    const enrichedItems = ret.items.map((item) => {
      const orderLine = ret.order?.lineItems?.find((li) => li.productId === item.productId);
      return {
        ...item,
        orderedQty: ret.order ? soldQtyForProduct(ret.order as any, item.productId) : null,
        unitPrice: orderLine ? Number(orderLine.unitPrice) : null,
        line: lineOfItem(item, ret.order as any), // SA-1042 rule 8: the item's order line, a snapshot (null when pooled)
      };
    });

    // Surface the resolution: Return.creditNoteId is populated by processRefund but never
    // reached a client before. There is no Prisma relation here (legacy rows may point at a
    // deleted credit note — see WP0's schema note), so the lookup is manual and tolerant of a miss.
    let creditNote: any = null;
    if (ret.creditNoteId) {
      creditNote = await this.prisma.forTenant().creditNote.findFirst({
        where: { id: ret.creditNoteId },
        select: { id: true, creditNoteNumber: true, amount: true, status: true },
      });
    }

    // The same billed-invoice basis processRefund prices from (priceReturn), so a
    // client can show the amount BEFORE resolving without re-deriving box-priced
    // money itself. Pure and DB-free: a read never runs the mint-time headroom
    // query, and an unrefundable basis reports 0 WITH a reason rather than being
    // swallowed into a silent $0 (which is indistinguishable from a DB failure).
    // #2406: an INLINE row skips this — its money was already resolved at capture.
    let refundEstimate: number | null;
    let refusal: string | null | undefined;
    if (ret.kind === "INLINE") {
      refundEstimate = null;
      refusal = "INLINE";
    } else {
      // SA-840 A-2: detail = mint = recorded refund: it reads the credits the same way, leaving this return's own refund out.
      // For a RESOLVED return the estimate is therefore priced against every OTHER credit, so its money is `refundAmount` (the
      // snapshot taken at the refund); a later refund on the same lines moves this estimate, never the recorded amount.
      const { credited } = await this.creditsForPricing(ret.order, this.prisma.forTenant(), {
        returnId: ret.id,
        creditNoteId: ret.creditNoteId,
      });
      const priced = this.priceReturn(
        ret.items,
        ret.order ?? undefined,
        await this.packBasesOf(ret.order),
        credited,
        await this.priorBilledFor(ret.order, this.prisma.forTenant(), ret.id),
      );
      ({ amount: refundEstimate, refusal } = priced);
      if (ret.status !== "REFUNDED" && priced.creditable.length >= 2) {
        const room = await this.roomOverInvoices(
          ret.order,
          priced.creditable,
          this.prisma.forTenant(),
        );
        if (room > 0.001) refundEstimate = Math.min(refundEstimate, room); // what the refund pays
      }
    }

    // The invoice graph is fetched only to price the row — strip it back out (this
    // read returned no invoice money before F08 B53).
    const { invoices: _invoices, ...orderWithoutInvoices } = (ret.order ?? {}) as any;

    return {
      ...ret,
      order: ret.order ? orderWithoutInvoices : ret.order,
      items: enrichedItems,
      creditNote,
      refundEstimate,
      refundEstimateReason: refusal ?? null,
      ...(viewer?.role === "CUSTOMER"
        ? {}
        : {
            refundedBy: await this.refundActorName(
              this.prisma.forTenant(),
              ret,
              ret.tenantId ?? this.prisma.getTenantId(),
            ),
          }),
    };
  }
}
