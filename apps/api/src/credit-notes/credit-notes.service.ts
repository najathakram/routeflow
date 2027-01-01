import type { MemoAutoApplyResult } from "@routeflow/types";
import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";
import { LIVE_RETURN_STATUS_WHERE, returnBackingNoteWhere } from "./return-backed-note";
import { computeCreditNoteSummary } from "./credit-note-summary";
import { numberYear } from "../common/number-year";
import {
  createPaymentRowInTx,
  SYSTEM_RECORDER,
  type PaymentRecorder,
} from "../invoices/payment-row-writer";
import { isSettleAdjustedPayment } from "../invoices/settle-adjusted-payment";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { statusFromPayments } from "../invoices/invoice-status";
import { localInstantRange } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService, type FiledPeriod } from "../regulated/regulated-ledger.service";
import { creditRoomRefusal } from "../regulated/credit-reversal-room";
import { paidOutOf, refundHistoryOf } from "../refunds/refund-reader";
import { previewCashLeft } from "../returns/cash-left";
import { creditUsesOf, toCreditUseLines } from "../customers/credit-uses";
import { roundMoney, sumConfirmed, remainingCapacity, uncreditedExcess } from "@routeflow/pricing";
import { creditAdvanceBalanceInTx } from "../customers/advance-balance-write";
import { InvoiceStatus, PaymentMethod } from "@prisma/client";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { NumberingService } from "../import/numbering.service";
import { describeUniqueViolation, uniqueViolationOn } from "../common/prisma-unique";
import { retryCreditTx, retryOnTxConflict, txConflictState } from "../common/tx-retry";
import { asReadableConflict, cnBad, cnConflict, type CreditNoteCode } from "./credit-note-errors";
import {
  assertNotWrittenOff,
  firstWrittenOff,
  writtenOffLocked,
  writtenOffRefusal,
  type WrittenOffDoor,
} from "../invoices/written-off-rule";
import { assertOrderReviewed, hasOpenReviewBlock } from "../orders/offline/order-review-gate";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { finiteStoredLevy, finiteStoredMoney } from "../common/money-invariants.util";
import { creditAutoApplyOnSend, sweepableCredits } from "./auto-apply-candidates";
import { assertCreditCustomerNotWalkIn } from "./walk-in-credit-guard";
import { blockedPairs, clearApplyBlocks, pairKey, writeApplyBlocks } from "./apply-block";
import {
  lockCreditNotes,
  lockCustomerCreditsForSweep,
  lockInvoiceForCredit,
  lockMemoSpread,
  lockOrderCreditSettle,
} from "./credit-note-locks";
import {
  SOURCE_DELETED_MESSAGE,
  assertNoSourceGoneRestore,
  hasSourceDeletedMarker,
} from "./sourced-credit-guard";
import {
  loadLineCredits,
  countCreditableInvoices,
  loadOrderPool,
  loadOrderRefundRoom,
  lockOrderPoolRows,
  orderRoomRefusal,
  pooledRefundRefusal,
  pinnedTakeRefusal,
  pooledTakeRefusal,
  toHeadroomLine,
  type OrderPool,
} from "./line-credit-headroom";
import {
  CREDIT_NOT_APPLICABLE,
  CREDIT_SETTLE_EXCLUDED,
  CREDIT_SOURCE_EXCLUDED,
  OPEN_INVOICE_STATUSES,
} from "../invoices/invoice-status-sets";
import { bumpInvoiceRowVersions, ledgerDocumentTargets } from "../regulated/ledger-locks";
import type { AuditRef } from "@routeflow/types";
import { withAdvisoryLock, LockTimeoutError } from "../common/db-locks";
import * as cnAudit from "./credit-audit"; // W-1504 PR-3b: the note's own audit rows
import { requestAuditActor } from "../audit/request-actor";
import { auditPaymentEdit } from "../invoices/payment-audit";
import { releasePaymentRowInTx } from "../invoices/payment-row-writer";
import { IdempotencyService } from "../common/idempotency.service";
import { assertInvoiceCurrent } from "../invoices/invoice-current";
import {
  CREDIT_NOTE_CREATE_SCOPE,
  creditNoteApplyScope,
  creditNoteReplay,
} from "./credit-note-replay";

/** W-3907: how a part of a replaced memo was put on its invoice; `memoAuto`: the memo's own automatic mark. */
type KeptPart = { by?: PaymentRecorder; autoApplied: boolean; memoAuto: boolean; notes?: string };

/** IF-2c0: the optional request guards of POST /credit-notes/:id/apply. */
export interface CreditApplyGuards {
  idempotencyKey?: string;
  /** The invoice's updatedAt as the caller last saw it; a mismatch under the lock is 409 INVOICE_STALE. */
  expectedInvoiceUpdatedAt?: string;
}

@Injectable()
export class CreditNotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: RouteFlowGateway,
    private readonly ledger: RegulatedLedgerService,
    readonly commissionEngine: CommissionEngineService, // read by returns/cash-left.ts too, as numbering
    readonly numbering: NumberingService,
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  private readonly logger = new Logger(CreditNotesService.name);

  /** Round a quantity to 3 decimals (matches the Decimal(12,3) columns). */
  private round3(n: number): number {
    return Math.round(n * 1000) / 1000;
  }

  /**
   * F1 (REG-B267-F/G/I), folded onto the house predicate (Opus on #2234, #2200's scope for this
   * one call site): a write conflict is whatever `txConflictState` (common/tx-retry.ts) says:
   * 40001 / 40P01 in every Prisma 7 / pg shape, P2034, or an unwrapped DriverAdapterError
   * TransactionWriteConflict. It never counts an HttpException (REG-B267-I) and never matches on
   * message text, so a 40P01 the commission sync now rethrows is retried here, not a 500.
   */
  private isSerializationFailure(err: any): boolean {
    return txConflictState(err) != null;
  }

  /**
   * REG-B267 / cause-ruling.md §2 D2: everything a credit-note create can reject
   * on — invoice existence, customer match, CREDIT_SOURCE_EXCLUDED status, the
   * cumulative invoice-total cap, and (with line items) the per-line cap and the
   * line-sum reconciliation — lives here so it can run TWICE: once on a
   * standalone (non-tx) read in `create()` BEFORE the number is reserved (so a
   * rejected request burns no number), and again on the `tx` client inside the
   * SERIALIZABLE transaction (so a genuine concurrent race is still caught —
   * cause-refutation.md §2.1 CORRECTION 1 — at the cost of burning a number for
   * that race's loser, same trade the invoice mint already takes). Returns the
   * CreditNoteItem rows to write; `[]` when there is no source invoice.
   */
  async validateAndBuildCnItems(
    db: any,
    dto: {
      customerId: string;
      invoiceId?: string;
      amount: number;
      items?: Array<{ invoiceItemId: string; amount: number; qty?: number }>;
      excessOverTotal?: number;
    },
    // #2648 / SA-535b(1): the reissue's pre-reserve DRY RUN only — leaves the note about to be
    // voided out of BOTH caps, so the dry run counts exactly the headroom its void frees. create()
    // never passes it, no DTO carries it, and the in-tx re-cap after the void runs without it.
    opts: {
      excludeCreditNoteId?: string;
      ledgerReversedByReturn?: boolean;
      // B947: a return refund on an order with 2+ creditable invoices is a lump sum (no items); these are the
      // returned products it must fit, in the ORDER POOL, re-checked here under the locks (the pre-claim check is stale).
      // SA-1042 A-2: one entry per return GROUP (a product, and its order line when the item names one), re-checked on the
      // same lines the group was priced on.
      pooledRefund?: Array<{ productId: string; orderItemId: string | null; qty: number }>;
      // SA-840: a return refund's rows carry NET (the shared headroom invariant); these are the tax the invoice charged on them.
      // The regular tax is a note-level figure, the category tax (levy) is written on each row.
      refundTax?: number;
      refundCategoryTax?: Array<{ invoiceItemId: string; categoryTax: number }>;
    } = {},
  ): Promise<
    Array<{
      invoiceItemId: string;
      trackedCategoryId: string | null;
      amount: number;
      qty: number;
      categoryTax: number;
    }>
  > {
    if (!dto.invoiceId) return [];

    const lineItems = Array.isArray(dto.items) && dto.items.length > 0 ? dto.items : null;

    const invoice = await db.invoice.findFirst({
      where: { id: dto.invoiceId },
      select: {
        total: true,
        customerId: true,
        status: true,
        orderId: true,
        items: {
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
            trackedCategoryId: true,
            categoryTaxAmount: true,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }], // deterministic line order for the shared headroom (SA-628)
        },
      },
    });
    if (!invoice) throw cnBad(API_ERROR_CODES.CREDIT_NOTE_SOURCE_GONE, "Invoice not found");
    if (invoice.customerId !== dto.customerId)
      throw new BadRequestException("Invoice does not belong to this customer");
    // F09/B66: a dead or forgiven invoice justifies no new credit. DRAFT is
    // allowed on purpose (returns.processRefund and the UI picker rely on it).
    if (CREDIT_SOURCE_EXCLUDED.includes(invoice.status)) {
      throw cnBad(
        API_ERROR_CODES.CREDIT_NOTE_SOURCE_GONE,
        `Cannot issue a credit memo against a ${invoice.status} invoice.`,
      );
    }

    // One read of the invoice's own live notes serves both caps (W-1884: the invoice-total cap and the excess bound).
    const ownNotes: Array<{ amount: unknown }> = await db.creditNote.findMany({
      where: {
        invoiceId: dto.invoiceId,
        status: { not: "VOID" },
        ...(opts.excludeCreditNoteId ? { id: { not: opts.excludeCreditNoteId } } : {}),
      },
      select: { amount: true },
    });
    const totalExisting = roundMoney(ownNotes.reduce((sum, n) => sum + Number(n.amount), 0));
    const invoiceTotal = Number(invoice.total);
    if (totalExisting + dto.amount > invoiceTotal + 0.001) {
      throw cnBad(
        API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
        `Credit memo amount (${dto.amount}) would exceed invoice total (${invoiceTotal}). Already credited: ${totalExisting}.`,
      );
    }

    // W-1884: a memo for "paid beyond this total" may not credit more than the cash paid beyond it that no earlier memo of
    // this invoice already credited (the one figure, uncreditedExcess). Runs pre-reserve and in-tx under the Invoice lock.
    if (dto.excessOverTotal != null) {
      const payments = await db.invoicePayment.findMany({
        where: { invoiceId: dto.invoiceId },
        select: { amount: true, status: true, method: true },
      });
      const room = uncreditedExcess({
        payments,
        total: dto.excessOverTotal,
        ownNotes: ownNotes as Array<{ amount: number }>,
      });
      if (dto.amount > room + 0.001)
        throw new BadRequestException({
          code: API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
          excessBound: true,
          message: `Credit memo amount (${dto.amount}) is more than what was paid beyond the total and not yet credited (${room} left).`,
          remaining: room,
        });
    }

    // SA-1091 (row 631): ONE order-wide bound, always (SA-1053's, widened). A lump staff note (no line items) has no line check,
    // and a recorded refund, an inline return and a refund minted before the order was invoiced hang on no invoice, so the
    // invoice-total cap above never counts them. Everything the order has already given back, plus this note, may not pass what
    // its creditable invoices billed (loadOrderRefundRoom, gross). `orderBound`: the refund path maps ONLY this refusal to its 409.
    const orderRoom = await loadOrderRefundRoom(
      db,
      { orderId: invoice.orderId, invoiceId: dto.invoiceId },
      { excludeCreditNoteId: opts.excludeCreditNoteId },
    );
    const orderRefusal = orderRoomRefusal(orderRoom, dto.amount);
    if (orderRefusal)
      throw new BadRequestException({
        code: API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
        orderBound: true,
        message: orderRefusal.message,
        remaining: orderRefusal.left,
      });

    // B947: with 2+ creditable invoices on the order, ONE pool per product across ALL of them (see loadOrderPool): the credit
    // note's own line room is still checked below; this is the second check. Locked in a tx (Order, then the invoices).
    let pool: OrderPool | null = null;
    if (
      invoice.orderId &&
      ((opts.pooledRefund?.length ?? 0) > 0 || lineItems) &&
      (await countCreditableInvoices(db, invoice.orderId)) >= 2 // a lone invoice never pays for a pool read
    ) {
      pool = await loadOrderPool(db, invoice.orderId, {
        excludeCreditNoteId: opts.excludeCreditNoteId,
      });
    }
    if (pool)
      for (const r of opts.pooledRefund ?? []) {
        const group = { productId: r.productId, orderItemId: r.orderItemId };
        const refusal = pooledRefundRefusal(pool, group, r.qty);
        if (refusal)
          // `pooled`: the refund path maps ONLY this refusal (not the invoice-total cap) to its own 409 wording
          throw new BadRequestException({
            code: API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
            pooled: true,
            message: `Refund of ${refusal.requestedQty} would exceed what this order's invoices still allow to be credited for the product (${refusal.remainingQty} left).`,
          });
      }

    if (!lineItems) return [];

    const lineById = new Map((invoice.items ?? []).map((it: any) => [it.id, it]));
    // Merge duplicate line references so there is exactly ONE CreditNoteItem per
    // invoice line and the per-line cap sees the COMBINED amount — otherwise two
    // sub-cap items on the same line could together over-credit (and over-reverse)
    // that line.
    const mergedByLine = new Map<
      string,
      { invoiceItemId: string; amount: number; qty: number | null }
    >();
    for (const li of lineItems) {
      const amt = Number(li.amount);
      const prev = mergedByLine.get(li.invoiceItemId);
      if (prev) {
        prev.amount += amt;
        if (li.qty != null) prev.qty = (prev.qty ?? 0) + Number(li.qty);
      } else {
        mergedByLine.set(li.invoiceItemId, {
          invoiceItemId: li.invoiceItemId,
          amount: amt,
          qty: li.qty != null ? Number(li.qty) : null,
        });
      }
    }
    // Cumulative per-LINE cap: credits already booked against each of these
    // invoice lines by OTHER non-void credit notes. Repeated credits of the same
    // line across separate notes must not exceed that line's subtotal even when
    // the invoice-total cap above still has headroom — on a multi-line invoice an
    // under-credited line's slack would otherwise let another line be over-credited
    // (over-refunding AR and over-reversing the regulated ledger for that line).
    // NOTE: this cap keys on invoiceItemId, which a delivered-basis reconcile
    // ROTATES (it recreates the invoice's items under fresh ids). CreditNoteItem
    // snapshots only invoiceItemId (no orderItemId) and the pre-reconcile item is
    // deleted, so a credit issued AFTER a reconcile can't see a prior credit booked
    // under the old id — this per-line cap is BEST-EFFORT there. The authoritative
    // guards still hold: the header invoice-total cap above (keyed on the stable
    // CreditNote.invoiceId) bounds total AR, and the regulated ledger's own
    // order-line-keyed cap (RegulatedLedgerService.reverseCreditNoteEntries) floors
    // the filing at 0 — so a reconcile-rotated double-credit is a within-invoice
    // line-attribution quirk, never a net over-refund or a negative filing.
    // SA-628: the credited-so-far per line comes from the ONE shared headroom (credit-note ITEMS plus the legacy term for old
    // itemless refund notes), so a credit note and a return refund can never together exceed a line's value. Qty is credited
    // QUANTITY per line too (SA-401a, base pieces, like InvoiceItem.qty).
    // B960: with the order pool active (2+ creditable invoices) the pool is the ONE source for itemless refund lumps (it attributes
    // each across the COMBINED lines); the per-invoice legacy term would attribute the same lump to THIS invoice's lines and
    // refuse what the pool allows. The line's own credit note items and inline returns still bind per line.
    const lineCredits = await loadLineCredits(
      db,
      dto.invoiceId,
      (invoice.items ?? []).map(toHeadroomLine),
      { ...opts, skipLegacy: pool !== null },
    );
    const creditedByLine = new Map<string, number>();
    const creditedQtyByLine = new Map<string, number>();
    for (const [k, v] of lineCredits) {
      creditedByLine.set(k, v.amount);
      creditedQtyByLine.set(k, v.qty);
    }

    const refundLevy = new Map<string, number>();
    for (const r of opts.refundCategoryTax ?? [])
      refundLevy.set(
        r.invoiceItemId,
        roundMoney((refundLevy.get(r.invoiceItemId) ?? 0) + r.categoryTax),
      );
    let sum = 0;
    let sumLevy = 0;
    const cnItemsData = [...mergedByLine.values()].map((li) => {
      const line: any = lineById.get(li.invoiceItemId);
      if (!line)
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID,
          `Credit line ${li.invoiceItemId} is not on invoice ${dto.invoiceId}`,
        );
      const amt = li.amount;
      // a return-refund row may carry its qty at amount 0 (a free line, or a paid line whose share of the pooled price is 0, SA-628b); nothing else may be $0
      const freeRefundRow = opts.ledgerReversedByReturn && amt === 0 && li.qty != null;
      if (!(amt > 0) && !freeRefundRow)
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID,
          "Credit line amount must be greater than 0",
        );
      // SA-816c: a NaN subtotal made every headroom comparison below false, so the over-credit check was skipped.
      const lineSubtotal = finiteStoredMoney(line.subtotal, `Invoice line ${line.id} subtotal`);
      const priorForLine = creditedByLine.get(li.invoiceItemId) ?? 0;
      if (priorForLine + amt > lineSubtotal + 0.001)
        throw cnBad(
          priorForLine > 0
            ? API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM
            : API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID,
          priorForLine > 0
            ? `Credit line amount (${amt}) plus prior credits (${roundMoney(priorForLine)}) would exceed invoice line subtotal (${lineSubtotal})`
            : `Credit line amount (${amt}) exceeds invoice line subtotal (${lineSubtotal})`,
        );
      sum += amt;
      const frac = lineSubtotal > 0 ? Math.min(1, amt / lineSubtotal) : 0;
      const lineQty = finiteStoredMoney(line.qty, `Invoice line ${line.id} qty`);
      const priorQtyForLine = creditedQtyByLine.get(li.invoiceItemId) ?? 0;
      // #2245: an amount-only credit (no qty — the web picker) defaults to line.qty × fraction,
      // and those round3s accumulate (three 1/3 credits of 2 pieces are 0.667 × 3 = 2.001). The
      // default is clamped to what is left, and the credit that CLOSES the line's amount takes
      // exactly the rest. An explicit qty is the operator's number and stays strictly capped.
      const qtyLeft = this.round3(Math.max(0, lineQty - priorQtyForLine));
      const closesLine = priorForLine + amt >= lineSubtotal - 0.001;
      const qty =
        li.qty != null
          ? this.round3(li.qty)
          : closesLine
            ? qtyLeft
            : Math.min(this.round3(lineQty * frac), qtyLeft);
      if (priorQtyForLine + qty > lineQty + 0.001)
        throw cnBad(
          priorQtyForLine > 0
            ? API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM
            : API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID,
          priorQtyForLine > 0
            ? `Credit line qty (${qty}) plus prior credited qty (${this.round3(priorQtyForLine)}) would exceed invoice line qty (${lineQty})`
            : `Credit line qty (${qty}) exceeds invoice line qty (${lineQty})`,
        );
      // SA-840: a return refund row writes the levy slice the invoice charged (trackedCategoryId stays null, so
      // reverseCreditNoteEntries never sees it); an operator row keeps its fraction of the line
      const rowLevy = opts.ledgerReversedByReturn
        ? (refundLevy.get(li.invoiceItemId) ?? 0)
        : roundMoney(
            // SA-816: a stored non-finite levy is refused (400), never refunded as $0.
            finiteStoredLevy(line, `Invoice line ${line.id} category tax`) * frac,
          );
      sumLevy += rowLevy;
      return {
        invoiceItemId: line.id,
        // Snapshot the category as it was AT SALE (the invoice line), NEVER the
        // live product — a product's category may have drifted, and only a line
        // that actually sold regulated has a matching SALE row to reverse.
        // SA-628: a RETURN REFUND note is itemised only so the shared per-line headroom counts it; receive() already reversed
        // the returned regulated goods, so its rows carry NO category and NO tax (a second reversal would double-file them).
        trackedCategoryId: opts.ledgerReversedByReturn ? null : (line.trackedCategoryId ?? null),
        amount: roundMoney(amt),
        qty,
        categoryTax: rowLevy,
      };
    });
    if (pool) {
      // SA-1042 A-3: a line a LINE-NAMED return lump already refunded is bound per line against that lump (the product check
      // below still sees B's room); `lineCredits` is the line's own credits only, the legacy term being the pool's.
      const pinnedRefusal = pinnedTakeRefusal(pool, cnItemsData, lineCredits);
      if (pinnedRefusal)
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
          `Credit of ${pinnedRefusal.requestedAmount} would exceed what is left on this invoice line after the return already refunded against it (${pinnedRefusal.remainingAmount} left).`,
        );
      // Every row's qty binds, derived or typed (in PIECES). With the pool as the only source for refund lumps, an amount-only
      // credit's derived qty is what keeps the PRODUCT's pieces (and the regulated reversal that follows them) from being credited
      // past what was billed when lines of the product carry different prices (B960 review).
      const byProduct = new Map<string, { amount: number; qty: number }>();
      for (const row of cnItemsData) {
        const productId = (lineById.get(row.invoiceItemId) as any)?.productId;
        if (!productId) continue;
        const prev = byProduct.get(productId) ?? { amount: 0, qty: 0 };
        // the pool's qty is in PIECES (lines can use different units): the row's qty is on its line's own axis
        const pieces =
          row.qty * (pool.lines.find((l) => l.id === row.invoiceItemId)?.piecesPerQty ?? 1);
        byProduct.set(productId, { amount: prev.amount + row.amount, qty: prev.qty + pieces });
      }
      for (const [productId, take] of byProduct) {
        const refusal = pooledTakeRefusal(pool, productId, { amount: take.amount, qty: take.qty });
        if (refusal)
          throw cnBad(
            API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
            `Credit of ${refusal.requestedAmount} would exceed what this order's invoices still allow to be credited for the product (${refusal.remainingAmount} left, counting refunds already minted on other invoices).`,
          );
      }
    }
    // SA-1042 A-4: a typed row on a REGULATED line must fit what the ledger can still reverse on its order line (the remaining
    // reverseCreditNoteEntries clamps to), or the item would store a levy the filing never books. A return-refund row carries no
    // category, and a line that never booked a SALE row is skipped by the ledger too, so neither is bound. A row that takes all
    // the qty left may pass the money remaining by the money side's own drift allowance (SA-1054 A-3).
    // SA-1054 A-5: a row with no typed qty (the web form sends none) carries a qty derived from its rounded amount; the room
    // is told which rows those are and holds them to the money left, not to that derived figure.
    const roomRefusal = await creditRoomRefusal(db, cnItemsData, {
      excludeCreditNoteId: opts.excludeCreditNoteId,
      derivedQtyItemIds: new Set(
        [...mergedByLine.values()].filter((li) => li.qty == null).map((li) => li.invoiceItemId),
      ),
    });
    if (roomRefusal)
      throw cnBad(
        API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
        `Credit of ${roomRefusal.requestedAmount} would exceed what the regulated ledger can still reverse on this invoice line (${roomRefusal.remainingAmount} left); credit a line that still has room.`,
      );
    // SA-840: a return refund reconciles as sum(amount + categoryTax) + refundTax == dto.amount; an operator note is unchanged
    const itemsTotal = opts.ledgerReversedByReturn ? sum + sumLevy + (opts.refundTax ?? 0) : sum;
    if (Math.abs(itemsTotal - dto.amount) > 0.01)
      throw cnBad(
        API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID,
        `Credit line amounts (${roundMoney(itemsTotal)}) must sum to the credit memo amount (${dto.amount})`,
      );
    return cnItemsData;
  }

  /**
   * Returns Inside Order Creation — PR-1c (m-1): mints a STANDALONE (`invoiceId: null`)
   * credit note INSIDE the caller's own already-open transaction — never opens one of its
   * own. Built for `InlineReturnsService`'s issue step (design.md §6.5.3: unlocked pre-read
   * → `reserveNext("CREDIT_NOTE")` standalone → `tx`: Return FOR UPDATE → guard →
   * `mintStandaloneInTx` → guarded link → intent → settle; ONE commit), so the number is
   * reserved by the CALLER before opening `tx` (same hoisting `create()` uses, and for the
   * same reason — a SERIALIZABLE counter UPDATE aborts rather than queues) and handed in
   * here already-reserved.
   *
   * Keeps `create()`'s two money-safety checks verbatim: the null-tenant refusal (a
   * SUPER_ADMIN context must never mint a tenant-owned credit) and the tenant-scoped
   * customer lookup (a foreign-tenant customerId 404s instead of minting against it). Skips
   * `create()`'s invoice/line validation entirely — a standalone mint has no `invoiceId` — and
   * its own serialization-retry wrapper, since the caller's transaction (already holding the
   * Return row lock) is what serializes concurrent issues for this return, not this method.
   * `gateway.emitCreditNoteCreated` is deliberately NOT fired here — the caller emits it
   * itself, once, AFTER its own transaction commits (never inside — an emit from inside a
   * transaction that later rolls back would light up the operator dashboard for a credit
   * note that was never actually minted).
   */
  async mintStandaloneInTx(
    tx: any,
    dto: {
      customerId: string;
      amount: number;
      reason?: string;
      expiresAt?: Date | null;
      /** W-3907: a replacement keeps the old memo's date and its place out of the sweep. */
      createdAt?: Date;
      autoApplyExcluded?: boolean;
    },
    creditNoteNumber: string,
    tenantId: string | null,
    refs: AuditRef[], // W-1504 PR-3b: the return it refunds
  ): Promise<any> {
    await assertCreditCustomerNotWalkIn(tx, dto.customerId); // W-913: never credit on the walk-in account
    // REG-B267 / cause-ruling.md §2 D2 parity: refused before any write, same as create().
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    if (!dto.amount || dto.amount <= 0)
      throw new BadRequestException("Amount must be greater than 0");

    const customer = await tx.customer.findFirst({
      where: { id: dto.customerId },
      select: { id: true, businessName: true },
    });
    if (!customer) throw new NotFoundException("Customer not found");

    const row = await tx.creditNote.create({
      data: {
        creditNoteNumber,
        customerId: dto.customerId,
        invoiceId: null,
        amount: roundMoney(dto.amount),
        reason: dto.reason,
        status: "ISSUED",
        expiresAt: dto.expiresAt ?? null,
        createdAt: dto.createdAt,
        autoApplyExcluded: dto.autoApplyExcluded,
      },
    });
    await cnAudit.writeCreditNoteEventInTx(tx, {
      action: "credit-note.created",
      noteId: row.id,
      before: null,
      refs,
    });
    return { ...row, customer };
  }

  /**
   * W-3907, the one placement rule of a replaced return memo: first back where it sat, at most what was there
   * (`was`). Then they fill up, each order's in all to `mostOf` that order: the re-priced one first (`priced`).
   * Another invoice ends up paid in full only if it was (`paid`), or if it gets back all it had and its own price in
   * this save is not still to come; else it keeps at most what it has now (`is`). One whose price is still to come gets
   * no more than its new total (`next`) holds. So no price change blocks the next.
   */
  async applyReturnCreditInTx(
    tx: any,
    creditNoteId: string,
    /** `since`: the parts that were there, each from when and as put there; `paidAt`: when it was paid in full with them. */
    places: Array<{
      id: string;
      was: number;
      is: number;
      priced: boolean;
      paid: boolean;
      next?: number;
      since: ReadonlyArray<readonly [number, Date?, KeptPart?]>;
      paidAt?: Date | null;
    }>,
    mostOf: (orderId: string) => number,
    tenantId: string | null,
  ): Promise<void> {
    const tz = await tenantTimeZone(tx, { tenantId });
    const { amount } = await tx.creditNote.findUniqueOrThrow({ where: { id: creditNoteId } });
    const rows: any[] = [];
    for (const place of places) {
      const { id, next = Infinity } = place;
      const inv = await tx.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: true },
      });
      const open = !CREDIT_SETTLE_EXCLUDED.includes(inv.status);
      const total = Number(inv.total);
      const upTo = (t: number) => (open ? remainingCapacity(t, inv.payments) : 0);
      rows.push({ ...place, inv, put: 0, room: upTo(total), most: upTo(Math.min(total, next)) });
    }
    let left = Number(amount);
    const byPrice = [...rows].sort((a, b) => Number(b.priced) - Number(a.priced));
    for (const fill of [false, true])
      for (const r of fill ? byPrice : rows) {
        const { orderId } = r.inv;
        const there = rows.reduce((t, o) => (o.inv.orderId === orderId ? t + o.put : t), 0);
        const want = fill ? mostOf(orderId) - there : r.was;
        const room = roundMoney(r.room - r.put);
        let part = roundMoney(Math.max(0, Math.min(left, room, r.most - r.put, want)));
        const mayClose = r.priced || r.paid || (!fill && part === r.was && r.next === undefined);
        if (part >= room && !mayClose) part = !fill && r.is < room ? r.is : 0;
        r.put = roundMoney(r.put + part);
        left = roundMoney(left - part);
      }
    for (const { inv, put, since, paidAt } of rows) {
      let rest = put;
      // Each part keeps its day; what is more goes with the last one, and a part that is new here is of today.
      for (const [n, [most, at, kept]] of (since.length > 0 ? since : [[put]]).entries()) {
        const part = n === since.length - 1 ? rest : Math.min(most, rest);
        rest = roundMoney(rest - part);
        const cn = await tx.creditNote.findUniqueOrThrow({ where: { id: creditNoteId } });
        cn.autoApplied ||= !!kept?.memoAuto;
        const where = { id: inv.id };
        const live = await tx.invoice.findUniqueOrThrow({ where, include: { payments: true } });
        await this.applyCreditInTx(tx, tz, cn, live, kept?.by ?? SYSTEM_RECORDER, part, {
          ...kept,
          tenantId,
          skipWhenUnreviewed: true,
          since: at,
          invoicePaidAt: paidAt,
        });
      }
    }
  }

  // SA-998: "is an inline return's carrying order met" lives in auto-apply-candidates (isCarryingOrderMet), read by sweepableCredits.

  /**
   * §6.3: true when `creditNoteId` is the ONE standalone credit note an INLINE return
   * minted for ITS OWN carrying order `orderId` — the "system-owned intent" design.md §2.1
   * describes, as opposed to an ordinary staff-selected wallet credit. Both
   * `autoApplyOldestCreditsInTx` (exclude while unmet) and `syncOrderCreditSelections`
   * (never drop/re-amount) key off this same join — no new column, no migration.
   */
  private async isSystemOwnedInlineCreditInTx(
    tx: any,
    orderId: string,
    creditNoteId: string,
  ): Promise<boolean> {
    const ret = await tx.return.findFirst({
      where: { orderId, creditNoteId, kind: "INLINE" },
      select: { id: true },
    });
    return !!ret;
  }

  /**
   * #2648: the credit-note row + its CreditNoteItems + the regulated-ledger reversal, exactly as
   * `create()` has always written them, shared with the reissue so there is ONE mint body.
   */
  async insertCreditNoteInTx(
    tx: any,
    data: {
      creditNoteNumber: string;
      customerId: string;
      invoiceId?: string | null;
      amount: number;
      reason?: string | null;
      expiresAt: Date | null;
      autoApplyExcluded?: boolean; // SA-608: the reissue carries the old note's exclusion over
    },
    cnItemsData: any[],
    tenantId: string | null,
    customer: unknown,
    refs: AuditRef[], // W-1504 PR-3b: the invoice, return or replaced note it comes from
  ) {
    await assertCreditCustomerNotWalkIn(tx, data.customerId); // W-913: create() and the reissue both land here
    const row = await tx.creditNote.create({
      data: {
        creditNoteNumber: data.creditNoteNumber,
        customerId: data.customerId,
        invoiceId: data.invoiceId,
        amount: roundMoney(data.amount),
        reason: data.reason,
        status: "ISSUED",
        expiresAt: data.expiresAt,
        ...(data.autoApplyExcluded ? { autoApplyExcluded: true } : {}),
      },
    });
    const created = { ...row, customer };

    // SA-311 (#2181): EVERY validated line persists its CreditNoteItem, ordinary
    // and regulated: the line link feeds sales-facts attribution and the
    // cumulative per-line cap above (priorForLine), which never accumulated for
    // ordinary lines when only regulated items were written. Only regulated lines
    // drive a ledger reversal: reverseCreditNoteEntries reads items with
    // trackedCategoryId not null, so gating the call here keeps it byte-identical.
    if (cnItemsData.length > 0 && tenantId) {
      await tx.creditNoteItem.createMany({
        data: cnItemsData.map((i) => ({ ...i, creditNoteId: created.id, tenantId })),
      });
      if (cnItemsData.some((i) => i.trackedCategoryId)) {
        await this.ledger.reverseCreditNoteEntries({ creditNoteId: created.id, db: tx });
      }
    }
    await cnAudit.writeCreditNoteEventInTx(tx, {
      action: "credit-note.created",
      noteId: created.id,
      before: null,
      refs,
    });
    return created;
  }

  async create(
    dto: {
      customerId: string;
      invoiceId?: string;
      amount: number;
      reason?: string;
      // Optional line linkage: which invoice lines this credit applies to. REQUIRED for
      // any regulated-ledger reversal — a lump-sum credit with no linkage reverses
      // NOTHING in the regulated ledger (returned regulated goods go through the returns
      // path, which attributes by product). This is what prevents a credit that concerned
      // non-regulated goods from proportionally reversing regulated excise sales.
      items?: Array<{ invoiceItemId: string; amount: number; qty?: number }>;
      /** P5-13: optional ISO date after which this credit is excluded from the wallet and can never apply. */
      expiresAt?: string;
      /** IF-2c0: the source invoice's updatedAt as the caller saw it; a mismatch is 409 INVOICE_STALE. */
      expectedInvoiceUpdatedAt?: string;
      /** W-1884: this memo credits the cash paid beyond this total; bounded by what no earlier memo of the invoice credited. */
      excessOverTotal?: number;
    },
    internal: {
      ledgerReversedByReturn?: boolean;
      pooledRefund?: Array<{ productId: string; orderItemId: string | null; qty: number }>;
      /** B947: the Return this lump-sum refund belongs to; linked to the note inside the mint transaction. */
      returnId?: string;
      /** SA-840: the tax a return refund's NET rows leave out (see validateAndBuildCnItems). */
      refundTax?: number;
      refundCategoryTax?: Array<{ invoiceItemId: string; categoryTax: number }>;
    } = {},
    /** IF-2c0: the request's optional Idempotency-Key (see credit-note-replay.ts). */
    request: { idempotencyKey?: string } = {},
  ) {
    if (!dto.amount || dto.amount <= 0)
      throw new BadRequestException("Amount must be greater than 0");

    // P5-13: optional expiry. Reject garbage and already-past dates at intake.
    let expiresAt: Date | null = null;
    if (dto.expiresAt != null && dto.expiresAt !== "") {
      expiresAt = new Date(dto.expiresAt);
      if (isNaN(expiresAt.getTime()))
        throw new BadRequestException("expiresAt must be a valid ISO date");
      if (expiresAt.getTime() <= Date.now())
        throw new BadRequestException("expiresAt must be in the future");
    }

    const lineItems = Array.isArray(dto.items) && dto.items.length > 0 ? dto.items : null;
    if (lineItems && !dto.invoiceId)
      throw new BadRequestException("Credit line items require a source invoice");

    const tenantId = this.prisma.getTenantId();
    // REG-B267 / cause-ruling.md §2 D2: a null request tenant (the SUPER_ADMIN
    // path) is refused HERE, before anything reads. `forTenant()` returns the
    // UNSCOPED client when the ambient tenant is null (prisma.service.ts), so
    // validating first would do cross-tenant reads and hand the caller another
    // tenant's invoice figures in a 400 body before the reservation's own tenant
    // check fired.
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    if (dto.expectedInvoiceUpdatedAt != null && !dto.invoiceId)
      throw new BadRequestException("expectedInvoiceUpdatedAt needs an invoiceId");
    if (dto.excessOverTotal != null && !dto.invoiceId)
      throw new BadRequestException("excessOverTotal needs an invoiceId");

    // IF-2c0: a committed replay of this key answers before anything is read or reserved.
    const replay = creditNoteReplay<{ creditNoteId: string }>(
      this.idempotency,
      tenantId,
      request.idempotencyKey,
      CREDIT_NOTE_CREATE_SCOPE,
      dto,
      "That Idempotency-Key was already used for a different credit memo.",
    );
    const committed = await replay.before(this.prisma);
    if (committed) return this.loadCreatedCreditNote(committed.creditNoteId);

    // REG-B267-E: the customer summary the response carries is read HERE, ahead
    // of the reservation, through the tenant-scoped `findFirst` — `findFirst` is
    // in SCOPED_METHODS so `tenantId` is injected into `where`, whereas
    // `findUnique`'s post-filter only fires when the projection selects
    // `tenantId`. A customerId owned by another tenant is therefore a 404 that
    // burns no number, instead of a credit note bound to a foreign customer.
    const customer = await this.prisma.forTenant().customer.findFirst({
      where: { id: dto.customerId },
      select: { id: true, businessName: true },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    await assertCreditCustomerNotWalkIn(this.prisma.forTenant(), dto.customerId); // W-913: burn no number

    // REG-B267 / cause-ruling.md §2 D2: validate BEFORE reserving a number — a
    // standalone (non-tx) read of everything this create can be rejected for, so
    // a rejected request burns none of the tenant's CREDIT_NOTE series. Runs on
    // `forTenant()`, never `tx` — nothing is open yet.
    await this.validateAndBuildCnItems(this.prisma.forTenant(), dto, internal);
    // IF-2c0: a stale token is answered here too, so it burns no number; the transaction re-checks it under the lock.
    if (dto.invoiceId && dto.expectedInvoiceUpdatedAt != null) {
      const seen = await this.prisma.forTenant().invoice.findFirst({
        where: { id: dto.invoiceId },
        select: { id: true, updatedAt: true },
      });
      assertInvoiceCurrent(seen ?? {}, dto.expectedInvoiceUpdatedAt);
    }

    // Hoisted ABOVE the SERIALIZABLE tx below (never `{ tx }`): under
    // SERIALIZABLE a blocked counter UPDATE ABORTS (P2034) rather than waiting,
    // so reserving inside the tx would fail concurrent creates instead of
    // queueing them (cause-refutation.md §2.1 CORRECTION 1). A validation
    // failure above burns nothing; a genuine race caught by the re-validation
    // below still burns a number, same trade the invoice mint already takes.
    const year = await numberYear(this.prisma, tenantId);
    const creditNoteNumber = await this.numbering.reserveNext("CREDIT_NOTE", {
      year,
      tenantId,
    });

    let cn: any;
    // F1 (REG-B267-F/G, cause-ruling.md §2 D2 follow-up): the SERIALIZABLE tx
    // re-reads CreditNote (validateAndBuildCnItems's aggregate) then inserts
    // into it, a textbook rw-antidependency — PostgreSQL SSI cancels one
    // concurrent racer with 40001/P2034. `tenantTransaction` is a bare
    // `$transaction` with no retry (prisma.service.ts:48-63), so that used to
    // surface as a raw 500 AFTER the standalone reservation above had already
    // committed `creditNoteNumber` — burning it either way. Bounded retry, same
    // house shape as REG-B108 (orders.service.ts ~:2705-2726): up to 3
    // attempts, 25/50/100ms backoff, the SAME reserved number reused on every
    // attempt (never re-reserve — that would burn a second number per retry).
    // Exhausting retries throws 409, never lets the raw P2034 escape as a 500.
    const MAX_CN_TX_ATTEMPTS = 3;
    const CN_BUSY_MESSAGE = "Concurrent credit memo for this invoice, please retry";
    const CN_TX_BACKOFF_MS = [25, 50, 100];
    let serializationErr: any;
    const attemptLoop = async (): Promise<void> => {
      for (let attempt = 0; attempt < MAX_CN_TX_ATTEMPTS; attempt++) {
        try {
          // Everything — the cumulative-credit cap, the per-line breakdown and the
          // ledger reversal — runs inside ONE serializable transaction so concurrent
          // credit notes against the same invoice can't both pass a stale cap and
          // over-credit / over-reverse the regulated ledger. Re-validates on a fresh
          // `tx` read (the pre-check above ran on a separate, non-tx snapshot).
          cn = await this.prisma.tenantTransaction(
            async (tx: any) => {
              // SA-628 / SA-214 lock order: the INVOICE row first, tenant-scoped. The lock alone serialises the two
              // writers' transactions; it is the Serializable retry that makes the second one SEE the first's credit
              // (a stale snapshot aborts 40001 and re-reads the shared per-line headroom).
              // B947: with 2+ creditable invoices on the order, the Order and ALL of them are locked FIRST (Order -> Invoice,
              // id-sorted), so a refund on Y and a credit note on X serialise and no writer takes an Invoice then the Order.
              // SA-893 (ROW_LOCK_ORDER): a note that links a Return (internal.returnId; processRefund calls this AFTER its
              // claim committed, so no Return is held) locks that Return FIRST. Writing the link after the Order and
              // Invoice locks was Order -> Invoice -> Return, the inverse of inline issueCredit (Return -> Order): 40P01.
              if (internal.returnId) {
                await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${internal.returnId} AND "tenantId" = ${tenantId} FOR UPDATE`;
              }
              if (dto.invoiceId) await lockOrderPoolRows(tx, dto.invoiceId, tenantId);
              if (dto.invoiceId) {
                await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${dto.invoiceId} AND "tenantId" = ${tenantId} FOR UPDATE`;
              }
              // IF-2c0: after this writer's own locks, the key (a twin that committed meanwhile is the answer), then the
              // invoice token against the LOCKED row.
              const twin = await replay.inTx(tx);
              if (twin) return { twinId: twin.creditNoteId };
              if (dto.invoiceId && dto.expectedInvoiceUpdatedAt != null) {
                const locked = await tx.invoice.findUnique({
                  where: { id: dto.invoiceId },
                  select: { id: true, updatedAt: true },
                });
                assertInvoiceCurrent(locked ?? {}, dto.expectedInvoiceUpdatedAt);
              }
              const cnItemsData = await this.validateAndBuildCnItems(tx, dto, internal);

              // REG-B267-E: the customer summary the response carries comes from the
              // tenant-scoped pre-read above rather than from `create({ include })`.
              // Prisma's include makes the create RE-READ the CreditNote row it just
              // wrote, and under SERIALIZABLE that read is an rw-dependency against
              // every concurrent create's insert into the same table — PostgreSQL then
              // cancels racers as SSI pivots ("could not serialize access ... during
              // read"), so five parallel creates lost two even with the number already
              // reserved outside this tx. Customer is never written on this path, so
              // the value read before the tx is still the right one. Same shape out.
              const created = await this.insertCreditNoteInTx(
                tx,
                {
                  creditNoteNumber,
                  customerId: dto.customerId,
                  invoiceId: dto.invoiceId,
                  amount: dto.amount,
                  reason: dto.reason,
                  expiresAt,
                },
                cnItemsData,
                tenantId,
                customer,
                cnAudit.sourceRefs({ invoiceId: dto.invoiceId, returnId: internal.returnId }),
              );
              // B947: a lump-sum refund is attributed to its product only THROUGH its Return's link, so the link is written in
              // the SAME transaction as the note: a credit note item that reads the pool after the commit can never see the
              // lump with no return (and a crash between the mint and a later link cannot leave it uncounted).
              // B1660 (PR-2a test 19): never onto a CANCELLED or REJECTED return (the Return is locked above), so a
              // cancelled return can never carry a live memo; refusing rolls the note back with this transaction.
              if (internal.returnId) {
                const linked = await tx.return.updateMany({
                  where: {
                    id: internal.returnId,
                    creditNoteId: null,
                    status: LIVE_RETURN_STATUS_WHERE,
                  },
                  data: { creditNoteId: created.id },
                });
                if (
                  linked.count === 0 &&
                  (await tx.return.count({
                    where: { id: internal.returnId, status: { in: DEAD_RETURN_STATUSES } },
                  })) > 0
                )
                  throw new ConflictException(
                    "This return was cancelled, so no credit memo can be made for it.",
                  );
              }
              await replay.save(tx, { creditNoteId: created.id });
              return created;
            },
            { isolationLevel: "Serializable" },
          );
          serializationErr = undefined;
          break;
        } catch (err: any) {
          if (err?.code === "P2002") {
            // The try above spans five statements, so a P2002 here is only a NUMBER
            // conflict when the violated constraint actually names creditNoteNumber.
            // Anything else (a future unique on CreditNoteItem or the ledger) must
            // propagate untouched rather than reach the operator as a retry advice
            // that cannot help — and either way the real constraint gets logged.
            this.logger.warn(
              `Credit note create failed [${creditNoteNumber}] customer=${dto.customerId} invoice=${dto.invoiceId ?? "-"} code=P2002 target=${describeUniqueViolation(err)}`,
            );
            if (uniqueViolationOn(err, "CreditNote_tenantId_creditNoteNumber_key", { exact: true }))
              throw new ConflictException("Credit memo number conflict — please retry.");
            throw err;
          }
          if (this.isSerializationFailure(err)) {
            serializationErr = err;
            if (attempt < MAX_CN_TX_ATTEMPTS - 1) {
              await new Promise((resolve) => setTimeout(resolve, CN_TX_BACKOFF_MS[attempt]));
              continue;
            }
            break;
          }
          throw err;
        }
      }
    };
    // T1e: a create with no invoice has no row lock, so N racers of one business all ran their Serializable body at once
    // and SSI aborted all but one per round. A SESSION lock taken BEFORE the first tenantTransaction (a lock inside it would
    // take the snapshot first and still abort) queues them. Invoice-linked creates keep their Invoice row lock. No caller
    // holds a transaction around create; never call it inside one (the lock is taken before any row lock).
    if (dto.invoiceId || !tenantId) {
      await attemptLoop();
    } else {
      try {
        await withAdvisoryLock(
          { family: "credit-note-create", key: tenantId, mode: "wait", waitMs: 10_000 },
          attemptLoop,
        );
      } catch (err) {
        if (err instanceof LockTimeoutError) throw new ConflictException(CN_BUSY_MESSAGE);
        throw err;
      }
    }
    if (serializationErr) {
      this.logger.error(
        `Credit note create exhausted ${MAX_CN_TX_ATTEMPTS} attempts on serialization conflict ` +
          `[${creditNoteNumber}] customer=${dto.customerId} invoice=${dto.invoiceId ?? "-"}: ${serializationErr?.message ?? serializationErr}`,
      );
      throw new ConflictException(CN_BUSY_MESSAGE);
    }
    // IF-2c0: a twin under the same key committed first. Its note is the answer; this request's reserved number is
    // the gap the B100 trade already accepts, and the twin's own request emits its event.
    if (cn?.twinId) return this.loadCreatedCreditNote(cn.twinId);

    this.gateway.emitCreditNoteCreated(this.prisma.getTenantId(), {
      creditNoteId: cn.id,
      creditNoteNumber: cn.creditNoteNumber,
      customerId: cn.customerId,
      amount: Number(cn.amount),
    });

    return cn;
  }

  /** IF-2c0: a replayed create answers with the note as POST /credit-notes returned it (row + customer summary). */
  private async loadCreatedCreditNote(id: string) {
    const cn = await this.prisma.forTenant().creditNote.findFirst({
      where: { id },
      include: { customer: { select: { id: true, businessName: true } } },
    });
    if (!cn) throw new NotFoundException("Credit memo not found");
    return { ...cn, replayed: true };
  }

  async findAll(
    customerId?: string,
    status?: string,
    search?: string,
    dateFrom?: string,
    dateTo?: string,
    page = 1,
    limit = 20,
  ) {
    const skip = (page - 1) * limit;
    const where: any = {};
    if (customerId) where.customerId = customerId;
    if (status) where.status = status;
    if (dateFrom || dateTo)
      where.createdAt = localInstantRange(dateFrom, dateTo, await tenantTimeZone(this.prisma));
    if (search) {
      where.OR = [
        { creditNoteNumber: { contains: search, mode: "insensitive" } },
        { customer: { businessName: { contains: search, mode: "insensitive" } } },
        { reason: { contains: search, mode: "insensitive" } },
      ];
    }
    const [data, total] = await Promise.all([
      this.prisma.forTenant().creditNote.findMany({
        where,
        include: {
          customer: { select: { id: true, businessName: true } },
          invoice: { select: { id: true, invoiceNumber: true } },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: limit,
      }),
      this.prisma.forTenant().creditNote.count({ where }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findAllForUser(
    user: JwtPayload,
    customerId?: string,
    status?: string,
    search?: string,
    dateFrom?: string,
    dateTo?: string,
    page = 1,
    limit = 20,
  ) {
    if (user.role === "CUSTOMER") {
      const customer = await this.prisma
        .forTenant()
        .customer.findFirst({ where: { userId: user.sub } });
      if (!customer) return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
      return this.findAll(customer.id, status, search, dateFrom, dateTo, page, limit);
    }
    if (user.role === "DRIVER") {
      // Drivers have no business reading credit notes
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }
    return this.findAll(customerId, status, search, dateFrom, dateTo, page, limit);
  }

  /** B238: the page's counters and tiles over every note (see credit-note-summary.ts). */
  getSummary(viewerToday: string, user: JwtPayload) {
    return computeCreditNoteSummary({ prisma: this.prisma }, viewerToday, user);
  }

  async findOne(id: string) {
    const cn = await this.prisma.forTenant().creditNote.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, businessName: true } },
        invoice: { select: { id: true, invoiceNumber: true } },
        // #2648: the line split, so the Edit form can prefill a line-linked reissue.
        items: { select: { invoiceItemId: true, amount: true, qty: true } },
      },
    });
    if (!cn) throw new NotFoundException("Credit memo not found");
    return cn;
  }

  async findOneForUser(id: string, user: JwtPayload) {
    // F10-003: mirror findAllForUser's DRIVER denial — drivers have no business
    // reading credit notes, and the single-item read must not fall through to a
    // full credit note the way it did before this guard.
    if (user.role === "DRIVER") throw new ForbiddenException();
    const cn = await this.findOne(id);
    if (user.role === "CUSTOMER") {
      const customer = await this.prisma
        .forTenant()
        .customer.findFirst({ where: { userId: user.sub } });
      if (!customer || cn.customerId !== customer.id) throw new ForbiddenException();
    }
    // SA-1552 PR5: one line per refund. A payout is "Paid out", never part of "Applied" (the writer counts it in amountUsed).
    const refunds = cn.tenantId
      ? ((
          await refundHistoryOf(
            this.prisma.forTenant(),
            cn.tenantId,
            { creditNoteIds: [cn.id] },
            user.role !== "CUSTOMER",
          )
        ).get(cn.id) ?? [])
      : [];
    const paidOut = paidOutOf(refunds);
    // W-1473 U1: where the memo went, for staff only (a buyer's read gains no key).
    const staffUses =
      user.role === "CUSTOMER"
        ? {}
        : (({ lines, more }) => ({ uses: lines, usesMore: more }))(
            toCreditUseLines(
              (await creditUsesOf(this.prisma.forTenant(), { creditNoteIds: [cn.id] })).get(cn.id),
            ),
          );
    return {
      ...cn,
      refunds,
      paidOut,
      amountApplied: roundMoney(Number(cn.amountUsed) - paidOut),
      ...staffUses,
    };
  }

  /**
   * P5-13: the single tx-safe primitive that applies (part of) a credit note to an
   * invoice. Runs INSIDE an already-open tenant transaction `tx` — never opens its
   * own. Every monetary figure via roundMoney. Returns {applied:0} instead of
   * throwing so the auto-apply loop can skip; the manual path throws on 0 itself.
   * Callers pre-filter VOID + expired credits (expiry is a computed filter).
   *
   * B1052: `cn` MUST have been read AFTER the caller locked the note's row (credit-note-locks.ts:
   * settle, sweep and manual apply all lock before they read). The balance below comes from `cn`;
   * an unlocked read let two transactions spend the same dollars.
   */
  private async applyCreditInTx(
    tx: any,
    tz: string | null, // SA-495a: the caller's tenant zone, resolved once — never per row
    cn: {
      id: string;
      creditNoteNumber: string;
      amount: unknown;
      amountUsed: unknown;
      appliedToInvoiceId: string | null;
      appliedAt?: Date | null;
      autoApplied?: boolean;
    },
    inv: {
      id: string;
      total: unknown;
      dueDate: Date | null;
      status: InvoiceStatus;
      orderId?: string | null;
      payments?: Array<{ amount: unknown; status?: string }>;
    },
    by: PaymentRecorder, // W-1503 K2a: STAFF + user for a manual apply, SYSTEM for the sweeps and the settle
    requestedAmount?: number,
    opts?: {
      autoApplied?: boolean;
      tenantId?: string | null;
      /** SA-1124 PR-1b: a SYSTEM caller (the send-time sweep, the order-intent settle) skips a flagged order; absent = a person, refused with 409. */
      skipWhenUnreviewed?: boolean;
      /** W-3907: a replaced memo's credit was on the invoice from this day, and the invoice was paid in full on that one. */
      since?: Date;
      notes?: string;
      invoicePaidAt?: Date | null;
    },
  ): Promise<{ applied: number; invoiceStatus: InvoiceStatus | null }> {
    // F09/B67: the write is gated here, not at the callers' queries — settle,
    // auto-apply and any future caller all pass through this line. Exclude-list
    // on purpose: a fixture without `status` still applies.
    if (CREDIT_SETTLE_EXCLUDED.includes(inv.status as InvoiceStatus)) {
      return { applied: 0, invoiceStatus: null };
    }
    const remaining = roundMoney(Number(cn.amount) - Number(cn.amountUsed));
    // P5-12: a bounced check flips its InvoicePayment to VOID — must NOT count as
    // paid, so the credit can correctly cover the re-opened balance.
    // PR-2 (check-payments B1 hardening, N4): shared remainingCapacity() replaces
    // the hand-rolled `status !== "VOID"` filter — same DRAFT+PAID(+PENDING once
    // it exists) basis, zero behavior change today (N4: capacity must keep
    // counting DRAFT, never narrow to isHeldPayment/HELD_STATUSES here).
    const invoiceBalance = remainingCapacity(Number(inv.total), inv.payments);
    const applyAmount = roundMoney(
      Math.min(remaining, invoiceBalance, requestedAmount ?? Infinity),
    );
    // `!(x > 0.001)` (not `x <= 0.001`) so NaN from malformed data also bails out.
    if (!(applyAmount > 0.001)) return { applied: 0, invoiceStatus: null };
    // SA-1124 PR-1b: stored value is money applied to the invoice: it waits for an open price review. A person is refused
    // (409); a system caller (it runs inside an order edit or a send) skips, so that edit never fails on a review it did not ask for.
    if (inv.orderId) {
      if (!opts?.skipWhenUnreviewed) await assertOrderReviewed(tx, inv.orderId);
      else if (await hasOpenReviewBlock(tx, inv.orderId))
        return { applied: 0, invoiceStatus: null };
    }

    // The credit consumes invoice balance as a payment — the ONLY place a credit
    // reduces an invoice, and amountUsed below removes the same dollars from the
    // wallet (Σ amount − amountUsed). One or the other, never both.
    // Set tenantId explicitly (mirroring the invoice.create defense): the settle
    // path can run on an UNWRAPPED tx — the fire-and-forget invoice creation loses
    // AsyncLocalStorage context, so the tenant proxy wouldn't inject it — and a
    // tenant-orphaned (tenantId=null) payment is excluded from every tenant-scoped
    // read. On a wrapped tx the proxy overrides this with the same value; harmless.
    const effectiveTenantId = opts?.tenantId ?? this.prisma.getTenantId();
    const before = await cnAudit.snapshotCreditNoteInTx(tx, cn.id); // W-1504 PR-3b
    const ip = await createPaymentRowInTx(
      tx,
      {
        invoiceId: inv.id,
        amount: applyAmount,
        method: PaymentMethod.CREDIT_NOTE,
        creditNoteId: cn.id,
        reference: cn.creditNoteNumber,
        autoApplied: !!opts?.autoApplied, // SA-436: the sweep's payments; every other writer is manual
        paidAt: opts?.since,
        notes: opts?.notes,
        ...(effectiveTenantId ? { tenantId: effectiveTenantId } : {}),
      },
      by,
    );

    // PR-2 review (routeflow-Lead, 2026-09-16): the status recompute must stay
    // CONFIRMED-basis (sumConfirmed), never `total - invoiceBalance` — that capacity
    // figure is DRAFT-inclusive (remainingCapacity), so a 40-dollar credit applied
    // on top of a 60-dollar DRAFT sibling was flipping a $100 invoice straight to
    // PAID off unconfirmed money. Matches restoreCreditFromPaymentInTx's own basis.
    const newPaid = roundMoney(sumConfirmed(inv.payments) + applyAmount);
    const newStatus = statusFromPayments(
      newPaid,
      Number(inv.total),
      inv.dueDate,
      inv.status,
      tz,
      "NOT_PAID",
    );
    await tx.invoice.update({
      where: { id: inv.id },
      data: {
        status: newStatus,
        paidAt: newStatus === InvoiceStatus.PAID ? (opts?.invoicePaidAt ?? new Date()) : null,
      },
    });

    // B1052: `cn` was read under its row lock (see the doc above), so this absolute value can't
    // overwrite another writer's spend.
    const newAmountUsed = roundMoney(Number(cn.amountUsed) + applyAmount);
    const fullyApplied = newAmountUsed >= Number(cn.amount) - 0.001;
    await tx.creditNote.update({
      where: { id: cn.id },
      data: {
        amountUsed: newAmountUsed,
        status: fullyApplied ? "APPLIED" : "ISSUED",
        appliedToInvoiceId: fullyApplied ? inv.id : cn.appliedToInvoiceId,
        appliedAt: cn.appliedAt ?? opts?.since ?? new Date(),
        autoApplied: opts?.autoApplied ? true : (cn.autoApplied ?? false),
      },
    });
    await cnAudit.writeCreditNoteEventInTx(tx, {
      action: "credit-note.applied",
      noteId: cn.id,
      before,
      refs: [
        { type: "Invoice", id: inv.id },
        { type: "InvoicePayment", id: ip.id },
      ],
    });

    // Sales agents & commissions: a credit application shrinks the base and
    // is excluded from cash — both sides of the money math move.
    await this.commissionEngine.syncInvoiceCommissionSafe(inv.id, tx);

    return { applied: applyAmount, invoiceStatus: newStatus };
  }

  /**
   * P5-13: auto-apply the customer's OPEN, non-expired credits — OLDEST createdAt
   * first — to one invoice, inside the caller's transaction (InvoicesService wraps
   * this with its SENT flip). Idempotent: a re-send finds the balance covered or
   * credits exhausted and applies nothing.
   * Canonical open predicate: status != VOID && (amount − amountUsed) > 0.001 &&
   * (expiresAt == null || expiresAt > now). Prisma can't compare two columns, so
   * the remaining>0 half is evaluated in JS; status/expiry go into the query.
   */
  async autoApplyOldestCreditsInTx(
    tx: any,
    invoiceId: string,
    customerId: string,
    by: PaymentRecorder, // W-1503 K2a: the send-time sweep passes SYSTEM_RECORDER
    opts?: { excludeCreditNoteIds?: string[] },
  ): Promise<{ applied: number; invoiceStatus: InvoiceStatus | null }> {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    const nothing: { applied: number; invoiceStatus: InvoiceStatus | null } = {
      applied: 0,
      invoiceStatus: null,
    };
    if (!invoiceId || !customerId) return nothing;
    // SA-436 (#2401): the tenant's send-time sweep switch, OFF by default (owner ruling). No config
    // row reads as OFF. Read inside the caller's send tx; the order's own intents settle regardless.
    const tenantId = this.prisma.getTenantId();
    if (!(await creditAutoApplyOnSend(tx, tenantId))) return nothing;
    // B1052: lock the invoice and the customer's live notes BEFORE reading any balance.
    await lockCustomerCreditsForSweep(tx, tenantId, invoiceId, customerId);

    const first = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: true },
    });
    if (!first) return nothing;
    // PR-2 (check-payments B1 hardening, N4): shared remainingCapacity() — see
    // applyCreditInTx's identical note above.
    let running = remainingCapacity(Number(first.total), first.payments);
    if (!(running > 0.001)) return nothing;

    // SA-998: the ONE selection (flag, candidate predicate, open balance, reserved inline-return notes), shared with the
    // operator statement. The per-invoice blocked pairs stay here: a pair an operator removed
    // (unapply / untick / void-reversal) is never re-applied (SA-436).
    const blocked = await blockedPairs(tx, [invoiceId]);
    const open = (
      await sweepableCredits(tx, {
        tenantId,
        customerId,
        now: new Date(),
        excludeCreditNoteIds: opts?.excludeCreditNoteIds,
      })
    ).filter((c: any) => !blocked.has(pairKey(c.id, invoiceId)));
    if (open.length === 0) return nothing;

    let totalApplied = 0;
    let invoiceStatus: InvoiceStatus | null = null;
    let inv = first;
    for (const cn of open) {
      if (!(running > 0.001)) break;
      // `running` as the requested amount = a hard clamp; over-applying is
      // impossible even if the invoice re-read were stale.
      const res = await this.applyCreditInTx(tx, tz, cn, inv, by, running, {
        autoApplied: true,
        skipWhenUnreviewed: true,
      });
      if (res.applied <= 0) break;
      running = roundMoney(running - res.applied);
      totalApplied = roundMoney(totalApplied + res.applied);
      invoiceStatus = res.invoiceStatus;
      const next = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: { payments: true },
      });
      if (next) inv = next;
    }
    return { applied: totalApplied, invoiceStatus };
  }

  /**
   * B1660 PR-3d (R-1616 / R-1652): QuickBooks' "Automatically apply credits" on a memo SAVE. A SECOND transaction, after
   * the memo (and, for a products memo, its own settle) has committed: with the tenant's setting ON it applies what is
   * left of this ONE note to the customer's open invoices, oldest first (issue date, then invoice number), only through
   * `applyCreditInTx`. The note is taken only if `sweepableCredits(..., onlyCreditNoteId)` returns it (the ONE predicate:
   * setting, open balance, excluded, walk-in, expired, VOID, and the reserved inline-return note), plus the separate
   * guard that a standard return's refund note is never applied. A refused or review-held invoice is SKIPPED, never a
   * `break`. Locks once, in the SA-214 order (Orders, Invoices, then the note). The memo always saved: a failed pass
   * leaves the credit on the account (`failed: true`) and never throws.
   */
  async autoApplyMemoAcrossInvoices(
    creditNoteId: string,
    by: PaymentRecorder,
  ): Promise<MemoAutoApplyResult> {
    const result: MemoAutoApplyResult = {
      enabled: false,
      applications: [],
      remaining: 0,
      noUnpaidInvoices: false,
      held: false,
    };
    try {
      const tz = await tenantTimeZone(this.prisma);
      return await retryCreditTx(`memo auto-apply cn=${creditNoteId}`, () =>
        this.prisma.tenantTransaction(
          async (tx) => {
            const tenantId = this.prisma.getTenantId();
            const out: MemoAutoApplyResult = { ...result, applications: [] };
            out.enabled = await creditAutoApplyOnSend(tx, tenantId);
            const first = await tx.creditNote.findUnique({ where: { id: creditNoteId } });
            if (!first) return out;
            out.remaining = roundMoney(Number(first.amount) - Number(first.amountUsed));
            if (!out.enabled) return out;
            // A standard return's refund note is a refund, never store credit to spread (an INLINE return's note is
            // the products memo: the sweepable predicate below decides whether it is still reserved).
            if (
              (await tx.return.findFirst({
                where: { creditNoteId, kind: { not: "INLINE" } },
                select: { id: true },
              })) != null
            )
              return out;
            const eligible = async () =>
              (
                await sweepableCredits(tx, {
                  tenantId,
                  customerId: first.customerId,
                  now: new Date(),
                  onlyCreditNoteId: creditNoteId,
                })
              )[0] ?? null;
            if (!(await eligible())) {
              // held = reserved for its carrying order (a products memo whose order is not met yet) AND credit is
              // still open: a note settle already spent in full is used, not kept.
              out.held =
                out.remaining > 0.001 &&
                (await tx.return.findFirst({
                  where: { creditNoteId, kind: "INLINE" },
                  select: { id: true },
                })) != null;
              return out;
            }
            // The covering prefix of receivable invoices, oldest first.
            const open = await tx.invoice.findMany({
              where: {
                customerId: first.customerId,
                status: { in: [...OPEN_INVOICE_STATUSES] },
              },
              orderBy: [{ issueDate: "asc" }, { invoiceNumber: "asc" }],
              include: { payments: true },
            });
            // R-1654: the covering prefix is taken over the invoices the loop below would NOT skip, so a review-held
            // or operator-blocked invoice never uses up the "enough room" budget and leaves the credit unapplied.
            const withRoom = open.filter(
              (inv: any) => remainingCapacity(Number(inv.total), inv.payments) > 0.001,
            );
            if (withRoom.length === 0) {
              out.noUnpaidInvoices = true;
              return out;
            }
            const blocked = await blockedPairs(
              tx,
              withRoom.map((inv: any) => inv.id),
            ); // an operator's unapply is remembered (SA-436a): a replay never undoes it
            const prefix: string[] = [];
            let covered = 0;
            for (const inv of withRoom) {
              if (blocked.has(pairKey(creditNoteId, inv.id))) continue;
              if (inv.orderId && (await hasOpenReviewBlock(tx, inv.orderId))) continue;
              prefix.push(inv.id);
              covered = roundMoney(covered + remainingCapacity(Number(inv.total), inv.payments));
              if (covered >= out.remaining - 0.001) break;
            }
            if (prefix.length === 0) return out; // unpaid invoices exist, none may take it now: it stays on account
            await lockMemoSpread(tx, tenantId, { invoiceIds: prefix, creditNoteId });
            for (const invoiceId of prefix) {
              const cn = await eligible(); // fresh balance under the lock; null once spent or held
              if (!cn) break;
              // race guard: a block written since the candidate read still holds
              if ((await blockedPairs(tx, [invoiceId])).has(pairKey(creditNoteId, invoiceId)))
                continue;
              const inv = await tx.invoice.findUnique({
                where: { id: invoiceId },
                include: { payments: true },
              });
              if (!inv || !(OPEN_INVOICE_STATUSES as readonly string[]).includes(inv.status))
                continue;
              const res = await this.applyCreditInTx(tx, tz, cn, inv, by, undefined, {
                autoApplied: true,
                tenantId,
                skipWhenUnreviewed: true,
              });
              if (res.applied > 0)
                out.applications.push({
                  invoiceId,
                  invoiceNumber: inv.invoiceNumber,
                  applied: res.applied,
                });
              // a refused or held invoice is skipped: the next one may still take the credit
            }
            const last = await tx.creditNote.findUnique({ where: { id: creditNoteId } });
            out.remaining = last
              ? roundMoney(Number(last.amount) - Number(last.amountUsed))
              : out.remaining;
            return out;
          },
          { isolationLevel: "Serializable" },
        ),
      );
    } catch (err: any) {
      // The memo is already saved; the credit stays on the account and the form says so.
      this.logger.warn(
        `Memo auto-apply left cn=${creditNoteId} on account: ${err?.message ?? err}`,
      );
      return { ...result, enabled: true, failed: true };
    }
  }

  async applyToInvoice(
    creditNoteId: string,
    invoiceId: string,
    by: PaymentRecorder, // W-1503 K2a: STAFF + user from the route; SYSTEM for a return's own-invoice apply
    amount?: number,
    guards: CreditApplyGuards = {},
  ) {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    // IF-2c0: keyed per credit note; a replay of the same request answers with the invoice, applying nothing.
    const replay = creditNoteReplay<{ invoiceId: string }>(
      this.idempotency,
      this.prisma.getTenantId() ?? null,
      guards.idempotencyKey,
      creditNoteApplyScope(creditNoteId),
      { invoiceId, amount, expectedInvoiceUpdatedAt: guards.expectedInvoiceUpdatedAt },
      "That Idempotency-Key was already used for a different apply of this credit memo.",
    );
    const readResult = (tx: any) =>
      tx.invoice.findUnique({
        where: { id: invoiceId },
        include: {
          customer: { select: { id: true, businessName: true } },
          items: true,
          payments: { orderBy: { createdAt: "desc" } },
        },
      });
    // SA-392 (#2201): the WHOLE Serializable tx re-runs on a 40001/40P01 conflict (bounded); the
    // body is DB-only and idempotent, and the in-tx commission sync now rethrows a conflict.
    return retryCreditTx(`credit apply cn=${creditNoteId} inv=${invoiceId}`, () =>
      this.prisma.tenantTransaction(
        async (tx) => {
          // B1052: the invoice (with its Order), then the note, BEFORE reading the balance.
          const tenantId = this.prisma.getTenantId();
          await lockInvoiceForCredit(tx, tenantId, invoiceId);
          await lockCreditNotes(tx, tenantId, [creditNoteId]);
          // IF-2c0: after the locks, the key first (the first apply moved the invoice on, so its retry must replay
          // before the token is read), then the token against the LOCKED invoice.
          if (await replay.inTx(tx)) return readResult(tx);
          if (guards.expectedInvoiceUpdatedAt != null) {
            const locked = await tx.invoice.findUnique({
              where: { id: invoiceId },
              select: { id: true, updatedAt: true },
            });
            if (!locked) throw new NotFoundException("Invoice not found");
            assertInvoiceCurrent(locked, guards.expectedInvoiceUpdatedAt);
          }
          const cn = await tx.creditNote.findUnique({ where: { id: creditNoteId } });
          if (!cn || cn.status === "APPLIED" || cn.status === "VOID")
            throw cnBad(
              API_ERROR_CODES.CREDIT_NOTE_NOT_APPLICABLE,
              "Credit memo is not available for application",
            );
          if (cn.expiresAt && new Date(cn.expiresAt) <= new Date())
            throw cnBad(API_ERROR_CODES.CREDIT_NOTE_EXPIRED, "Credit memo has expired");

          const inv = await tx.invoice.findUnique({
            where: { id: invoiceId },
            include: { payments: true },
          });
          if (!inv) throw new NotFoundException("Invoice not found");

          if (CREDIT_NOT_APPLICABLE.includes(inv.status)) {
            throw cnBad(
              API_ERROR_CODES.CREDIT_NOTE_INVOICE_NOT_APPLICABLE,
              `Cannot apply credit memo to invoice with status ${inv.status}`,
            );
          }
          if (cn.customerId !== inv.customerId) {
            throw cnBad(
              API_ERROR_CODES.CREDIT_NOTE_CUSTOMER_MISMATCH,
              "Credit memo and invoice belong to different customers",
            );
          }

          const { applied } = await this.applyCreditInTx(tx, tz, cn, inv, by, amount);
          if (applied <= 0)
            throw cnBad(
              API_ERROR_CODES.CREDIT_NOTE_NOTHING_TO_APPLY,
              "Credit memo has no remaining balance or invoice is fully paid",
            );
          // SA-436: explicit human intent wins, so a manual apply lifts this pair's block.
          await clearApplyBlocks(tx, creditNoteId, [invoiceId]);
          await replay.save(tx, { invoiceId });

          return readResult(tx);
        },
        { isolationLevel: "Serializable" },
      ),
    );
  }

  /**
   * Returns Inside Order Creation — PR-1c (m-5): cancels ONE standalone credit note an
   * inline return minted, inside the CALLER's own transaction (`InlineReturnsService.
   * cancel()`, which already holds the Return + carrying-Order locks) — never opens one of
   * its own. Scoped to exactly this `creditNoteId`: unlike `releaseOrderCreditsInTx` (which
   * sweeps EVERY credit note applied to an order), this never touches a different credit
   * note that happens to sit on the same order/invoice (a manual credit, or a sibling
   * inline return's own CN).
   *
   * Pulls back every non-VOID `CREDIT_NOTE` payment this note made (mirrors the void's
   * "un-apply first" rule, but un-applies here instead of refusing), then voids it and undoes
   * its regulated-ledger reversal. Throws `RETURN_CREDIT_CONSUMED` if `amountUsed` is still
   * non-zero after restoring everything a payment row could account for — money consumed
   * through some path this couldn't find and restore, which must block the cancel rather than
   * silently void a note that's still "used" on paper (m-5's "restore < amountUsed" case).
   */
  async cancelStandaloneInTx(
    tx: any,
    creditNoteId: string,
  ): Promise<{
    restored: number;
    amendedPeriod?: FiledPeriod | null;
    /** B548: set only when THIS call flipped the note to VOID; the caller emits `creditNote.voided` after its commit. */
    voided?: { creditNoteId: string; creditNoteNumber: string; customerId: string; amount: number };
  }> {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    // W-1504 PR-3c (R-1436 LOW): the note is locked (after the caller's Orders and Invoices, W-757) before its before
    // figures are read (B1052); each restore below re-locks it, a no-op.
    await lockCreditNotes(tx, this.prisma.getTenantId(), [creditNoteId]);
    const before = await cnAudit.snapshotCreditNoteInTx(tx, creditNoteId); // W-1504 PR-3b: the one row's before
    // scan-ok: draft-payment-not-void — a CREDIT_NOTE-method InvoicePayment is an
    // internal ledger write this service itself creates atomically as CONFIRMED;
    // it is never written as DRAFT/PENDING like an imported bank row or a
    // post-dated check, so not-VOID is the correct (and only reachable) filter here.
    const payments = await tx.invoicePayment.findMany({
      where: { creditNoteId, method: PaymentMethod.CREDIT_NOTE, status: { not: "VOID" } },
      orderBy: { createdAt: "desc" },
    });
    let restored = 0;
    for (const p of payments) {
      restored = roundMoney(
        restored +
          (await this.restoreCreditFromPaymentInTx(tx, tz, p, "enclosing", undefined, {
            voidingNoteId: creditNoteId,
            door: "return-cancel",
          })),
      );
    }

    const cn = await tx.creditNote.findFirst({
      where: { id: creditNoteId },
      select: {
        status: true,
        amountUsed: true,
        creditNoteNumber: true,
        customerId: true,
        amount: true,
      },
    });
    if (!cn) return { restored };
    if (cn.status === "VOID") return { restored };
    if (Number(cn.amountUsed) > 0.001) {
      // B1660: coded, so the web "Undo" shows fixed copy; the message is unchanged (pinned as a substring).
      throw new BadRequestException({
        code: API_ERROR_CODES.RETURN_CREDIT_CONSUMED,
        message: API_ERROR_CODES.RETURN_CREDIT_CONSUMED,
      });
    }

    const flipped = await tx.creditNote.updateMany({
      where: { id: creditNoteId, status: { not: "VOID" } },
      data: { status: "VOID" },
    });
    if (flipped.count > 0) {
      // W-1504 PR-3b: ONE row for the cancel, its restores above included ("enclosing")
      await cnAudit.writeCreditNoteEventInTx(tx, {
        action: "credit-note.cancelled",
        noteId: creditNoteId,
        before,
        refs: payments.map((p: any) => ({ type: "InvoicePayment", id: p.id })),
      });
      // SA-839: counter-entries for this note's rows. The caller (InlineReturnsService.cancel) holds, in one sorted pass,
      // the Orders and Invoices of the note's ledger rows AND of its credit payments restored above (W-757);
      // §3: `amendedPeriod` when one of them corrected a filed month.
      const settled = await this.ledger.settleRegulatedLedger(tx, {
        kind: "ADJUSTMENT_UNDONE",
        creditNoteId,
      });
      return {
        restored,
        amendedPeriod: settled?.amendedPeriod ?? null,
        voided: {
          creditNoteId,
          creditNoteNumber: cn.creditNoteNumber,
          customerId: cn.customerId,
          amount: Number(cn.amount),
        },
      };
    }
    return { restored };
  }

  /**
   * SA-436 PR-2 (#2402): the refusal (400 text) for voiding this note with its applications
   * reversed, or null when it may proceed. Shared by the preview and the void so both say the same.
   * - already VOID;
   * - backs a live return (not CANCELLED/REJECTED): the customer's return credit is not the
   *   operator's to take back here — cancel the return instead (cancelStandaloneInTx's rule);
   * - amountUsed exceeds what its non-VOID CREDIT_NOTE payments account for: money consumed
   *   through a path this cannot find and restore (RETURN_CREDIT_CONSUMED).
   */
  async voidWithReversalRefusal(
    db: any,
    cn: { id: string; status: string; amountUsed: unknown },
    payments: Array<{
      amount: unknown;
      invoice?: { status?: string; invoiceNumber?: string | null } | null;
    }>,
  ): Promise<{
    code: CreditNoteCode | typeof API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED;
    message: string;
    door?: "credit-note-void";
    invoiceNumber?: string;
  } | null> {
    if (cn.status === "VOID")
      return {
        code: API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE,
        message: "This credit memo is already void.",
      };
    const ret = await db.return.findFirst({
      where: returnBackingNoteWhere(cn.id),
      select: { returnNumber: true },
    });
    if (ret) {
      return {
        code: API_ERROR_CODES.CREDIT_NOTE_RETURN_BACKED,
        message: `This credit memo backs a return${ret.returnNumber ? ` (${ret.returnNumber})` : ""}. Cancel the return instead of voiding its credit.`,
      };
    }
    // W-1797: the credit paid a written-off invoice; taking it back would restore spendable credit the ledger booked as bad debt.
    const off = firstWrittenOff(payments.map((p) => p.invoice ?? {}));
    if (off) {
      const r = writtenOffRefusal("credit-note-void", (off as any).invoiceNumber);
      return {
        code: r.code as never,
        message: r.message,
        door: r.door as "credit-note-void",
        invoiceNumber: r.invoiceNumber,
      };
    }
    const onInvoices = roundMoney(payments.reduce((s, p) => s + Number(p.amount), 0));
    if (roundMoney(Number(cn.amountUsed) - onInvoices) > 0.001) {
      return {
        code: API_ERROR_CODES.CREDIT_NOTE_CREDIT_CONSUMED,
        message:
          "Part of this credit was used somewhere it cannot be reversed from here (RETURN_CREDIT_CONSUMED). Nothing was changed.",
      };
    }
    return null;
  }

  /** The preview's refusal as `{ refusal, refusalCode }`: the text is for logs, the code for the UI. */
  private async previewRefusal(
    db: any,
    cn: { id: string; status: string; amountUsed: unknown },
    payments: Array<{ amount: unknown }>,
  ) {
    const r = await this.voidWithReversalRefusal(db, cn, payments);
    return { refusal: r?.message ?? null, refusalCode: r?.code ?? null };
  }

  /** The note's live CREDIT_NOTE applications (the rows a reversal restores), with their invoice. */
  liveCreditPayments(db: any, creditNoteId: string) {
    // A CREDIT_NOTE-method payment is only ever written CONFIRMED by applyCreditInTx, so not-VOID
    // is the complete filter here (see cancelStandaloneInTx).
    // scan-ok: draft-payment-not-void — CREDIT_NOTE payments are never DRAFT/PENDING.
    return db.invoicePayment.findMany({
      where: { creditNoteId, method: PaymentMethod.CREDIT_NOTE, status: { not: "VOID" } },
      orderBy: { createdAt: "desc" },
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            orderId: true,
            total: true,
            dueDate: true,
            status: true,
            payments: { select: { id: true, amount: true, status: true } },
          },
        },
      },
    });
  }

  /**
   * SA-436 PR-2 (#2402): GET :id/void-preview — read-only. The invoices a void-with-reversal
   * reopens and by how much, each with its status before and after, plus the refusal (if any)
   * the void itself would return.
   */
  async voidPreview(id: string) {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    const db = this.prisma.forTenant();
    const cn = await db.creditNote.findFirst({
      where: { id },
      select: { id: true, creditNoteNumber: true, status: true, amount: true, amountUsed: true },
    });
    if (!cn) throw new NotFoundException("Credit memo not found");
    const payments: any[] = await this.liveCreditPayments(db, id);
    const byInvoice = new Map<string, { inv: any; amount: number; payIds: Set<string> }>();
    for (const p of payments) {
      const row = byInvoice.get(p.invoiceId) ?? { inv: p.invoice, amount: 0, payIds: new Set() };
      row.amount = roundMoney(row.amount + Number(p.amount));
      row.payIds.add(p.id);
      byInvoice.set(p.invoiceId, row);
    }
    const invoices = [...byInvoice.values()].map(({ inv, amount, payIds }) => {
      const remaining = (inv.payments ?? []).filter((q: any) => !payIds.has(q.id));
      return {
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        amount,
        statusBefore: inv.status,
        statusAfter: statusFromPayments(
          sumConfirmed(remaining),
          Number(inv.total),
          inv.dueDate,
          inv.status,
          tz,
          "NOT_PAID",
        ),
      };
    });
    return {
      creditNoteId: cn.id,
      creditNoteNumber: cn.creditNoteNumber,
      restoresTotal: roundMoney(invoices.reduce((s, i) => s + i.amount, 0)),
      invoices,
      ...(await this.previewRefusal(db, cn, payments)),
      cash: await previewCashLeft(db, this.prisma.getTenantId(), cn.id),
      // B1660: the live return this note backs (the void's own filter), so the screen can offer its undo. Read-only.
      backingReturn:
        (await db.return.findFirst({
          where: returnBackingNoteWhere(cn.id),
          select: { id: true, returnNumber: true, kind: true, status: true },
        })) ?? null,
    };
  }

  /**
   * #2648 / SA-535a(3): `voidWithReversal`'s transaction body, lifted UNCHANGED so the credit-note
   * reissue runs the SAME void (the same locks, refusals, reversal, apply blocks and ledger
   * counter-entries) inside its own transaction. Never opens a transaction.
   */
  async voidWithReversalInTx(
    tx: any,
    id: string,
    actorId: string | null,
    tz: Awaited<ReturnType<typeof tenantTimeZone>>,
    reason?: string | null, // #2540: optional WHY, recorded in the VOIDED audit row
    // SA-608g: rows the CALLER also needs locked in SA-214 order (the reissue's SOURCE invoice and its
    // order). They join the SAME sorted sets below, so the reissue never takes KEY SHARE on the invoice
    // after holding the note (CN -> Invoice) while deleteInvoice holds the invoice and wants the note.
    // The endpoint passes none: its lock set is unchanged.
    extra?: { orderIds?: string[]; invoiceIds?: string[] },
  ) {
    const seen: any[] = await this.liveCreditPayments(tx, id);
    // SA-498a: the lock set is COMPLETE, per SA-214: every order this void writes. That is the
    // orders of the invoices it reopens, UNION the orders whose OrderCreditNote intent rows it
    // deletes below (an intent can sit on an order this note never paid anything on).
    const intentOrders: Array<{ orderId: string }> =
      (await tx.orderCreditNote.findMany({
        where: { creditNoteId: id },
        select: { orderId: true },
      })) ?? [];
    // SA-839 F3: and the Orders / Invoices the note's own ledger rows sit on (the void counters them).
    const ledgerRows = await ledgerDocumentTargets(tx, { creditNoteId: id });
    const orderIds = [
      ...new Set([
        ...(seen.map((p) => p.invoice?.orderId).filter(Boolean) as string[]),
        ...intentOrders.map((r) => r.orderId),
        ...(extra?.orderIds ?? []),
        ...ledgerRows.orderIds,
      ]),
    ].sort();
    const invoiceIds = [
      ...new Set([
        ...seen.map((p) => p.invoiceId as string),
        ...(extra?.invoiceIds ?? []),
        ...ledgerRows.invoiceIds,
      ]),
    ].sort();
    // B1052: every lock is tenant-scoped (credit-note-locks.ts): a foreign id can't lock another tenant's rows.
    const lockTenantId = this.prisma.getTenantId();
    for (const orderId of orderIds) {
      await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${orderId} AND (${lockTenantId}::text IS NULL OR "tenantId" = ${lockTenantId}) FOR UPDATE`;
    }
    for (const invoiceId of invoiceIds) {
      await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} AND (${lockTenantId}::text IS NULL OR "tenantId" = ${lockTenantId}) FOR UPDATE`;
    }
    // SA-839: a concurrent Serializable void of those invoices must re-read after this undo (ledger-locks.ts).
    await bumpInvoiceRowVersions(tx, lockTenantId, ledgerRows.invoiceIds);
    await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE id = ${id} AND (${lockTenantId}::text IS NULL OR "tenantId" = ${lockTenantId}) FOR NO KEY UPDATE`;
    const before = await cnAudit.snapshotCreditNoteInTx(tx, id); // W-1504 PR-3c: under the note's lock

    const cn = await tx.creditNote.findFirst({
      where: { id },
      select: { id: true, status: true, amountUsed: true },
    });
    if (!cn) throw new NotFoundException("Credit memo not found");
    // Re-read under the locks: the rows the reversal restores are exactly these.
    const payments: any[] = await this.liveCreditPayments(tx, id);
    const refusal = await this.voidWithReversalRefusal(tx, cn, payments);
    if (refusal)
      throw refusal.door
        ? writtenOffLocked(refusal.door, refusal.invoiceNumber)
        : cnBad(refusal.code as CreditNoteCode, refusal.message);

    const reopened: Array<{ invoiceId: string; invoiceNumber: string; amount: number }> = [];
    for (const p of payments) {
      const restored = await this.restoreCreditFromPaymentInTx(tx, tz, p, "enclosing", undefined, {
        voidingNoteId: id, // the note's OWN void: it ends VOID, nothing becomes spendable
        door: "credit-note-void",
      });
      const row = reopened.find((r) => r.invoiceId === p.invoiceId);
      if (row) row.amount = roundMoney(row.amount + restored);
      else
        reopened.push({
          invoiceId: p.invoiceId,
          invoiceNumber: p.invoice?.invoiceNumber,
          amount: restored,
        });
    }
    await writeApplyBlocks(tx, {
      tenantId: this.prisma.getTenantId(),
      creditNoteId: id,
      invoiceIds: reopened.map((r) => r.invoiceId),
      reason: "VOID_REVERSAL",
      createdById: actorId,
    });
    await tx.orderCreditNote.deleteMany({ where: { creditNoteId: id } });

    // The same compare-and-set as the old plain void (removed, B957): every dollar is back, so amountUsed is 0.
    const flipped = await tx.creditNote.updateMany({
      where: { id, status: { not: "VOID" }, amountUsed: 0 },
      data: { status: "VOID" },
    });
    if (flipped.count === 0) {
      throw cnBad(
        API_ERROR_CODES.CREDIT_NOTE_CHANGED_CONCURRENTLY,
        "This credit memo changed while it was being voided. Nothing was changed; try again.",
      );
    }
    // SA-839 (B705 twin): counter-entries for the note's rows; a VOID or deleted invoice is re-zeroed.
    const settled = await this.ledger.settleRegulatedLedger(tx, {
      kind: "ADJUSTMENT_UNDONE",
      creditNoteId: id,
    });
    // W-1504 PR-3c: the void's ONE row on the note (its restores pass "enclosing"); stored action VOIDED (SA-442),
    // the old `reversed` key kept in extra.
    await cnAudit.writeCreditNoteEventInTx(tx, {
      action: "credit-note.voided",
      noteId: id,
      before,
      refs: [
        ...[...new Set(payments.map((p) => p.invoiceId as string))].map((i) => ({
          type: "Invoice",
          id: i,
        })),
        ...payments.map((p) => ({ type: "InvoicePayment", id: p.id as string })),
      ],
      reason: reason?.trim() || null,
      extra: { reversed: reopened },
      actor: cnAudit.noteActor(actorId),
    });
    const voided = await tx.creditNote.findUnique({ where: { id } });
    // SA-839 §3: the void corrected a row of a FILED month (the correction books now).
    return { creditNote: voided, reopened, amendedPeriod: settled?.amendedPeriod ?? null };
  }

  /**
   * SA-436 PR-2 (#2402): POST :id/void-with-reversal. Un-applies every live application of the
   * note (restoreCreditFromPaymentInTx recomputes each invoice's status), remembers each pair
   * (CreditNoteApplyBlock VOID_REVERSAL) and drops the note's order intents, then runs the SAME
   * compare-and-set void and ledger un-reversal the plain void used (B957: POST :id/void delegates here).
   *
   * Serializable and retried whole on a conflict (L-221). Lock order SA-214: the payments'
   * Orders (sorted), then their Invoices (sorted), then the CreditNote row. Every refusal is
   * decided BEFORE the first write, so a refused call writes nothing.
   */
  async voidWithReversal(id: string, actorId: string | null, reason?: string | null) {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    let result: Awaited<ReturnType<CreditNotesService["voidWithReversalInTx"]>>;
    try {
      result = await retryOnTxConflict(`credit void-with-reversal cn=${id}`, () =>
        this.prisma.tenantTransaction(
          (tx: any) => this.voidWithReversalInTx(tx, id, actorId, tz, reason),
          { isolationLevel: "Serializable" },
        ),
      );
    } catch (err) {
      throw asReadableConflict(err, this.logger); // SA-608h: exhausted retries are a 409, not a 500
    }

    this.gateway.emitCreditNoteVoided(this.prisma.getTenantId(), {
      creditNoteId: result.creditNote.id,
      creditNoteNumber: result.creditNote.creditNoteNumber,
      customerId: result.creditNote.customerId,
      amount: Number(result.creditNote.amount),
    });
    return result;
  }

  /**
   * Inverse of applyCreditInTx: give (part of) an applied credit back to the wallet.
   * Deletes (or shrinks) the CREDIT_NOTE InvoicePayment, decrements amountUsed,
   * reverts APPLIED→ISSUED when the credit is no longer fully consumed, and
   * recomputes the invoice's status from its remaining non-VOID payments.
   * Returns the dollars actually restored.
   */
  /** W-1503 K3: a restore deletes the wallet row (a `payment.released` row first) or only shrinks it (a `payment.edited` row). */
  private async releaseOrShrinkPaymentInTx(tx: any, payment: any, restore: number, payAmt: number) {
    const actor = requestAuditActor();
    const tenantId = payment.tenantId ?? this.prisma.getTenantId(); // the row's own tenant first
    if (restore >= payAmt - 0.001) return releasePaymentRowInTx(tx, tenantId, actor, payment);
    const data = { amount: roundMoney(payAmt - restore) };
    await tx.invoicePayment.update({ where: { id: payment.id }, data });
    await auditPaymentEdit(tx, tenantId, actor, payment, data);
  }

  /** W-1797: a restore hands money back off an invoice; a WRITTEN_OFF one keeps what it holds (coded 409, tx rolls back). */
  private async assertRestoreOpen(tx: any, invoiceId: string, door: WrittenOffDoor) {
    const inv = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: { status: true, invoiceNumber: true },
    });
    assertNotWrittenOff(inv?.status, door, inv?.invoiceNumber);
  }

  private async restoreCreditFromPaymentInTx(
    tx: any,
    tz: string | null, // SA-495a: the caller's tenant zone, resolved once — never per row
    payment: { id: string; invoiceId: string; creditNoteId: string | null; amount: unknown },
    // W-1504 PR-3b: the note's own `unapplied` row, or none when the enclosing cancel/void writes the one row
    row: cnAudit.RestoreRow,
    reduceBy: number | undefined,
    // B949: the note being VOIDED/CANCELLED right now: its OWN payments may be restored (it ends VOID, nothing becomes
    // spendable). No global flag: any other note's marker still refuses.
    // W-1797 P-c: `door` is REQUIRED, so a caller that names none fails tsc; the refusal says that door's sentence.
    // W-3415: `keepExpiry`: what comes back pays another invoice at once, so an expired note stays expired.
    opts: { voidingNoteId?: string; keepExpiry?: boolean; door: WrittenOffDoor },
  ): Promise<number> {
    if (!payment.creditNoteId) return 0;
    const payAmt = roundMoney(Number(payment.amount));
    const restore = roundMoney(Math.min(payAmt, reduceBy ?? payAmt));
    if (!(restore > 0.001)) return 0;
    // W-757 (ROW_LOCK_ORDER): the payment's Order -> Invoice BEFORE the note below, so a restore never takes
    // CreditNote -> Invoice. Every caller already holds the payment's Order (most also its Invoice, in one sorted pass), so
    // this takes no Order after an Invoice: a no-op or the Invoice alone, and the helper is in order on its own.
    await lockInvoiceForCredit(tx, this.prisma.getTenantId(), payment.invoiceId);
    await this.assertRestoreOpen(tx, payment.invoiceId, opts.door); // W-1797: before the payment delete or update
    // B949: the backstop of the pre-pass below. A restore would hand a SOURCE_DELETED note's money back as SPENDABLE wallet
    // credit with no provenance; every path that restores refuses, before it writes any RESTORE (an operation such as an order cancel may already have written its own claim in the same transaction; the refusal rolls the whole transaction back).
    if (payment.creditNoteId !== opts.voidingNoteId) await assertNoSourceGoneRestore(tx, [payment]);

    await this.releaseOrShrinkPaymentInTx(tx, payment, restore, payAmt);

    // B1052: lock the note before reading its balance (the write below takes this lock anyway, so
    // the lock order is unchanged); a concurrent apply can no longer overwrite the restore.
    await lockCreditNotes(tx, this.prisma.getTenantId(), [payment.creditNoteId]);
    const cn = await tx.creditNote.findUnique({ where: { id: payment.creditNoteId } });
    if (cn) {
      const before = row === "enclosing" ? null : await cnAudit.snapshotCreditNoteInTx(tx, cn.id);
      const newUsed = Math.max(0, roundMoney(Number(cn.amountUsed) - restore));
      const fullyApplied = newUsed >= Number(cn.amount) - 0.001;
      // REVIVE (owner decision 2026-08-13): dollars coming back must land somewhere
      // SPENDABLE. A note that expired while its money was parked on an invoice —
      // or was somehow voided — would otherwise take the balance back and stay
      // closed, hiding the value from every "open credit" reader. Clearing a past
      // expiry (and an unexpected VOID) restores it to the wallet the operator can
      // actually see. A FUTURE expiry is left alone: it's still valid.
      const expired =
        !opts.keepExpiry && cn.expiresAt != null && new Date(cn.expiresAt) <= new Date();
      await tx.creditNote.update({
        where: { id: cn.id },
        data: {
          amountUsed: newUsed, // B1052: from the balance read under the lock above
          // Wallet state follows consumption: fully consumed = APPLIED, else ISSUED.
          status: fullyApplied && cn.status !== "VOID" ? "APPLIED" : "ISSUED",
          appliedToInvoiceId: fullyApplied ? cn.appliedToInvoiceId : null,
          ...(expired ? { expiresAt: null } : {}),
          ...(newUsed <= 0.001 ? { appliedAt: null, autoApplied: false } : {}),
        },
      });
      if (row !== "enclosing")
        await cnAudit.writeCreditNoteEventInTx(tx, {
          action: "credit-note.unapplied",
          noteId: cn.id,
          before,
          refs: [
            { type: "Invoice", id: payment.invoiceId },
            { type: "InvoicePayment", id: payment.id },
          ],
          extra: { cause: row.cause },
        });
    }

    const inv = await tx.invoice.findUnique({
      where: { id: payment.invoiceId },
      include: { payments: true },
    });
    if (inv) {
      // PR-2 (check-payments B1 hardening): invoice STATUS must reflect only genuinely
      // confirmed money, never a DRAFT (or, once PENDING exists, an un-cleared check) —
      // sumConfirmed replaces the not-void filter (F03 discipline; design.md §3.4).
      const paid = sumConfirmed(inv.payments);
      const newStatus = statusFromPayments(
        paid,
        Number(inv.total),
        inv.dueDate,
        inv.status,
        tz,
        "NOT_PAID",
      );
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          status: newStatus,
          paidAt: newStatus === InvoiceStatus.PAID ? (inv.paidAt ?? new Date()) : null,
        },
      });
      // Sales agents & commissions: giving the credit back to the wallet
      // grows the base again and un-shrinks the collectible.
      await this.commissionEngine.syncInvoiceCommissionSafe(payment.invoiceId, tx);
    }
    return restore;
  }

  /**
   * W-3415: takes `amount` off these applied credits and memos, in their order, as the order settle does. `to`: memos whose
   * own invoice was deleted. They are never free credit, so what comes off pays that invoice in the same transaction.
   */
  async giveAppliedBackInTx(
    tx: any,
    { tenantId, timeZone: tz }: { tenantId: string | null; timeZone: string | null },
    payments: any[],
    amount: number,
    to?: { invoiceId: string; by: PaymentRecorder },
  ): Promise<void> {
    const ids = payments.map((p) => p.creditNoteId);
    await lockCreditNotes(tx, tenantId, ids);
    let left = amount;
    for (const p of payments) {
      const back = p.creditNoteId
        ? await this.restoreCreditFromPaymentInTx(tx, tz, p, { cause: "invoice-edit" }, left, {
            door: "order-edit",
            ...(to && { voidingNoteId: p.creditNoteId, keepExpiry: true }),
          })
        : await this.restoreAdvanceFromPaymentInTx(tx, tz, p, tenantId, left, "order-edit");
      if (to && back) {
        const cn = await tx.creditNote.findUnique({ where: { id: p.creditNoteId } });
        const where = { id: to.invoiceId };
        const inv = await tx.invoice.findUnique({ where, include: { payments: true } });
        await this.applyCreditInTx(tx, tz, cn, inv, to.by, back, { tenantId });
      }
      left = roundMoney(left - back);
    }
  }

  /**
   * B315 — the ADVANCE counterpart of restoreCreditFromPaymentInTx: gives (part of) an applied
   * advance back to the customer's wallet. Deletes (or shrinks) the ADVANCE InvoicePayment and
   * increments AdvancePayment.balance back up (capped at its original `amount` — balance can
   * never exceed what the customer actually deposited), then recomputes the invoice's status
   * from its remaining non-VOID payments. Returns the dollars actually restored.
   */
  private async restoreAdvanceFromPaymentInTx(
    tx: any,
    tz: string | null, // SA-495a: the caller's tenant zone, resolved once — never per row
    payment: { id: string; invoiceId: string; advancePaymentId: string | null; amount: unknown },
    tenantId: string | null,
    reduceBy: number | undefined,
    door: WrittenOffDoor, // W-1797 P-d: REQUIRED
  ): Promise<number> {
    if (!payment.advancePaymentId) return 0;
    const payAmt = roundMoney(Number(payment.amount));
    const restore = roundMoney(Math.min(payAmt, reduceBy ?? payAmt));
    if (!(restore > 0.001)) return 0;
    await this.assertRestoreOpen(tx, payment.invoiceId, door); // W-1797: before the payment delete or update

    await this.releaseOrShrinkPaymentInTx(tx, payment, restore, payAmt);

    // Opus review (F39): a read-then-write (`findUnique` balance, compute, `update`) on this
    // SAME column is the exact lost-update class B310 just closed on the apply side — a
    // concurrent `applyAdvancePaymentToInvoiceLocked` (atomic `{ decrement }` under its
    // advisory lock) could land between this read and this write and be silently erased. A
    // blocking advisory lock here would be wrong too (this runs inside an order-edit
    // transaction already holding row locks on a different connection — a second lock from in
    // here risks a cross-connection deadlock the 10s timeout would only mask). One atomic SQL
    // statement closes it instead: the cap-at-`amount` becomes `LEAST`, so there is no
    // read-modify-write window at all.
    //
    // B406: `id` alone is already sufficient to scope this write correctly —
    // `payment.advancePaymentId` only ever reaches this call via a tenant-scoped read
    // (this function's one caller, settleOrderCreditsInTx, resolves `payment` from
    // `tx.invoice.findMany({ where: { orderId, ... } })` under the tenant-scoped `tx`
    // proxy, so a cross-tenant orderId returns zero rows before this ever runs). The
    // `tenantId` predicate below is deliberate defense-in-depth against a FUTURE caller
    // that feeds this an id from somewhere unscoped, not a fix for a live cross-tenant
    // write — do not remove it as "redundant" without re-tracing that call path.
    // Skipped only when tenantId is unknown (the documented unwrapped-tx / fire-and-forget
    // case in settleOrderCreditsInTx's own tenantId param), so that narrow legitimate case
    // keeps its pre-existing (id-only) behaviour rather than silently updating zero rows.
    // W-1556: the same capped statement, now in the one advance writer, which also refuses a reversed advance
    // (coded 409, the order-edit tx rolls back) instead of returning money onto it.
    await creditAdvanceBalanceInTx(
      tx,
      payment.advancePaymentId,
      restore,
      { capAtAmount: true, tenantId },
      {
        action: "customer-credit.released",
        refs: [
          { type: "Invoice", id: payment.invoiceId },
          { type: "InvoicePayment", id: payment.id },
        ],
      },
    );

    const inv = await tx.invoice.findUnique({
      where: { id: payment.invoiceId },
      include: { payments: true },
    });
    if (inv) {
      // PR-2 (check-payments B1 hardening): same sumConfirmed basis as
      // restoreCreditFromPaymentInTx above.
      const paid = sumConfirmed(inv.payments);
      const newStatus = statusFromPayments(
        paid,
        Number(inv.total),
        inv.dueDate,
        inv.status,
        tz,
        "NOT_PAID",
      );
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          status: newStatus,
          paidAt: newStatus === InvoiceStatus.PAID ? (inv.paidAt ?? new Date()) : null,
        },
      });
      // Sales agents & commissions: giving the advance back to the wallet grows the base
      // again and un-shrinks the collectible — same reasoning as the credit-note restore.
      await this.commissionEngine.syncInvoiceCommissionSafe(payment.invoiceId, tx);
    }
    return restore;
  }

  /**
   * Validates a proposed set of order credit-note selections against the customer's
   * wallet BEFORE any mutation. Throws BadRequest/NotFound on: duplicate creditNoteId
   * in the list; unknown id; different customer; status VOID; expired
   * (expiresAt <= now). Deliberately does NOT require remaining balance > 0 — an
   * idempotent resubmit of an already-consumed selection must not fail (the apply
   * clamp in applyCreditInTx makes over-selection harmless).
   */
  async validateSelectionsForCustomer(
    db: any,
    customerId: string,
    selections: Array<{ creditNoteId: string; amount?: number }>,
  ): Promise<void> {
    if (!selections.length) return;

    const seen = new Set<string>();
    for (const s of selections) {
      if (seen.has(s.creditNoteId))
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE,
          `Duplicate credit memo selection: ${s.creditNoteId}`,
        );
      seen.add(s.creditNoteId);
    }

    const ids = [...seen];
    const notes = await db.creditNote.findMany({ where: { id: { in: ids } } });
    const byId = new Map(notes.map((n: any) => [n.id, n]));
    const now = new Date();
    for (const id of ids) {
      const cn: any = byId.get(id);
      if (!cn)
        throw new NotFoundException({
          code: API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE,
          message: `Credit memo ${id} not found`,
        });
      if (cn.customerId !== customerId)
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE,
          `Credit memo ${cn.creditNoteNumber ?? id} does not belong to this customer`,
        );
      if (cn.status === "VOID")
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE,
          `Credit memo ${cn.creditNoteNumber ?? id} has been voided`,
        );
      if (cn.expiresAt && new Date(cn.expiresAt) <= now)
        throw cnBad(
          API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE,
          `Credit memo ${cn.creditNoteNumber ?? id} has expired`,
        );
    }
  }

  /** Pull back the money for one (orderId, creditNoteId) pair — every non-VOID
   * CREDIT_NOTE payment this credit made against this order's invoices, restored
   * via restoreCreditFromPaymentInTx. Used by syncOrderCreditSelections whenever a
   * selection is dropped or its requested amount changes. */
  private async pullBackOrderCreditPair(
    tx: any,
    orderId: string,
    creditNoteId: string,
  ): Promise<void> {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    const pays = await tx.invoicePayment.findMany({
      where: {
        creditNoteId,
        method: PaymentMethod.CREDIT_NOTE,
        // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE; a CHECK/PENDING
        // row can never match, so PR-2's PENDING concern doesn't apply here.
        status: { not: "VOID" },
        invoice: { orderId },
      },
      orderBy: { createdAt: "desc" },
    });
    await assertNoSourceGoneRestore(tx, pays); // B949: before the first restore
    for (const p of pays)
      await this.restoreCreditFromPaymentInTx(tx, tz, p, { cause: "order-pull-back" }, undefined, {
        door: "order-edit",
      });
  }

  /**
   * Give an order's ENTIRE applied credit back to the wallet, and forget the
   * intents that put it there. Used when an order stops being a thing the
   * customer owes for at all — cancel, delete, or a void of its invoices.
   *
   * Two deliberate differences from the shrink path in settleOrderCreditsInTx:
   *
   *  - **VOID invoices are included.** settle skips them, so a credit that was
   *    applied to an invoice which later got voided is invisible to every other
   *    code path — the dollars sit on a dead invoice and the note stays consumed
   *    forever. Sweeping them here is what makes already-stranded money
   *    recoverable, and re-running is safe because each restore DELETES the
   *    payment row it consumed.
   *  - **Intents are cleared, not just the money.** Leaving OrderCreditNote rows
   *    behind would let a later settle re-apply the very dollars we just returned.
   *
   * Returns the per-note totals so callers can tell the operator what moved.
   */
  async releaseOrderCreditsInTx(
    tx: any,
    orderId: string,
  ): Promise<Array<{ creditNoteId: string; creditNoteNumber: string; amount: number }>> {
    const released = await this.releaseCreditsInTx(tx, { orderId }, "order-release");
    // Forget the intents too — otherwise a later settle re-applies what we just
    // handed back. Order-scoped only: an invoice-scoped release (a single void)
    // leaves the order's intents alone on purpose, since the order lives on.
    await tx.orderCreditNote.deleteMany({ where: { orderId } });
    return released;
  }

  /**
   * Invoice-scoped release: hand back only the credits sitting on ONE invoice.
   * Used when voiding a single invoice whose order otherwise continues.
   */
  async releaseInvoiceCreditsInTx(
    tx: any,
    invoiceId: string,
  ): Promise<Array<{ creditNoteId: string; creditNoteNumber: string; amount: number }>> {
    return this.releaseCreditsInTx(tx, { id: invoiceId }, "invoice-void");
  }

  private async releaseCreditsInTx(
    tx: any,
    invoiceWhere: Record<string, unknown>,
    cause: "invoice-void" | "order-release", // W-1504 PR-3b: the unapplied rows' why
  ): Promise<Array<{ creditNoteId: string; creditNoteNumber: string; amount: number }>> {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    const payments = await tx.invoicePayment.findMany({
      where: {
        method: PaymentMethod.CREDIT_NOTE,
        // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE (see
        // pullBackOrderCreditPair above).
        status: { not: "VOID" },
        invoice: invoiceWhere,
      },
      orderBy: { createdAt: "desc" },
    });

    await assertNoSourceGoneRestore(tx, payments); // B949: before the first restore
    const byNote = new Map<string, { creditNoteNumber: string; amount: number }>();
    for (const p of payments) {
      const restored = await this.restoreCreditFromPaymentInTx(tx, tz, p, { cause }, undefined, {
        door: cause === "invoice-void" ? "invoice-void" : "order-cancel",
      });
      if (!(restored > 0.001) || !p.creditNoteId) continue;
      const prev = byNote.get(p.creditNoteId);
      const number =
        prev?.creditNoteNumber ??
        (
          await tx.creditNote.findFirst({
            where: { id: p.creditNoteId },
            select: { creditNoteNumber: true },
          })
        )?.creditNoteNumber ??
        "";
      byNote.set(p.creditNoteId, {
        creditNoteNumber: number,
        amount: roundMoney((prev?.amount ?? 0) + restored),
      });
    }

    return [...byNote].map(([creditNoteId, v]) => ({ creditNoteId, ...v }));
  }

  /**
   * READ-ONLY twin of releaseOrderCreditsInTx: what the release WOULD hand back,
   * per note. Backs the cancel confirmation so the operator is told "$50.00 goes
   * back to CN-0007" before they commit, never after.
   */
  async previewOrderCreditRelease(
    orderId: string,
    tx?: any,
  ): Promise<Array<{ creditNoteId: string; creditNoteNumber: string; amount: number }>> {
    const db = tx ?? this.prisma.forTenant();
    const payments = await db.invoicePayment.findMany({
      where: {
        method: PaymentMethod.CREDIT_NOTE,
        // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE (see
        // pullBackOrderCreditPair above).
        status: { not: "VOID" },
        invoice: { orderId },
      },
      include: { creditNote: { select: { creditNoteNumber: true } } },
    });

    const byNote = new Map<string, { creditNoteNumber: string; amount: number }>();
    for (const p of payments) {
      if (!p.creditNoteId) continue;
      const prev = byNote.get(p.creditNoteId);
      byNote.set(p.creditNoteId, {
        creditNoteNumber: prev?.creditNoteNumber ?? p.creditNote?.creditNoteNumber ?? "",
        amount: roundMoney((prev?.amount ?? 0) + Number(p.amount)),
      });
    }
    return [...byNote].map(([creditNoteId, v]) => ({ creditNoteId, ...v }));
  }

  /**
   * Syncs an order's OrderCreditNote intent rows to the operator's desired selection
   * set. `selections === undefined` is backward compatible — leaves credits untouched
   * (clients that don't send the field never affect existing intents). Otherwise
   * `selections` is the FULL desired set: the server diffs against what's currently
   * stored and pulls back money for anything dropped or re-amounted before writing
   * the new rows. Never applies money itself — settleOrderCreditsInTx does that.
   */
  async syncOrderCreditSelections(
    tx: any,
    orderId: string,
    customerId: string,
    selections: Array<{ creditNoteId: string; amount?: number }> | undefined,
  ): Promise<void> {
    if (selections === undefined) return;
    await this.validateSelectionsForCustomer(tx, customerId, selections);

    const existing = await tx.orderCreditNote.findMany({ where: { orderId } });
    const selectionById = new Map(selections.map((s) => [s.creditNoteId, s]));
    // SA-436a: the order's non-VOID invoices, the scope of an untick's block and a re-tick's clear.
    const orderInvoiceIds: string[] = (
      (await tx.invoice.findMany({
        where: { orderId, status: { not: "VOID" } },
        select: { id: true },
      })) ?? []
    ).map((i: any) => i.id);

    for (const row of existing) {
      // design.md §2.1/§6.3: an INLINE return's own intent on its OWN carrying order is
      // "system-owned" — InlineReturnsService.capture()/issueCredit() wrote it directly,
      // never through a staff `selections` list, and it must never be dropped or
      // re-amounted just because THIS sync call's list doesn't happen to name it (a staff
      // member syncing this same order's OTHER, ordinary wallet-credit selections must not
      // silently unwind the return's own credit).
      if (await this.isSystemOwnedInlineCreditInTx(tx, orderId, row.creditNoteId)) continue;
      const sel = selectionById.get(row.creditNoteId);
      if (!sel) {
        // Dropped selection — pull back this pair's money then delete the row.
        await this.pullBackOrderCreditPair(tx, orderId, row.creditNoteId);
        await tx.orderCreditNote.delete({ where: { id: row.id } });
        // SA-436a: an untick blocks the note on every non-VOID invoice of the order, so neither
        // the send-time sweep nor a later settle puts it back. No actor reaches this path.
        await writeApplyBlocks(tx, {
          tenantId: this.prisma.getTenantId(),
          creditNoteId: row.creditNoteId,
          invoiceIds: orderInvoiceIds,
          reason: "UNTICKED",
        });
        continue;
      }
      const nextAmount = sel.amount != null ? roundMoney(sel.amount) : null;
      const currentAmount = row.amount != null ? roundMoney(Number(row.amount)) : null;
      if (nextAmount !== currentAmount) {
        // Requested amount changed (null vs number, or a different rounded number) —
        // pull back this pair's money; settle re-applies at the new request.
        await this.pullBackOrderCreditPair(tx, orderId, row.creditNoteId);
        await tx.orderCreditNote.update({ where: { id: row.id }, data: { amount: nextAmount } });
        // SA-436a: a re-amount is explicit intent; lift the note's blocks so settle re-applies.
        await clearApplyBlocks(tx, row.creditNoteId, orderInvoiceIds);
      }
    }

    const existingIds = new Set(existing.map((r: any) => r.creditNoteId));
    for (const sel of selections) {
      if (existingIds.has(sel.creditNoteId)) continue;
      // SA-436a: a (re-)tick is explicit intent; lift the note's blocks so settle applies it.
      await clearApplyBlocks(tx, sel.creditNoteId, orderInvoiceIds);
      await tx.orderCreditNote.create({
        data: {
          orderId,
          creditNoteId: sel.creditNoteId,
          amount: sel.amount ?? null,
          tenantId: this.prisma.getTenantId(),
        },
      });
    }
  }

  /**
   * Reconcile the order's credit INTENTS (OrderCreditNote rows) with actual
   * CREDIT_NOTE InvoicePayments, inside the caller's transaction. Idempotent:
   * (a) SHRINK — if an order edit dropped an invoice total below what its
   *     payments cover, un-apply the excess from credit payments (newest first;
   *     cash is never auto-adjusted);
   * (b) APPLY — for each intent (oldest first), apply the unmet remainder
   *     across the order's non-VOID invoices (base number first, then -R#
   *     siblings). applyCreditInTx clamps everything, so re-runs are no-ops.
   * No-op when the order has no invoices yet (intent waits for one).
   */
  async settleOrderCreditsInTx(
    tx: any,
    orderId: string,
    by: PaymentRecorder, // W-1503 K2a: SYSTEM_RECORDER from every caller (an order-intent settle is automatic)
    // Effective tenant for the credit payment rows. Defaults to the request context,
    // but callers on an unwrapped tx (fire-and-forget invoice creation) MUST pass it
    // explicitly — AsyncLocalStorage is lost there, so getTenantId() returns null and
    // the payment would be written tenant-orphaned.
    tenantId: string | null = this.prisma.getTenantId(),
  ): Promise<{ applied: number; unapplied: number }> {
    const tz = await tenantTimeZone(tx, { tenantId: tenantId ?? this.prisma.getTenantId() }); // #2556 B3: the explicit tenant first
    const result = { applied: 0, unapplied: 0 };
    // B1052: the FIRST statements — lock this Order, its invoices and every note this settle can
    // touch (SA-214 order, each set in id order) BEFORE any balance is read. Two office settles
    // (or office then driver) of orders sharing a note used to both read amountUsed=0 and both
    // spend it; now the second waits here and reads the first's committed balance.
    await lockOrderCreditSettle(tx, tenantId, orderId);
    const intents = await tx.orderCreditNote.findMany({
      where: { orderId },
      orderBy: { createdAt: "asc" },
      include: { creditNote: true },
    });
    const invoices = await tx.invoice.findMany({
      where: { orderId, status: { not: "VOID" } },
      include: { payments: true },
      orderBy: { invoiceNumber: "asc" },
    });
    if (invoices.length === 0) return result;
    // SA-436: a pair an operator removed is skipped by the apply pass below (never the shrink).
    const blocked = await blockedPairs(
      tx,
      invoices.map((i: any) => i.id),
    );

    // (a) shrink
    for (const inv of invoices) {
      // PR-2 review (routeflow-Lead, 2026-09-16): reverted the earlier sumConfirmed
      // conversion here — with sumConfirmed, a DRAFT payment stacked on top of a PAID
      // one (e.g. 40 PAID + 60 DRAFT on a total shrunk to 70) reports excess = 40-70
      // (negative), so the shrink never refunds the real $30 over-collection sitting in
      // the not-void total, leaving it stuck. Master's not-void basis restored; see the
      // REG-B1-shrink test below for exactly this scenario.
      // scan-ok: draft-payment-not-void — a candidate-selection list, never summed into a
      // paid/status figure directly; the method-scoped filters below already exclude CHECK.
      const nonVoid = (inv.payments ?? []).filter((p: any) => p.status !== "VOID");
      const paid = roundMoney(nonVoid.reduce((s: number, p: any) => s + Number(p.amount), 0));
      let excess = roundMoney(paid - Number(inv.total));
      if (!(excess > 0.001)) continue;
      const creditPays = nonVoid
        .filter((p: any) => isSettleAdjustedPayment(p))
        .sort(
          (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        );
      await assertNoSourceGoneRestore(tx, creditPays); // B949: before the first restore
      for (const p of creditPays) {
        if (!(excess > 0.001)) break;
        const restored = await this.restoreCreditFromPaymentInTx(
          tx,
          tz,
          p,
          { cause: "order-settle" },
          excess,
          { door: "order-edit" },
        );
        excess = roundMoney(excess - restored);
        result.unapplied = roundMoney(result.unapplied + restored);
        // Fold the restore back into the in-memory snapshot so the apply pass below
        // sees POST-shrink consumption. restoreCreditFromPaymentInTx mutated the DB
        // rows but not these objects; without this, appliedForPair (explicit intents)
        // and the credit's amountUsed (null-amount intents) would still reflect the
        // pre-shrink dollars, over-counting consumption and under-applying the credit
        // across sibling invoices within this same settle call.
        p.amount = roundMoney(Number(p.amount) - restored);
        const owner = intents.find((it: any) => it.creditNoteId === p.creditNoteId);
        if (owner?.creditNote) {
          owner.creditNote.amountUsed = Math.max(
            0,
            roundMoney(Number(owner.creditNote.amountUsed) - restored),
          );
        }
      }
      // B315: an ADVANCE payment is wallet money exactly like a credit note — when the order
      // edit above shrinks the invoice below what an applied advance covers, the excess must
      // come back to the customer's AdvancePayment.balance the same way a credit note's
      // excess comes back to amountUsed. Before this, the shrink pass only ever looked at
      // CREDIT_NOTE payments, so an applied advance just stayed "spent" against a total that
      // no longer existed — money the customer prepaid, silently gone from the wallet.
      if (excess > 0.001) {
        const advancePays = nonVoid
          .filter((p: any) => p.method === "ADVANCE" && p.advancePaymentId)
          .sort(
            (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          );
        for (const p of advancePays) {
          if (!(excess > 0.001)) break;
          const restored = await this.restoreAdvanceFromPaymentInTx(
            tx,
            tz,
            p,
            tenantId,
            excess,
            "order-edit",
          );
          excess = roundMoney(excess - restored);
          result.unapplied = roundMoney(result.unapplied + restored);
        }
      }
    }

    // (b) apply — reads the in-memory `invoices`/`intent.creditNote` snapshot, which
    // pass (a) folded its restore deltas into, so consumption figures are current.
    const now = new Date();
    for (const intent of intents) {
      const cn0 = intent.creditNote;
      if (!cn0 || cn0.status === "VOID") continue;
      if (cn0.expiresAt && new Date(cn0.expiresAt) <= now) continue;
      // scan-ok: draft-payment-not-void — `creditNoteId` is only ever set on a
      // CREDIT_NOTE-method payment (applyCreditInTx), so a CHECK/PENDING row can
      // never match this filter regardless of its status.
      const appliedForPair = roundMoney(
        invoices
          .flatMap((inv: any) => inv.payments ?? [])
          .filter((p: any) => p.status !== "VOID" && p.creditNoteId === intent.creditNoteId)
          .reduce((s: number, p: any) => s + Number(p.amount), 0),
      );
      let unmet =
        intent.amount != null
          ? roundMoney(Math.max(0, Number(intent.amount) - appliedForPair))
          : roundMoney(Number(cn0.amount) - Number(cn0.amountUsed));
      for (const inv of invoices) {
        if (!(unmet > 0.001)) break;
        if (blocked.has(pairKey(intent.creditNoteId, inv.id))) continue;
        // Fresh reads — earlier loop iterations move money.
        const cn = await tx.creditNote.findUnique({ where: { id: intent.creditNoteId } });
        const freshInv = await tx.invoice.findUnique({
          where: { id: inv.id },
          include: { payments: true },
        });
        if (!cn || !freshInv) break;
        const res = await this.applyCreditInTx(tx, tz, cn, freshInv, by, unmet, {
          tenantId,
          skipWhenUnreviewed: true,
        });
        if (res.applied <= 0) continue;
        unmet = roundMoney(unmet - res.applied);
        result.applied = roundMoney(result.applied + res.applied);
      }
    }
    return result;
  }

  /**
   * Un-applies a credit note from one invoice: restores this (creditNoteId, invoiceId)
   * pair's active CREDIT_NOTE payments to the wallet, then reduces (or removes) the
   * order's OrderCreditNote intent so a later settle doesn't just re-apply the same
   * dollars. Returns the fresh credit note row.
   */
  async unapplyFromInvoice(creditNoteId: string, invoiceId: string, actorId: string | null = null) {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: once per call, before any loop
    // SA-392 (#2201): the WHOLE Serializable tx re-runs on a 40001/40P01 conflict (bounded).
    return retryCreditTx(`credit unapply cn=${creditNoteId} inv=${invoiceId}`, () =>
      this.prisma.tenantTransaction(
        async (tx: any) => {
          // W-757 (ROW_LOCK_ORDER): FIRST statement, the invoice's Order -> Invoice, before the restores below take the
          // note. Without it the unapply took CreditNote -> Invoice and deadlocked against markSent (Order -> Invoice ->
          // CreditNote) on the same pair.
          await lockInvoiceForCredit(tx, this.prisma.getTenantId(), invoiceId);
          // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE (see
          // pullBackOrderCreditPair above).
          const payments = await tx.invoicePayment.findMany({
            where: {
              creditNoteId,
              invoiceId,
              method: PaymentMethod.CREDIT_NOTE,
              status: { not: "VOID" },
            },
            orderBy: { createdAt: "desc" },
          });
          if (!payments.length)
            throw new BadRequestException(
              "This credit memo has no active application to that invoice",
            );

          await assertNoSourceGoneRestore(tx, payments); // B949: before the first restore
          let restored = 0;
          for (const p of payments) {
            restored = roundMoney(
              restored +
                (await this.restoreCreditFromPaymentInTx(
                  tx,
                  tz,
                  p,
                  { cause: "unapply" },
                  undefined,
                  {
                    door: "remove-credit",
                  },
                )),
            );
          }
          // SA-436: remember the removal so neither the sweep nor a settle re-applies this pair.
          await writeApplyBlocks(tx, {
            tenantId: this.prisma.getTenantId(),
            creditNoteId,
            invoiceIds: [invoiceId],
            reason: "UNAPPLIED",
            createdById: actorId,
          });

          const invoice = await tx.invoice.findFirst({
            where: { id: invoiceId },
            select: { orderId: true },
          });
          if (invoice?.orderId) {
            const link = await tx.orderCreditNote.findFirst({
              where: { orderId: invoice.orderId, creditNoteId },
            });
            if (link) {
              if (link.amount == null) {
                await tx.orderCreditNote.delete({ where: { id: link.id } });
              } else {
                const newAmt = roundMoney(Number(link.amount) - restored);
                if (newAmt > 0.001) {
                  await tx.orderCreditNote.update({
                    where: { id: link.id },
                    data: { amount: newAmt },
                  });
                } else {
                  await tx.orderCreditNote.delete({ where: { id: link.id } });
                }
              }
            }
          }

          return tx.creditNote.findUnique({ where: { id: creditNoteId } });
        },
        { isolationLevel: "Serializable" },
      ),
    );
  }

  /**
   * SA-436 (#2401): keep this note out of (or back in) the send-time oldest-first sweep. A manual
   * apply stays allowed either way. Audited with the acting user.
   */
  async setAutoApplyExcluded(id: string, excluded: boolean, actorId: string | null) {
    return this.prisma.tenantTransaction(async (tx: any) => {
      // findFirst, not findUnique: the tenant proxy injects tenantId into findFirst's where, so a
      // foreign tenant's note id is a 404 here (findUnique skips the injection and 500s later).
      const cn = await tx.creditNote.findFirst({ where: { id }, select: { id: true } });
      if (!cn) throw new NotFoundException("Credit memo not found");
      const updated = await tx.creditNote.update({
        where: { id },
        data: { autoApplyExcluded: excluded },
      });
      await tx.auditLog.create({
        data: {
          tenantId: this.prisma.getTenantId(),
          userId: actorId,
          action: "EXCLUDED",
          entityType: "CreditNote", // SA-442: one credit-note audit vocabulary
          entityId: id,
          meta: { excluded },
        },
      });
      return updated;
    });
  }

  /**
   * Edits a credit note's descriptive `reason` (any status — it's just text that
   * renders via the relation everywhere the credit is shown) and/or `expiresAt`
   * (ISSUED only — an applied/void credit's expiry is no longer meaningful).
   */
  async updateCreditNote(
    id: string,
    dto: { reason?: string; expiresAt?: string | null },
    actorId: string | null = null,
  ) {
    // #2648 / SA-535(a): the in-place edit is the NON-money fields only (reason, expiresAt). It never
    // touches amount/amountUsed/status/invoiceId/links (an amount edit is the reissue), a VOID note
    // is not editable at all (409), and every save that changes something leaves an EDITED audit
    // row with what changed.
    return this.prisma.tenantTransaction(async (tx: any) => {
      const cn = await tx.creditNote.findFirst({
        where: { id },
        select: { id: true, status: true, reason: true, expiresAt: true },
      });
      if (!cn) throw new NotFoundException("Credit memo not found");
      if (cn.status === "VOID")
        throw cnConflict(
          API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE,
          "A void credit memo can't be edited.",
        );

      // SA-535b: the no-op filter runs FIRST, so a field that does not change is never validated
      // (re-saving an unchanged expiry on an applied or expired note is a quiet no-op, not a 400).
      const sameDate = (a: Date | null, b: Date | null) =>
        (a ? new Date(a).getTime() : null) === (b ? b.getTime() : null);
      const data: any = {};
      if (dto.reason !== undefined && (cn.reason ?? null) !== (dto.reason ?? null))
        data.reason = dto.reason;
      if (dto.expiresAt !== undefined) {
        let next: Date | null = null;
        if (dto.expiresAt !== null) {
          next = new Date(dto.expiresAt);
          if (isNaN(next.getTime()))
            throw new BadRequestException("expiresAt must be a valid ISO date");
        }
        if (!sameDate(cn.expiresAt ?? null, next)) {
          // #2848: an expiry change could revive an orphan's value; refused once its source is gone.
          if (await hasSourceDeletedMarker(tx, id))
            throw cnConflict(API_ERROR_CODES.CREDIT_NOTE_SOURCE_GONE, SOURCE_DELETED_MESSAGE);
          if (cn.status !== "ISSUED")
            throw cnBad(
              API_ERROR_CODES.CREDIT_NOTE_EXPIRY_NOT_EDITABLE,
              "expiresAt can only be changed while the credit memo is ISSUED",
            );
          if (next && next.getTime() <= Date.now())
            throw cnBad(API_ERROR_CODES.CREDIT_NOTE_EXPIRY_PAST, "expiresAt must be in the future");
          data.expiresAt = next;
        }
      }
      if (Object.keys(data).length === 0) return tx.creditNote.findFirst({ where: { id } });

      const updated = await tx.creditNote.update({ where: { id }, data });
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of Object.keys(data)) {
        before[k] = (cn as any)[k] ?? null;
        after[k] = data[k];
      }
      // W-1504 PR-3c: stored EDITED (SA-442 / SA-535a), before and after the changed fields only
      await cnAudit.writeCreditNoteEditInTx(tx, {
        noteId: id,
        before,
        after,
        actor: cnAudit.noteActor(actorId),
      });
      return updated;
    });
  }
}
