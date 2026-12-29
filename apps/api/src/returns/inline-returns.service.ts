/**
 * Returns Inside Order Creation — PR-1c: capture / issue / approve / reject / cancel.
 *
 * Stacked directly on PR-1b's quote engine (`InlineReturnsQuoteService`) — `capture()` reuses
 * the SAME pricing pipeline (`priceInlineReturn`) so a captured return's figures never drift
 * from what the tray quoted. The order-tx/`updateOrderItems` "pending row" hook (N-3) and the
 * capture/alert sweeps are PR-1d — `capture()` here is a direct, synchronous entry point
 * against an EXISTING carrying order (design.md §7's mobile "at-stop/operator edit-items 'Add
 * return'" surface), not yet wired into `POST /orders`.
 *
 * Lock order (design.md §5): customer-scoped advisory lock (shared with the STANDARD path's
 * `ReturnsService.create()` — the two must serialize against each other) → carrying `Order FOR
 * UPDATE` → pricing (reads the matching set/prior-returned snapshot under that lock) → `Product`
 * rows (written by the shared `restockReturnItems`). Per-SOURCE-order locking is not taken here (SA-1101 A-6 Part 2,
 * B1279): the customer-scoped lock serializes every return-creating transaction for this customer, and the one
 * thing that can move a source order under a capture, the office change out of DELIVERED (demote, Deliver again,
 * Undo the stop), now takes that same lock first (`lockThenAssertNoLiveReturn`, `returnCustomerLockKey`), so a
 * capture either finishes before the change is counted or starts after it and reads the order as moved. A source order's
 * INVOICE lines — what capture reads from it — are immutable once issued. The lock also covers approve() (SA-1060 A-3, which then takes the carrying
 * and source orders itself); receive() and the parked resolve() are outside it and hold the source
 * order instead.
 *
 * Opus review (BLOCK) fix round, same PR: HIGH-1/2/4 restructure the capture→issue relationship
 * (see `issueCreditInTx`'s doc comment and `sumInlineReturnCredit`'s), HIGH-3 moves approve's
 * body onto a validated DTO, MED-5/6/7 are documented at their own call sites below.
 */
import { numberYear } from "../common/number-year";
import { SYSTEM_RECORDER } from "../invoices/payment-row-writer";
import {
  INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS,
  assertReplayItems,
  inlineReturnItemsFingerprint,
} from "./inline-return-fingerprint";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { MovementType, Prisma, UserRole } from "@prisma/client";
import { lockProductsForStock } from "../common/product-locks";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { applyStockMovements } from "../inventory/stock-movements";
import { roundMoney, scaleFrozenSplit } from "@routeflow/pricing";
import { PrismaService } from "../prisma/prisma.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService, type FiledPeriod } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import {
  creditPaymentTargets,
  lockCreditNotes,
  lockOrderRow,
  lockOrderRows,
} from "../credit-notes/credit-note-locks";
import { NumberingService } from "../import/numbering.service";
import {
  countCreditableInvoices,
  lineTakeRefusal,
  loadLineCredits,
  loadOrderPool,
  loadOrderRefundRoom,
  orderRoomRefusal,
  pooledTakeRefusal,
  toHeadroomLine,
  type HeadroomLine,
} from "../credit-notes/line-credit-headroom";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { IdempotencyService } from "../common/idempotency.service";
import { AddonService } from "../billing/addon.service";
import { NO_RESTOCK_REASONS } from "./returns.service";
import { restockReturnItems } from "./returns-restock.util";
import { billedPart } from "./never-billed-split";
import { lockReturnsOfSale, saleCreditTargets, settleSaleCreditInTx } from "./sale-credit";

/** F8: a stored INLINE row that is wholly never billed (frozen at capture, no invoice line behind it). */
const isNeverBilledRow = (i: { sourceInvoiceItemId?: string | null; neverBilledQty?: unknown }) =>
  !i.sourceInvoiceItemId && Number(i.neverBilledQty ?? 0) > 0;
import { inlineRestockFactors } from "../products/pack-intro-undo";
import { withAfterCommit, type AfterCommit } from "../common/after-commit";
import {
  alreadyUndone,
  consumed,
  creditOnInvoices,
  openCashBillInTx,
  othersOverCredited,
  readCashBill,
  readCashLeft,
  shownCash,
  takeCashOffInTx,
  writeCashBillInTx,
} from "./cash-left";
import type { UndoReturnDto } from "./dto/undo-return.dto";
import { sumInlineReturnCredit } from "./inline-return-credit.util";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { creditOverrideAuditItems } from "./inline-returns-pricing";
import { assertWalkInCaptureRefused } from "./walk-in-return-guard";
import { assertCreditCustomerNotWalkIn } from "../credit-notes/walk-in-credit-guard";
import type { CaptureInlineReturnDto, InlineReturnLinesDto } from "./dto/capture-inline-return.dto";
import type { ApproveInlineReturnDto } from "./dto/approve-inline-return.dto";
import type { RefundInlineReturnDto } from "./dto/refund-inline-return.dto";
import {
  assertInlineSourcesOpen,
  EXTERNAL_REFUND_METHOD,
  INLINE_REFUND_AUDIT_ACTION,
  INLINE_STORE_CREDIT_AUDIT_ACTION,
  canRefundRole,
  inlineReturnAmount,
  isRefundPending,
  isResolvedReturn,
  loadSourceInvoicesState,
  lockRefundInvoices,
  refundSourcesRefusal,
  lockRefundOrders,
  type RefundTender,
} from "./inline-return-refund";
import { assertSaleNotTakenBack } from "../invoices/correction/take-back-payments";
import { assertCashRefundWithinCap, cashPartsOf, refundAmountsBySale } from "./cash-refund-cap";
import { returnCashPaid } from "../refunds/refund-reader";
import { payReturnCash } from "../refunds/return-cash-payout";
import {
  dbClockNow,
  lockCounterClose,
  tillRegisterOfSale,
  tillRegisterStampedUnderLock,
} from "./counter-close-lock";
import { isTransactionExpired, refundBusy } from "./standard-refund-claim";
import { isLockUnavailableError } from "../common/db-locks";
import { txConflictState } from "../common/tx-retry";
import { assertCounterWindowOpen } from "./counter-close-window";
import {
  refundTenderColumn,
  refundTenderData,
  refundTenderOfColumn,
  refundTenderOfReturn,
} from "./refund-tender";
import { selectEditRevertedInvoices } from "../invoices/order-edit-revert-set";
import { uniqueViolationOn } from "../common/prisma-unique";
import { ledgerDocumentTargets, lockLedgerDocumentRows } from "../regulated/ledger-locks";
import { returnCustomerLockKey } from "./return-customer-lock";
import { denialText } from "../billing/denial-text";
import { doorSkipsAddon, type InlineReturnDoor } from "./inline-returns-doors";
import type { QuoteInlineReturnDto } from "./dto/quote-inline-return.dto";
import type { InlineReturnHeadroomRefusal, InlineUndoPreview } from "@routeflow/types";

/** The chunk fields the line-headroom check reads (the quote's and the capture's priced chunks both carry them). */
type HeadroomChunk = {
  sourceInvoiceItemId: string | null;
  pieces: number;
  subtotal: number;
  taxAmount?: number;
  categoryTax?: number;
};

/** SA-1090 A-1: the standalone capture transaction's budget; the same 15 s the order paths give the same work (orders.service.ts). */
export const INLINE_CAPTURE_TX_TIMEOUT_MS = 15_000;

/** design.md §8 — the ONE gate every money-writing method here re-checks itself,
 * regardless of the registry's rollout state (the `AddonGuard` on the controller courtesy-
 * allows a `dark` key; a service-level money write never does). */
const INLINE_RETURNS_ADDON_KEY = "orders_inline_returns";

/**
 * The capture service's own refusal codes (SA-204). The mobile capture classifier
 * (apps/mobile/lib/inline-return-submit-key.ts) settles a 4xx ONLY when the body carries one of
 * these — a post-lookup business refusal is terminal, everything else (401/403/408/429, a code-
 * less 400 from the validation pipe, 5xx, no response) keeps the nonce. Pinned set-equal to the
 * mobile copy by inline-returns.service.spec.ts.
 */
export const INLINE_RETURN_ERROR_CODES = {
  ORDER_NOT_FOUND: API_ERROR_CODES.INLINE_RETURN_ORDER_NOT_FOUND,
  ORDER_CUSTOMER_MISMATCH: API_ERROR_CODES.INLINE_RETURN_ORDER_CUSTOMER_MISMATCH,
  ORDER_CANCELLED: API_ERROR_CODES.INLINE_RETURN_ORDER_CANCELLED,
  RETURN_KEY_CONFLICT: API_ERROR_CODES.INLINE_RETURN_KEY_CONFLICT,
  // #2424: the same key, the same customer/order, but DIFFERENT items: not a replay. The client
  // treats it as a definite refusal (settles its nonce), so its next capture mints a new key.
  RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS: INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS,
  // B961 / SA-071c: staff confirming goods the customer already returned or was credited for must give a reason.
  ALREADY_RETURNED_REASON_REQUIRED: API_ERROR_CODES.INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED,
} as const;

/** B961 (SA-071f N3): the hold reasons of an INLINE return awaiting staff approval. ALREADY_RETURNED wins over DRIVER_CAP (it needs a reason). */
export const ALREADY_RETURNED_HOLD_REASON = "ALREADY_RETURNED";
/**
 * SA-1060 PR-1: the holds staff can approve or reject. This is the api's one list (a VALUE import of @routeflow/types crashes the
 * compiled api at boot, so it cannot read the shared copy); the approval screen reads `INLINE_HOLD_REASONS` from @routeflow/types,
 * and inline-hold-reasons.shared.spec.ts pins the two set-equal.
 */
export const INLINE_HOLD_REASONS = ["DRIVER_CAP", ALREADY_RETURNED_HOLD_REASON] as const;
const isInlineHold = (reason: string | null | undefined): boolean =>
  reason != null && (INLINE_HOLD_REASONS as readonly string[]).includes(reason);

/** B961: the readable sentences (driver hold; staff reason refusal). One place, so web/mobile never hand-roll them. */
export const ALREADY_RETURNED_HOLD_MESSAGE =
  "This product was already returned or credited for this customer, so the credit is held for the office to confirm. The goods are recorded; no credit is issued until staff approve it with a reason.";
export const ALREADY_RETURNED_REASON_MESSAGE =
  "Some of these goods were already returned or credited for this customer. Enter a reason to credit them again.";

/** The 409 code of a returnKey already held (create's preflight: a replay, or a real collision). */
export const INLINE_RETURN_KEY_TAKEN = API_ERROR_CODES.INLINE_RETURN_KEY_TAKEN;

@Injectable()
export class InlineReturnsService {
  private readonly logger = new Logger(InlineReturnsService.name);

  constructor(
    private readonly prisma: PrismaService,
    readonly gateway: RouteFlowGateway,
    readonly ledger: RegulatedLedgerService,
    readonly creditNotes: CreditNotesService,
    private readonly numbering: NumberingService,
    private readonly addonService: AddonService,
    readonly quoteService: InlineReturnsQuoteService,
    private readonly idempotency: IdempotencyService,
    @Optional() private readonly permissions?: OperatorPermissionsService,
  ) {}

  /** design.md §8: fail-closed regardless of the registry's dark/enforced state. A
   * SUPER_ADMIN context (`tenantId === null`) is never addon-gated — mirrors `AddonGuard`. B1660: a door in the closed
   * un-gated union (`UNGATED_INLINE_RETURN_DOORS`) skips only this check; the default door "inline" is gated. */
  private async assertGranted(
    tenantId: string | null,
    door: InlineReturnDoor = "inline",
  ): Promise<void> {
    if (!tenantId || doorSkipsAddon(door)) return;
    if (!(await this.addonService.hasAddon(tenantId, INLINE_RETURNS_ADDON_KEY))) {
      throw new ForbiddenException(denialText({ keys: [INLINE_RETURNS_ADDON_KEY] }));
    }
  }

  private restockDefault(reason: string | undefined): boolean {
    return !NO_RESTOCK_REASONS.has(reason ?? "");
  }

  /** #2424: a same-pair replay must carry the same items as the stored capture, else 409. */
  private assertReplaySameItems(
    existing: { id: string; returnNumber?: string | null; capturePayload?: unknown },
    dto: { items: any[]; reason?: string | null; resolution?: string | null },
  ) {
    assertReplayItems(existing, dto, this.logger);
  }

  /** MED-7: true only for a P2002 whose violated constraint is `returnKey`'s own unique index
   * (B1186: read through common/prisma-unique, so the pg adapter's shape counts, and an
   * unreported or unrelated constraint - a returnNumber collision - does not). */
  private isReturnKeyConflict(err: any): boolean {
    return uniqueViolationOn(err, "Return_tenantId_returnKey_key", { exact: true });
  }

  async reverseLedgerForReturn(tx: any, ret: { id: string; items: any[] }): Promise<void> {
    // Regulated ledger reversal, grouped per SOURCE order — an inline return's goods can come
    // from MULTIPLE source orders, unlike a STANDARD return.
    const bySource = new Map<string, Map<string, number>>();
    // F8 (L-427): only the billed part reverses; never-billed pieces were never charged (the STANDARD receive's rule)
    for (const item of (ret.items as any[]).map(billedPart)) {
      if (!item.sourceOrderId || !(Number(item.qty) > 0)) continue;
      const m = bySource.get(item.sourceOrderId) ?? new Map<string, number>();
      m.set(item.productId, (m.get(item.productId) ?? 0) + Number(item.qty));
      bySource.set(item.sourceOrderId, m);
    }
    for (const [sourceOrderId, returnedByProduct] of bySource) {
      await this.ledger.reverseReturnEntries({
        returnId: ret.id,
        orderId: sourceOrderId,
        returnedByProduct,
        // capture()'s ReturnItem.qty comes from priced.chunks[].pieces — genuinely
        // piece-denominated, unlike the standard path's ReturnItem.qty.
        returnedUnit: "PIECES",
        db: tx,
      });
    }
  }

  /** MED-5: a DRIVER may only capture against an order that's actually on their own current
   * route run (§7's "at-stop 'Add return'" surface — a driver has no business touching an
   * arbitrary tenant order). `routeRunStopId` is already required for a DRIVER by
   * `priceInlineReturn`'s own M8 check (stop ownership + run IN_PROGRESS, run BEFORE this);
   * this adds the piece M8 doesn't cover — that the CAPTURED order itself is on that same
   * run, not just that the stop/run belong to the driver. */
  private async assertDriverOwnsOrder(
    tx: any,
    dto: CaptureInlineReturnDto,
    order: { routeRunId: string | null },
  ): Promise<void> {
    if (!dto.routeRunStopId) {
      throw new ForbiddenException("routeRunStopId is required for a driver capture");
    }
    const stop = await tx.routeRunStop.findFirst({
      where: { id: dto.routeRunStopId },
      select: { routeRunId: true },
    });
    if (!stop || !order.routeRunId || stop.routeRunId !== order.routeRunId) {
      throw new ForbiddenException("This order is not on your current route run");
    }
  }

  /**
   * #2094 (SA-194): the gate every in-order caller runs FIRST, before any read: a buyer never
   * captures a return at order entry, and the add-on is re-checked by the service regardless of
   * the registry's rollout state.
   */
  async assertInlineReturnAllowed(
    user: JwtPayload,
    door: InlineReturnDoor = "inline",
  ): Promise<void> {
    if (user.role === UserRole.CUSTOMER) {
      throw new ForbiddenException("Buyers cannot capture returns at order entry");
    }
    await this.assertGranted(this.prisma.getTenantId(), door);
  }

  /** B1660: the quote through a door; the quote engine itself carries no add-on check (the gated route's AddonGuard did). */
  async quote(dto: QuoteInlineReturnDto, user: JwtPayload, door: InlineReturnDoor = "inline") {
    await this.assertInlineReturnAllowed(user, door); // the order paths' own check, with the door
    const quoted = await this.quoteService.quote(dto, user, { memoFields: door === "credit-memo" });
    if (door !== "credit-memo") return quoted;
    // B1660 PR-3c (plan-w1504 lens ruling): the Credit memo form shows the capture's OWN line-headroom refusal as the clerk types,
    // read-only and never thrown, from the quote's own priced chunks. The gated order-entry and driver quote pays for no extra read.
    return {
      ...quoted,
      headroomRefusal: await this.lineHeadroomRefusal(this.prisma.forTenant(), quoted.chunks, {
        readOnly: true,
      }),
    };
  }

  /**
   * The customer-scoped advisory lock (transaction-scoped, on the caller's own tx connection): the
   * ONE definition, shared by the standalone capture and the order create/edit paths. It must be
   * the tx's FIRST statement, before any row lock: house order advisory -> Return -> Order ->
   * Invoice -> rows (SA-214). Inline and STANDARD return creation for one customer serialize on it.
   */
  async lockCustomerInTx(tx: any, customerId: string): Promise<void> {
    // SA-1101 A-7: the key's tenant is the CUSTOMER ROW's, so a tenantless call (a SUPER_ADMIN) takes the same lock as
    // the live-return guard and every tenant seat. A plain read, not a row lock: SA-214's order is unchanged and
    // this is still the transaction's first lock.
    const customer = await tx.customer.findUnique({
      where: { id: customerId },
      select: { id: true, tenantId: true },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    await this.idempotency.acquireLock(
      returnCustomerLockKey({ customerId, tenantId: customer.tenantId ?? null }, this.idempotency),
      tx,
    );
  }

  /**
   * #2094 (SA-221): an order create reserves the credit-note number ONCE, before its P2002 retry
   * loop, and reuses it across attempts (a final failure burns it, as a burned order number does
   * today). Own short transaction, never inside a caller's tx that holds rows.
   */
  reserveCreditNoteNumber(): Promise<string> {
    const tenantId = this.prisma.getTenantId();
    return numberYear(this.prisma, tenantId).then((year) =>
      this.numbering.reserveNext("CREDIT_NOTE", { year, tenantId: tenantId ?? undefined }),
    );
  }

  /**
   * #2094 (Opus N1): validate a NEW order's return BEFORE its credit-note number is reserved, so a
   * refused request burns none. Unlocked and read-only: any existing INLINE returnKey is a 409 (a true
   * replay of this order returned earlier, in create()'s idempotency pre-check), then a DRY-RUN of the
   * pricing engine (a stale quote or an unmatchable line refuses here). Returns the dry-run total so
   * the caller can skip the reservation for a $0 return. The in-tx checks stay as the backstop.
   */
  async preflightNewOrderReturn(
    lines: InlineReturnLinesDto,
    customerId: string,
    user: JwtPayload,
  ): Promise<number> {
    // B1106: the stop this return is captured at is stored on the Return below (captureInTx, inside the tx, where the proof
    // cannot run). A DRIVER's stop is proven by the quote's own-run check; the staff path stored it unread.
    if (user.role !== UserRole.DRIVER) {
      await assertRefsInTenant(this.prisma, { routeRunStopIds: [lines.routeRunStopId] });
    }
    const db = this.prisma.forTenant();
    if (lines.returnKey) {
      const pre = await db.return.findFirst({
        where: { returnKey: lines.returnKey, kind: "INLINE" },
        select: { id: true },
      });
      if (pre) {
        throw new ConflictException({
          code: INLINE_RETURN_KEY_TAKEN,
          message: "A different return already used this capture key",
        });
      }
    }
    // SA-740: a NEW order has no id yet, so a walk-in cannot default a source here: it is refused (SOURCE_SALE_REQUIRED),
    // failing closed (a counter return rides on its sale through the capture endpoint, never a nested order create).
    const priced = await this.quoteService.priceInlineReturn(
      { customerId, items: lines.items, routeRunStopId: lines.routeRunStopId },
      user,
      db,
    );
    // B961: a staff order create without the already-returned reason refuses HERE, before the number is reserved.
    this.alreadyReturnedPolicy(lines.items, priced.chunks, user);
    return priced.total;
  }

  /** Post-commit only, like every credit-note event here. */
  emitCreditIssued(tenantId: string | null, minted: any): void {
    this.emitCreditNoteCreated(tenantId, minted);
  }

  /**
   * capture()'s transaction body, VERBATIM, minus the customer advisory lock: the CALLER holds it
   * (`standalone capture` takes it first thing in its own tx; the order create/edit paths take it as
   * their first statement, before any row lock: house order advisory -> Return -> Order -> Invoice ->
   * rows, SA-214). Never opens a transaction, never takes a lock of its own on the customer, and
   * never calls anything that does (source-pinned in inline-returns-source-pins.spec.ts).
   *
   * `opts.orderRouteRunId`: a NEW order links its run after its own transaction, so a DRIVER's
   * ownership check would otherwise see `routeRunId: null`; the create path passes the run it
   * already validated.
   */
  async captureInTx(
    tx: any,
    dto: CaptureInlineReturnDto,
    user: JwtPayload,
    opts: { orderRouteRunId?: string | null; forRefund?: boolean } = {},
  ): Promise<{ replayed: boolean; ret: any; overCap: boolean }> {
    const tenantId = this.prisma.getTenantId();
    // SA-740 (row 190): lock the carrying order, plus the SOURCE sale when it is a different one, in ONE id-sorted,
    // tenant-bound statement (the set and order `refund()` takes, so a capture and a refund cannot deadlock). It replaces
    // the old carrying-only lock, which had no tenant predicate. The customer advisory lock the caller holds stays first.
    // F8 (ROW_LOCK_ORDER): the source orders whose never-billed gap the pricing reads join the SAME statement, so every Order
    // row is taken id-sorted in one go (a refund locking its carrying and source orders cannot cross it).
    const gapOrderIds = await this.quoteService.gapOrderIdsForCapture(tx, dto, {
      defaultSourceOrderId: dto.orderId,
    });
    const lockedOrderIds = [
      ...new Set([dto.orderId, ...(dto.sourceOrderId ? [dto.sourceOrderId] : []), ...gapOrderIds]),
    ];
    await lockRefundOrders(tx, tenantId, lockedOrderIds);
    const order = await tx.order.findFirst({
      where: { id: dto.orderId },
      select: { id: true, customerId: true, total: true, status: true, routeRunId: true },
    });
    if (!order) {
      throw new NotFoundException({
        code: INLINE_RETURN_ERROR_CODES.ORDER_NOT_FOUND,
        message: "Order not found",
      });
    }
    if (order.customerId !== dto.customerId) {
      throw new BadRequestException({
        code: INLINE_RETURN_ERROR_CODES.ORDER_CUSTOMER_MISMATCH,
        message: "Order does not belong to this customer",
      });
    }
    if (order.status === "CANCELLED") {
      throw new BadRequestException({
        code: INLINE_RETURN_ERROR_CODES.ORDER_CANCELLED,
        message: "Cannot capture a return against a cancelled order",
      });
    }
    if (user.role === UserRole.DRIVER) {
      await this.assertDriverOwnsOrder(tx, dto, {
        routeRunId: order.routeRunId ?? opts.orderRouteRunId ?? null,
      });
    }

    // Re-check the replay key INSIDE the lock — a racer that lost the acquire above may
    // have committed a matching row while this call waited for it. MED-7 (re-review):
    // only trusted as a replay when it matches THIS (customerId, orderId) — the same
    // rule the pre-tx check and the post-catch P2002 recovery both apply. A returnKey
    // collision against a DIFFERENT customer/order here is a genuine conflict, never a
    // silent replay of someone else's return.
    if (dto.returnKey) {
      const raced = await tx.return.findFirst({
        where: { returnKey: dto.returnKey, kind: "INLINE" },
        include: { items: true },
      });
      if (raced) {
        if (raced.customerId !== dto.customerId || raced.orderId !== dto.orderId) {
          throw new ConflictException({
            code: INLINE_RETURN_ERROR_CODES.RETURN_KEY_CONFLICT,
            message: "A different return already used this capture key",
          });
        }
        // #2424 + F6: the effective resolution of THIS call is the one the caller passed (opts.forRefund)
        this.assertReplaySameItems(raced, {
          ...dto,
          resolution: opts.forRefund ? "REFUND" : "STORE_CREDIT",
        });
        return {
          replayed: true as const,
          ret: this.withHoldMessage(raced),
          overCap: isInlineHold(raced.holdReason),
        };
      }
    }

    // Same pricing engine the quote endpoint uses, run on THIS transaction's client so
    // it reads the matching-set/prior-returned snapshot under the lock just taken.
    const priced = await this.quoteService.priceInlineReturn(
      {
        customerId: dto.customerId,
        items: dto.items,
        routeRunStopId: dto.routeRunStopId,
        sourceOrderId: dto.sourceOrderId,
        preferOrderId: dto.preferOrderId,
      },
      user,
      tx,
      // SA-740: a WALK-IN's return is from the sale carrying it unless the caller names another source. F8: each source
      // order's never-billed gap is read and taken under that order's row lock.
      { defaultSourceOrderId: dto.orderId, lockGapOrders: lockedOrderIds },
    );

    // B948 / SA-628a (c): a source line may never be credited past its value by a credit note + an inline return.
    await this.assertWithinLineHeadroom(tx, priced.chunks);

    // W-913: a walk-in return is a till refund, never store credit: judged before any write (a REFUND keeps assertRefundable)
    if (!opts.forRefund) {
      await assertWalkInCaptureRefused(tx, { customerId: order.customerId, user, priced });
    }

    // SA-727: a REFUND-resolution capture is refused HERE, before any write, unless the refund could succeed: every returned
    // line on a source invoice paid in full, and worth money. Otherwise the goods would be restocked with no way to resolve
    // them but store credit. (The refund endpoint re-checks all of it under its own locks.)
    if (opts.forRefund) await this.assertRefundable(tx, priced);

    // §4 N-5: Σ (committed credit of non-cancelled inline returns already on this
    // order), read under the carrying-order lock just taken — the driver cap compares
    // Σ+this return's total against the order's gross (config driverCreditCap = 0 =
    // gross, PR-1..3's fixed default; no config reader yet).
    const priorCredit = await sumInlineReturnCredit(tx, dto.orderId);
    const cap = roundMoney(Number(order.total ?? 0));
    const wouldBe = roundMoney(priorCredit + priced.total);
    const isDriver = user.role === UserRole.DRIVER;
    // Re-review LOW-MED: a zero-total return has nothing to hold — a $0.00 "credit
    // awaiting approval" is never a real DRIVER_CAP case, so it's excluded even when
    // Σ is already at/over the order's gross.
    const driverCap = isDriver && priced.total > 0.001 && wouldBe > cap + 0.001;
    // B961: a chunk of goods already returned/credited is staff-with-a-reason only; a DRIVER's capture is HELD (the same hold as
    // the driver cap: nothing restocked, reversed or credited until the office approves it).
    const alreadyReturned = this.alreadyReturnedPolicy(dto.items, priced.chunks, user);
    const arHeld = alreadyReturned.held && priced.total > 0.001;
    const overCap = driverCap || arHeld;

    const year = await numberYear(tx, tenantId);
    const returnNumber = await this.numbering.reserveNext("RETURN", {
      year,
      tenantId: tenantId ?? undefined,
      tx,
    });

    const itemsData = priced.chunks.map((c) => {
      const dtoItem = dto.items.find((i) => i.productId === c.productId);
      const reason = dtoItem?.reason ?? dto.reason ?? "EXCESS_ORDER";
      return {
        productId: c.productId,
        qty: c.pieces,
        reason,
        condition: dtoItem?.condition,
        // SA-1060 PR-2: goods this customer was never sold are never added to stock. Keyed on the CHUNK the pricer flagged, so
        // neither the reason nor a DTO `restock: true` can switch it on; every other chunk is exactly as before.
        restock: c.neverSold ? false : (dtoItem?.restock ?? this.restockDefault(reason)),
        sourceOrderId: c.sourceOrderId,
        sourceInvoiceItemId: c.sourceInvoiceItemId,
        sourceOrderItemId: c.sourceOrderItemId,
        // F8: never-billed pieces are frozen at capture, in PIECES (this row's axis); null on every billed chunk
        neverBilledQty: c.neverBilled ? c.pieces : null,
        unitPrice: c.unitPrice,
        subtotal: c.subtotal,
        taxAmount: c.taxAmount,
        categoryTax: c.categoryTax,
        priceSource: c.priceSource,
        originalPrice: c.originalPrice ?? null,
        overrideReason: c.overrideReason ?? null,
        overriddenBy: c.overriddenBy ?? null,
        tenantId, // nested creates bypass the tx proxy's auto-injection
      };
    });

    // MED-7: NO try/catch around this insert — a P2002 here aborts the transaction
    // (25P02); any further query on `tx` would itself fail on the aborted connection.
    // Let it propagate to the OUTER catch below, which re-checks on a fresh connection.
    const created = await tx.return.create({
      data: {
        returnNumber,
        orderId: dto.orderId,
        customerId: dto.customerId,
        reason: dto.reason ?? "EXCESS_ORDER",
        notes: dto.notes,
        photoUrls: dto.photoUrls ?? [],
        status: "RECEIVED",
        kind: "INLINE",
        // SA-727a: a REFUND capture STORES its intent on the row (a pending refund: refundMethod set, refundedAt and
        // refundAmount null). Every store-credit path - the capture-replay re-issue, issueCredit and its CAS - keys on
        // refundMethod IS NULL, so a replay can never turn the return into store credit. Net sales and sales-facts
        // key on refundedAt, so a pending refund counts nowhere. holdReason is NOT used: cancel() reads it.
        ...(opts.forRefund
          ? { refundMethod: EXTERNAL_REFUND_METHOD, refundedAt: null, refundAmount: null }
          : {}),
        returnKey: dto.returnKey,
        // #2424: what a replay must match (F6: items AND resolution, a REFUND capture says so)
        capturePayload: inlineReturnItemsFingerprint(
          dto.items,
          dto.reason,
          opts.forRefund ? "REFUND" : "STORE_CREDIT",
        ),
        capturedById: user.sub,
        capturedRole: user.role,
        routeRunStopId: dto.routeRunStopId,
        creditSubtotal: priced.subtotal,
        creditTax: priced.taxAmount,
        creditCategoryTax: priced.categoryTax,
        ...(overCap
          ? {
              // ALREADY_RETURNED wins over DRIVER_CAP: it is the stricter hold (approve() needs a reason)
              holdReason: arHeld ? ALREADY_RETURNED_HOLD_REASON : "DRIVER_CAP",
              heldAmount: priced.total,
            }
          : {}),
        items: { create: itemsData },
      },
      include: { items: true },
    });

    // B961: ONE audit row per capture naming the actor, the goods and the REASON of every confirmed already-returned chunk.
    if (alreadyReturned.confirmed.length > 0) {
      await tx.auditLog.create({
        data: {
          userId: user.sub,
          action: "inline_return.already_returned_credit",
          entityType: "Return",
          entityId: created.id,
          meta: {
            orderId: dto.orderId,
            customerId: dto.customerId,
            items: alreadyReturned.confirmed,
          },
        },
      });
    }

    // #2695 (SA-557): ONE in-tx audit row naming every lowered credit — the default it replaced,
    // the price typed, and why. A held (DRIVER_CAP) return cannot carry one: overrides are staff-only.
    const overridden = priced.chunks.filter((c) => c.priceSource === "MANUAL");
    if (overridden.length > 0) {
      await tx.auditLog.create({
        data: {
          userId: user.sub,
          action: "inline_return.price_override",
          entityType: "Return",
          entityId: created.id,
          meta: {
            orderId: dto.orderId,
            customerId: dto.customerId,
            items: creditOverrideAuditItems(overridden),
          },
        },
      });
    }

    if (!overCap) {
      // HIGH-4: restock/ledger reversal happens NOW only for a return that is NOT
      // held — a DRIVER_CAP hold defers both to approve() (design §5), so goods aren't
      // released from inventory until an operator actually approves the credit.
      await restockReturnItems(tx, created, user.sub);
      await this.reverseLedgerForReturn(tx, created);
    } else {
      if (arHeld) {
        // B961: EVIDENCE of why it is held (staff-facing). The hold itself is the `holdReason` COLUMN (SA-071f N3): approve() reads that.
        await tx.auditLog.create({
          data: {
            userId: user.sub,
            action: "inline_return.already_returned_hold",
            entityType: "Return",
            entityId: created.id,
            meta: {
              orderId: dto.orderId,
              customerId: dto.customerId,
              heldAmount: priced.total,
              items: priced.chunks
                .filter((c) => c.alreadyReturned)
                .map((c) => ({ productId: c.productId, qty: c.pieces, subtotal: c.subtotal })),
            },
          },
        });
      }
      // §4: in-tx audit row — the socket/push alert + tenant-grouped alert sweep
      // (`RETURN_QTY_MISMATCH`) are PR-1d; this row is what 1d's sweep will read.
      await tx.auditLog.create({
        data: {
          userId: user.sub,
          action: "inline_return.driver_cap_hold",
          entityType: "Return",
          entityId: created.id,
          meta: {
            orderId: dto.orderId,
            customerId: dto.customerId,
            capturedById: user.sub,
            capturedRole: user.role,
            heldAmount: priced.total,
            priorCredit,
            orderGross: cap,
            reason: arHeld ? ALREADY_RETURNED_HOLD_REASON : "DRIVER_CAP",
          },
        },
      });
    }

    return {
      replayed: false as const,
      // B961: tell the driver WHY it is held (readable; not persisted: derived from the `holdReason` COLUMN, here and on a replay)
      ret: arHeld
        ? { ...created, alreadyReturnedHold: true, holdMessage: ALREADY_RETURNED_HOLD_MESSAGE }
        : created,
      overCap,
    };
  }

  /** SA-727 (M3): a refund needs every source invoice paid in full; a $0 return has nothing to refund. */
  private async assertRefundable(
    tx: any,
    priced: {
      total: number;
      chunks: Array<{ sourceInvoiceItemId: string | null; neverBilled?: boolean }>;
    },
  ): Promise<void> {
    if (!(priced.total > 0.001)) {
      throw new ConflictException({
        code: API_ERROR_CODES.RETURN_NOT_REFUNDABLE,
        message: "This return is worth $0.00, so there is nothing to refund.",
      });
    }
    const src = await loadSourceInvoicesState(
      tx,
      // F8: a never-billed chunk names no invoice line and credits 0.00: it never asks for a paid invoice
      priced.chunks.filter((c) => !c.neverBilled).map((c) => c.sourceInvoiceItemId),
    );
    // paid in full AND none of it store credit (F4): the ONE refusal, shared with the STANDARD refund
    const refusal = refundSourcesRefusal(src);
    if (refusal) throw refusal;
  }

  /** B961 (Opus N4): a REPLAY of a hold-because-already-returned capture keeps the readable message (derived from the
   * `holdReason` COLUMN, never an audit row). */
  private withHoldMessage<T extends { holdReason?: string | null }>(ret: T): T {
    return ret.holdReason === ALREADY_RETURNED_HOLD_REASON
      ? { ...ret, alreadyReturnedHold: true, holdMessage: ALREADY_RETURNED_HOLD_MESSAGE }
      : ret;
  }

  /**
   * B961 / SA-071c: the policy for an `alreadyReturned` chunk (goods the customer already returned or was credited for).
   * STAFF (OPERATOR/TENANT_ADMIN) may credit it only with a REASON on the line (400 coded, readable, nothing written);
   * a DRIVER's capture is held for the office; a buyer never reaches here (the pricing refuses CUSTOMER first). Pure.
   */
  private alreadyReturnedPolicy(
    items: ReadonlyArray<{ productId: string; alreadyReturnedReason?: string }>,
    chunks: ReadonlyArray<{
      productId: string;
      pieces: number;
      subtotal: number;
      alreadyReturned?: boolean;
    }>,
    user: JwtPayload,
  ): {
    held: boolean;
    confirmed: Array<{ productId: string; qty: number; subtotal: number; reason: string }>;
  } {
    const flagged = chunks.filter((c) => c.alreadyReturned);
    if (flagged.length === 0) return { held: false, confirmed: [] };
    if (user.role === UserRole.DRIVER) return { held: true, confirmed: [] };
    const confirmed: Array<{
      productId: string;
      qty: number;
      subtotal: number;
      reason: string;
    }> = [];
    for (const c of flagged) {
      const reason = items
        .filter((i) => i.productId === c.productId)
        .map((i) =>
          typeof i.alreadyReturnedReason === "string" ? i.alreadyReturnedReason.trim() : "",
        )
        .find((r) => r.length > 0);
      if (!reason) {
        throw new BadRequestException({
          code: INLINE_RETURN_ERROR_CODES.ALREADY_RETURNED_REASON_REQUIRED,
          message: ALREADY_RETURNED_REASON_MESSAGE,
          productId: c.productId,
        });
      }
      confirmed.push({ productId: c.productId, qty: c.pieces, subtotal: c.subtotal, reason });
    }
    return { held: false, confirmed };
  }

  /**
   * #2094 (Opus R1, B215 class): validate a return BEFORE the caller does anything that commits on its
   * own connection (updateOrderItems' un-tx'd revertLinkedInvoicesForOrderEdit flips a SENT invoice to
   * DRAFT). Every refusal captureInTx would throw later, inside the tx, would otherwise roll back the
   * edit but leave that invoice reverted for good. Unlocked and read-only: an unlocked returnKey read
   * like capture()'s (a key on ANOTHER customer/order is a 409; the same pair is a replay, nothing to
   * price), the driver's stop/run checks, and a DRY-RUN of the pricing engine (a stale quote or an
   * unmatchable line refuses here). The in-tx checks stay as the backstop under the locks.
   *
   * The returned total is ONLY a gate (and a replay signal: null). The in-tx price, read under the
   * locks, is authoritative and may differ (a stale price race), so the caller never uses this figure
   * to decide whether an in-tx counter reservation is needed: it reserves ahead regardless (SA-292).
   *
   * #2178 (closes the L1 residual, SA-321): on an UNDELIVERED order edit the caller passes
   * `revertOrderId`, and the dry run prices against the matching set as it will be AFTER
   * `revertLinkedInvoicesForOrderEdit` — the invoices that revert turns into DRAFTs of an undelivered
   * order are left out (the ONE selection, invoices/order-edit-revert-set.ts). So a boxed return whose
   * only pack evidence is this order's own SENT invoice now refuses INLINE_RETURN_PACK_UNKNOWN HERE,
   * before the revert commits, instead of in the tx after it (the B215 class).
   */
  async preflightCapture(
    dto: CaptureInlineReturnDto,
    user: JwtPayload,
    order: { routeRunId: string | null },
    // #2178: set on an UNDELIVERED order edit, whose linked-invoice revert runs next: price against
    // the matching set as it will be AFTER that revert (the reverted invoices left out), so a return
    // whose only pack evidence is this order's own SENT invoice refuses HERE, before the revert.
    opts: { revertOrderId?: string } = {},
  ): Promise<number | null> {
    // B1106: same staff-path proof as preflightNewOrderReturn, before any read (the order edit's own entry).
    if (user.role !== UserRole.DRIVER) {
      await assertRefsInTenant(this.prisma, { routeRunStopIds: [dto.routeRunStopId] });
    }
    const db = this.prisma.forTenant();
    if (dto.returnKey) {
      const pre = await db.return.findFirst({
        where: { returnKey: dto.returnKey, kind: "INLINE" },
        select: {
          id: true,
          returnNumber: true,
          customerId: true,
          orderId: true,
          capturePayload: true,
        },
      });
      if (pre) {
        if (pre.customerId !== dto.customerId || pre.orderId !== dto.orderId) {
          throw new ConflictException("A different return already used this capture key");
        }
        this.assertReplaySameItems(pre, dto); // #2424
        return null; // a replay of THIS return: nothing to price or reserve; the in-tx check returns the row
      }
    }
    if (user.role === UserRole.DRIVER) await this.assertDriverOwnsOrder(db, dto, order);
    const excludeInvoiceIds = opts.revertOrderId
      ? (await selectEditRevertedInvoices(db, opts.revertOrderId)).map((inv) => inv.id)
      : [];
    const priced = await this.quoteService.priceInlineReturn(
      {
        customerId: dto.customerId,
        items: dto.items,
        routeRunStopId: dto.routeRunStopId,
        sourceOrderId: dto.sourceOrderId,
      },
      user,
      db,
      { excludeInvoiceIds, defaultSourceOrderId: dto.orderId },
    );
    // B961: staff without the reason refuse HERE too (before the caller's revert commits); a driver is held at capture.
    this.alreadyReturnedPolicy(dto.items, priced.chunks, user);
    // B948 (Opus r1, B215 class): the SAME line-headroom refusal, read-only (no Invoice write, no lock), BEFORE the caller's
    // un-tx'd revert commits SENT->DRAFT; the in-tx check stays as the race backstop.
    await this.assertWithinLineHeadroom(db, priced.chunks, { readOnly: true });
    return priced.total; // the dry-run total: a gate only; the edit path reserves ahead regardless (SA-292)
  }

  /**
   * captureInTx + the credit issue in the SAME transaction (#2094, SA-194/SA-221): mint the credit
   * note (at `opts.creditNoteNumber` when the caller reserved one before its retry loop, else a
   * number reserved on this tx), link it, record the system-owned orderCreditNote intent capped at
   * the order's remaining balance under the Order lock the caller holds, and settle. A replay (the
   * credit already exists) and a DRIVER_CAP hold issue nothing. `minted` is null in those cases and
   * for a zero-total return; the caller emits the CN event after ITS commit.
   */
  async captureAndIssueInTx(
    tx: any,
    dto: CaptureInlineReturnDto,
    user: JwtPayload,
    opts: {
      creditNoteNumber?: string;
      orderRouteRunId?: string | null;
      /**
       * Cap the system-owned intent at the carrying order's remaining balance (default: true, the order create/edit path).
       * The standalone capture() passes false: its intent has always been the whole credit, as issueCredit() writes it.
       */
      capIntentToOrderBalance?: boolean;
    } = {},
  ): Promise<{ replayed: boolean; ret: any; overCap: boolean; minted: any }> {
    const captured = await this.captureInTx(tx, dto, user, {
      orderRouteRunId: opts.orderRouteRunId,
    });
    if (captured.replayed || captured.overCap) return { ...captured, minted: null };
    const ret = captured.ret;
    const amount = roundMoney(
      Number(ret.creditSubtotal ?? 0) +
        Number(ret.creditTax ?? 0) +
        Number(ret.creditCategoryTax ?? 0),
    );
    const minted = await this.issueCreditInTx(tx, ret, amount, this.prisma.getTenantId(), {
      creditNoteNumber: opts.creditNoteNumber,
      capIntentToOrderBalance: opts.capIntentToOrderBalance ?? true,
    });
    return { ...captured, minted };
  }

  /**
   * B948 / SA-628a (c): refuses (409 RETURN_REFUND_OVER_LINE_HEADROOM, never clips) a capture whose chunks would credit a source
   * invoice line past what it still has under the ONE shared per-line headroom (credit-note items + the legacy itemless term +
   * earlier inline returns). Lock order Order (already held) -> Invoice rows (id-sorted, tenant-scoped) -> credit reads (SA-214).
   * Chunks with no source line (unreferenced pricing) carry no line to cap.
   */
  async assertWithinLineHeadroom(
    tx: any,
    chunks: HeadroomChunk[],
    opts: { readOnly?: boolean } = {},
  ): Promise<void> {
    const refusal = await this.lineHeadroomRefusal(tx, chunks, opts);
    if (refusal) throw new ConflictException(refusal);
  }

  /**
   * B1660 PR-3c: the check above WITHOUT the throw: the 409's own body, or null when the takes fit. The capture throws it
   * (`assertWithinLineHeadroom`); the Credit memo quote returns it as `headroomRefusal`, read-only, so the form can stop the
   * clerk before Save. One helper, one counter, no second money sum (L-425).
   */
  private async lineHeadroomRefusal(
    tx: any,
    chunks: HeadroomChunk[],
    opts: { readOnly?: boolean } = {},
  ): Promise<InlineReturnHeadroomRefusal | null> {
    const takes = new Map<string, { qty: number; amount: number }>();
    for (const c of chunks) {
      if (!c.sourceInvoiceItemId) continue;
      const t = takes.get(c.sourceInvoiceItemId) ?? { qty: 0, amount: 0 };
      t.qty += Number(c.pieces);
      t.amount += Number(c.subtotal);
      takes.set(c.sourceInvoiceItemId, t);
    }
    if (takes.size === 0) return null;
    const srcRows: Array<{ id: string; invoiceId: string }> = await tx.invoiceItem.findMany({
      where: { id: { in: [...takes.keys()] } },
      select: { id: true, invoiceId: true },
    });
    let onLine: InlineReturnHeadroomRefusal | null = null;
    const invoiceIds = [...new Set(srcRows.map((l) => l.invoiceId))].sort();
    if (invoiceIds.length === 0) return null; // the source line was deleted: provenance only, nothing to cap
    const tenantId = this.prisma.getTenantId();
    for (const invoiceId of opts.readOnly ? [] : invoiceIds) {
      // A WRITE, not just a lock: a concurrent credit note's Serializable tx took its snapshot before it waited on this row, so
      // only a new row version (40001 on its wake-up, then its bounded retry re-reads) makes it see this return (B948 race).
      await tx.$executeRaw`UPDATE "Invoice" SET "updatedAt" = now() WHERE id = ${invoiceId} AND "tenantId" = ${tenantId}`;
    }
    // B947: the same takes, keyed by (SOURCE invoice, product); folded into (SOURCE order, product) below: inline pricing can
    // spill one product across several orders, so each source order has its OWN pool.
    const invoiceProductTakes = new Map<
      string,
      { invoiceId: string; productId: string; qty: number; amount: number }
    >();
    for (const invoiceId of invoiceIds) {
      const rows: any[] = await tx.invoiceItem.findMany({
        where: { invoiceId },
        select: {
          id: true,
          orderItemId: true,
          productId: true,
          subtotal: true,
          qty: true,
          boxes: true,
          unitsPerBox: true,
          pieces: true,
          product: { select: { unitsPerBox: true } },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const lines: HeadroomLine[] = rows.map(toHeadroomLine);
      const credited = await loadLineCredits(tx, invoiceId, lines);
      for (const line of lines) {
        const take = takes.get(line.id);
        if (!take) continue;
        if (line.productId) {
          const k = `${invoiceId}::${line.productId}`;
          const pt = invoiceProductTakes.get(k) ?? {
            invoiceId,
            productId: line.productId,
            qty: 0,
            amount: 0,
          };
          pt.qty += take.qty; // PIECES: the pool converts each line's room with its own piecesPerQty
          pt.amount += take.amount;
          invoiceProductTakes.set(k, pt);
        }
        // the chunk's pieces, on the line's own qty axis (a boxed selling-unit line counts boxes)
        const refusal = lineTakeRefusal(line, credited, {
          qty: take.qty / (line.piecesPerQty ?? 1),
          amount: take.amount,
        });
        if (refusal) {
          onLine ??= {
            code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
            message:
              "This return would credit more than the invoice line is worth: part of it was already credited " +
              "(by a credit memo or an earlier return). Adjust the quantity or issue the credit memo manually.",
            productId: refusal.productId,
            requested: refusal.requestedAmount,
            remaining: refusal.remainingAmount,
            requestedQty: refusal.requestedQty,
            remainingQty: refusal.remainingQty,
            qtyUnit: refusal.qtyUnit,
          };
        }
      }
    }
    // B947 (third door): each SOURCE order's creditable invoices POOL per product. A refund lump minted on the LATEST invoice (or a
    // credit note item on another invoice's line) is invisible to the per-invoice read above, so the takes are checked against the
    // ORDER POOL of EACH source order that has 2+ creditable invoices. The Order lock the caller holds is the CARRYING order's, NOT
    // the source order's: this return is serialised against a credit note / refund on the source order through the SOURCE-INVOICE
    // row write above (create() locks every creditable invoice of the source order, so the row sets overlap on the source invoices).
    const invoiceOrder = new Map<string, string | null>(
      (
        (await tx.invoice.findMany({
          where: { id: { in: invoiceIds } },
          select: { id: true, orderId: true },
        })) as Array<{ id: string; orderId: string | null }>
      ).map((r) => [r.id, r.orderId]),
    );
    const takesBySourceOrder = new Map<string, Map<string, { qty: number; amount: number }>>();
    for (const t of invoiceProductTakes.values()) {
      const orderId = invoiceOrder.get(t.invoiceId);
      if (!orderId) continue;
      const perProduct = takesBySourceOrder.get(orderId) ?? new Map();
      const prev = perProduct.get(t.productId) ?? { qty: 0, amount: 0 };
      perProduct.set(t.productId, { qty: prev.qty + t.qty, amount: prev.amount + t.amount });
      takesBySourceOrder.set(orderId, perProduct);
    }
    for (const [orderId, perProduct] of [...takesBySourceOrder].sort(([x], [y]) =>
      x < y ? -1 : x > y ? 1 : 0,
    )) {
      if ((await countCreditableInvoices(tx, orderId)) < 2) continue;
      const pool = await loadOrderPool(tx, orderId);
      for (const [productId, take] of perProduct) {
        const refusal = pooledTakeRefusal(pool, productId, { amount: take.amount, qty: take.qty });
        // W-3361: the line's own figure doesn't count a return's memo, so the smaller one is said
        if (refusal && !(onLine && onLine.remaining <= refusal.remainingAmount))
          return {
            code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
            message:
              "This return would credit more than the order's invoice lines are worth: part of it was already credited " +
              "(by a credit memo, a refund or an earlier return on another invoice). Adjust the quantity or issue the credit memo manually.",
            productId: refusal.productId,
            requested: refusal.requestedAmount,
            remaining: refusal.remainingAmount,
            requestedQty: refusal.requestedQty,
            remainingQty: refusal.remainingQty,
            qtyUnit: refusal.qtyUnit,
          };
      }
    }
    if (onLine) return onLine;
    // SA-1091 (row 631): the order-wide bound, per SOURCE order. The line and pool reads above are net and per line; a lump credit
    // note (no lines) or a recorded refund is invisible to them. The gross of what this return takes from an order's invoices, plus
    // everything that order has already given back, may not pass what it billed (refused, never clipped). Same rows, same locks
    // (the source invoices were written above), and the same check serves the quote (readOnly) and the capture.
    const grossBySource = new Map<
      string,
      { orderId: string | null; invoiceId: string; gross: number }
    >();
    for (const c of chunks) {
      if (!c.sourceInvoiceItemId) continue;
      const invoiceId = srcRows.find((r) => r.id === c.sourceInvoiceItemId)?.invoiceId;
      if (!invoiceId) continue;
      const orderId = invoiceOrder.get(invoiceId) ?? null;
      const key = orderId ?? `invoice:${invoiceId}`;
      const prev = grossBySource.get(key) ?? { orderId, invoiceId, gross: 0 };
      prev.gross += Number(c.subtotal) + Number(c.taxAmount ?? 0) + Number(c.categoryTax ?? 0);
      grossBySource.set(key, prev);
    }
    for (const [, src] of [...grossBySource].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
      const roomRefusal = orderRoomRefusal(
        await loadOrderRefundRoom(tx, { orderId: src.orderId, invoiceId: src.invoiceId }),
        roundMoney(src.gross),
      );
      if (roomRefusal)
        return {
          code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
          message: roomRefusal.message,
          orderBound: true,
          requested: roundMoney(src.gross),
          remaining: roomRefusal.left,
        };
    }
    return null;
  }

  /**
   * B735: attaches the return's own unresolved `RegulatedLedgerParkedReversal` rows to a
   * response about to leave `capture()`/`approve()` — a FRESH read, never a value threaded up
   * from the reversal call itself. `reverseLedgerForReturn` is `void` all the way down
   * (`reverseReturnEntries`'s B681/SA-067 park branch only writes the row + warns), and
   * `capture()` has replay/idempotency exits that never call it at all — a threaded value would
   * show a parked capture as clean on a retry or double-tap. Reading fresh by `returnId` catches
   * every exit uniformly, needs no signature change to the ledger service (whose OTHER caller,
   * standard returns, can never park), and stays correct after `cancel()` (which deletes
   * unresolved parked rows). `tenantId` is included in the `where` explicitly —
   * belt-and-suspenders regardless of whether `forTenant()` already scopes this model.
   */
  private async withParkedReversals<T extends { id: string }>(
    ret: T,
  ): Promise<T & { parkedReversals?: { count: number; pieces: number } | null }> {
    // `parkedReversals` semantics: null = CHECKED and clean; ABSENT = not checked. The read
    // runs after the work committed, so it must never turn committed work into a 500 (a retry
    // of approve() would then 400 and the operator would never see the response).
    const tenantId = this.prisma.getTenantId();
    // No tenant context (SUPER_ADMIN): nothing was checked, so the field is omitted.
    if (!tenantId) return ret;
    try {
      const rows = await this.prisma.forTenant().regulatedLedgerParkedReversal.findMany({
        where: { returnId: ret.id, tenantId, resolvedAt: null },
        select: { returnedPieces: true },
      });
      const parkedReversals = rows.length
        ? {
            count: rows.length,
            pieces: rows.reduce((sum: number, r: any) => sum + Number(r.returnedPieces), 0),
          }
        : null;
      return { ...ret, parkedReversals };
    } catch (err) {
      this.logger.warn(
        `B735: parked-reversal read failed for return ${ret.id}; response omits parkedReversals: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return ret;
    }
  }

  /**
   * B1660 PR-3d (R-1616 / R-1652): the Credit memo door only. After the capture has committed (its own settle ran inside
   * it, unchanged), the tenant's "Automatically apply credits" pass takes what is left of the note, oldest invoice
   * first, in its own transaction. The same pass runs for every new memo through the one predicate, so there is no
   * mode branch; a held note (its carrying order not met) is not taken. The memo already saved: the pass never throws.
   */
  async capture(
    dto: CaptureInlineReturnDto,
    user: JwtPayload,
    door: InlineReturnDoor = "inline",
  ): Promise<any> {
    const out = await this.captureCore(dto, user, door);
    if (door === "inline") return this.withCreditLine(out, user);
    if (door !== "credit-memo" || !out?.creditNoteId) return out;
    return {
      ...out,
      autoApplyResult: await this.creditNotes.autoApplyMemoAcrossInvoices(
        out.creditNoteId,
        SYSTEM_RECORDER,
      ),
    };
  }

  /**
   * Captures an inline return against an existing carrying order: prices it (the same
   * engine the quote endpoint uses), and either restocks + reverses the regulated ledger +
   * issues a standalone credit note immediately, or (above the driver cap) holds the whole
   * credit for approval — HIGH-4: a held return's restock/ledger reversal is DEFERRED to
   * `approve()`, never applied at capture.
   */
  private async captureCore(
    dto: CaptureInlineReturnDto,
    user: JwtPayload,
    door: InlineReturnDoor = "inline",
  ): Promise<any> {
    // CUSTOMER refused before any DB read (Q5 — buyers keep the post-delivery request flow).
    if (user.role === UserRole.CUSTOMER) {
      throw new ForbiddenException("Buyers cannot capture returns at order entry");
    }

    // SA-727: STORE_CREDIT (the default) is today's behaviour byte for byte; REFUND restocks and records the return
    // WITHOUT minting a credit note, so POST /returns/inline/:id/refund can resolve it.
    const resolution = dto.resolution ?? "STORE_CREDIT";
    if (resolution === "REFUND" && !canRefundRole(user.role)) {
      throw this.refundNotAllowed("Only office staff can capture a return for a refund");
    }

    const tenantId = this.prisma.getTenantId();
    await this.assertGranted(tenantId, door);
    // B1106: same staff-path proof (the standalone entry); captureInTx stores the stop inside its transaction.
    if (user.role !== UserRole.DRIVER) {
      await assertRefsInTenant(this.prisma, { routeRunStopIds: [dto.routeRunStopId] });
    }

    // `minted` is set only by a fresh, unheld STORE_CREDIT capture: its credit note was minted in the capture's own transaction
    let result: { replayed: boolean; ret: any; overCap: boolean; minted?: any };

    // m-2/m-3: an unlocked pre-read resolves an already-captured returnKey without opening a
    // transaction — a retried submission (offline replay, double-tap) burns nothing. Routed
    // through the SAME post-processing tail below (never a bare early return) so a row stuck
    // RECEIVED with no credit note and no hold (HIGH-2: a prior issueCredit that failed after
    // capture committed) gets retried here too, not just on a fresh capture. Only trusted as a
    // replay when it actually belongs to this (customerId, orderId) pair — a returnKey
    // collision across two unrelated requests is a genuine conflict, not a replay.
    const preExisting = dto.returnKey
      ? await this.prisma.forTenant().return.findFirst({
          where: { returnKey: dto.returnKey, kind: "INLINE" },
          include: { items: true },
        })
      : null;

    if (
      preExisting &&
      preExisting.customerId === dto.customerId &&
      preExisting.orderId === dto.orderId
    ) {
      this.assertReplaySameItems(preExisting, dto); // #2424
      result = {
        replayed: true,
        ret: this.withHoldMessage(preExisting),
        overCap: isInlineHold(preExisting.holdReason),
      };
    } else {
      try {
        result = await this.prisma.tenantTransaction(
          async (tx: any) => {
            // §5: the SAME customer-scoped lock returns.service.ts's create() takes — inline and
            // standard return creation for one customer serialize against each other here. The
            // order create/edit paths (#2094) take this same lock themselves, as their FIRST
            // statement, and then call `captureInTx`.
            await this.lockCustomerInTx(tx, dto.customerId);
            // SA-1090 (1): a STORE_CREDIT capture mints its credit in THIS transaction (the order-create path's composition),
            // so a failed mint rolls the whole capture back: no return, no restock, no credit left half done, and a same-key
            // retry starts clean. A held capture and a replay mint nothing (`minted: null`); a REFUND capture only stores its
            // intent. The standalone intent stays the whole credit (`capIntentToOrderBalance: false`, as issueCredit wrote it).
            if (resolution === "REFUND") {
              return {
                ...(await this.captureInTx(tx, dto, user, { forRefund: true })),
                minted: null,
              };
            }
            return this.captureAndIssueInTx(tx, dto, user, { capIntentToOrderBalance: false });
          },
          // SA-1090 A-1: the mint and the settle now run inside, so the order paths' budget (orders.service.ts), not Prisma's 5 s.
          { timeout: INLINE_CAPTURE_TX_TIMEOUT_MS },
        );
      } catch (err: any) {
        if (this.isReturnKeyConflict(err) && dto.returnKey) {
          const raced = await this.prisma.forTenant().return.findFirst({
            where: { returnKey: dto.returnKey, kind: "INLINE" },
            include: { items: true },
          });
          if (raced && raced.customerId === dto.customerId && raced.orderId === dto.orderId) {
            this.assertReplaySameItems(raced, dto); // #2424
            result = {
              replayed: true,
              ret: this.withHoldMessage(raced),
              overCap: isInlineHold(raced.holdReason),
            };
          } else {
            throw new ConflictException({
              code: INLINE_RETURN_ERROR_CODES.RETURN_KEY_CONFLICT,
              message: "A different return already used this capture key",
            });
          }
        } else if (
          isTransactionExpired(err) ||
          isLockUnavailableError(err) ||
          txConflictState(err)
        ) {
          // SA-1090 A-1: the budget ran out (P2028), a lock wait gave up (55P03) or a write conflict / deadlock (P2034,
          // 40001, 40P01): the transaction wrote nothing, so the caller retries with the same key. A deadlock is possible
          // by design: an order create locks Products and then the RETURN number, capture takes the number and then
          // Products (an existing pair); holding the number through the mint widens that window.
          throw refundBusy();
        } else {
          throw err;
        }
      }
    }

    // The credit was minted in the capture's own transaction: tell the dashboard now that it has committed (once, never from
    // inside the transaction), and answer with the issued row (the snapshot above predates the link).
    if (result.minted) this.emitCreditNoteCreated(tenantId, result.minted);

    // HIGH-2: a RECEIVED row with neither a credit note nor a hold is "stuck" — a REPLAY of a capture whose credit was never
    // minted (it committed before capture and mint shared a transaction). (Re-)issue idempotently before returning.
    if (
      resolution === "STORE_CREDIT" &&
      (result.minted ||
        (result.ret.status === "RECEIVED" &&
          !result.ret.creditNoteId &&
          !result.ret.refundMethod &&
          !result.ret.holdReason))
    ) {
      if (!result.minted) await this.issueCredit(result.ret.id);
      const reissued = await this.prisma
        .forTenant()
        .return.findUnique({ where: { id: result.ret.id }, include: { items: true } });
      // #2144: never fall back to the PRE-issue snapshot — it has no creditNoteId, so the response
      // would look un-issued for a credit that WAS issued. Like approve() (#2467), a null read-back
      // (the row vanished mid-request) refuses; a retry with the same returnKey replays and
      // returns the issued row.
      if (!reissued) throw new NotFoundException("Return not found");
      return this.withParkedReversals(reissued);
    }
    const captured = await this.withParkedReversals(result.ret);
    // SA-727: a REFUND capture says so until the refund is recorded (a STORE_CREDIT capture's response is unchanged)
    return resolution === "REFUND"
      ? { ...captured, refundPending: isRefundPending(result.ret) }
      : captured;
  }

  /**
   * The shared mint+link+intent+settle body — runs INSIDE the caller's OWN transaction and
   * OWN row lock (never opens one itself). Used by `issueCredit()` (the plain, immediate-
   * issue path) and `approve()` (HIGH-2: the driver-cap approval path, now merged into ONE
   * transaction with its own claim/restock instead of a separate later step). Returns the
   * minted credit note (for the caller's post-commit gateway emit), or `null` if `amount` is
   * not worth minting.
   *
   * Lock contract (SA-706c): the caller holds the Return AND the carrying Order (FOR UPDATE)
   * before this runs — the intent insert below takes KEY SHARE on the Order and settle upgrades
   * it. Every entry: captureInTx (its first statement locks the Order), issueCredit() and
   * approve() (`lockCustomerInTx`, the Return, then `lockOrderRows` over the carrying and source orders; SA-1060 A-3).
   */
  async issueCreditInTx(
    tx: any,
    fresh: { id: string; customerId: string; orderId: string; returnNumber: string | null },
    amount: number,
    tenantId: string | null,
    extra?: {
      approvedById?: string;
      creditNoteNumber?: string;
      /** In-order path (#2094): cap the system-owned intent at the order's remaining balance. */
      capIntentToOrderBalance?: boolean;
      /** W-3198: paid out in cash right after, so the order never spends it. */
      keepForCash?: number;
      /** SA-980: a REDUCED hold approval re-freezes the Return's split pro rata, in the same guarded write. */
      refrozenSplit?: { creditSubtotal: number; creditTax: number; creditCategoryTax: number };
      /** W-3361: the most a person approved for this return, kept on `heldAmount`. */
      limit?: number | null;
      /** W-3361: it replaces another memo; the caller carries that one's order picks and payments over. */
      replaces?: boolean;
    },
  ): Promise<any> {
    if (!(amount > 0.001)) return null;

    const year = await numberYear(tx, tenantId);
    // #2094: an order create reserves the number ONCE before its P2002 retry loop and reuses it
    // across attempts; every other caller reserves here, on its own tx.
    const creditNoteNumber =
      extra?.creditNoteNumber ??
      (await this.numbering.reserveNext("CREDIT_NOTE", {
        year,
        tenantId: tenantId ?? undefined,
        tx,
      }));

    const minted = await this.creditNotes.mintStandaloneInTx(
      tx,
      {
        customerId: fresh.customerId,
        amount,
        reason: `Inline return ${fresh.returnNumber ?? fresh.id.slice(0, 8)}`,
      },
      creditNoteNumber,
      tenantId,
      [{ type: "Return", id: fresh.id }], // W-1504 PR-3b
    );

    // N-1 guarded link: under the row lock the caller already holds this can only ever match
    // 0 rows if `fresh` was stale — a miss throws and rolls the mint back too, rather than
    // ever leaving an orphaned CN with no return pointing at it.
    const linked = await tx.return.updateMany({
      where: {
        id: fresh.id,
        kind: "INLINE",
        status: "RECEIVED",
        creditNoteId: null,
        refundMethod: null, // SA-727a: a return captured for a refund is never turned into store credit
      },
      data: {
        creditNoteId: minted.id,
        status: "REFUNDED",
        refundMethod: "CREDIT_NOTE",
        refundAmount: amount,
        refundedAt: new Date(),
        holdReason: null,
        heldAmount: extra?.limit ?? null,
        ...(extra?.refrozenSplit ?? {}),
        ...(extra?.approvedById
          ? { approvedById: extra.approvedById, approvedAt: new Date() }
          : {}),
      },
    });
    if (linked.count === 0) {
      // B765: the message stays byte for byte (the mobile queue still matches its suffix); the code is the new machine key.
      throw new ConflictException({
        code: API_ERROR_CODES.INLINE_RETURN_STATE_RACE_RETRY,
        message: "Return changed state during credit issue — retry",
      });
    }

    if (extra?.replaces) return minted;
    // §2.1/§6.3: the one explicit, SYSTEM-OWNED intent on the carrying order.
    // #2094 (SA-221 change 3): inside an order create/edit the intent is capped at the order's
    // balance, read under the Order lock the caller holds = the order total minus the credits
    // already applied to it. A new order has no invoice yet, so that is the whole balance. The CN is
    // minted in full either way; whatever the cap leaves out stays on the customer's account.
    let intent = roundMoney(amount - (extra?.keepForCash ?? 0));
    if (extra?.capIntentToOrderBalance) {
      const order = await tx.order.findFirst({
        where: { id: fresh.orderId },
        select: { total: true },
      });
      const applied = await tx.orderCreditNote.aggregate({
        where: { orderId: fresh.orderId },
        _sum: { amount: true },
      });
      const balance = Number(order?.total ?? 0) - Number(applied._sum.amount ?? 0);
      intent = roundMoney(Math.min(amount, Math.max(0, balance)));
    }
    if (intent > 0.001) {
      await tx.orderCreditNote.create({
        data: { orderId: fresh.orderId, creditNoteId: minted.id, amount: intent },
      });
    }
    await this.creditNotes.settleOrderCreditsInTx(tx, fresh.orderId, SYSTEM_RECORDER, tenantId);
    return minted;
  }

  private emitCreditNoteCreated(tenantId: string | null, minted: any): void {
    // Fired AFTER commit — never from inside the transaction (a later rollback must never
    // have already told the dashboard about a credit note that doesn't exist).
    this.gateway.emitCreditNoteCreated(tenantId, {
      creditNoteId: minted.id,
      creditNoteNumber: minted.creditNoteNumber,
      customerId: minted.customerId,
      amount: Number(minted.amount),
    });
  }

  /**
   * §6.5.3: unlocked pre-read (m-2) → tx: Return FOR UPDATE → guard → `issueCreditInTx`
   * (m-1 mint, N-1 guarded link, intent, settle) → one commit. The immediate-issue path for
   * a return that was NOT held — the amount is the full priced total, never overridden
   * (`approve()` calls `issueCreditInTx` directly with its own, possibly-reduced amount).
   */
  private async issueCredit(returnId: string): Promise<void> {
    // m-2: a return that's already issued, held, or not eligible at all burns no number and
    // opens no transaction — "a refused retry burns nothing".
    const pre = await this.prisma.forTenant().return.findFirst({
      where: { id: returnId, kind: "INLINE" },
    });
    if (!pre || pre.status !== "RECEIVED" || pre.creditNoteId || pre.refundMethod || pre.holdReason)
      return;

    const tenantId = this.prisma.getTenantId();
    let minted: any;
    await this.prisma.tenantTransaction(async (tx: any) => {
      // N-1: the Return row lock IS the shared issue/cancel claim.
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${returnId} FOR UPDATE`;
      const fresh = await tx.return.findFirst({ where: { id: returnId, kind: "INLINE" } });
      // cancel() (or a racing issue) already moved this return out of RECEIVED/no-CN/no-hold —
      // "cancel between re-read and link ⇒ no CN": mint nothing.
      if (
        !fresh ||
        fresh.status !== "RECEIVED" ||
        fresh.creditNoteId ||
        fresh.refundMethod ||
        fresh.holdReason
      )
        return;
      // SA-706c (house order Return → Order): the Order BEFORE the intent insert below takes KEY SHARE on it.
      await lockOrderRow(tx, tenantId, fresh.orderId);
      // SA-1091 piece 3: a stuck row is re-issued only while the invoices its goods were sold on are still billed (409 before the mint).
      await assertInlineSourcesOpen(
        tx,
        tenantId,
        await tx.returnItem.findMany({
          where: { returnId },
          select: { sourceInvoiceItemId: true },
        }),
      );
      await assertSaleNotTakenBack(tx, returnId, fresh.orderId);

      const amount = roundMoney(
        Number(fresh.creditSubtotal ?? 0) +
          Number(fresh.creditTax ?? 0) +
          Number(fresh.creditCategoryTax ?? 0),
      );
      minted = await this.issueCreditInTx(tx, fresh, amount, tenantId);
    });

    if (minted) this.emitCreditNoteCreated(tenantId, minted);
  }

  /**
   * N-5/Q-C: approves (optionally reducing) a driver-cap hold — restocking + reversing the
   * regulated ledger (HIGH-4: deferred from capture) and issuing the credit note, all inside
   * ONE transaction (HIGH-2) — a failure anywhere in that body rolls back the WHOLE thing,
   * leaving the return exactly as it was (still RECEIVED+DRIVER_CAP+heldAmount), never stuck
   * mid-approval. A retried/duplicate approve loses the row-lock race and mints nothing a
   * second time — "approve retry ⇒ one CN".
   */
  async approve(id: string, user: JwtPayload, dto?: ApproveInlineReturnDto): Promise<any> {
    const tenantId = this.prisma.getTenantId();
    await this.assertGranted(tenantId);

    // Fast pre-check (unlocked): a genuinely invalid target 400s here without opening a
    // transaction. A RACE (another approve/reject/cancel wins between this read and the row
    // lock below) is caught again, authoritatively, under the lock — that miss returns the
    // current state silently instead of throwing.
    const pre = await this.prisma.forTenant().return.findFirst({ where: { id, kind: "INLINE" } });
    if (!pre) throw new NotFoundException("Return not found");
    // #2143: an ALREADY-APPROVED hold (approve() committed, then its read-back failed and the
    // operator retried). The approval set status REFUNDED, the credit note and approvedAt, so a
    // retry returns the current state — idempotent, no transaction, no second money write. A
    // return issued without a hold has no approvedAt and still falls through to the 400 below.
    if (pre.status === "REFUNDED" && pre.creditNoteId && pre.approvedAt) {
      const current = await this.prisma
        .forTenant()
        .return.findUnique({ where: { id }, include: { items: true } });
      if (!current) throw new NotFoundException("Return not found");
      return this.withParkedReversals(current);
    }
    if (pre.status !== "RECEIVED" || !isInlineHold(pre.holdReason) || pre.creditNoteId) {
      throw new BadRequestException("Only a return awaiting approval can be approved");
    }
    const heldAmountPre = roundMoney(Number(pre.heldAmount ?? 0));
    const requestedPre = dto?.amount != null ? roundMoney(dto.amount) : heldAmountPre;
    if (dto?.amount != null && requestedPre > heldAmountPre + 0.001) {
      throw new BadRequestException("Approved amount cannot exceed the held credit");
    }
    // Re-review LOW-MED: a zero (or near-zero) amount is never a real "approval" — that's
    // what reject() is for. Thrown here, BEFORE the transaction opens, so a garbage/zero
    // amount never triggers a restock or regulated-ledger reversal at all.
    if (!(requestedPre > 0.001)) {
      throw new BadRequestException(
        "Approved amount must be greater than 0 — use reject() to decline a hold entirely",
      );
    }

    // B961 (SA-071f N3): a hold the capture marked "already returned or credited" is approved only with a reason; read from the
    // `holdReason` COLUMN (the audit row is evidence, never state). Re-checked under the row lock below.
    const arHold = pre.holdReason === ALREADY_RETURNED_HOLD_REASON;
    const approvalReason = typeof dto?.reason === "string" ? dto.reason.trim() : "";
    if (arHold && approvalReason.length === 0) {
      throw new BadRequestException({
        code: INLINE_RETURN_ERROR_CODES.ALREADY_RETURNED_REASON_REQUIRED,
        message: ALREADY_RETURNED_REASON_MESSAGE,
      });
    }

    let minted: any;
    const result = await this.prisma.tenantTransaction(async (tx: any) => {
      // SA-1060 A-3 (B841): the customer return lock is the tx's FIRST statement, as capture and the order create/edit paths take
      // it, so an approval and a capture for one customer serialize. House order: advisory -> Return -> Orders (SA-214).
      await this.lockCustomerInTx(tx, pre.customerId);
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${id} FOR UPDATE`;
      const fresh = await tx.return.findFirst({
        where: { id, kind: "INLINE" },
        include: { items: true },
      });
      if (
        !fresh ||
        fresh.status !== "RECEIVED" ||
        !isInlineHold(fresh.holdReason) ||
        fresh.creditNoteId
      ) {
        return { skipped: true as const };
      }
      // SA-1060 A-3: the carrying Order AND every source order, one statement in id order, right after the Return and before
      // restock / ledger reversal / mint, as refund() does. Two approvals (or an approval and receive()) can no longer both
      // reverse one sale from the same stale read.
      await lockOrderRows(tx, tenantId, [
        fresh.orderId,
        ...fresh.items.map((i: any) => i.sourceOrderId).filter(Boolean),
      ]);
      // SA-1091 piece 3: a source invoice voided or written off since the capture refuses the approval (409), before any
      // restock, ledger reversal or mint below. Locks the source invoices (Return -> Order -> Invoice).
      await assertInlineSourcesOpen(tx, tenantId, fresh.items);
      await assertSaleNotTakenBack(tx, id, fresh.orderId);
      const heldAmount = roundMoney(Number(fresh.heldAmount ?? 0));
      const amount = dto?.amount != null ? roundMoney(dto.amount) : heldAmount;
      if (amount > heldAmount + 0.001) {
        throw new BadRequestException("Approved amount cannot exceed the held credit");
      }
      // Authoritative re-check under the row lock — same rule as the pre-check above, in
      // case a concurrent write shrank `heldAmount` to ~0 between the two reads.
      if (!(amount > 0.001)) {
        throw new BadRequestException(
          "Approved amount must be greater than 0 — use reject() to decline a hold entirely",
        );
      }

      // HIGH-4: apply what capture() deferred — restock + regulated-ledger reversal — now
      // that an operator has actually approved the credit.
      await restockReturnItems(tx, fresh, user.sub);
      await this.reverseLedgerForReturn(tx, fresh);

      // SA-980: a reduced approval re-freezes the split pro rata (only when a split was frozen and the amount differs).
      let refrozenSplit:
        { creditSubtotal: number; creditTax: number; creditCategoryTax: number } | undefined;
      if (fresh.creditSubtotal != null) {
        const frozen = {
          net: Number(fresh.creditSubtotal),
          tax: Number(fresh.creditTax ?? 0),
          categoryTax: Number(fresh.creditCategoryTax ?? 0),
        };
        if (Math.abs(amount - roundMoney(frozen.net + frozen.tax + frozen.categoryTax)) > 0.001) {
          const s = scaleFrozenSplit(frozen, amount);
          refrozenSplit = {
            creditSubtotal: s.net,
            creditTax: s.tax,
            creditCategoryTax: s.categoryTax,
          };
        }
      }
      minted = await this.issueCreditInTx(tx, fresh, amount, tenantId, {
        approvedById: user.sub,
        refrozenSplit,
      });
      if (fresh.holdReason === ALREADY_RETURNED_HOLD_REASON) {
        await tx.auditLog.create({
          data: {
            userId: user.sub,
            action: "inline_return.already_returned_credit",
            entityType: "Return",
            entityId: id,
            meta: { reason: approvalReason, approvedAmount: amount, viaApproval: true },
          },
        });
      }
      return { skipped: false as const };
    });

    if (!result.skipped && minted) this.emitCreditNoteCreated(tenantId, minted);
    const afterApprove = await this.prisma
      .forTenant()
      .return.findUnique({ where: { id }, include: { items: true } });
    // The row was locked and (on the non-skipped path) just written inside the transaction
    // above under this same id — a null read here would mean it vanished mid-request.
    if (!afterApprove) throw new NotFoundException("Return not found");
    return this.withParkedReversals(afterApprove);
  }

  /**
   * SA-727: resolves a captured inline return with a cash/card/check REFUND instead of store credit. The refund is the
   * return's resolution (the existing EXTERNAL_REFUND method), never a negative payment: the invoice stays PAID, AR is
   * untouched, net sales nets it by `refundedAt`, and no processor is called (a card refund is recorded only).
   *
   * Lock order (house order, as issueCredit/approve/cancel): Return FOR UPDATE -> the carrying Order and every source
   * Order (one id-ordered statement) -> every source Invoice (id-sorted). Under them: the claim (status RECEIVED, no
   * credit note, refundMethod EXTERNAL_REFUND stored at capture, refundedAt null -> REFUNDED + amount + refundedAt), the server-computed amount against the client's
   * expectedAmount (M2), the paid-in-full read (M3) and the awaited audit row carrying the tender (M5), all in ONE
   * transaction: an audit failure rolls the claim back. The idempotency key is the return id: the same tender and
   * amount again is a 200 with the stored result, anything else on a resolved return is 409 RETURN_ALREADY_RESOLVED.
   */
  async refund(id: string, dto: RefundInlineReturnDto, user: JwtPayload): Promise<any> {
    if (!canRefundRole(user.role)) {
      throw this.refundNotAllowed("Only office staff can refund a return");
    }
    const tenantId = this.requireRefundTenant();
    await this.assertGranted(tenantId);
    const expected = roundMoney(dto.expectedAmount);

    const pre = await this.prisma.forTenant().return.findFirst({ where: { id, kind: "INLINE" } });
    if (!pre) throw new NotFoundException("Return not found");
    if (isResolvedReturn(pre)) {
      return this.refundReplay(this.prisma.forTenant(), pre, dto.tender, expected);
    }

    // SA-740r2 item 6: a COUNTER order's refund counts in the day's drawer, so the transaction's FIRST statement is the shared
    // counter-close lock on the carrying order's register (it is immutable, so this unlocked read is safe); the close waits
    // for refunds in flight and a refund's `refundedAt` (the database clock, dbClockNow) can never land behind a close's cutoff.
    const registerKey = tillRegisterOfSale(
      await this.prisma.forTenant().order.findFirst({
        where: { id: pre.orderId },
        select: { counterSale: true, registerKey: true, fulfillPath: true },
      }),
    );

    const outcome: { replay?: any } = await this.prisma.tenantTransaction(async (tx: any) => {
      if (registerKey) await lockCounterClose(tx, tenantId, registerKey);
      // F7: the tenant predicate is explicit (bound), like the Order/Invoice locks right after it
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${id} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) FOR UPDATE`;
      const fresh = await tx.return.findFirst({
        where: { id, kind: "INLINE" },
        include: { items: true },
      });
      if (!fresh) throw new NotFoundException("Return not found");
      // a racer resolved it while this call waited for the lock
      if (isResolvedReturn(fresh)) {
        return { replay: await this.refundReplay(tx, fresh, dto.tender, expected) };
      }
      if (fresh.status !== "RECEIVED" || fresh.holdReason) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_NOT_REFUNDABLE,
          message:
            "This return is not in a state that can be refunded (held, rejected or cancelled).",
        });
      }
      // SA-727a: only a return CAPTURED for a refund (its intent stored on the row) can be refunded; one captured for store
      // credit that has not been issued yet is not turned into a refund here.
      if (fresh.refundMethod !== EXTERNAL_REFUND_METHOD || fresh.refundedAt) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_NOT_REFUNDABLE,
          message: "This return was not captured for a refund.",
        });
      }

      const items = fresh.items as Array<{
        sourceOrderId?: string | null;
        sourceInvoiceItemId?: string | null;
        neverBilledQty?: unknown;
      }>;
      await lockRefundOrders(tx, tenantId, [
        fresh.orderId,
        ...items.map((i) => i.sourceOrderId).filter((o): o is string => !!o),
      ]);
      // W-829: a pickup stamped by a hand-over while this waited for the Order lock needs the close lock first: retry
      if (await tillRegisterStampedUnderLock(tx, fresh.orderId, registerKey)) throw refundBusy();

      await assertSaleNotTakenBack(tx, id, fresh.orderId); // W-2588
      // M2: the SERVER's figure (exactly what the credit mint would issue); the client only confirms it
      const amount = inlineReturnAmount(fresh);
      if (!(amount > 0.001)) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_NOT_REFUNDABLE,
          message: "This return is worth $0.00, so there is nothing to refund.",
        });
      }
      if (amount !== expected) {
        throw new ConflictException({
          code: API_ERROR_CODES.REFUND_AMOUNT_CHANGED,
          message: "The refund amount changed. Review the new amount and confirm again.",
          amount,
          expectedAmount: expected,
        });
      }

      // M3: every source invoice paid in full, read under the invoice locks
      // F8: a never-billed row names no invoice line and refunds 0.00: it never asks for a paid invoice
      const src = await loadSourceInvoicesState(
        tx,
        items.filter((i) => !isNeverBilledRow(i)).map((i) => i.sourceInvoiceItemId),
        { beforeInvoiceRead: (invoiceIds) => lockRefundInvoices(tx, tenantId, invoiceIds) },
      );
      // paid in full AND none of it store credit (F4, read under the same invoice locks)
      const refusal = refundSourcesRefusal(src);
      if (refusal) throw refusal;
      // SA-749r2 item 9: a CASH refund may not exceed the cash applied to each source sale minus earlier cash refunds on it
      // (read under the order and invoice locks held here, so two refunds cannot both spend the same room)
      await assertCashRefundWithinCap(tx, {
        tenantId,
        returnId: id,
        tender: dto.tender,
        counterOrder: registerKey != null,
        perOrder: refundAmountsBySale(fresh.items as any[], amount, fresh.orderId),
      });

      // SA-758 CR-2: refundedAt is the DATABASE clock, read after the close lock (the close reads its cutoff from the same clock)
      const refundedAt = await dbClockNow(tx);
      // SA-750r3: a refund dated inside a closed window is refused (a closed day's totals never move)
      if (registerKey) await assertCounterWindowOpen(tx, tenantId, registerKey, refundedAt);
      // M1: the CAS - store credit XOR refund, once
      const claimed = await tx.return.updateMany({
        where: {
          id,
          kind: "INLINE",
          status: "RECEIVED",
          creditNoteId: null,
          refundMethod: EXTERNAL_REFUND_METHOD,
          refundedAt: null,
        },
        data: {
          status: "REFUNDED",
          refundAmount: amount,
          refundedAt,
          // SA-740r: the tender of record, written in the SAME CAS as refundedAt (CARD is stored as CREDIT_CARD)
          ...refundTenderData(dto.tender),
        },
      });
      if (claimed.count === 0) throw this.alreadyResolved();

      // M5: AWAITED, in this transaction: no audit row, no refund
      await tx.auditLog.create({
        data: {
          userId: user.sub,
          impersonatedBy: user.impersonatedBy ?? null,
          action: INLINE_REFUND_AUDIT_ACTION,
          entityType: "Return",
          entityId: id,
          meta: {
            returnId: id,
            returnNumber: fresh.returnNumber ?? null,
            orderId: fresh.orderId,
            customerId: fresh.customerId,
            invoiceIds: src.invoiceIds,
            amount,
            tender: dto.tender,
            reason: dto.reason ?? null,
            actor: user.sub,
            impersonatedBy: user.impersonatedBy ?? null,
          },
        },
      });
      return {};
    });

    if (outcome.replay) return outcome.replay;
    return this.refundResult(this.prisma.forTenant(), id, dto.tender);
  }

  /**
   * The replay of a refund (the return id is the key): only an EXTERNAL_REFUND with the SAME tender and the SAME amount
   * returns the stored result. The tender is compared in ONE vocabulary: `Return.refundTender` against
   * `refundTenderColumn(dto.tender)` (the counter payment map; CARD is CREDIT_CARD); only a row the backfill has not reached
   * (column null) falls back to the tender in its `inline_return.refund` audit row. Store credit, another tender or another
   * amount is 409 RETURN_ALREADY_RESOLVED.
   */
  private async refundReplay(
    db: any,
    ret: {
      id: string;
      status?: string | null;
      refundMethod?: string | null;
      refundAmount?: unknown;
      refundTender?: string | null;
    },
    tender: RefundTender,
    expected: number,
  ): Promise<any> {
    const resolvedRefund = ret.refundMethod === EXTERNAL_REFUND_METHOD && ret.status === "REFUNDED";
    let sameTender = false;
    if (resolvedRefund && ret.refundTender != null) {
      sameTender = ret.refundTender === refundTenderColumn(tender);
    } else if (resolvedRefund) {
      // pre-backfill row: the audit row written in the refund's own transaction still holds the tender
      const audit = await db.auditLog.findFirst({
        where: { action: INLINE_REFUND_AUDIT_ACTION, entityType: "Return", entityId: ret.id },
        orderBy: { createdAt: "asc" },
        select: { meta: true },
      });
      sameTender = refundTenderOfReturn({}, audit?.meta as { tender?: unknown } | null) === tender;
    }
    if (!sameTender || roundMoney(Number(ret.refundAmount ?? 0)) !== expected) {
      throw new ConflictException({
        code: API_ERROR_CODES.RETURN_ALREADY_RESOLVED,
        message: "This return was already resolved.",
      });
    }
    return this.refundResult(db, ret.id, tender);
  }

  /**
   * The final return state a refund answers with: the row (REFUNDED, refundAmount) plus the tender it was recorded with, in the
   * counter vocabulary read back from the stored column (so the response can never disagree with what is stored); the tender
   * the caller recorded stands in only for a row whose column is still null.
   */
  private async refundResult(db: any, id: string, recordedTender: RefundTender): Promise<any> {
    const after = await db.return.findUnique({ where: { id }, include: { items: true } });
    if (!after) throw new NotFoundException("Return not found");
    return {
      ...(await this.withParkedReversals(after)),
      refundTender: refundTenderOfColumn(after.refundTender) ?? recordedTender,
      refundPending: false,
    };
  }

  /**
   * SA-727b: "Give store credit instead" - converts a PENDING refund (captured for a refund, nothing recorded yet) into store
   * credit. An explicit staff action ONLY: the capture replay and issueCredit keep their `refundMethod IS NULL` guard and
   * never convert. ONE transaction in the SA-727a lock order (Return -> carrying + source Orders -> source Invoices ->
   * the credit note rows, which issueCreditInTx's settle locks): the CAS (RECEIVED, no credit note, EXTERNAL_REFUND stored,
   * refundedAt null) clears the stored intent, THEN issueCreditInTx mints and links the credit, plus an awaited audit row
   * {from: REFUND_PENDING, to: STORE_CREDIT}. The CAS loser (a refund or another conversion won) gets 409
   * RETURN_ALREADY_RESOLVED; a failure anywhere rolls the whole thing back, intent included.
   */
  async storeCreditInstead(id: string, user: JwtPayload, cashShown?: number): Promise<any> {
    if (!canRefundRole(user.role)) {
      throw this.refundNotAllowed("Only office staff can give store credit instead of a refund");
    }
    const tenantId = this.requireRefundTenant();
    await this.assertGranted(tenantId);

    const pre = await this.prisma.forTenant().return.findFirst({
      where: { id, kind: "INLINE" },
      include: { order: { select: { counterSale: true, registerKey: true, fulfillPath: true } } },
    });
    if (!pre) throw new NotFoundException("Return not found");
    // F3: a retry of an already-converted return is a 200 with the row (the same as a refund replay); a return resolved some
    // other way (a refund, a plain credit, a conversion with no audit row) still refuses
    if (isResolvedReturn(pre)) {
      if (await this.isStoreCreditReplay(this.prisma.forTenant(), pre)) {
        return this.withCreditLine(await this.storeCreditResult(this.prisma.forTenant(), id), user);
      }
      throw this.alreadyResolved();
    }

    let minted: any;
    let cashParts: NonNullable<Awaited<ReturnType<typeof cashPartsOf>>>["parts"] = [];
    await this.prisma.tenantTransaction(async (tx: any) => {
      // F7: the tenant predicate is explicit (bound), like the Order/Invoice locks right after it
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${id} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) FOR UPDATE`;
      const fresh = await tx.return.findFirst({
        where: { id, kind: "INLINE" },
        include: { items: true },
      });
      if (!fresh) throw new NotFoundException("Return not found");
      if (isResolvedReturn(fresh)) {
        // a racer converted it while this call waited for the lock: the same replay as above
        if (await this.isStoreCreditReplay(tx, fresh)) return; // nothing minted, nothing to emit
        throw this.alreadyResolved();
      }
      await assertCreditCustomerNotWalkIn(tx, fresh.customerId); // W-913: a walk-in return is never turned into credit
      if (!isRefundPending(fresh) || fresh.holdReason) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_NOT_REFUNDABLE,
          message:
            "Only a return captured for a refund that is still pending can be given store credit.",
        });
      }
      const items = fresh.items as Array<{
        sourceOrderId?: string | null;
        sourceInvoiceItemId?: string | null;
        neverBilledQty?: unknown;
      }>;
      await lockRefundOrders(tx, tenantId, [
        fresh.orderId,
        ...items.map((i) => i.sourceOrderId).filter((o): o is string => !!o),
      ]);
      const sourceItemIds = [
        ...new Set(items.map((i) => i.sourceInvoiceItemId).filter((o): o is string => !!o)),
      ];
      if (sourceItemIds.length > 0) {
        const lines: Array<{ invoiceId: string }> =
          (await tx.invoiceItem.findMany({
            where: { id: { in: sourceItemIds } },
            select: { id: true, invoiceId: true },
          })) ?? [];
        await lockRefundInvoices(tx, tenantId, [...new Set(lines.map((l) => l.invoiceId))]);
      }
      // SA-1091: no store credit for goods whose sale has been voided or written off since (the same rows, already locked).
      await assertInlineSourcesOpen(tx, tenantId, items);
      await assertSaleNotTakenBack(tx, id, fresh.orderId); // W-2588

      const amount = inlineReturnAmount(fresh);
      if (!(amount > 0.001)) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_NOT_REFUNDABLE,
          message: "This return is worth $0.00, so there is nothing to credit.",
        });
      }

      // W-3198: less cash is left than the refund: that is paid out of the memo below, and the rest stays store credit
      if (cashShown != null) {
        const refusal = refundSourcesRefusal(await loadSourceInvoicesState(tx, sourceItemIds));
        if (refusal) throw refusal;
        const perOrder = refundAmountsBySale(fresh.items as any[], amount, fresh.orderId);
        const cash = await cashPartsOf(tx, tenantId, id, perOrder);
        if (!cash || cash.total !== cashShown)
          throw new ConflictException({
            code: API_ERROR_CODES.REFUND_EXCEEDS_CASH_PAID,
            message: "The cash left from this sale changed. Nothing was refunded.",
            cashLeft: cash?.total,
          });
        cashParts = cash.parts;
      }

      // the CAS: clear the stored refund intent (the only writer that ever does); the credit mint's own guard needs it null
      const claimed = await tx.return.updateMany({
        where: {
          id,
          kind: "INLINE",
          status: "RECEIVED",
          creditNoteId: null,
          refundMethod: EXTERNAL_REFUND_METHOD,
          refundedAt: null,
        },
        data: { refundMethod: null },
      });
      if (claimed.count === 0) throw this.alreadyResolved();

      minted = await this.issueCreditInTx(tx, fresh, amount, tenantId, { keepForCash: cashShown });

      await tx.auditLog.create({
        data: {
          userId: user.sub,
          impersonatedBy: user.impersonatedBy ?? null,
          action: INLINE_STORE_CREDIT_AUDIT_ACTION,
          entityType: "Return",
          entityId: id,
          meta: {
            returnId: id,
            returnNumber: fresh.returnNumber ?? null,
            orderId: fresh.orderId,
            customerId: fresh.customerId,
            from: "REFUND_PENDING",
            to: "STORE_CREDIT",
            amount,
            cash: cashShown,
            creditNoteId: minted?.id ?? null,
            actor: user.sub,
            impersonatedBy: user.impersonatedBy ?? null,
          },
        },
      });
    });

    if (minted) this.emitCreditNoteCreated(tenantId, minted);
    for (const [orderId, cash] of cashParts)
      await payReturnCash(this.prisma, id, {
        tenantId,
        customerId: pre.customerId,
        orderId,
        sourceId: minted.id,
        amount: cash,
        registerKey: tillRegisterOfSale(pre.order),
        requestedById: user.sub,
      });
    return this.withCreditLine(await this.storeCreditResult(this.prisma.forTenant(), id), user);
  }

  /** F3: true when the return was converted to store credit by `storeCreditInstead` (REFUNDED via CREDIT_NOTE AND its awaited audit row exists). */
  private async isStoreCreditReplay(
    db: any,
    ret: { id: string; status?: string | null; refundMethod?: string | null },
  ): Promise<boolean> {
    if (ret.status !== "REFUNDED" || ret.refundMethod !== "CREDIT_NOTE") return false;
    const audit = await db.auditLog.findFirst({
      where: { action: INLINE_STORE_CREDIT_AUDIT_ACTION, entityType: "Return", entityId: ret.id },
      select: { id: true },
    });
    return !!audit;
  }

  /** W-3184: where the saved return's credit went. A driver, a voided memo or a failed read gets none. */
  private async withCreditLine(ret: any, user: JwtPayload): Promise<any> {
    if (!ret?.creditNoteId || user.role === UserRole.DRIVER) return ret;
    try {
      const db = this.prisma.forTenant();
      const note = await db.creditNote.findUnique({
        where: { id: ret.creditNoteId },
        select: { amount: true, amountUsed: true, status: true },
      });
      if (!note || note.status === "VOID") return ret;
      // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE, never written as DRAFT.
      const uses = await db.invoicePayment.findMany({
        where: { creditNoteId: ret.creditNoteId, method: "CREDIT_NOTE", status: { not: "VOID" } },
        orderBy: [{ paidAt: "asc" }, { id: "asc" }],
        select: { amount: true, invoice: { select: { invoiceNumber: true, orderId: true } } },
      });
      // Invoice numbers only for who may read the memo; others learn whether it is this order's.
      const sees =
        user.role !== UserRole.OPERATOR || !!(await this.permissions?.hasAny(user, ["FINANCE"]));
      const used = Number(note.amountUsed);
      // no split when some was paid out in cash, or when it tells them another order's amount and the memo itself is refused
      const applied = roundMoney(uses.reduce((n: number, u: any) => n + Number(u.amount), 0));
      const other = !sees && uses.some((u: any) => u.invoice.orderId !== ret.orderId);
      if (applied !== used || (other && this.permissions?.mode() !== "shadow")) return ret;
      const orderIds = uses.map((u: any) => u.invoice.orderId);
      const several =
        !sees &&
        (await db.invoice.count({
          where: { orderId: { in: orderIds }, status: { not: "VOID" } },
        })) > 1;
      const names = [...new Set<string>(uses.map((u: any) => u.invoice.invoiceNumber))];
      const one = several ? "an invoice of this order" : "this order's invoice";
      const mine =
        other || !names.length ? [] : [names.length > 1 ? "invoices of this order" : one];
      const left = roundMoney(Number(note.amount) - used);
      return { ...ret, creditLine: { used, left, on: sees ? names : mine } };
    } catch (err) {
      this.logger.warn(`W-3184: credit read failed for return ${ret.id}: ${String(err)}`);
      return ret;
    }
  }

  /** The row `storeCreditInstead` answers with (the same read-back for a fresh conversion and a replay). */
  private async storeCreditResult(db: any, id: string): Promise<any> {
    const after = await db.return.findUnique({ where: { id }, include: { items: true } });
    if (!after) throw new NotFoundException("Return not found");
    const cashPaid = await returnCashPaid(db, after.tenantId, id); // W-3198
    return { ...(await this.withParkedReversals(after)), cashPaid };
  }

  /** SA-727: the refund gate's 403 carries a code (`{code}` body) like every 409 here; the controller's RolesGuard 403 does not. */
  /**
   * Row 59: a refund / store-credit conversion is a money write on ONE tenant's return. A SUPER_ADMIN session with no tenant
   * context passes the role gate, skips the add-on check and would lock rows with no tenant predicate, so it is refused
   * (403 REFUND_NOT_ALLOWED) before any read. The platform acts through a tenant context (impersonation) or not at all.
   */
  private requireRefundTenant(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw this.refundNotAllowed("A refund needs a tenant: open the tenant first");
    return tenantId;
  }

  private refundNotAllowed(message: string): ForbiddenException {
    return new ForbiddenException({ code: API_ERROR_CODES.REFUND_NOT_ALLOWED, message });
  }

  private alreadyResolved(): ConflictException {
    return new ConflictException({
      code: API_ERROR_CODES.RETURN_ALREADY_RESOLVED,
      message: "This return was already resolved.",
    });
  }

  /** Q-C: declines a driver-cap hold outright. HIGH-4: nothing was ever restocked or
   * reversed for a held return (that's deferred to `approve()`), so reject() undoes nothing
   * — it just finalizes the row as REJECTED. `holdReason`/`heldAmount` are deliberately LEFT
   * AS-IS (never cleared) rather than nulled — `cancel()`'s "was anything applied" check
   * relies on `holdReason` staying `"DRIVER_CAP"` here to tell a rejected-but-never-applied
   * hold apart from a genuinely applied (issued) return. */
  async reject(id: string, user: JwtPayload): Promise<any> {
    const tenantId = this.prisma.getTenantId();
    await this.assertGranted(tenantId);

    const claimed = await this.prisma.forTenant().return.updateMany({
      where: {
        id,
        kind: "INLINE",
        status: "RECEIVED",
        holdReason: { in: [...INLINE_HOLD_REASONS] },
        creditNoteId: null,
      },
      data: { status: "REJECTED", approvedById: user.sub, approvedAt: new Date() },
    });
    if (claimed.count === 0) {
      throw new BadRequestException("Only a return awaiting approval can be rejected");
    }
    return this.prisma.forTenant().return.findUnique({ where: { id }, include: { items: true } });
  }

  /**
   * m-5: Return FOR UPDATE → claim CANCELLED → carrying Order FOR UPDATE → unrestock +
   * unreverse only if this return's goods were ACTUALLY applied (REFUNDED, or RECEIVED with
   * no active hold — HIGH-4 changed what that means: a still-held or rejected-while-held
   * DRIVER_CAP row was never restocked at all) → pull back this CN's payments and void it →
   * delete the system-owned intent. `preview`: everything runs, then `UndoDryRun` rolls it back.
   */
  async cancel(id: string, user: JwtPayload, dto?: UndoReturnDto, preview = false): Promise<any> {
    const tenantId = this.prisma.getTenantId();
    await this.assertGranted(tenantId);
    const shown = await shownCash(this.prisma, user, dto); // W-3361

    const pre = await this.prisma.forTenant().return.findFirst({
      where: { id, kind: "INLINE" },
      select: { customerId: true },
    });
    if (!pre) throw new NotFoundException("Return not found");

    // B548: the note this cancel voids, announced once the transaction has committed (never from inside it).
    let voidedNote: Awaited<ReturnType<CreditNotesService["cancelStandaloneInTx"]>>["voided"];
    let settled: Array<Awaited<ReturnType<typeof settleSaleCreditInTx>>> = [];
    const undo = async (tx: any, after: AfterCommit) => {
      voidedNote = undefined; // a retried attempt starts clean
      settled = [];
      // W-3361: the other returns of its sales can change with it: no new one joins them meanwhile, and all are locked, in id order
      await this.lockCustomerInTx(tx, pre.customerId);
      const others = await lockReturnsOfSale(tx, id);
      const fresh = await tx.return.findFirst({
        where: { id, kind: "INLINE" },
        include: { items: true },
      });
      if (!fresh) throw new NotFoundException("Return not found");
      // SA-727 (M6): a return refunded in cash/card/check (refundedAt set) cannot be undone here - the money already left the
      // till. Refused before the claim, so nothing is written. A PENDING refund (refundMethod set, refundedAt null) cancels
      // normally, with the unrestock.
      if (fresh.refundMethod === EXTERNAL_REFUND_METHOD && fresh.refundedAt) {
        throw new ConflictException({
          code: API_ERROR_CODES.RETURN_REFUNDED_CASH,
          message: "This return was refunded in cash, card or check and cannot be cancelled.",
        });
      }

      const claimed = await tx.return.updateMany({
        where: { id, status: { not: "CANCELLED" } },
        data: { status: "CANCELLED", holdReason: null, heldAmount: null },
      });
      if (claimed.count === 0) {
        throw new BadRequestException(
          await alreadyUndone(tx, fresh, "Return is already cancelled"),
        );
      }

      // m-5 order: the carrying order is locked before any credit pull-back below touches
      // its invoices. SA-839 F3: with every SOURCE order this return's ledger rows sit on (PR-1a
      // multi-order) and the credit note's, in one id-sorted set, then their invoices (Return ->
      // Order -> Invoice), so a concurrent void of a source invoice serialises with this undo.
      const ret = await ledgerDocumentTargets(tx, { returnId: id });
      const note =
        fresh.status === "REFUNDED" && fresh.creditNoteId
          ? await ledgerDocumentTargets(tx, { creditNoteId: fresh.creditNoteId })
          : { orderIds: [], invoiceIds: [] };
      // W-757: and the Orders / Invoices the note's credit PAYMENTS sit on, which cancelStandaloneInTx below restores
      // (each restore writes its Invoice). Without them in THIS one sorted pass the restore took CreditNote -> Invoice
      // on another order's invoice: 40P01 against markSent, a 500 with no retry.
      const paid =
        fresh.status === "REFUNDED" && fresh.creditNoteId
          ? await creditPaymentTargets(tx, fresh.creditNoteId)
          : { orderIds: [], invoiceIds: [] };
      const sales = await saleCreditTargets(tx, others);
      const targets = [ret, note, paid, sales];
      const older = shown?.older ? [shown.older.id] : []; // W-3361: it may pay the new invoice
      const lockedOrders = [fresh.orderId, ...targets.flatMap((t) => t.orderIds)];
      const lockedInvoices = [...targets.flatMap((t) => t.invoiceIds), ...older];
      await lockLedgerDocumentRows(tx, tenantId, {
        orderIds: lockedOrders,
        invoiceIds: lockedInvoices,
      });
      const ownNote = fresh.status === "REFUNDED" ? fresh.creditNoteId : null;
      if (ownNote || sales.noteIds.length > 0) {
        // SA-920: `paid` was read BEFORE the pass, so a send-time sweep could have applied this note to another order's
        // invoice in between. Take the note LAST (ROW_LOCK_ORDER; FOR NO KEY UPDATE, SA-706a, which every writer that
        // adds a payment of this note also holds), then re-read under it. A target outside the locked set aborts the
        // whole cancel with a retryable 409; a late lock on it would be CreditNote -> Invoice again. The retry re-reads
        // and locks the full set.
        await lockCreditNotes(tx, tenantId, [ownNote, ...sales.noteIds]);
        const now = ownNote
          ? await creditPaymentTargets(tx, ownNote)
          : { orderIds: [], invoiceIds: [] };
        const nowSales = await saleCreditTargets(tx, others);
        const orders = new Set(lockedOrders);
        const invoices = new Set(lockedInvoices);
        const notes = new Set([ownNote, ...sales.noteIds]);
        if (
          [...now.orderIds, ...nowSales.orderIds].some((o) => !orders.has(o)) ||
          [...now.invoiceIds, ...nowSales.invoiceIds].some((i) => !invoices.has(i)) ||
          nowSales.noteIds.some((n) => !notes.has(n))
        ) {
          throw new ConflictException({
            code: API_ERROR_CODES.RETURN_CANCEL_RETRY,
            message: "This return changed while it was being cancelled. Try again.",
          });
        }
      }

      const credited = preview ? await creditOnInvoices(tx, lockedInvoices) : [];

      // HIGH-4: "applied" (restocked + regulated-ledger reversed) is no longer just
      // `status IN (RECEIVED, REFUNDED)` — a RECEIVED row still carrying `DRIVER_CAP` in
      // `holdReason` was captured but explicitly NOT yet applied (deferred to approve()); a
      // REJECTED row (from `reject()`, which leaves `holdReason` at `"DRIVER_CAP"` on
      // purpose) was never applied either. PENDING (1d's not-yet-captured order-hook rows)
      // and any other REJECTED/CANCELLED shape are likewise never applied.
      const wasApplied =
        fresh.status === "REFUNDED" || (fresh.status === "RECEIVED" && !fresh.holdReason);
      let amendedPeriod: FiledPeriod | null = null;
      if (wasApplied) {
        // LOW: a COMPENSATING movement (negative qty) rather than deleting the original
        // RETURN movement by a fragile 8-char reference-prefix match — preserves the full
        // audit trail (a delete erased history; the prefix match also risks colliding
        // across two returns whose ids happen to share their first 8 characters).
        // SA-927: through the one writer (lock, tenant-scoped counter read, stockAfter, one insert).
        const restocked = (fresh.items as any[]).filter((item) => item.restock);
        // SA-1093 Rule 4: the restock counted in its own day's units, and stock has been converted since a later Boxes answer.
        // G5: read inside the stock lock, so an answer still open has committed first. The writer below re-locks (a no-op).
        const restockedIds = restocked.map((item) => item.productId as string);
        await lockProductsForStock(tx, this.prisma.getTenantId(), restockedIds);
        const factors = await inlineRestockFactors(tx, `RET-${fresh.id.slice(0, 8)}`, restockedIds);
        await applyStockMovements(
          tx,
          this.prisma.getTenantId() as string,
          (locked) =>
            restocked.map((item) => ({
              productId: item.productId as string,
              type: MovementType.RETURN,
              quantity: new Prisma.Decimal(item.qty).mul(factors.get(item.productId) ?? 1).neg(),
              unitCost: locked.get(item.productId)?.averageCost ?? null,
              average: "keep" as const,
              performedById: user.sub,
              reference: `RET-CANCEL-${fresh.id.slice(0, 8)}`,
            })),
          { productIds: restockedIds },
        );
        // SA-839 (B705): counter-entries for this return's rows (claimed CANCELLED above); a VOID or
        // deleted source invoice is netted to 0 again.
        const settled = await this.ledger.settleRegulatedLedger(tx, {
          kind: "ADJUSTMENT_UNDONE",
          returnId: fresh.id,
        });
        amendedPeriod = settled?.amendedPeriod ?? null;
      }

      // W-3361: what was paid out of a memo moves off it first and is billed at the end.
      const bill = await openCashBillInTx({ door: this, tx, after, tenantId, user, shown });
      let ownCash = false;
      if (fresh.status === "REFUNDED" && fresh.creditNoteId) {
        // Pull back every non-VOID payment this ONE credit note made, then void it — never
        // sweeps a DIFFERENT credit note that happens to sit on the same order/invoice.
        // Throws RETURN_CREDIT_CONSUMED if some of its `amountUsed` can't be traced back to a
        // restorable payment (m-5: "restore < amountUsed").
        ownCash = await takeCashOffInTx(bill, fresh);
        const cancelledNote = await this.creditNotes.cancelStandaloneInTx(tx, fresh.creditNoteId);
        amendedPeriod ??= cancelledNote?.amendedPeriod ?? null;
        voidedNote = cancelledNote?.voided;
        await tx.orderCreditNote.deleteMany({
          where: { orderId: fresh.orderId, creditNoteId: fresh.creditNoteId },
        });
      }

      // W-3361: with this one gone, the sale's other returns credit what is right again
      if (wasApplied && others.length > 0) {
        const from = new Set((fresh.items as any[]).map((i) => i.sourceOrderId).filter(Boolean));
        for (const sale of [...from].sort()) {
          const one = await settleSaleCreditInTx(this, tx, sale, user, bill);
          amendedPeriod ??= one.amendedPeriod;
          settled.push(one);
        }
      }

      if (ownCash && (await othersOverCredited(tx, fresh.creditNoteId))) throw consumed();
      const replaced = settled
        .flatMap((s) => s.changes)
        .map(({ before, after }) => ({
          from: before ? { number: before.creditNoteNumber, amount: before.amount } : null,
          to: after ? { number: after.creditNoteNumber, amount: Number(after.amount) } : null,
        }));
      const memosReplaced = replaced.length > 0 ? replaced : undefined;
      const cashLeft = roundMoney(settled.reduce((n, s) => n + s.cash, 0)) || undefined;
      if (preview) {
        const now = await creditOnInvoices(tx, lockedInvoices);
        const paidOn = (inv: any) =>
          inv.payments.reduce((n: number, p: any) => n + Number(p.amount), 0);
        const invoices = credited
          .map((was, i) => ({
            invoiceId: was.id,
            invoiceNumber: was.invoiceNumber,
            amount: roundMoney(paidOn(was) - paidOn(now[i])),
          }))
          .filter((i) => i.amount > 0);
        const cash = await readCashBill(bill, fresh.creditNoteId);
        throw new UndoDryRun({ cash, invoices, memosReplaced, cashLeft });
      }
      const cashInvoice = await writeCashBillInTx(bill);

      // SA-839 §3: the undo corrected a row of a FILED month (the correction books now).
      const cancelled = await tx.return.findUnique({ where: { id } });
      const said = { amendedPeriod, memosReplaced, cashLeft, ...(cashInvoice && { cashInvoice }) };
      return { ...cancelled, ...said };
    };
    const result = await withAfterCommit(this.prisma, undo, {
      timeout: INLINE_CAPTURE_TX_TIMEOUT_MS,
    });
    if (voidedNote) this.gateway.emitCreditNoteVoided(tenantId, voidedNote);
    for (const { before, after } of settled.flatMap((s) => s.changes)) {
      if (after) this.emitCreditNoteCreated(tenantId, after);
      else if (before) this.gateway.emitCreditNoteVoided(tenantId, before);
    }
    return result;
  }

  /** W-3361: what `cancel` would bill, replace and leave owed. The undo itself runs and is rolled back, so nothing is written. */
  async undoPreview(id: string, user: JwtPayload): Promise<InlineUndoPreview> {
    const db = this.prisma.forTenant();
    const ret = await db.return.findFirst({ where: { id, kind: "INLINE" } });
    const own = ret?.creditNoteId
      ? await readCashLeft(db, this.prisma.getTenantId(), ret.creditNoteId)
      : null;
    if (own && !own.canBill) return { cash: own }; // refused, and the page names the amount
    return this.cancel(id, user, { expectedCash: 0 }, true).catch((err) => {
      if (err instanceof UndoDryRun) return err.said;
      throw err;
    });
  }
}

/** The preview's answer travels as this error, thrown inside the undo's transaction so it rolls back (like `SaleEditDryRun`). */
class UndoDryRun extends Error {
  constructor(readonly said: InlineUndoPreview) {
    super("undo dry run");
  }
}
