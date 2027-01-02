import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { sendAfterCommit } from "./send-after-commit";
import { unkeyed } from "../common/keyed-create";
import { SAVED_INVOICE } from "./invoice-door-replay";
import * as share from "./line-discount-share";
import type { LineDiscounts } from "./line-discount-share";
import { billShare, ended, type BillOpts } from "../orders/line-discounts";
import { invoiceCompositionFields } from "./invoice-line-composition";
import { applyComposedLineEdits } from "./invoice-composed-edit";
import { INCLUDE as include, primeIssuedDisplay, writeIfFigureFree } from "./issued-invoice-edit";
import { afterIssuedEditInTx } from "./issued-invoice-edit";
import { judgeCutAgainstPaid } from "./orderless-cut";
import { FeatureConfigService } from "../billing/feature-config.service";
import { detachInvoiceCollectionsRows } from "../collections/collections-rows-lifecycle";
import * as unitAware from "../orders/unit-aware-guard";
import {
  assertFiniteInvoiceInput,
  assertInvoiceTotalsSane,
  assertNoNegativeLineSubtotal,
  finiteStoredLevy,
  storedInvoiceTotals,
  sumInvoiceTotalsStrict,
} from "../common/money-invariants.util";
import { randomUUID } from "crypto";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { PrismaService } from "../prisma/prisma.service";
import { statusFromPayments } from "./invoice-status";
import { readInvoiceLayout } from "./invoice-layout";
import * as acct from "../customers/invoice-account-balance"; // SA-1197: the invoice account block
import { voidPaymentInTx, type PaymentVoidTxDeps } from "./payment-void-tx";
import { assertNoNetWriteOff, type WriteOffGrowAck, type WrittenOffDoor } from "./written-off-rule";
import * as voidTx from "./invoice-void-tx"; // W-1504 PR-2: the void core
import type { VoidInvoiceDto } from "./dto/void-invoice.dto";
import { auditActorOf } from "../audit/request-actor";
import * as payAudit from "./payment-audit"; // W-1503 H-2: payment.* audit rows and the void date
import * as advWrite from "../customers/advance-balance-write"; // the one advance writer (W-1556)
import { TENANT_ZONE_SELECT, configuredZone, tenantTimeZone } from "../common/tenant-time-zone";
import { assertNoDuplicateLineIds } from "../common/duplicate-line-ids";
import { StorageService } from "../storage/storage.service";
import {
  deletePaymentImage,
  getPaymentImageUrl,
  uploadPaymentImage,
  type PaymentImageDeps,
} from "./payment-image";
import {
  computeLineSubtotal,
  keptDiscounts,
  roundMoney,
  normalizeBoxesPieces,
  effectiveDepositPercent,
} from "@routeflow/pricing";
import {
  DISCOUNT_SOURCE_SELECT,
  discountModeOf,
  stampDiscountMode,
} from "../common/discount-tax-mode";
import { readInvoiceRevisions, revisionSides } from "./invoice-revisions";
import * as du from "./invoice-display-unit"; // SA-827 display units
import { relinkExactPairs } from "./invoice-line-relink";
import { paidCutAnswerOf } from "./paid-cut-choice";
import { preflightOrderSiblings } from "./order-backsync-preflight";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { saveWithOrder } from "./save-with-order";
import {
  loadEditCatalog,
  orderSyncLines,
  auditAttestedPacks,
  inPlacePatch,
  assertEditAuthoredPrices,
  invoiceHeaderData,
  editedIssueDate,
} from "./invoice-edit-plan";
import { assertWholeSaleDraftNotBelowDelivered } from "./whole-sale-draft-guard";
import { assertCustomPricesAllowed } from "../orders/staff-override";
import { pricedAtOf } from "../orders/priced-at";
import { CONFIRMED_PAYMENT, splitConfirmed, sumConfirmed } from "./payment-predicates";
import { reconcileDeliveredOrdersInTx as reconcileDeliveredOrdersInTxImpl } from "./delivered-reconcile";
import { packAtSaleByProduct, priorUnitsPerBoxMap, toSaleLedgerLines } from "./pack-at-sale";
import { writeCreatedInvoiceLedger } from "./pack-at-sale";
import { regulatedContentChanged } from "./regulated-content-change";
import { assertIntegerPieces, billPackOf } from "./unit-line-bill-guard";
import { resolveRecipientEmail, sendReminder as sendReminderEmail } from "./invoice-reminder-email";
import { stampMsrpSnapshots } from "./msrp-snapshots";
import { configuredTaxRateFraction } from "../common/tax-rate";
import {
  billableQtyFromBasis,
  deliveredBasisByLine,
  deliveredQtyFromBasis,
} from "./delivered-basis-by-line";
import { assertDeliveryLeft, readRouteHeldBasis, remainingToBill } from "./remaining-to-bill";
import { assertOrderItemIdsBelongToOrder } from "./order-item-provenance";
import { EntitlementsService } from "../billing/entitlements.service";
import { PolicyService } from "../policy/policy.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { exportPayments, findPaymentById, listAllPayments } from "./payment-list-query";
import { settledAtShipment } from "../orders/order-status-invoicing";
import type { OverpayJudgeScope, Projected } from "../orders/edit-overpay-judge";
import { billedCountOf, type HeldCounts } from "../orders/merge-idempotency";
import { assertCarrierLinesUnchanged, invoiceOrderWithCarrier } from "./invoice-carrier-lock";
import { assertOrderReviewed, hasOpenReviewBlock } from "../orders/offline/order-review-gate";
import * as once from "./invoice-send-once"; // W-3664: one send at a time, and a repeat is recognised
import {
  assertSendSlot,
  recheckEmailedFingerprint,
  recordInvoiceEmailed,
  assertOrderInvoiceUnlockedFor,
  isHeaderOnlyEdit,
  changedSinceSentNumbers,
  type SendEmailArgs,
} from "./invoice-send-state";
import { sendInvoiceStaffCopy } from "./invoice-staff-copy";
import { resolveInvoiceCc } from "./invoice-cc-send";
import { fingerprintOfSnapshot, readSendSnapshot, runSendCredits } from "./invoice-send-snapshot";
import { orderShipmentFields, writeInvoiceTracking } from "./order-shipment-fields";
import { InvoiceStatus, NotificationEvent, OrderStatus, Prisma } from "@prisma/client";
import type { InvoiceKpiSummary } from "@routeflow/types";
import { computeInvoiceKpiSummary } from "./invoice-kpi-summary";
import { findInvoiceOne } from "./invoice-find-one";
import { invoicePaymentKey, keyedPayment, standalonePaymentKey } from "./payment-idempotency";
import { IdempotencyService } from "../common/idempotency.service";
import { invoiceCreateReplay } from "./invoice-create-replay";
import { completionEmailParts } from "./invoice-completion-email";
import { type RefCtx } from "./payment-edit-ref";
import {
  RecordInvoicePaymentDto,
  type RecordPaymentOpts,
  SetCheckStatusDto,
  StandalonePaymentDto,
  type StandalonePaymentOpts,
  UpdatePaymentDto,
  WriteOffDto,
} from "./dto/create-invoice.dto";
import { CreatePartialInvoiceDto } from "./dto/create-partial-invoice.dto";
import type { UpdateInvoiceDto } from "./dto/update-invoice.dto";
import { ListInvoicesDto } from "./dto/list-invoices.dto";
import { listInvoices } from "./invoice-list";
import { UpdateShipmentDto } from "../orders/dto/update-shipment.dto";
import { resolveShipmentText } from "../orders/shipment-text";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { billedMeanwhile } from "./billed-meanwhile";
import { isTxTimeout, splitInvoiceRetry } from "./split-invoice-retry";
import { InvoicePdfService } from "./invoice-pdf.service";
import { invoiceItemQtyFields } from "./invoice-pdf-item";
import { buildInvoiceEmailAttachment, InvoiceEmailAttachment } from "./invoice-attachment";
import { SystemConfigService } from "../system-config/system-config.service";
import {
  RegulatedLedgerService,
  type RegulatedSettleResult,
} from "../regulated/regulated-ledger.service";
import {
  applyBulkPriceAdjustment,
  bulkWriteOrder,
  BULK_TARGETS,
  bulkChangedPrices,
  leavePaid,
  assertAdjustedTotalsSane,
  bringDraftInStep,
  buildPriceAdjustmentUpdates,
  commitPriceAdjustment,
  loadPriceAdjustmentReference,
  lockInvoiceForPriceAdjustment,
  pricesNow,
  preflightBulkPriceAdjustment,
  pricedInStep,
  priceAdjustmentTaxState,
} from "./price-adjustment-ledger";
import type { PriceAdjustmentInput } from "./dto/price-adjustment.dto";
import { countOrdersInvoices, tenantPreferredRate } from "./stored-tax-state";
import { buildInvoiceEmailPayload } from "./invoice-email-payload";
import {
  copyInvoicePositions,
  restampKeptTail,
  stampEditedPositions,
  stampFromOrder,
  stampInvoicePositions,
} from "./invoice-line-position";
import {
  LINE_NAME_PRODUCT_SELECT,
  orderToBill,
  displayLineDescription,
  orderLineInvoiceDescription,
} from "./invoice-line-name";
import * as grouping from "./invoice-line-grouping"; // W-1485: seed, label, carry
import { retakeDuplicateTaxRates } from "./duplicate-tax-rates";
import { assertNsfLinesUntaxed } from "./nsf-line-tax-guard";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { lockCreditsForSend, lockOrderRow } from "../credit-notes/credit-note-locks";
import { nextSplitNumber } from "./split-number";
import { judgeDraftOrderSale, rejudgeDraftOrderInTx } from "./draft-order-restrictions";
import {
  inOrderBillingTx,
  inOrderBillingTxAfter,
  withOrderBillingLock,
} from "./order-billing-lock";
import * as owed from "../orders/invoice-owed";
import * as drafts from "./split-draft-reconcile";
import { finishedCounts, planOrderDraft, soleDraftTarget } from "./order-draft-plan";
import { DEPOSIT_MIRROR_STATUSES } from "./invoice-status-sets";
import { groupOrderLinesForInvoicing } from "./invoice-line-groups";
import type { SaleEditPort, SaleRevision, UnissuedSaleVoider } from "./correction/sale-revision";
import { asKept, placeShipping, type TypedFigures } from "./correction/typed-figures";
import * as invAudit from "./invoice-audit";
import { auditRestatement, countLinesChanged, REVISION_SELECT } from "./invoice-audit";
import { rebuildKeptItems } from "./kept-invoice-lines";
import { adjustedLabel } from "./price-adjustment-label";
import { assertSalesNotLockedForEdit } from "../regulated/filing-lock";
import {
  applyPartialPriceFollow,
  hasLiveOrderInvoice,
  followFigures,
  noFollow,
  planPartialPriceFollow,
  type FollowDeps,
  type FollowArgs,
} from "./partial-price-follow";
import {
  assertNoUnspentSourcedCredits,
  unlinkSourcedCredits,
} from "../credit-notes/sourced-credit-guard";
import { MessagingService } from "../messaging/messaging.service";
import { formatDate, formatMoney } from "../messaging/messaging.helpers";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { isNsfLine, notNsfLineWhere } from "./nsf-line";
import { keptLines, NO_KEPT, restatedTaxOf, type KeptLines } from "./nsf-preserve";
import { rederiveInvoicedQty } from "./invoiced-qty-derive";
import type { UpdateFromOrderDeps } from "./update-from-order";
import {
  RECONCILE_PARTIALS,
  draftBillsLessThanOrder,
  isCleanDraftPartition,
  placeUnbilledLinesFor,
} from "./invoice-partition";
import { assertInvoicesInStep, assertSendInStep, isOrderInStep } from "./invoice-order-match";
import { settleOrderCents } from "./finalize-order-recompute";
import {
  editedDraftTotals,
  orderDiscountShare,
  partTax,
  rebuiltTaxes,
  auditDiscount,
  moreGiven,
  moveCut,
  shiftDiscount,
  type PlannedInvoice,
} from "./order-discount-share";
import {
  RESYNC_ITEM_SELECT,
  deliveryKeptRows,
  handFeeIds,
  loadResyncInputs,
  planResync,
  shippingLeft,
} from "./resync-plan";
import { pickupDueOf } from "./pickup-due";
import { keepDraftsIfItWouldStop } from "./delivery-rebuild-fallback";
import { assertNotWrittenOff, bailOnWrittenOff } from "./written-off-rule";
import { issueDateStamp, addCalendarDays, startOfCalendarDay } from "../common/calendar-date";
import { tenantCalendarDayStart } from "./paid-window-bounds";
import { termDays } from "./payment-terms"; // W-1487: one table (Net 7/90/custom Net N)
import { resolvePartialInvoiceTerms } from "./partial-invoice-terms"; // W-1790
import {
  newInvoiceText,
  orderDepositFields,
  plainCreateDeposit,
  resolveDefaultTermsFor,
  type DefaultTerms,
} from "./default-terms"; // C-2 commit 1 (ratchet)
import { assertRaiseKeyCurrent, lockRaiseCredit } from "./invoice-raise-lock"; // W-2009
import * as credit from "./invoice-credit-gate"; // C-2: the credit limit on plain invoices
import { dueDateStamps, dueStamp, numberYear } from "./invoice-due-dates";
import { assertNotFeeInvoice, feeLinePriceLocked } from "./nsf-fee-invoice";
import {
  orderInvoiceDue,
  orderInvoiceText,
  type OrderInvoiceOverrides,
} from "./order-invoice-text";
import { counterPay, type CounterPayOpts, type TillUser } from "./counter-payment-guard";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { CLAIM_ITEMS, CLAIM_LINE_QUERY, planInvoicedQtyAdjustment } from "./unvoid-billing-claim";
import { UNVOID_REFUSAL_COPY, assertUnvoidOrderNotCancelled } from "./unvoid-billing-refusal";
import { NumberingService } from "../import/numbering.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import * as iGate from "./invoice-restriction-gate";
import * as uGate from "./invoice-unvoid-gate";
import { flagSplitRestrictedLines } from "../selling-restrictions/restricted-lines-flag";
import { defaultSaleFulfilmentKind } from "../orders/default-sale-fulfilment";
import { assertEditStillJudged } from "./invoice-restriction-lines";
import { buildManualInvoiceLines, lineGuardCtx, type LineGuardSite } from "./manual-invoice-lines";
import { loadOverride, type InvoiceSource, type ManualInvoiceDto } from "./invoice-line-override";
import {
  allocateOrderRegularTax,
  applyOrderDerivedTaxRate,
  foldCategoryTax,
  loadManualLineContext,
  orderDerivedTaxRate,
  regularTaxShare,
  zeroExemptCategoryTax,
} from "./manual-invoice-context";
import {
  assertEditableUnderLock,
  assertModeUnderLock,
  assertSameOrderLink,
  editModeOf,
  guardEditTax,
  intakeMoney,
  loadLockedInvoiceForEdit,
  noTokenWarner,
  updateHeaderOnly,
  headerOnlyWrite,
  planHeaderOnlyTotals,
} from "./locked-invoice-edit";
import type { InvoiceEditHeaders } from "./locked-invoice-edit";
import { resolveLineUnits } from "../products/line-units";
import {
  assertNoUnitLineOnIssuedEdit,
  clampLineFreeUnits,
  planEditedLines,
  splitPaidBack,
} from "./invoice-edit-figures";
import { moveGoodsInTx, onceForGoods } from "./paid-back-goods";
import { isPaidBackCharge } from "../common/invoiced-sales";
import { previewInvoiceEdit } from "./invoice-edit-preview";
import { assertNoCustomerChangeInEdit } from "./invoice-customer-move";
import { assertUnitLineSplit } from "../orders/unit-line-split";
import { prepareUnitLadders } from "../orders/unit-line-build";
import { assertRevisionCurrent } from "../orders/locked-edit-guards";
import { StandalonePaymentWriter } from "./standalone-payment-writer";
import { recordDeliveryPayment, type DeliveryPaymentResult } from "./delivery-payment-writer";
import { retryCreditTx, retryOnTxConflict } from "../common/tx-retry";
import { AfterCommit, gatewayFor, withAfterCommit } from "../common/after-commit";
import { assertInvoiceCurrent } from "./invoice-current";
import {
  lockInvoiceRow,
  nextSentStatus,
  sendRefusal,
  voidRefusal,
  externalPaidOn,
  type SendOpts,
} from "./invoice-send-guard";
import { reinstateInvoice, writeOffInvoice } from "./invoice-write-off";
import { updateInvoiceTerms, type InvoiceTermsInput, type TermsActor } from "./invoice-terms-edit";
import { readCorrectIssued } from "./invoice-edit-policy";
import { mayEditIssuedInvoice } from "./issued-edit-permission";
import {
  reopenInvoiceFlow,
  revertInvoiceToDraftFlow,
  type InvoiceDraftReturnDeps,
} from "./invoice-draft-return";
import { assertNoWriteOffHistory } from "./invoice-write-off-history";
import { paidByDiscounts, revertLinkedInvoicesToDraft } from "./order-edit-revert-set";
import { assertNoCashRefundOnInvoice } from "./invoice-cash-refund-guard";
import { assertInvoiceDeletable } from "./invoice-delete-guard";
import { assertPartialRequestShape, bumpInvoicedQtyCas } from "./partial-invoice-cas";
import { orderInvoiceIssueDate } from "./invoice-issue-date";
import { SYSTEM_RECORDER, type PaymentRecorder } from "./payment-row-writer";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import {
  writeInvoicePayment,
  updatePayment,
  deletePayment,
  getPaymentVoidImpact,
  setCheckStatus,
  voidPayment,
  type InvoicePaymentsDeps,
  type StaffVoidBody,
} from "./invoice-payments";

export { addCalendarDays } from "../common/calendar-date";

// P5-12 / post-dated check payments PR-1: `CHECK_TRANSITIONS` (legal FORWARD transitions for
// the check lifecycle) now comes from `../common/check-transitions` — an API-local mirror of the
// ONE canonical copy at `packages/types/api/checks.ts` (`@routeflow/types`), also shared with web
// (`invoices/[id]/page.tsx`) and mobile (`payments-logic.ts`), which used to each hand-maintain
// an identical local const. The API can't import `@routeflow/types` directly (see
// `no-runtime-workspace-imports.spec.ts`), so it keeps a local copy instead — pinned value-equal
// to the canonical export by `check-transitions-parity.spec.ts`. See that file's own doc for the
// V1-only rule (no `CHECK_TRANSITIONS_V2` here — a later PR owns that).

/** What `recordStandalonePayment` returns (SA-818); the type lives beside its opts (SA-824). */
export type { StandalonePaymentResult } from "./dto/create-invoice.dto";

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  private creditDeps() {
    return {
      prisma: this.prisma,
      entitlements: this.entitlements,
      logger: this.logger,
      policies: this.policies,
    };
  }
  private saleEditor?: SaleEditPort; // IF-1S PR 3: OrdersModule's InvoiceSaleEditor attaches itself (no module cycle)
  attachSaleEditor = (editor: SaleEditPort) => void (this.saleEditor = editor);
  private saleVoider?: UnissuedSaleVoider;
  attachSaleVoider = (voider: UnissuedSaleVoider) => void (this.saleVoider = voider);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: RouteFlowGateway,
    private readonly emailService: EmailService,
    private readonly pdfService: InvoicePdfService,
    private readonly systemConfig: SystemConfigService,
    private readonly ledger: RegulatedLedgerService,
    private readonly authGuard: AuthorizationGuardService,
    private readonly creditNotes: CreditNotesService,
    private readonly messaging: MessagingService,
    private readonly storage: StorageService,
    private readonly entitlements: EntitlementsService,
    private readonly commissionEngine: CommissionEngineService,
    private readonly numbering: NumberingService,
    private readonly sellingRestrictions: SellingRestrictionsService,
    // #2198/SA-397: flag.msrp asks the same evaluation point as the route guard.
    readonly authority: EntitlementAuthority,
    @Optional() private readonly featureConfig?: FeatureConfigService,
    @Optional() private readonly idempotency?: IdempotencyService, // IF-1a: POST /invoices replay
    @Optional() private readonly policies?: PolicyService, // W-1963: credit.limitMode (absent in a spec = unset)
  ) {}

  /** Extracted to msrp-snapshots.ts (size ratchet); stamps each line's MSRP at creation time. */
  private applyMsrpSnapshots(db: any, customerId: string, itemsData: any[]): Promise<void> {
    return stampMsrpSnapshots(this.prisma, this.authority, db, customerId, itemsData);
  }

  /** The effective default terms + deposit for a customer (body: default-terms.ts, size ratchet). */
  resolveDefaultTerms(customerId?: string): Promise<DefaultTerms> {
    return resolveDefaultTermsFor(this.prisma, this.systemConfig, customerId);
  }

  /**
   * Resolve the tenant's customer-facing invoice Notes and Terms & Conditions defaults,
   * plus its timezone — the calendar day a same-day invoice is dated in.
   */
  async resolveTenantInvoiceDefaults(): Promise<{
    notes: string | null;
    terms: string | null;
    timezone: string | null;
  }> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return { notes: null, terms: null, timezone: null };
    const cfg = await this.prisma.tenantConfig.findUnique({
      where: { tenantId },
      select: { invoiceNotes: true, invoiceTerms: true, ...TENANT_ZONE_SELECT },
    });
    return {
      notes: cfg?.invoiceNotes ?? null,
      terms: cfg?.invoiceTerms ?? null,
      timezone: configuredZone(cfg, { tenantId }),
    };
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  async nextInvoiceNumber(): Promise<string> {
    return this.generateInvoiceNumber();
  }

  private async findOneOrThrow(id: string) {
    const inv = await this.prisma.forTenant().invoice.findUnique({ where: { id } });
    if (!inv) throw new NotFoundException("Invoice not found");
    return inv;
  }

  // ─── CRUD ─────────────────────────────────────────────────────────────────

  /** RF-026: concurrent creates racing on the invoice number (Prisma P2002) get a 409, not a 500. */
  /**
   * SA-135: an internal caller's line may carry `packSnapshot` (ManualLineItem); the HTTP DTO never can. `actor` (HTTP
   * only): the H3b price-override author (`actor.sub`) and the row-510 restriction-override principal.
   */
  async create(
    dto: ManualInvoiceDto,
    actor?: JwtPayload,
    /** SA-1034 rule 6: a call with no options is a "request" (both price-edit checks apply); only the recurring run says otherwise. */
    opts?: { source: InvoiceSource; warnSite?: LineGuardSite; idempotencyKey?: string },
  ) {
    const replay = invoiceCreateReplay(this.idempotency, this.prisma, opts?.idempotencyKey, dto);
    const prior = await replay.before(); // IF-1a: a committed replay, before any number is reserved
    if (prior)
      return replay.deliver(prior, dto.send, (id, v) => this.send(id, { ...v, principal: actor }));
    const issueDateInput = dto.issueDate ? issueDateStamp(dto.issueDate) : null; // #2197: 400 first
    const due = dueDateStamps(dto); // #2256: the due dates too, refused before any read or write
    assertFiniteInvoiceInput(dto); // N4: NaN is a 400, not a silent $0
    assertNsfLinesUntaxed(dto.items); // #2656: an NSF-described line is never taxed (400)
    const customer = await this.prisma
      .forTenant()
      .customer.findUnique({ where: { id: dto.customerId } });
    // REG-B131: a removed (soft-deleted) customer cannot be invoiced; same 404 as a missing one. Checked
    // on the row just read (L-081), so restoreCustomer() re-enables it with no other write.
    if (!customer || customer.deletedAt) throw new NotFoundException("Customer not found");
    // 681 (R5-5): every manual line's product must be in THIS tenant (same 404 as a missing one), proven before
    // the selling-restrictions policy below and before anything is numbered or written.
    await assertRefsInTenant(this.prisma, { productIds: dto.items.map((it) => it.productId) });
    // F-05 (#2093): a manual invoice SELLS its lines — a banned product refuses (409) before anything is read.
    // L8: an order-less invoice is judged as the customer's NEXT order would be (`defaultSaleFulfilmentKind`).
    const tenant = iGate.tenantId(this.prisma);
    const restriction = await this.sellingRestrictions.assertLinesSellable({
      ...iGate.create(tenant, dto.customerId, dto.items, actor, dto, {
        fulfilmentKind: await defaultSaleFulfilmentKind(this.prisma, tenant, dto.customerId),
      }),
      channel: "STAFF",
    });

    // Products (box size + regulated snapshot), unit ladders and regulated tax config of every line: manual-invoice-context.ts (B659, shared with estimates); derivedBaseCustomer = units P0b (old-client Piece -> pack pieces at the customer's tier per product)
    const { productMap, categoryMap, unitsByProduct } = await loadManualLineContext(dto.items, {
      prisma: this.prisma,
      entitlements: this.entitlements,
      derivedBaseCustomer: { id: customer.id, tier: customer.pricingTier ?? 1 },
    });
    const resolved = dto.items.map((it) =>
      resolveLineUnits(
        productMap.get(it.productId ?? "") ?? {},
        unitsByProduct.get(it.productId ?? "") ?? [],
        it,
      ),
    );

    // Manual-invoice line builder: see manual-invoice-lines.ts (verbatim move; units_v1 4c-1 prefactor).
    const override = await loadOverride(
      this.prisma,
      dto,
      unitsByProduct,
      actor,
      opts?.source ?? "request",
      this.entitlements,
    );
    // SA-1034 rule 4 (AUTHORING): a typed custom charge needs price rights. Here, beside loadOverride, and never inside
    // buildManualInvoiceLines, which the estimate convert shares (that copies an authored price). No actor = internal.
    if (override) assertCustomPricesAllowed(dto.items, override.priceEditAllowed);
    const { itemsData } = buildManualInvoiceLines(dto.items, {
      productMap,
      categoryMap,
      ...lineGuardCtx(this.prisma, actor, opts?.warnSite), // tenant, role, and POST /invoices' census site (SA-982 PR-2)
      clampFreeUnits: clampLineFreeUnits,
      resolved,
      override,
    });
    stampInvoicePositions(itemsData); // W-1187: a manual invoice lists its lines in the payload's order
    // A regulated line makes this a filable sale — the SALE ledger rows are written below.
    const hasRegulated = itemsData.some((it: any) => it.trackedCategoryId != null);
    await this.applyMsrpSnapshots(this.prisma.forTenant(), dto.customerId, itemsData);

    // Validate no line item has a negative subtotal (discount > line total) — B659: extracted to
    // money-invariants.util.ts, shared with EstimatesService.convertToInvoice's pre-flight.
    assertNoNegativeLineSubtotal(itemsData);

    const invDiscount = intakeMoney(dto.discount, 0); // B1047: cents at intake
    const shipping = intakeMoney(dto.shippingFee, 0);
    // RF-079: tax-exempt customers owe $0 tax regardless of line item tax rates.
    // Tax is derived from each line's stored post-discount subtotal — the SAME
    // basis as the line itself — so boxed/prorated lines are taxed on what they
    // actually bill (previously re-derived qty*unitPrice, which diverged).
    const isTaxExempt = !!(customer as any).isTaxExempt;
    // RF-4: exempt → $0 of BOTH taxes (the per-line category snapshots are zeroed so the ledger records 0).
    zeroExemptCategoryTax(itemsData, isTaxExempt);
    // One source: the stored subtotal and the total come from the SAME builder result (N2).
    const discountStamp = stampDiscountMode(); // W-989: one instant for the mode and the insert
    const {
      subtotal,
      tax: taxTotal,
      total,
    } = sumInvoiceTotalsStrict(itemsData, {
      discount: invDiscount,
      shipping,
      isTaxExempt,
      discountBase: discountStamp.discountMode, // SA-1141 R3: a new invoice is stamped 'now'
    });

    // Validate invoice-level discount doesn't exceed subtotal and total is non-negative — B1030:
    // shared with update(), which runs the same two checks on both of its paths.
    assertInvoiceTotalsSane({ discount: invDiscount, subtotal, total });

    const tenantDefaults = await this.resolveTenantInvoiceDefaults();
    // #2197: the literal calendar day the client named, never a raw instant.
    const issueDate = issueDateInput ?? startOfCalendarDay(new Date(), tenantDefaults.timezone);
    const deposit = await plainCreateDeposit(
      this.systemConfig,
      dto,
      due,
      customer,
      issueDate,
      opts?.source,
    ); // C-3
    // B100/F16b: reserved BEFORE the transaction below opens (fix-round-2.md D1).
    // reserveNext runs its own short transaction and commits it, so this one never
    // holds the NumberingSequence row lock — the lock that inverted lock order against
    // the driver stop-completion tx and serialized every concurrent mint behind a whole
    // invoice body. It must not be called from INSIDE the transaction either: that
    // needs a second pooled connection while this one is held, which starves the pool
    // under concurrent mints (proved by REG-B100-C, 7/10 rejected). The trade is
    // explicit and accepted: a failure below leaves a gap in the series.
    const invoiceNumber = await this.nextInvoiceNumber();
    const seededGrouping = await grouping.seedLineGrouping(this.systemConfig); // W-1485: frozen at create, read before the tx
    let invoice: any;
    try {
      invoice = await replay.run(async (tx: any) => {
        const created = await tx.invoice.create({
          data: {
            invoiceNumber,
            createdAt: discountStamp.createdAt, // W-989
            customerId: dto.customerId,
            status: InvoiceStatus.DRAFT,
            subtotal,
            taxAmount: taxTotal,
            discount: invDiscount,
            shippingFee: shipping,
            total,
            dueDate: due.dueDate,
            issueDate, // #2197: the literal calendar day, resolved above
            notes: newInvoiceText(dto.notes, tenantDefaults.notes), // B1579: a blank is no note
            terms: newInvoiceText(dto.terms, tenantDefaults.terms),
            paymentTermsLabel: dto.paymentTermsLabel ?? null,
            ...deposit,
            referenceNumber: dto.referenceNumber ?? null,
            subject: dto.subject ?? null,
            shippingCarrier: dto.shippingCarrier?.trim() || null,
            shippingTrackingNumber: dto.shippingTrackingNumber?.trim() || null,
            shippedAt: dto.shippingTrackingNumber?.trim() ? new Date() : null,
            lineGrouping: seededGrouping,
            items: { create: itemsData },
          },
          include: {
            customer: { select: { id: true, businessName: true } },
            items: true,
            payments: true,
          },
        });
        await restriction?.stamp(tx, created.id); // row 510: the staff override of a restricted line
        if (hasRegulated) await this.writeCreatedInvoiceLedger(tx, created);
        return created;
      });
    } catch (err: any) {
      // RF-050: duplicate invoiceNumber under concurrent requests
      if (err?.code === "P2002")
        throw new ConflictException("Invoice number conflict — please retry.");
      throw err;
    }

    return replay.deliver(invoice, dto.send, (id) => this.send(id, { principal: actor })); // dto.send, row 466: invoice-create-replay.ts
  }

  /**
   * Auto-generate an Invoice from a delivered Order.
   * Accepts an optional Prisma transaction client so it can run
   * inside completeWithPayment()'s $transaction (via recordDeliveryPaymentInTx).
   *
   * RF-147: tenantId is now explicitly set on the Invoice record.  Previously
   * the create call omitted it, leaving invoices with tenantId=null which
   * bypassed all tenant-scoped queries.
   */
  async createInvoiceFromOrder(
    orderId: string,
    txClient?: any,
    overrides?: OrderInvoiceOverrides,
    now: Date = new Date(), // W-1806: the invoice-first finalize passes the one instant it read for its own issue day
  ) {
    const db = txClient ?? this.prisma;

    const order = await orderToBill(db, { id: orderId });
    if (!order) throw new NotFoundException("Order not found");

    // B760/SA-113(ii): remaining = min(qty, delivered basis) - invoicedQty via the ONE shared
    // evidence-keyed basis; no evidence keeps qty (today's qty - invoicedQty). Nothing left to
    // bill (fully invoiced) ⇒ return the existing invoice(s).
    const deliveredBasis = await deliveredBasisByLine(db, orderId);
    const remainingItems = order.lineItems
      .map((li: any) => ({ li, remainingQty: remainingToBill(li, deliveredBasis, "evidence") }))
      .filter((x: any) => x.remainingQty > 0.001);

    if (remainingItems.length === 0) {
      // Everything already invoiced — return the order's existing invoice(s).
      // (W4: returns an array; a mixed order may have >1 sibling invoice.)
      const existing = await db.invoice.findMany({
        where: { orderId },
        orderBy: { createdAt: "desc" },
      });
      return existing;
    }
    await assertInvoicesInStep(db, orderId, { rule: "billing", onlyWhenRemainder: true }); // SA-687b: no re-bill

    // RF-079: check customer tax-exempt status
    const customer = await db.customer.findFirst({
      where: { id: order.customerId },
      select: { isTaxExempt: true },
    });

    const tenantId = this.prisma.getTenantId();
    // Due date from configured payment terms (e.g. "Net 30"), unless the caller
    // (e.g. the "New sale" flow) supplied an explicit override. Customer-aware:
    // the customer's own defaultPaymentTerms (when set) wins over the tenant default.
    // Also resolves effectiveDepositPercent — the customer's own deposit default when
    // set, else the tenant-wide deposit default (WP-D1) — off the same call.
    const {
      terms: defaultTerms,
      dueDays,
      effectiveDepositPercent: effectiveDeposit,
    } = await this.resolveDefaultTerms(order.customerId);
    // Customer-facing invoice Notes and T&C from tenant settings
    const tenantDefaults = await this.resolveTenantInvoiceDefaults();
    // A backdated order bills on its business date, and the payment term runs from
    // that date — not from when the invoice happened to be generated.
    const issueDate = orderInvoiceIssueDate(order.orderDate, tenantDefaults.timezone, now);
    const text = await orderInvoiceText(
      overrides,
      { defaultTerms, dueDays },
      tenantDefaults,
      issueDate,
      { db: this.prisma, order, featureConfig: this.featureConfig, tenantId }, // W-1855: the marker commits before any invoice
    );
    // Deposit default ("X% upfront, remainder on terms"): applies ONLY when this invoice doesn't
    // already carry an explicit deposit — an explicit caller-supplied deposit
    // (overrides.depositPercent, e.g. a future "New sale" deposit field) always wins and is never
    // clobbered. Otherwise falls back to effectiveDepositPercent (WP-D1: customer override when
    // set, else the tenant-wide default) — already null-or-positive, so no extra >0 guard is needed
    // here. The deposit is due immediately (depositDueDate = issueDate); the remainder still rides
    // the terms-label dueDate resolved above. computeDepositFields does all the read-time math —
    // nothing derived is stored here. No effective deposit leaves these keys OUT of
    // extraInvoiceData entirely, so the create payload is byte-identical to before this change.
    const depositFields = orderDepositFields(overrides, effectiveDeposit, issueDate);

    const extraInvoiceData: Record<string, any> = {
      ...text, // dueDate, terms, paymentTermsLabel, notes (order-invoice-text.ts)
      issueDate,
      ...depositFields,
      // Carry carrier shipment tracking from the order onto the invoice so the
      // shipment shows on the customer's invoice + PDF.
      ...orderShipmentFields(order),
    };

    // Phase 4 (W4): split by regulated category — one invoice per SEPARATE_INVOICE
    // category + the standard invoice (siblings share invoiceGroupId, numbered
    // base / -R1 / -R2). A single-group order creates exactly one invoice as before.
    const created = await this.createSplitInvoices({
      order,
      remainingItems,
      isTaxExempt: !!customer?.isTaxExempt,
      db,
      tenantId,
      extraInvoiceData,
      savesDraft: order.status === "DRAFT" && overrides?.keepDraft, // no route sends keepDraft
      include: {
        customer: {
          select: { id: true, businessName: true, email: true, phone: true, mobile: true },
        },
        items: true,
        payments: true,
      },
    }).catch(async (e) => {
      throw txClient ? e : await billedMeanwhile(this.prisma, order, e);
    });

    // Issuance at order placement (WP-D1): when the tenant collects a deposit at
    // order placement, the mirror invoice(s) just created above are issued (SENT)
    // right here instead of staying a DRAFT — so the deposit can be recorded right
    // away — while the ORDER stays fully editable until delivery
    // (reconcileOrderDraftInvoice is widened to keep a SENT deposit mirror in
    // lockstep with those edits). Gated on ALL of: this invoice actually carries a
    // deposit (depositFields is only non-empty when one applies — a plain
    // operator-issued invoice is NEVER auto-sent by this), the order hasn't already
    // been delivered (the van/immediate-sale path issues via its own explicit
    // send() in orders.service — this is the deliver-later path only), and the
    // tenant has the collect-at-order flag on. Every row in `created` is a FRESH
    // DRAFT straight out of createSplitInvoices above, so this only ever runs on
    // the create path — a reconcile/rebuild updates existing rows in place and
    // never reaches this code. `send()` (not sendEmail()) flips DRAFT → SENT
    // without emailing anyone — the same "issue without notifying" precedent the
    // van-sale flow already relies on.
    //
    // S6 — `!txClient`: this method also runs INSIDE a caller's transaction (the
    // `txClient` param, e.g. recordDeliveryPaymentInTx's delivery tx). `send()` runs
    // on `this.prisma.forTenant()` and opens its OWN transaction — a SEPARATE
    // connection that cannot see the caller's uncommitted rows, so sending the
    // invoice we just created inside that tx would either 404 (findOneOrThrow) or
    // block until the outer tx times out. Issuance is therefore create-path-only
    // (no caller tx); every in-transaction caller is a delivery-time path, where the
    // order is DELIVERED and the gate below excludes it anyway.
    //
    // S1 — `created.length === 1`: a regulated SEPARATE_INVOICE order splits into
    // base + -R# siblings, and every sibling-aware rebuild path
    // (reconcileSplitOrderDrafts / reconcileOrderDeliveredInvoices) only ever
    // rebuilds open DRAFTs. Issuing the siblings here would freeze them against
    // later order edits. DELIBERATE LIMITATION: a split order keeps DRAFT mirrors
    // and collects its deposit the normal way (after delivery).
    if (
      !txClient &&
      !overrides?.keepDraft &&
      created.length === 1 &&
      depositFields.depositPercent != null &&
      !isPostDeliveryOrderStatus(order.status) &&
      (await this.systemConfig.get("invoice.depositCollectAtOrder")) === "true" &&
      !(await hasOpenReviewBlock(this.prisma.forTenant(), order.id)) // SA-1124 PR-1b: a flagged order stays DRAFT
    ) {
      const issued: any[] = [];
      for (const inv of created) {
        // assertOrderInvoiceUnlocked normally refuses to send an order-linked DRAFT
        // before its order is delivered (the pending-mirror lock) — allowPreDelivery
        // is the narrow, send()-only escape hatch for exactly this feature: a
        // deposit mirror is MEANT to be sendable pre-delivery. It does not relax
        // update()'s separate "only DRAFT invoices can be edited" rule, so hand-editing
        // stays blocked — the order remains the only edit surface, as designed.
        // Row 466: the invoice is committed; a send failure carries its id and the order's.
        issued.push(
          await sendAfterCommit({ invoiceId: inv.id, orderId: order.id }, () =>
            this.send(inv.id, { allowPreDelivery: true }),
          ),
        );
      }
      return issued;
    }

    return created;
  }

  /**
   * Shared per-line invoice-item shape built from an order line, billing `billQty`
   * pieces of it. Reused by createInvoiceFromOrder, reconcileOrderDraftInvoice and
   * createPartialFromOrder so the invoice line NEVER drifts from the order line.
   *
   * COPY, DON'T RECOMPUTE. The order line already holds the agreed money
   * (`li.subtotal`) and the canonical box/piece denomination (`li.boxes` null ⇒
   * `qty` is in SELLING UNITS, not pieces). Re-deriving either from the billed qty
   * and the LIVE product.unitsPerBox is what let an invoice diverge from its order
   * (a packaging change re-priced past lines; the per-box price showed as the line
   * total). So:
   *   - Money comes from the STORED subtotal, never `computeLineSubtotal(live upb)`.
   *   - The box/piece split is only derived for lines that were themselves stored
   *     with a split (`li.boxes != null`); selling-unit lines keep `boxes = null`.
   *   - `unitsPerBox` is snapshotted so any later recompute (edit form, PDF) uses
   *     the sale-time box size, not the live product.
   *
   * Partial billing uses telescoping cumulative rounding keyed on
   * `opts.priorBilledQty` (the qty already billed by surviving invoices): each
   * bill's subtotal = round(S · (prior+bill)/Q) − round(S · prior/Q). This sums to
   * exactly `S` once the line is fully billed (no per-partial cent drift) and, for
   * a full bill from scratch (prior 0, bill = qty), copies `S` verbatim. On a
   * BUY_N_GET_M line the cumulative key is the PAID qty (raw minus the free units'
   * worth) so the prorated money agrees with the partial's whole-unit free
   * allocation — see the comment at the proration itself.
   */
  private buildInvoiceItemData(li: any, billQty: number, tenantId: string | null, opts?: BillOpts) {
    const orderQty = Number(li.qty) || 0;
    const storedSubtotal = li.subtotal != null ? Number(li.subtotal) : null;
    const unitPrice = Number(li.unitPrice);
    const unitsPerBox = billPackOf(li, opts?.priorPack, li.product?.unitsPerBox); // a unit line's OWN pack wins (SA-178)
    const isBoxSplit = li.boxes != null; // stored WITH a box/piece split
    assertIntegerPieces(li, billQty, unitsPerBox); // B652: no fractional pieces on a boxed line

    // Box/piece split for DISPLAY only (money is the stored subtotal). Selling-unit
    // and non-boxed lines keep boxes/pieces null so `qty` stays in whatever unit the
    // order line used — never re-interpreted as pieces.
    const split = isBoxSplit
      ? normalizeBoxesPieces({ qty: billQty, unitsPerBox })
      : { qty: billQty, boxes: null as number | null, pieces: null as number | null };

    const prior = Math.max(0, Number(opts?.priorBilledQty ?? 0));

    // BUY_N_GET_M: the order line's free-unit snapshot travels onto the invoice
    // line, allocated across partials by a CUMULATIVE floor (so Σ(partials) == the
    // order line's free units and a full bill copies it verbatim). The snapshot is
    // what keeps a later DRAFT edit from re-pricing the line to full.
    const storedFreeUnits = Math.max(0, Math.trunc(Number(li.promoFreeUnits ?? 0) || 0));
    const hasFreeUnits = storedFreeUnits > 0 && orderQty > 0;
    // A free unit is a whole SELLING unit: `unitsPerBox` pieces on a box-split line,
    // one qty unit on a selling-unit line.
    const freeUnitSize = isBoxSplit && unitsPerBox > 0 ? unitsPerBox : 1;
    const freeUnitsThrough = (cumQty: number) =>
      Math.min(storedFreeUnits, Math.floor((storedFreeUnits * Math.max(0, cumQty)) / orderQty));
    const promoFreeUnits = !hasFreeUnits
      ? storedFreeUnits
      : freeUnitsThrough(prior + billQty) - freeUnitsThrough(prior);

    // Free units are WHOLE units while the qty axis is pieces, so a subtotal prorated
    // over the raw qty disagrees with the floored free-unit allocation by up to one
    // unit price on a partial — and `update()` re-prices a DRAFT from the stored
    // `promoFreeUnits`, so a no-op re-save would move the money. Prorate over the PAID
    // quantity instead (raw minus the free units' worth): the stored subtotal then
    // equals `computeLineSubtotal(split, promoFreeUnits)` and the round-trip is
    // money-preserving, while Σ(partials) is still exactly the stored subtotal
    // (paid(0) = 0, paid(orderQty) = paidQty). Non-BOGO lines are untouched.
    const paidQty = orderQty - storedFreeUnits * freeUnitSize;
    const onPaidBasis = hasFreeUnits && paidQty > 0;
    const basisQty = onPaidBasis ? paidQty : orderQty;
    const billedThrough = (cumQty: number) =>
      onPaidBasis ? cumQty - freeUnitsThrough(cumQty) * freeUnitSize : cumQty;

    const share = billShare(li, billQty, opts); // W-3647
    const goods = share.goods;
    let subtotal: number;
    if (storedSubtotal == null || orderQty <= 0) {
      // Legacy/degenerate line with no stored money: fall back to the shared helper
      // using the STORED split (never a live re-split).
      subtotal = computeLineSubtotal({
        unitPrice,
        qty: split.qty,
        boxes: split.boxes,
        pieces: split.pieces,
        unitsPerBox,
        freeUnits: promoFreeUnits,
      });
    } else {
      // Telescoping cumulative rounding — exact and drift-free across partials.
      // F04/REG-B50 oracle-cap check (this lane): CAP each point at basisQty.
      // With freeUnitSize > 1 the floored free-unit allocation (freeUnitsThrough)
      // lands only near 100% delivered, so an uncapped billedThrough can exceed
      // basisQty for a cumQty still short of orderQty — e.g. 2 free boxes of 8
      // (unitsPerBox 6): at cumQty = 47 of 48, freeUnitsThrough floors to 1 (not
      // yet 2), so billedThrough = 47 − 6 = 41 > basisQty 36, and an uncapped
      // partial would bill 41/36 of the line — MORE than its whole agreed
      // subtotal. `prorateLineSubtotal` in the web/mobile pricing.ts mirrors
      // already carry this cap (F04); the reference oracle here did not.
      // Unreachable at freeUnitSize 1 (billedThrough ≤ cumQty ≤ orderQty =
      // basisQty then); a full bill (prior 0, billQty orderQty) still copies the
      // stored subtotal back verbatim since billedThrough(orderQty) === basisQty.
      subtotal = roundMoney(
        roundMoney((goods * Math.min(billedThrough(prior + billQty), basisQty)) / basisQty) -
          roundMoney((goods * Math.min(billedThrough(prior), basisQty)) / basisQty),
      );
    }

    // RF-4: prorate the line's snapshotted category tax the SAME telescoping way as
    // the subtotal, so a partial / delivered-basis bill collects only its share and
    // Σ(partials) == the order line's full category tax. A full bill from scratch
    // (prior 0, billQty = orderQty) copies the stored amount verbatim. SA-816: non-finite = 400.
    const storedCategoryTax = finiteStoredLevy(li, "Order line category tax");
    const categoryTaxAmount =
      storedCategoryTax === 0 || orderQty <= 0
        ? storedCategoryTax
        : roundMoney(
            roundMoney((storedCategoryTax * (prior + billQty)) / orderQty) -
              roundMoney((storedCategoryTax * prior) / orderQty),
          );

    // #2230: the fields name the line and its id in the 409 / the Sentry report; the call is unchanged.
    const named = { id: li.id, orderItemId: li.id, description: li.product?.name ?? li.name };
    assertUnitLineSplit(
      { ...split, unitLabel: li.unitLabel, unitsPerBox, productId: li.productId, ...named },
      "buildInvoiceItemData",
    );
    return {
      // Catalog lines use the product's display name ("<Family> - <Variant>"); unlisted lines carry a free-text `name`.
      description: orderLineInvoiceDescription(li),
      productId: li.productId,
      // Provenance back to the source order line (null for freeform lines).
      orderItemId: li.id ?? null,
      unitLabel: li.unitLabel ?? null, // units_v1: the unit travels with the line
      qty: split.qty,
      boxes: split.boxes,
      pieces: split.pieces,
      unitsPerBox: unitsPerBox > 0 ? unitsPerBox : null,
      promoFreeUnits: promoFreeUnits > 0 ? promoFreeUnits : null,
      // MSRP snapshot — set below by the caller's applyMsrpSnapshots (null when
      // flag.msrp is off for the tenant).
      msrp: null as number | null,
      pricedAt: pricedAtOf(li), // W-3965: a bill is no new price
      notes: li.notes ?? null, // the per-line note, verbatim from the order line (buyer-visible)
      unitPrice,
      // `unitPrice` is ALREADY the net (post-override) price: the order stores the override as a reduced unitPrice
      // plus `originalPrice` for the strikethrough. Re-deriving a `discount` from originalPrice double-counts it:
      // every invoice consumer computes `computeLineSubtotal(unitPrice) - discount`, so {unitPrice 90, discount 10}
      // would bill 80 for a 100→90 override. W-3647: a bill of the whole line records the line's discount (`less`).
      ...share.less(subtotal),
      originalPrice: li.originalPrice != null ? Number(li.originalPrice) : null,
      priceType: li.priceType ?? "STANDARD",
      overrideReason: li.overrideReason ?? null, // H3b: verbatim with the override price; STAFF-ONLY
      overriddenBy: li.overriddenBy ?? null, // (never on the buyer portal nor the customer PDF)
      // B294: placeholder — this builder has no order-level context (isTaxExempt,
      // order.tax/order.subtotal), so every caller MUST overwrite this via
      // `applyOrderDerivedTaxRate(itemsData, order, isTaxExempt)` right after
      // calling buildInvoiceItemData. Leaving it at 0 here (as before B294) let
      // applyPriceAdjustment's `Σ li.subtotal * li.taxRate` recompute silently
      // zero the regular tax on any order-derived invoice.
      taxRate: 0,
      // Phase 4 (W4): carry the line's regulated category onto the invoice line so the split can group by it
      // and reporting/ledger can read it. B297 row 373 (SA-734r2 r-note 8): the order line's own snapshot,
      // VERBATIM. An uncategorised line stays uncategorised (with its stored levy), whatever its product's
      // category is now: the copier never re-files a line under the live product. (A pre-snapshot line is
      // therefore invoiced as the order recorded it; no backfill of OrderItem categories exists today.)
      trackedCategoryId: li.trackedCategoryId ?? null,
      // RF-3: reporting-only subcategory snapshot, mirroring trackedCategoryId (verbatim, never the product's).
      trackedSubcategoryId: li.trackedSubcategoryId ?? null,
      productCategoryLabel: grouping.productCategoryLabelOf(li), // W-1485: frozen at line creation
      categoryTaxAmount,
      categoryTaxType: li.categoryTaxType ?? null, // B297: COPY verbatim, never a live fallback.
      categoryTaxRate: li.categoryTaxRate != null ? Number(li.categoryTaxRate) : null,
      categoryPriceIncludesTax: li.categoryPriceIncludesTax ?? null,
      restrictionOverrideReason: li.restrictionOverrideReason ?? null, // row 510: the staff override travels
      restrictionOverrideBy: li.restrictionOverrideBy ?? null,
      restrictionOverrideAt: li.restrictionOverrideAt ?? null,
      restrictionOverrideRuleIds: li.restrictionOverrideRuleIds ?? [],
      ...(tenantId ? { tenantId } : {}),
      // #2717 M3: FIXED provenance + frozen component rows for THIS bill; {} on a plain line.
      ...invoiceCompositionFields(li, billQty, prior, subtotal, tenantId),
    };
  }

  /** Phase 4 (W4): the invoice groups of an order's billable lines (body: invoice-line-groups.ts). */
  private groupOrderLinesForInvoicing<T extends { li: any; remainingQty: number }>(
    items: T[],
    db: any,
  ) {
    return groupOrderLinesForInvoicing(items, db, (m) => this.logger.warn(m));
  }

  /**
   * Phase 4 (W4): build + create the (possibly split) invoices for an order.
   * One invoice per SEPARATE_INVOICE category + one standard invoice; siblings
   * share an `invoiceGroupId` and are numbered base / base-R1 / base-R2…. Returns
   * every created invoice. For a single-group order this creates exactly one
   * invoice with `invoiceGroupId=null` (identical to pre-W4).
   *
   * Money: each group's subtotal is the sum of its line subtotals; the order's
   * regular tax is allocated proportionally by subtotal with the LARGEST group
   * absorbing the rounding remainder, so Σ(group regular tax) == the single-invoice
   * tax exactly. RF-4: the per-line category (regulated) tax is summed per group and
   * added on top — because every order line lands in exactly one group, Σ(group
   * category tax) == the order's category tax, so Σ(sibling total) == the order total
   * (subtotal + regular tax + category tax) to the cent. A tax-exempt customer owes
   * $0 of BOTH taxes (foldCategoryTax zeroes the per-line snapshots too).
   */
  private async createSplitInvoices(params: {
    order: any;
    remainingItems: Array<{ li: any; remainingQty: number }>;
    isTaxExempt: boolean;
    db: any;
    tenantId: string | null;
    extraInvoiceData: Record<string, any>;
    include: any;
    planOnly?: boolean; // W-2667: the invoices it would create, nothing judged or written
    savesDraft?: boolean; // W-3776: the draft of a New sale, no sale until its promote
    planned?: ReadonlyArray<PlannedInvoice>; // W-3086: the order's drafts as that plan leaves them
  }): Promise<any[]> {
    const { order, remainingItems, isTaxExempt, db, tenantId, extraInvoiceData, include } = params;

    // F2: billing a DRAFT order SELLS its lines. Refuse a banned one (the standard 409) BEFORE the
    // license guard, the split flag + its audit, the number reservation and the deposit-mirror send.
    const productIds = remainingItems.map(({ li }: any) => li.productId);
    const judged = params.planOnly
      ? undefined!
      : await judgeDraftOrderSale(this, tenantId, order, productIds);

    // W6b backstop: re-run the license guard at invoice time, before any invoice row. Catches a regulated line added
    // after the create-time guard (buyer merge) or a license EXPIRED since. Category: the line snapshot or, for this
    // GUARD only, the live product. orderId: ORDER-scoped §8 overrides. A saved draft sale is asked at its promote.
    const lines = remainingItems.map(({ li }) => ({
      trackedCategoryId: li.trackedCategoryId ?? li.product?.trackedCategoryId ?? null,
    }));
    const { id: orderId, customerId } = order;
    if (!params.planOnly && !params.savesDraft)
      await this.authGuard.assertAuthorizedOrThrow({ customerId, lines, orderId });

    const groups = await this.groupOrderLinesForInvoicing(remainingItems, db);

    // F-05 #2093: flag (never block) + ONE audit row outside any tx; children inherit the flags.
    const sold = { tenantId, order, remainingItems };
    const flagged = params.planOnly
      ? []
      : await flagSplitRestrictedLines(this.sellingRestrictions, this.prisma, this.logger, sold);

    const groupData = groups.map((g) => {
      const pids = new Set(g.items.map(({ li }: any) => li.productId));
      const itemsData = g.items.map(({ li, remainingQty }: any) =>
        // B760: remainingQty = min(qty, delivered basis) − invoicedQty, so prior + bill
        // reaches the billable qty; for an undelivered/fully delivered line that is the full
        // line and the stored subtotal is copied exactly (telescoping rounding in
        // buildInvoiceItemData).
        this.buildInvoiceItemData(li, remainingQty, tenantId, {
          priorBilledQty: Number(li.invoicedQty ?? 0),
        }),
      );
      stampFromOrder(itemsData, order.lineItems); // W-1187: each sibling lists its lines in the order's order
      // B294: stamp the order's effective regular-tax rate onto every line so a
      // later applyPriceAdjustment recompute (Σ li.subtotal * li.taxRate) reproduces
      // this group's regular tax instead of the previous hardcoded 0.
      applyOrderDerivedTaxRate(itemsData, order, isTaxExempt, discountModeOf(order)); // SA-1141 R4: the ORDER's mode
      const subtotal = roundMoney(itemsData.reduce((s: number, it: any) => s + it.subtotal, 0));
      // RF-4: Σ the per-line category tax for this group (0 when the customer is
      // tax-exempt — foldCategoryTax also zeroes the per-line snapshots then).
      const categoryTax = foldCategoryTax(itemsData, isTaxExempt);
      return {
        g,
        itemsData,
        subtotal,
        categoryTax,
        discount: 0,
        taxAmount: 0,
        shippingFee: 0,
        total: 0,
        restrictedLines: flagged.filter((f) => pids.has(f.productId)),
      };
    });
    // Snapshot MSRP on every group's lines (each sibling invoice bills the same
    // customer, so one map lookup set per group).
    for (const gd of groupData) {
      await this.applyMsrpSnapshots(db, order.customerId, gd.itemsData);
    }

    // W-3086: the order's discount, regular tax and fee, read under the order's lock: what its other invoices left of them.
    // The WHOLE remaining fee rides on the largest-subtotal group, never prorated, so Σ(sibling totals) is the order total.
    const price = async (reader: any) => {
      const parts = groupData.map((gd) => ({
        goods: gd.subtotal,
        qty: new Map<string, number>(gd.g.items.map((x: any) => [x.li.id, x.remainingQty])),
      }));
      const share = await orderDiscountShare(reader, order, parts, params.planned);
      const goods = parts.map((p) => p.goods);
      const taxes = allocateOrderRegularTax(share.taxed, goods, isTaxExempt);
      const fee = await shippingLeft(reader, order, []);
      const feeIdx = goods.indexOf(Math.max(...goods));
      groupData.forEach((gd, i) => {
        gd.shippingFee = i === feeIdx ? fee : 0;
        gd.discount = share.discounts[i];
        gd.taxAmount = partTax(order, gd.itemsData, {
          tax: taxes[i] + gd.categoryTax,
          discount: gd.discount,
          isTaxExempt,
          siblings: share.siblings,
        });
        gd.total = roundMoney(gd.subtotal + gd.taxAmount + gd.shippingFee - gd.discount);
      });
      return groupData;
    };
    if (params.planOnly) return price(db);

    const multi = groupData.length > 1;
    const invoiceGroupId = multi ? randomUUID() : null;

    // Create every sibling invoice + its ledger rows + the invoicedQty bumps
    // ATOMICALLY. A mid-batch failure (e.g. a ledger write on invoice 2) must not
    // leave invoice 1 committed while invoicedQty stays un-bumped — a retry would
    // then double-invoice. When a caller already passed a tx (txClient) we run
    // inline (already inside their transaction); otherwise we open one.
    // B100/F16b: ONE base number for the whole group. WHERE it is reserved depends on
    // whether a caller already handed us their transaction (fix-round-2b.md D7):
    //  - office paths (`db === this.prisma`, incl. the fire-and-forget one): reserved
    //    HERE, before `tenantTransaction` opens below, in reserveNext's own short
    //    transaction — so this file's transaction never holds the NumberingSequence
    //    row lock and never needs a second pooled connection while holding one
    //    (fix-round-2.md D1). A failure below leaves a gap in the series.
    //  - delivery path (`db` IS the caller's tx — routes stop completion →
    //    recordDeliveryPaymentInTx → createInvoiceFromOrder(orderId, tx)): reserved
    //    INSIDE runCreation, on that same client. Hoisting a standalone reservation
    //    there would open a second transaction while the routes tx holds OrderItem
    //    locks (pool starvation, REG-B100-C); reserving on `db` instead opens nothing
    //    and merely holds the counter row until the routes tx commits — no cycle,
    //    because the office paths above hold no other lock while holding the counter.
    // tenantId is passed explicitly: the fire-and-forget path
    // (createInvoiceFromOrderWithTenant) has no request-context tenant.
    // W-1485: once, for every sibling, always where { tenantId, key }. No tenant at all refuses (coded), never a fallback.
    const seededGrouping = await grouping.seedLineGrouping(
      grouping.configReaderOf(this.prisma, tenantId),
    );
    const callerTx = db === this.prisma ? null : db;
    // A later invoice of an order takes `<root>-<n>` and reserves nothing (split-number.ts): read first so a split never burns a base.
    const hoistedBaseNumber =
      callerTx || (await nextSplitNumber(this.prisma, tenantId, order.id))
        ? null
        : await this.generateInvoiceNumber(tenantId ?? undefined);
    const runCreation = async (tx: any): Promise<any[]> => {
      if (!callerTx) await lockOrderRow(tx, tenantId, order.id); // SA-706: before the first insert
      const ids = remainingItems.map(({ li }: any) => li.id); // F2b: re-judge before the first insert
      await rejudgeDraftOrderInTx(tx, tenantId, order, ids, judged);
      await price(tx);
      // Right before the first insert — never above the caller's transaction.
      const baseNumber =
        (await nextSplitNumber(tx, tenantId, order.id)) ??
        hoistedBaseNumber ??
        (await this.generateInvoiceNumber(tenantId ?? undefined, tx));
      const out: any[] = [];
      for (let i = 0; i < groupData.length; i++) {
        const gd = groupData[i];
        const invoiceNumber = i === 0 ? baseNumber : `${baseNumber}-R${i}`;
        const inv = await tx.invoice.create({
          data: {
            invoiceNumber,
            customerId: order.customerId,
            orderId: order.id,
            status: InvoiceStatus.DRAFT,
            subtotal: gd.subtotal,
            taxAmount: gd.taxAmount,
            discount: gd.discount,
            shippingFee: gd.shippingFee,
            total: gd.total,
            ...(invoiceGroupId ? { invoiceGroupId } : {}),
            ...extraInvoiceData,
            lineGrouping: seededGrouping, // after the spread: nothing can override the frozen mode
            items: { create: gd.itemsData },
            ...(tenantId ? { tenantId } : {}),
          },
          include,
        });
        if (!inv) throw splitInvoiceRetry(); // #2662: stop before anything reads or flags it
        (inv as any).restrictedLines = gd.restrictedLines; // F-05 #2093: children inherit the flag
        out.push(inv);
        // W5: write the regulated-sales ledger from this invoice's regulated lines
        // (built off the created items, so invoiceItemId is real). orderItemId
        // provenance now flows through from the invoice item's stored order-line link.
        const packMap = await packAtSaleByProduct(tx, inv.items ?? []);
        await this.ledger.writeSaleEntries({
          tenantId,
          orderId: order.id,
          invoiceId: inv.id,
          soldAt: inv.issueDate ?? new Date(),
          lines: toSaleLedgerLines(inv.items ?? [], packMap),
          db: tx,
          lockedPeriod: "BOOK_CURRENT", // W-965: the date is the order's (inherited), a locked month books now
        });
      }
      // Bump invoicedQty once per order item (each belongs to exactly one group). #2612 / SA-523:
      // a CAS on the values read, so a concurrent split or partial is a 409, never an over-bill.
      await bumpInvoicedQtyCas(
        tx,
        remainingItems.map(({ li, remainingQty }) => ({ orderItemId: li.id, qty: remainingQty })),
        new Map(remainingItems.map(({ li }) => [li.id, li])),
      );
      // Apply any order-selected credit notes to the freshly created invoice(s).
      // Pass the effective tenantId explicitly: this runs on an unwrapped tx in the
      // fire-and-forget path (createInvoiceFromOrderWithTenant), where the tenant
      // proxy can't inject it and the credit payment would be tenant-orphaned.
      await this.creditNotes.settleOrderCreditsInTx(tx, order.id, SYSTEM_RECORDER, tenantId);
      return out;
    };

    try {
      return db === this.prisma
        ? await this.prisma.tenantTransaction(runCreation)
        : await runCreation(db);
    } catch (err: any) {
      if (err?.code === "P2002")
        throw new ConflictException("Invoice number conflict — please retry.");
      if (isTxTimeout(err)) throw splitInvoiceRetry(); // #2662: rolled back — a retryable 503
      throw err;
    }
  }

  /**
   * B306: reverse every `RUN:<runId>:STOP:<stopId>`-tagged AdvancePayment for a
   * stop, INSIDE the caller's own transaction. Extracted from voidPayment's
   * reversal loop so reopenStop (routes.service.ts) can reverse a
   * zero-payable-invoice completion's advance too — that path books the WHOLE
   * at-door amount as an AdvancePayment with no InvoicePayment row at all, so
   * voidPayment (which reverses only when a confirmed InvoicePayment is
   * voided) never runs for it. Throws BadRequestException (message matches
   * /advance.*applied/i) if any matching advance was already applied
   * elsewhere (balance != amount) — same guard voidPayment always had — or
   * changed between the read and the write (W-1554: a conditional write).
   * Returns the number of advances reversed.
   */
  async reverseRunAdvancesInTx(
    tx: any,
    args: { runId: string | null | undefined; stopId: string; reason: string },
  ): Promise<number> {
    const { runId, stopId, reason } = args;
    // An order with a null routeRunId must not build a `RUN:null:…` reference
    // and query for it.
    if (!runId) return 0;

    const advances = await tx.advancePayment.findMany({
      where: { reference: `RUN:${runId}:STOP:${stopId}`, sourcePaymentId: null }, // W-1899: a linked advance follows its rows
    });
    // R-1311: typed, so the screen says it in plain words; the status stays 400.
    const applied = (id: string) =>
      new BadRequestException({
        code: API_ERROR_CODES.RUN_ADVANCE_ALREADY_APPLIED,
        message: `The at-door over-collection advance ${id} has already been applied. Release its applications first, then try again.`,
      });
    for (const a of advances) {
      if (Number(a.balance) !== Number(a.amount)) throw applied(a.id);
      // W-1554 (SA-1552): the read above takes no lock, so an advance apply (a relative decrement,
      // customers.service) can commit between it and this write. The write is conditional on the
      // balance and reference just read: the UPDATE takes the row lock and, at READ COMMITTED,
      // re-checks its WHERE on the row an in-flight writer committed, so a changed advance matches
      // nothing and the reversal is refused instead of zeroing money that was just applied.
      const count = await advWrite.reverseAdvanceBalanceInTx(tx, a, {
        refs: advWrite.runStopRefs(runId, stopId),
      });
      if (count !== 1) throw applied(a.id);
      // The note is appended to the row as it is NOW, never rebuilt from the unlocked read above: this tx
      // holds the row lock since the write, so a note committed meanwhile is kept.
      const current = await tx.advancePayment.findUnique({
        where: { id: a.id },
        select: { notes: true },
      });
      const line = `REVERSED ${new Date().toISOString()}: ${reason}`;
      await tx.advancePayment.update({
        where: { id: a.id },
        data: { notes: current?.notes ? `${current.notes}\n${line}` : line },
      });
    }
    return advances.length;
  }

  /** B1659 PR-C1: the one copier, MSRP stamp, ledger funnel, back-sync and credit settle Update from order reuses. */
  fromOrderDeps(): UpdateFromOrderDeps {
    const t = this.prisma.getTenantId();
    return {
      assertRewriteAllowed: (db, invoice) => unitAware.assertInvoiceRewriteAllowed(db, invoice),
      build: (li, qty, o) => this.buildInvoiceItemData(li, qty, t, o),
      msrp: (db, customerId, items) => this.applyMsrpSnapshots(db, customerId, items),
      ledger: (id, orderId, items, db) => this.resyncInvoiceLedger(id, orderId, items, db),
      backSync: (orderId, tx, actor) => this.recomputeOrderFromInvoices(orderId, tx, actor),
      settleCredits: (tx, orderId) =>
        this.creditNotes.settleOrderCreditsInTx(tx, orderId, SYSTEM_RECORDER, t),
    };
  }

  /** The order's single open "pending mirror" draft, or null. */
  async findOpenOrderDraft(orderId: string, tx?: any) {
    const db = tx ?? this.prisma.forTenant();
    return db.invoice.findFirst({
      where: { orderId, status: InvoiceStatus.DRAFT, deliveryBatchId: null },
      orderBy: { createdAt: "asc" },
    });
  }

  /**
   * Re-sync the order's open pending-mirror draft to the order. No-op (returns
   * null) when the order has no open draft.
   *  - basis "order"     → mirror the full (non-cancelled) order line items.
   *  - basis "delivered" → bill only the delivered quantity per line, from the
   *    evidence-keyed basis (SA-113a, delivered-basis-by-line.ts deliveredQtyFromBasis:
   *    a line's own rows win; a line with none falls back to the legacy
   *    OrderItem.deliveredQty column, SA-345a) — so it's idempotent across batches and
   *    excludes refused/zero lines.
   * Keeps the invoice DRAFT, rebuilds its items, recomputes totals (proportional
   * tax-exempt-aware), and RESETS each OrderItem.invoicedQty to exactly the qty
   * this draft now bills (0 for unbilled lines) — the draft is the order's sole
   * consumer, so set-not-increment stays correct on repeat. SA-681: only when it IS the order's
   * sole non-void invoice, else "partials" (untouched); `shortDraftIsPartial` adds a lone short draft.
   *
   * SIBLING-AWARE for splits: a regulated SEPARATE_INVOICE order has base + -R# open
   * drafts. `reconcileSplitOrderDrafts` rebuilds each from its OWN category group so the
   * base never folds in a sibling's line (which would double-bill). It only handles a
   * clean split; a single-group order (or any unclean case) falls through to the legacy
   * single-draft rebuild below, byte-identical to before.
   *
   * WP-D1 widening: a plain pending mirror is always an open DRAFT, but a
   * deposit-collect-at-order mirror is issued (SENT) at placement — it has no open
   * draft to find, yet the ORDER is still its edit surface (update() refuses to
   * hand-edit a non-DRAFT invoice), so an order edit needs this reconcile just the
   * same. When there's no open draft, ALSO reconcile an order-linked invoice that is
   * the order's ONLY non-void invoice, carries a deposit (`depositPercent != null` —
   * a plain operator-issued SENT invoice is NEVER touched by this), is in a status a
   * deposit mirror can realistically be in (DEPOSIT_MIRROR_STATUSES; PAID only with
   * `paidDeposit`), and whose
   * order hasn't reached DELIVERED/CANCELLED (post-delivery edits are
   * resyncOrderInvoicesForEdit's job instead). Requiring it to be the order's sole
   * invoice keeps this OUT of split/partial territory — never fold every order line
   * onto just one of several sibling/partial invoices.
   */
  async reconcileOrderDraftInvoice(orderId: string, opts: drafts.DraftReconcileOpts) {
    // SA-760 R-1: always in a tx, Order -> Invoices locked before the sole-draft check is re-read.
    return inOrderBillingTxAfter(this.prisma, opts.tx, opts.after, orderId, (tx, after) =>
      owed
        .rebuildOwed(tx, this.prisma.getTenantId(), orderId, opts, this.featureConfig, (o) =>
          this.reconcileOrderDraftInvoiceLocked(orderId, { ...opts, tx, after, ...o }),
        )
        .then((out) => settleOrderCents(tx, orderId, out, opts.follows)),
    );
  }

  private followDeps(): FollowDeps {
    return {
      buildItem: (li, qty, tenantId, o) => this.buildInvoiceItemData(li, qty, tenantId, o),
      taxRateOf: (order, exempt, base) => orderDerivedTaxRate(order, exempt, base),
      applyMsrp: (db, customerId, items) => this.applyMsrpSnapshots(db, customerId, items),
      tenantId: this.prisma.getTenantId(),
    };
  }

  /**
   * SA-760 Q-760-1: DRAFT partials follow a staff order edit's PRICE changes; issued partials never do and are
   * returned. R-1 lock order. B1461: the ledger funnel is bound HERE, under the locks, for the apply only.
   */
  async followPartialPrices(...args: FollowArgs) {
    const [orderId, tx, drop, unbilled, only] = args;
    if (!tx && !(await hasLiveOrderInvoice(this.prisma.forTenant(), orderId))) return noFollow();
    return inOrderBillingTx(this.prisma, tx, orderId, (db) =>
      applyPartialPriceFollow(
        { ...this.followDeps(), drop, unbilled, only },
        db,
        orderId,
        (id, items) => this.resyncInvoiceLedger(id, orderId, items, db),
      ),
    );
  }

  /**
   * SA-763r P-3: the post-edit total of every invoice the edit will restate, from the writers' own planners
   * (the re-sync builder in plan mode; the DRAFT partials' price-follow plan). Reads on the caller's tx.
   */
  async projectEditedInvoiceTotals(
    tx: any,
    orderId: string,
    scope: OverpayJudgeScope & { typed?: TypedFigures },
  ): Promise<Projected[]> {
    const { typed } = scope;
    if (scope.draft)
      return planOrderDraft(
        {
          ...this.splitDeps(typed),
          findOpenOrderDraft: (id, db) => this.findOpenOrderDraft(id, db),
        },
        orderId,
        tx,
        scope.held,
      );
    if (scope.resync) {
      const opts = { preserveStatus: true, planOnly: true, held: scope.held, typed };
      const planned = await planResync(tx, orderId, scope.written, ({ order, pairs }) =>
        this.rebuildSiblingDrafts(order, pairs, "order", tx, opts),
      );
      if (planned) return planned; // the invoices are restated: the partial follow does not run (the writer's rule)
    }
    if (!scope.partials) return [];
    const follow = await planPartialPriceFollow(this.followDeps(), tx, orderId);
    return follow.drafts.map(followFigures);
  }

  /** W-2667: what the counter hand-over will bill and ask for, planned by the writers it runs. */
  async pickupDue(orderId: string) {
    return pickupDueOf(this.splitDeps(), this.prisma.forTenant(), orderId, (opts) =>
      this.createInvoiceFromOrderWithTenant(orderId, this.prisma.getTenantId(), undefined, opts),
    );
  }

  private splitDeps(typed?: TypedFigures): drafts.SplitReconcileDeps {
    return {
      groupOrderLinesForInvoicing: (items, db) => this.groupOrderLinesForInvoicing(items, db),
      rebuildSiblingDrafts: (order, pairs, basis, db, opts) =>
        this.rebuildSiblingDrafts(order, pairs, basis, db, { typed, ...opts }),
    };
  }

  private async reconcileOrderDraftInvoiceLocked(
    orderId: string,
    opts: drafts.DraftReconcileOpts & { tx: any },
  ) {
    const db = opts.tx;
    const tz = await tenantTimeZone(db, { tenantId: this.prisma.getTenantId() }); // SA-495a: the tenant's due day, once per call
    const split = await drafts.reconcileSplitOrderDrafts(this.splitDeps(), orderId, opts, db);
    if (split) return split;

    const open = await this.findOpenOrderDraft(orderId, db);
    const target = await soleDraftTarget(db, orderId, open, opts.paidDeposit);
    if (!target) return null;
    const { draft, isDepositMirror } = target;
    if (target.partial) return RECONCILE_PARTIALS; // SA-681
    const priorItems = await db.invoiceItem.findMany({
      where: { invoiceId: draft.id },
      // 683 (SA-789 F2): the regulated content too, compared after the re-create below
      select: {
        ...REVISION_SELECT.line, // IF-2b: the mirror's revision row `before` (with productId, qty, subtotal)
        orderItemId: true,
        productCategoryLabel: true, // W-1485: carried onto the rebuilt lines
        unitsPerBox: true,
        trackedCategoryId: true,
        trackedSubcategoryId: true,
        unitLabel: true,
        categoryTaxAmount: true,
      },
    });
    const order = await orderToBill(db, { id: orderId });
    if (!order) return null;
    const priorPackByLine = priorUnitsPerBoxMap(priorItems, order.lineItems);
    const tenantId = this.prisma.getTenantId();
    let { held } = opts;
    if (opts.shortDraftIsPartial && draftBillsLessThanOrder(priorItems, order.lineItems)) {
      held = await finishedCounts(db, order, priorItems, opts.finish); // W-2846
      if (!held) return RECONCILE_PARTIALS; // SA-681: a lone partial (6 of 10), not a mirror of the order
    }

    // SA-113a/B785: "delivered" bills the evidence-keyed basis (DeliveryMutation rows); a line
    // with no row of its own reads the legacy column (SA-345a, deliveredQtyFromBasis's doc).
    const evidenceBasis =
      opts.basis === "delivered" ? await deliveredBasisByLine(db, orderId) : null;
    const billable = order.lineItems
      .map((li: any) => ({
        li,
        billQty: evidenceBasis ? deliveredQtyFromBasis(li, evidenceBasis) : billedCountOf(li, held),
      }))
      .filter((x: any) => x.billQty > 0.001);

    const itemsData = billable.map(({ li, billQty }: any) =>
      this.buildInvoiceItemData(li, billQty, tenantId, {
        priorPack: priorPackByLine.get(li.id),
        invoiceId: draft.id,
      }),
    );
    stampFromOrder(itemsData, order.lineItems); // W-1187: the order's order
    grouping.carryProductCategoryLabels(itemsData, priorItems); // W-1485: a line keeps its label
    await this.applyMsrpSnapshots(db, order.customerId, itemsData);
    const subtotal = roundMoney(itemsData.reduce((s: number, it: any) => s + it.subtotal, 0));

    const customer = await db.customer.findFirst({
      where: { id: order.customerId },
      select: { isTaxExempt: true },
    });
    const isTaxExempt = !!customer?.isTaxExempt;
    // B294: stamp the order's effective regular-tax rate onto every line so a
    // later applyPriceAdjustment recompute reproduces its regular tax instead of 0.
    const discountBase = discountModeOf(order); // SA-1141 R4: the ORDER's mode
    applyOrderDerivedTaxRate(itemsData, order, isTaxExempt, discountBase);
    // RF-4: fold the per-line category tax into the draft's tax (exempt → 0 for both).
    const categoryTax = foldCategoryTax(itemsData, isTaxExempt);
    // Order-driven reconcile: the ORDER owns the fee. Subtract fee dollars already
    // carried by OTHER non-void invoices of this order (split/partial siblings) so
    // Σ(invoice fees) == order.shippingFee stays exact.
    const draftFee = await shippingLeft(db, order, [draft.id]);
    const feeIds = await handFeeIds(db, order, draft); // B1659 PR-K: a hand-added fee on a DRAFT survives
    const nsf = await keptLines(db, draft.id, feeIds, isTaxExempt, discountBase); // #2242: NSF fees survive
    const qty = new Map<string, number>(billable.map((b: any) => [b.li.id, b.billQty]));
    const own = { lines: [...itemsData, ...nsf.keptRows], tax: categoryTax + nsf.keptTax };
    const part = { id: draft.id, draft, goods: subtotal, kept: nsf.keptSubtotal, qty, own };
    const share = await orderDiscountShare(db, order, [part], undefined, opts.unbilled, opts.typed); // W-3086
    const discount = share.discounts[0];
    const taxAmount =
      restatedTaxOf(itemsData, nsf, { discount, isTaxExempt, discountBase }) ??
      rebuiltTaxes(order, [part], share, isTaxExempt)[0];
    const invSubtotal = roundMoney(subtotal + nsf.keptSubtotal);
    const total = roundMoney(invSubtotal - discount + draftFee + taxAmount);
    if (opts.finish && total < 0) return RECONCILE_PARTIALS; // W-2846: the discount is larger than the goods

    // WP-D1: a plain pending-mirror DRAFT keeps forcing DRAFT (byte-identical to
    // before). A deposit mirror already ISSUED (SENT/VIEWED/PARTIAL/OVERDUE) instead
    // re-runs the existing status recompute against its UNTOUCHED payments and the
    // NEW total — so an edit that shrinks the order can correctly land PARTIAL or
    // PAID. If the edit drops the total below what's already been paid,
    // recomputeStatus lands PAID and the balanceDue math (findAll/findOne) floors at
    // 0 — the overpayment is left as it is (a LATER item, not the order cut's path:
    // W-1900 moves a cut's excess to credit only in the restate). depositDueDate/dueDate are never part of this update —
    // they anchor to placement/terms, not to edits, so they're preserved verbatim.
    // F03/R1: CONFIRMED (PAID) payments only.
    const nextStatus = isDepositMirror
      ? statusFromPayments(
          roundMoney(sumConfirmed((draft as any).payments)),
          total,
          (draft as any).dueDate ?? null,
          draft.status,
          tz,
          "NOT_PAID",
        )
      : InvoiceStatus.DRAFT;

    // B1600: the sibling path's kept-line step, so an unchanged line keeps its id and a changed one hands its citations over.
    const createLines = await rebuildKeptItems(db, draft.id, nsf.keepIds, itemsData);
    await restampKeptTail(db, nsf.keptRows, itemsData.length); // W-1187: the kept NSF fee follows the rebuilt lines
    const updated = await db.invoice.update({
      where: { id: draft.id },
      data: {
        subtotal: invSubtotal,
        discount,
        taxAmount,
        shippingFee: draftFee,
        total,
        status: nextStatus,
        ...(draft.status === InvoiceStatus.PAID && nextStatus !== draft.status && { paidAt: null }), // W-3671
        pdfUrl: null,
        items: { create: createLines },
      },
      include: {
        customer: { select: { id: true, businessName: true } },
        items: true,
        payments: true,
      },
    });
    await auditDiscount(db, share.stored[0], updated);
    await shiftDiscount(db, orderId, [draft.id], share.shift);

    // S2: an ISSUED deposit mirror just had its MONEY rewritten, so it must re-sync
    // commission and tell the UI — exactly what rebuildSiblingDrafts does for a
    // preserveStatus rebuild (`nextStatus !== DRAFT` → syncInvoiceCommissionSafe).
    // Without this the agent's accrual keeps pointing at the pre-edit total. A plain
    // pending-mirror DRAFT targets zero commission and emits nothing, exactly as
    // before — this whole block is deposit-mirror-only.
    if (isDepositMirror && nextStatus !== InvoiceStatus.DRAFT) {
      await auditRestatement(db, {
        orderId,
        actor: opts.actor ?? null,
        ...revisionSides(draft, priorItems, updated), // IF-2b: full before/after values
        linesChanged: countLinesChanged(priorItems, itemsData),
        paid: splitConfirmed((draft as any).payments).cash, // external money only
      });
      await this.commissionEngine.syncInvoiceCommissionSafe(draft.id, db);
      const gateway = gatewayFor(opts.tx, opts.after, this.gateway, "reconcileOrderDraftInvoice");
      gateway.emitInvoiceUpdated(this.prisma.getTenantId(), {
        invoiceId: updated.id,
        invoiceNumber: updated.invoiceNumber,
        customerId: updated.customerId,
        status: nextStatus,
        total,
      });
    }

    // 683 (SA-789 F2, SA-896): this rebuild re-created every item. The draft is the order's SOLE non-void invoice here (the
    // SA-681 fence above: a split or a sibling never reaches this point), so a resync cannot double-count. Regulated content
    // unchanged → no ledger write (the rotated ids resolve through the order line, F1). Changed → the same reverse-and-rewrite
    // the sibling-aware path uses (append-only; B297's period rule).
    if (regulatedContentChanged(priorItems, updated.items ?? [])) {
      await this.resyncInvoiceLedger(draft.id, orderId, updated.items ?? [], db);
    }

    // Reset invoicedQty on every order line to exactly what this draft bills.
    const billMap = new Map<string, number>(
      billable.map(({ li, billQty }: any) => [li.id, billQty]),
    );
    const allLines = await db.orderItem.findMany({ where: { orderId }, select: { id: true } });
    for (const ol of allLines) {
      await db.orderItem.update({
        where: { id: ol.id },
        data: { invoicedQty: billMap.get(ol.id) ?? 0, lineDiscount: ended(itemsData, ol.id) },
      });
    }

    return updated;
  }

  /**
   * Delivered-basis reconcile that is SIBLING-AWARE. Where reconcileOrderDraftInvoice
   * rebuilds a SINGLE draft from EVERY order line (group-unaware — unsafe for a split
   * order), this rebuilds EACH of the order's open DRAFT invoices from ONLY its own
   * order lines: the partition createSplitInvoices established, read back via each
   * InvoiceItem.orderItemId provenance. So a regulated SEPARATE_INVOICE order (base +
   * -R# siblings) bills every line on exactly ONE invoice at its delivered qty — no
   * line folds onto the base while a sibling still bills it (no double-bill), and a
   * refused line (delivered 0) bills 0.
   *
   * SAFE only when the open DRAFTs are a CLEAN per-line partition (createSplitInvoices
   * siblings / a lone pending-mirror). It BAILS (returns null, leaving the invoices as
   * created) the moment provenance is not clean — a line shared by two open drafts, or
   * a line also billed by a finalized / delivery-batch invoice. Both are reachable
   * (createPartialFromOrder, or a prior group-unaware basis:"order" reconcile);
   * rebuilding those from a prior of 0 would double- or over-bill, so we prefer the
   * conservative full-qty bill there — NEVER a double.
   *
   * For a single-group order (one draft owning every line) this is byte-identical to
   * reconcileOrderDraftInvoice(basis:"delivered"). Order tax is allocated across the
   * siblings proportionally by delivered subtotal with the largest-subtotal sibling
   * absorbing the rounding remainder (mirrors createSplitInvoices), so on a CLEAN full
   * delivery Σ(sibling total) == order total to the cent. Each line's invoicedQty is
   * reset to what its one sibling now bills (0 for refused) — a plain SET since a line
   * belongs to a single sibling. No-op (null) when the order has no open draft. `onOrder`: the order basis (Undo, undo-draft-rebuild.ts).
   *
   * Re-syncs the regulated-sales ledger to the rebuilt qty via `resyncInvoiceLedger` (the shared rebuildSiblingDrafts core):
   * a short/refused regulated line reports its delivered qty, not the full-order qty createSplitInvoices first wrote.
   */
  async reconcileOrderDeliveredInvoices(orderId: string, tx?: any, onOrder = false) {
    // SA-760 R-1: always in a tx, Order -> Invoices locked before the open drafts are read.
    return inOrderBillingTx(this.prisma, tx, orderId, (t) =>
      this.reconcileOrderDeliveredInvoicesLocked(orderId, t, onOrder),
    );
  }

  private async reconcileOrderDeliveredInvoicesLocked(orderId: string, db: any, onOrder = false) {
    // All the order's live invoices — so we can tell the open pending/sibling DRAFTs
    // (status DRAFT, deliveryBatchId null) apart from finalized or delivery-batch
    // invoices that already bill some of the lines.
    const invoices = await db.invoice.findMany({
      where: { orderId, status: { not: InvoiceStatus.VOID } }, // discount-source: exempt (the ORDER mode is read from the order; this loader only lists drafts and items)
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        status: true,
        deliveryBatchId: true,
        discount: true,
        shippingFee: true,
        items: { select: { ...RESYNC_ITEM_SELECT, productId: true, trackedCategoryId: true } },
      },
    });
    const drafts = invoices.filter(
      (i: any) => i.status === InvoiceStatus.DRAFT && i.deliveryBatchId == null,
    );
    if (drafts.length === 0) return null;

    // Provenance is a clean per-line partition only for createSplitInvoices siblings / a lone mirror.
    // BAIL (leave the invoices as created, never a double) when it is not: an untracked line, a
    // line also billed by a finalized invoice, or a line shared by two open drafts (SA-681).
    const { feeIds, orderRows } = await deliveryKeptRows(db, orderId, invoices); // W-2757
    if (!isCleanDraftPartition(orderRows)) return null;
    const newlyReached = !isCleanDraftPartition(invoices); // W-2757: see keepDraftsIfItWouldStop

    const order = await orderToBill(db, { id: orderId });
    if (!order) return null;

    const rebuild = async () => {
      // Partition the order's lines by WHICH draft already bills them (the invoice item's
      // orderItemId == the createSplitInvoices grouping — clean because the guard above
      // proved no line is shared across drafts or with a finalized invoice), then rebuild
      // each draft from its own lines on the delivered basis.
      const lineById = new Map<string, any>(order.lineItems.map((li: any) => [li.id, li]));
      // SA-1098 A-3: a live line on NO non-void invoice (delivered at 0, so it left its draft) goes back on one first.
      const members = await placeUnbilledLinesFor(db, orderId, {
        invoices,
        drafts,
        lines: order.lineItems,
        quiet: onOrder, // Undo: nothing is delivered, so a line left off is not flagged as a delivered one
        groupLines: (items) => this.groupOrderLinesForInvoicing(items, db),
      });
      const pairs = drafts.map((d: any) => ({
        draft: d,
        lines: (members.get(d.id) ?? []).map((id) => lineById.get(id)).filter(Boolean),
        feeIds,
      }));
      return this.rebuildSiblingDrafts(order, pairs, onOrder ? "order" : "delivered", db);
    };
    if (!newlyReached) return rebuild();
    // One draft can hold two invoice groups (a regulated line landed on it): a line can be left off then too.
    const live = order.lineItems.filter((li: any) => li.status !== "CANCELLED");
    const groups = await this.groupOrderLinesForInvoicing(
      live.map((li: any) => ({ li, remainingQty: 1 })),
      db,
    );
    const parts = Math.max(invoices.length, groups.length);
    return keepDraftsIfItWouldStop(db, { orderId, parts }, rebuild);
  }

  /**
   * B2 / WP-D1 — the delivered-basis rebuild for a deposit mirror that was ISSUED at
   * order placement. Every other delivered-basis path keys off an open DRAFT
   * (findOpenOrderDraft / reconcileOrderDeliveredInvoices), and a deposit mirror has
   * none: it is SENT from the moment the order was placed. Without this, a short or
   * refused delivery left the mirror billing the FULL pre-delivery order — the
   * customer is charged for goods they never received.
   *
   * Fence (mirrors reconcileOrderDraftInvoice's widened branch): the order's SOLE
   * non-void invoice, no deliveryBatchId, `depositPercent != null` (a plain
   * operator-issued invoice is never touched), and a status a live deposit mirror can
   * be in. PAID is included on purpose — a fully-prepaid order that is short-delivered
   * must still be restated to what was delivered; the overpayment is then surfaced by
   * the existing credit-note workflow, exactly as the widened reconcile documents.
   * DRAFT can't reach here (findOpenOrderDraft would have caught it) and WRITTEN_OFF /
   * VOID stay terminal.
   *
   * Being the order's only invoice makes the (invoice → all its order lines) partition
   * trivially clean, so this reuses `rebuildSiblingDrafts` with `preserveStatus: true`
   * — the SAME mechanism resyncOrderInvoicesForEdit uses for an already-issued
   * invoice: payments are untouched, status/balance recompute from them against the
   * new delivered total, the regulated ledger re-syncs, and commission re-syncs.
   * Returns null (no-op) whenever the fence doesn't hold.
   */
  async rebuildIssuedDepositMirrorOnDelivery(orderId: string, db: any): Promise<any[] | null> {
    await withOrderBillingLock(db, this.prisma.getTenantId(), orderId); // SA-760 R-1: caller's tx
    const nonVoid = await db.invoice.findMany({
      where: { orderId, status: { not: InvoiceStatus.VOID } }, // discount-source: exempt (the ORDER mode is read from the order; this loader only reads the mirror rows)
      select: {
        id: true,
        status: true,
        deliveryBatchId: true,
        depositPercent: true,
        ...REVISION_SELECT.header, // IF-2b: the restatement's revision row `before` (+ total, fees, due date)
        items: { select: { ...REVISION_SELECT.line, orderItemId: true, unitsPerBox: true } },
        payments: { select: { amount: true, status: true, method: true } },
      },
    });
    if (nonVoid.length !== 1) return null;
    const mirror = nonVoid[0];
    const rebuildable = [...DEPOSIT_MIRROR_STATUSES, InvoiceStatus.PAID];
    if (
      mirror.deliveryBatchId != null ||
      mirror.depositPercent == null ||
      !rebuildable.includes(mirror.status)
    ) {
      return null;
    }

    const order = await orderToBill(db, { id: orderId });
    if (!order) return null;
    // Keyed on the BILLING MOMENT: an order settled at SHIPMENT (and really shipped) is not restated at DELIVERED.
    if (await settledAtShipment(this.featureConfig, this.prisma.getTenantId(), order)) return null;

    return this.rebuildSiblingDrafts(
      order,
      [{ draft: mirror, lines: order.lineItems }],
      "delivered",
      db,
      { preserveStatus: true },
    );
  }

  /** SALE ledger rows for a just-created manual invoice; create() and duplicate() share this one path. */
  private writeCreatedInvoiceLedger(tx: any, created: any): Promise<void> {
    return writeCreatedInvoiceLedger({ ledger: this.ledger, prisma: this.prisma }, tx, created);
  }

  /**
   * Re-sync the regulated-sales ledger after a reconcile rebuilt ONE draft's items:
   * REVERSE the invoice's prior SALE rows (nets the old qty to 0, booked in the current
   * period per the ledger's never-backdate rule), then write fresh SALE rows from the new
   * items — so a short-picked / edited regulated line reports its RECONCILED qty, not the
   * full-order qty createSplitInvoices first wrote. A no-op for a non-regulated invoice
   * (the ledger service early-returns when there are no SALE rows / no regulated lines).
   *
   * Callers (each under its own locks, pinned by regulated/sa839-ledger-pins.spec.ts):
   * rebuildSiblingDrafts, the legacy single-draft rebuild when its regulated content changed (683: it
   * runs only for the order's SOLE non-void invoice, so no sibling SALE can be double-counted), the
   * DRAFT update, the price re-sync and unvoidInvoice (SA-839 / B706, `restoresVoid`).
   *
   * B297 PR4 (SA-819): the settle's INVOICE_BILLED writes ONLY what changed (`syncInvoiceEntries`: an
   * unchanged, still-same InvoiceItem row writes nothing; a changed line gets a REVERSAL + SALE pair).
   * SA-839 INVOICE_BILLED: it cancels only the sale-record and LEAVES every LIVE return /
   * credit-note reversal standing (a dead one's rows are countered by the settle's sweep first),
   * so a re-reconcile after a received return nets to (delivered − returned), not delivered.
   * Idempotent across repeat re-syncs (a prior re-sync reversal has no returnId, so it's
   * counted; the old line finds 0 remaining and is skipped).
   */
  private async resyncInvoiceLedger(
    invoiceId: string,
    orderId: string | null,
    items: any[],
    db: any,
    opts: { restoresVoid?: boolean } = {},
  ): Promise<RegulatedSettleResult> {
    const packMap = await packAtSaleByProduct(db, items ?? []);
    return this.ledger.settleRegulatedLedger(db, {
      kind: "INVOICE_BILLED",
      invoiceId,
      orderId,
      tenantId: this.prisma.getTenantId(),
      lines: toSaleLedgerLines(items ?? [], packMap),
      restoresVoid: opts.restoresVoid,
    });
  }

  /**
   * Shared sibling-aware rebuild core for reconcileOrderDeliveredInvoices and
   * reconcileOrderDraftInvoice's split path. Rebuilds each (draft, lines) pair from ONLY
   * its own lines at `billQty` (basis "order" → li.qty, "delivered" → the evidence basis,
   * SA-113a; a line with no row of its own reads the legacy column, SA-345a),
   * allocates the order's regular tax across the drafts by subtotal (rounding remainder
   * to the largest, mirroring createSplitInvoices → Σ == the single-invoice tax), keeps
   * each DRAFT, and SETs each line's invoicedQty to what its one draft now bills (each
   * line belongs to exactly one draft). Callers guarantee the pairs are a CLEAN per-line
   * partition of the order (no line on two drafts, none also on a finalized invoice).
   */
  private async rebuildSiblingDrafts(
    order: any,
    pairs: Array<{ draft: any; lines: any[]; feeIds?: string[] }>,
    basis: "order" | "delivered",
    db: any,
    opts?: {
      preserveStatus?: boolean;
      actor?: string | null;
      planOnly?: boolean;
      unbilled?: number;
      sale?: SaleRevision;
      held?: HeldCounts;
      typed?: TypedFigures; // W-3150
    },
  ): Promise<any[]> {
    const tenantId = this.prisma.getTenantId();
    const tz = await tenantTimeZone(db, { tenantId }); // SA-495a: the tenant's due day, once per call
    const customer = await db.customer.findFirst({
      where: { id: order.customerId },
      select: { isTaxExempt: true },
    });
    const isTaxExempt = !!customer?.isTaxExempt;
    // SA-113a/B785: same evidence basis and reader as reconcileOrderDraftInvoice — one
    // derivation. Fetched once per order, not per draft/line.
    const evidenceBasis = basis === "delivered" ? await deliveredBasisByLine(db, order.id) : null;
    const billQtyOf = (li: any) =>
      evidenceBasis ? deliveredQtyFromBasis(li, evidenceBasis) : billedCountOf(li, opts?.held);

    const discountBase = discountModeOf(order); // SA-1141 R4: the ORDER's mode
    const perDraft = pairs.map(({ draft, lines, feeIds }) => {
      const priorPackByLine = priorUnitsPerBoxMap(draft.items ?? [], lines);
      const billable = lines
        .map((li: any) => ({ li, billQty: billQtyOf(li) }))
        .filter((x: any) => x.billQty > 0.001);
      const itemsData = billable.map(({ li, billQty }: any) =>
        this.buildInvoiceItemData(li, billQty, tenantId, {
          priorPack: priorPackByLine.get(li.id),
          invoiceId: draft.id,
        }),
      );
      stampFromOrder(itemsData, order.lineItems); // W-1187: the order's order, per draft
      // B294: stamp the order's effective regular-tax rate onto every line so a
      // later applyPriceAdjustment recompute reproduces this draft's regular tax.
      applyOrderDerivedTaxRate(itemsData, order, isTaxExempt, discountBase);
      const subtotal = roundMoney(itemsData.reduce((s: number, it: any) => s + it.subtotal, 0));
      // RF-4: per-draft category tax (0 + zeroed snapshots when the customer is exempt).
      const categoryTax = foldCategoryTax(itemsData, isTaxExempt);
      return {
        draft,
        lines,
        billable,
        itemsData,
        subtotal,
        categoryTax,
        discount: 0,
        taxAmount: 0,
        shippingFee: 0,
        total: 0,
        feeIds: feeIds ?? [], // B1659 PR-K: hand-added fee rows kept with their tax
        nsf: NO_KEPT as KeptLines, // #2242: set per draft below
        given: undefined as number | undefined, // W-3086: how far the total falls only by more discount
        kept: 0, // W-3647: by its line discounts
      };
    });
    // Snapshot MSRP on every sibling draft's rebuilt lines.
    for (const pd of perDraft) {
      await this.applyMsrpSnapshots(db, order.customerId, pd.itemsData);
    }

    const ids = perDraft.map((pd) => pd.draft.id);
    placeShipping(perDraft, await shippingLeft(db, order, ids), opts?.typed); // a sent invoice keeps the shipping it carries
    for (const pd of perDraft)
      pd.nsf = await keptLines(db, pd.draft.id, pd.feeIds, isTaxExempt, discountBase); // #2242: kept after proration
    const parts = perDraft.map((pd) => ({
      id: pd.draft.id,
      draft: pd.draft,
      goods: pd.subtotal,
      kept: pd.nsf.keptSubtotal,
      qty: new Map<string, number>(pd.billable.map((b: any) => [b.li.id, b.billQty])),
      own: {
        lines: [...pd.itemsData, ...pd.nsf.keptRows],
        tax: pd.categoryTax + pd.nsf.keptTax, // RF-4, B1659 PR-K
      },
    }));
    const { unbilled, typed } = opts ?? {};
    const share = await orderDiscountShare(db, order, parts, undefined, unbilled, typed); // W-3086
    const taxes = rebuiltTaxes(order, parts, share, isTaxExempt);
    for (const [i, pd] of perDraft.entries()) {
      pd.discount = share.discounts[i];
      pd.taxAmount =
        restatedTaxOf(pd.itemsData, pd.nsf, {
          discount: pd.discount,
          isTaxExempt,
          discountBase,
        }) ?? taxes[i];
      pd.subtotal = roundMoney(pd.subtotal + pd.nsf.keptSubtotal);
      pd.total = roundMoney(pd.subtotal - pd.discount + pd.shippingFee + pd.taxAmount);
      if (typed?.discount === undefined || typed.invoiceId !== pd.draft.id)
        pd.given = moreGiven(pd.draft, pd.discount, pd.taxAmount); // a typed one is a cut, held to its credit memos
      pd.kept = keptDiscounts(asKept(pd.itemsData, typed), { isTaxExempt });
    }

    // SA-763r P-3: the overpay judge asks "what would this re-sync write?", never writing (one builder).
    if (opts?.planOnly)
      return perDraft.map((pd) => ({ ...pd, id: pd.draft.id, lines: asKept(pd.itemsData, typed) }));
    const updated: any[] = [];
    for (const [i, pd] of perDraft.entries()) {
      // Status: the sibling-draft callers force DRAFT (open pending mirrors). R1's
      // post-delivery edit resync passes preserveStatus so a finalized/paid invoice
      // KEEPS its lifecycle — recompute it from its retained payments against the new
      // total (recomputeStatus leaves DRAFT/VOID/WRITTEN_OFF terminal, so an open draft
      // still stays DRAFT). This is what surfaces the "new balance" on a paid edit.
      let nextStatus: InvoiceStatus = InvoiceStatus.DRAFT;
      if (opts?.preserveStatus) {
        // F03/R1: CONFIRMED (PAID) payments only — mirrors the balanceDue math in
        // findAll/findOne so the recomputed status agrees. An unconfirmed DRAFT
        // payment must not count toward the balance any more than a VOID one does.
        const paid = sumConfirmed(pd.draft.payments);
        nextStatus = statusFromPayments(
          paid,
          pd.total,
          { ...pd.draft, ...opts.sale?.headerOf(pd.draft.id) }.dueDate ?? null, // W-2580: the date this save leaves
          pd.draft.status,
          tz,
          "NOT_PAID",
        );
      }
      await opts?.sale?.assertEditable(db, pd.draft, pd.total + pd.kept); // B1593 (R3): the sale profile, in-tx; W-3647
      // B297 PR4: a line whose rebuilt data equals the stored row is KEPT as the same row (kept-invoice-lines.ts).
      const createLines = await rebuildKeptItems(db, pd.draft.id, pd.nsf.keepIds, pd.itemsData);
      await restampKeptTail(db, pd.nsf.keptRows, pd.itemsData.length); // W-1187: the kept NSF fee follows
      const inv = await db.invoice.update({
        where: { id: pd.draft.id },
        data: {
          subtotal: pd.subtotal,
          discount: pd.discount,
          taxAmount: pd.taxAmount,
          shippingFee: pd.shippingFee,
          total: pd.total,
          status: nextStatus,
          // A cached PDF is stale now, for a (re)opened DRAFT and for a finalized invoice (rendered again on demand).
          pdfUrl: null,
          ...opts?.sale?.headerOf(pd.draft.id), // W-2580: the invoice's own details saved with its lines
          items: { create: createLines },
        },
        include: { items: true },
      });
      // W-1763: a restated NON-DRAFT row carries its "before" (never written to the DB) for the edit response's notice.
      updated.push(
        pd.draft.status !== InvoiceStatus.DRAFT
          ? { ...inv, restatedFrom: { status: pd.draft.status, total: Number(pd.draft.total) } }
          : inv,
      );
      // SA-763r P-3: a restated NON-DRAFT invoice is audited ("Revised"), and an overpay is recorded.
      if (pd.draft.status !== InvoiceStatus.DRAFT)
        await auditRestatement(db, {
          orderId: order.id,
          actor: opts?.actor ?? null,
          ...revisionSides(pd.draft, pd.draft.items, inv), // IF-2b: full before/after values
          linesChanged: countLinesChanged(pd.draft.items ?? [], pd.itemsData),
          paid: splitConfirmed(pd.draft.payments).cash, // external money only
          extra: { ...opts?.sale?.auditExtra(pd.draft.id), moved: share.stored[i]?.moved },
          skipUnchanged: !!opts?.held,
        });
      // Re-sync the regulated-sales ledger to the rebuilt qty (no-op for non-regulated).
      await this.resyncInvoiceLedger(pd.draft.id, order.id, inv.items ?? [], db);
      // Sales agents & commissions: only an ISSUED invoice (not the freshly
      // rebuilt open DRAFT pending-mirror) can carry commission — this is
      // what fires when a post-delivery order edit rewrites the money of an
      // already-issued invoice via resyncOrderInvoicesForEdit(preserveStatus:true).
      if (nextStatus !== InvoiceStatus.DRAFT) {
        await this.commissionEngine.syncInvoiceCommissionSafe(pd.draft.id, db);
      }
      // SET each of this draft's lines' invoicedQty to what it now bills (0 for a
      // line billed 0 — refused/short). Each line belongs to one draft → SET, not add.
      const billMap = new Map<string, number>(
        pd.billable.map(({ li, billQty }: any) => [li.id, billQty]),
      );
      for (const li of pd.lines) {
        await db.orderItem.update({
          where: { id: li.id },
          data: { invoicedQty: billMap.get(li.id) ?? 0, lineDiscount: ended(pd.itemsData, li.id) },
        });
      }
    }
    for (const [i, inv] of updated.entries()) await auditDiscount(db, share.stored[i], inv);
    await shiftDiscount(db, order.id, ids, share.shift);
    return updated;
  }

  /**
   * R1 — re-sync an order's linked invoice(s) after a POST-DELIVERY edit. Where
   * reconcileOrderDraftInvoice only touches the open pending-mirror DRAFT, this also
   * rebuilds SENT / PAID / OVERDUE / delivery-batch invoices IN PLACE:
   *   • each invoice is rebuilt from its OWN order lines at the edited order qty
   *     (basis "order"), via the shared rebuildSiblingDrafts core;
   *   • the regulated-sales ledger re-syncs to the new qty (resyncInvoiceLedger);
   *   • payments are KEPT and status/balance recompute from them (preserveStatus) —
   *     a paid invoice simply shows the new balance (owes more, or is over-paid);
   *   • a NEW line added during the edit (no invoice provenance yet) attaches to the
   *     invoice that already bills its regulated category (its -R# sibling; the base
   *     for standard lines) so a SEPARATE_INVOICE split keeps one-invoice-per-category,
   *     falling back to the order's primary invoice — so it is billed + ledgered rather
   *     than dropped.
   *
   * Returns the updated invoices, or NULL when the order has no linked non-void
   * invoice, or when the partition is not clean/provable (a line shared across two
   * invoices, or a non-NSF invoice line with no orderItemId provenance) — in which case it
   * BAILS rather than risk a double-bill, leaving the invoices as-is. Runs in its own
   * transaction when none is supplied (mirrors the post-commit reconcile call site).
   *
   * PRECONDITION (caller-enforced): the order is wholly un-invoiced or wholly invoiced, or `held` names the lines billed
   * short before the edit (W-2846). Else this rebuilds at full line qty and bills units an issued invoice never billed.
   */
  async resyncOrderInvoicesForEdit(
    orderId: string,
    unbilled: number | undefined, // W-3086: `unbilledDiscount` before the edit; no caller may leave it out
    tx?: any,
    after?: AfterCommit,
    actor?: string | null,
    sale?: SaleRevision, // IF-1S PR 3: a sale correction's token (checked under the invoice lock) and its audit lines
    written?: string, // W-3086: the invoice "Update invoice and save" just wrote; then only the others the edit changed
    held?: HeldCounts,
  ): Promise<any[] | null> {
    const run = async (db: any): Promise<any[] | null> => {
      await sale?.assertCurrent(db); // before any invoice write; the billing lock (Order, then invoices) is held here
      // B1607: a WRITTEN_OFF invoice is never restated (its ledger must keep equalling what it owes). The order edit
      // refuses first under its Order lock; this is the writer's own guard, for a write-off that committed between that
      // edit and this post-commit rebuild (and every other caller). Bail like an unclean partition: nothing is written.
      if (await bailOnWrittenOff(db, orderId, this.logger)) return null; // logged, ids only
      await relinkExactPairs(db, orderId); // B1659 R4: under the R-1 locks (inOrderBillingTx below); never in loadResyncInputs
      const loaded = await loadResyncInputs(db, orderId, written);
      if (!loaded) return null;
      const { order, pairs } = loaded;

      const updated = await this.rebuildSiblingDrafts(order, pairs, "order", db, {
        preserveStatus: true,
        actor,
        sale,
        held,
        unbilled,
        typed: sale?.typed,
      });

      // Clear invoicedQty on any order line NO LONGER billed (removed / soft-cancelled
      // during the edit) — rebuildSiblingDrafts only re-sets the lines it rebuilt.
      const billedIds = new Set<string>(order.lineItems.map((li: any) => li.id));
      const allLines = await db.orderItem.findMany({ where: { orderId }, select: { id: true } });
      for (const ol of allLines) {
        if (!billedIds.has(ol.id)) {
          await db.orderItem.update({ where: { id: ol.id }, data: { invoicedQty: 0 } });
        }
      }
      return settleOrderCents(db, orderId, updated);
    };

    const updated = await inOrderBillingTx(this.prisma, tx, orderId, run); // SA-760 R-1

    // This rebuild REWRITES the money on every linked invoice but was the one
    // rebuild path that told nobody, so a mounted invoice screen kept showing the
    // pre-edit total until it was manually refetched. Emitted here, at the OUTER
    // tail rather than inside `run`, so it lands POST-COMMIT on the only
    // production call site (orders.service.ts updateOrderItems, which passes no
    // `tx`). #2175: a caller that passes its own `tx` must also pass its
    // AfterCommit queue (gatewayFor refuses otherwise), so the emit is queued and
    // sent only once THAT transaction commits — never from inside it.
    // Exactly once per rebuilt invoice: rebuildSiblingDrafts returns one row per
    // linked invoice (the partition bails on any shared/unprovenanced line).
    if (updated) {
      const tenantId = this.prisma.getTenantId();
      const gateway = gatewayFor(tx, after, this.gateway, "resyncOrderInvoicesForEdit");
      for (const inv of updated) {
        gateway.emitInvoiceUpdated(tenantId, {
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          customerId: inv.customerId,
          status: inv.status,
          total: Number(inv.total),
        });
      }
    }
    return updated;
  }

  /**
   * BACKWARD SYNC (inverse of reconcileOrderDraftInvoice): see order-backsync.ts (R-1711 PR-1: moved there verbatim;
   * this delegate keeps the name and signature every caller uses).
   */
  async recomputeOrderFromInvoices(
    orderId: string,
    tx?: any,
    by?: string | null,
    lines?: LineDiscounts,
  ) {
    return recomputeOrderFromInvoices(
      { prisma: this.prisma, logger: this.logger, featureConfig: this.featureConfig },
      orderId,
      tx,
      by,
      lines,
    );
  }

  /**
   * Fire-and-forget safe variant of createInvoiceFromOrder.
   * Accepts an explicit tenantId so it doesn't depend on AsyncLocalStorage
   * (which is lost when the call is not awaited in the request lifecycle).
   */
  async createInvoiceFromOrderWithTenant(
    orderId: string,
    tenantId: string | null,
    overrides?: {
      dueDate?: string;
      terms?: string;
      paymentTermsLabel?: string;
      /** Explicit per-invoice deposit — wins over the customer's defaultDepositPercent. */
      depositPercent?: number;
      depositDueDate?: string;
    },
    opts: {
      handOver?: boolean;
      skip?: ReadonlySet<string>; // W-2667: line, product ids
      planOnly?: boolean;
      planned?: ReadonlyArray<PlannedInvoice>;
    } = {},
  ): Promise<any[]> {
    const where = { id: orderId, ...(tenantId ? { tenantId } : {}) };
    const order = await orderToBill(this.prisma, where, "findFirst");
    if (!order) throw new NotFoundException("Order not found");

    const held = await readRouteHeldBasis(this.prisma, orderId, tenantId, opts.handOver);
    const remainingItems = order.lineItems
      .map((li: any) => ({
        li,
        remainingQty: remainingToBill(li, held.basis, "routeHeld", held.routeLines),
      }))
      .filter((x: any) => x.remainingQty > 0.001)
      .filter(({ li }: any) => !opts.skip?.has(li.id) && !opts.skip?.has(li.productId));

    if (remainingItems.length === 0) {
      if (opts.planOnly) return [];
      // Nothing left to invoice — return the order's existing invoice(s). (W4: array.)
      return this.prisma.invoice.findMany({
        where: { orderId, ...(tenantId ? { tenantId } : {}) },
        orderBy: { createdAt: "desc" },
      });
    }

    // RF-079: apply tax-exempt check in the fire-and-forget path too. Also carries
    // the customer's own defaultPaymentTerms, which (when set) wins over the
    // tenant default below — mirrors resolveDefaultTerms(customerId) used by the
    // awaited paths, adapted for this explicit-tenantId (no AsyncLocalStorage) call.
    // Also carries defaultDepositPercent off the SAME row (no extra query).
    const customerForTax = tenantId
      ? await this.prisma.customer.findFirst({
          where: { id: order.customerId, ...(tenantId ? { tenantId } : {}) },
          select: { isTaxExempt: true, defaultPaymentTerms: true, defaultDepositPercent: true },
        })
      : null;
    const customerDepositPercent =
      (customerForTax as any)?.defaultDepositPercent != null
        ? Number((customerForTax as any).defaultDepositPercent)
        : null;

    // Resolve default terms — read SystemConfig with explicit tenantId since we're
    // outside the normal request context (fire-and-forget, no AsyncLocalStorage).
    let defaultTerms = "Net 30";
    let dueDays = 30;
    if ((customerForTax as any)?.defaultPaymentTerms) {
      defaultTerms = (customerForTax as any).defaultPaymentTerms;
      dueDays = termDays(defaultTerms) ?? 30;
    } else if (tenantId) {
      const cfg = await this.prisma.systemConfig.findFirst({
        where: { tenantId, key: "invoice.defaultTerms" },
        select: { value: true },
      });
      if (cfg?.value) {
        defaultTerms = cfg.value;
        dueDays = termDays(defaultTerms) ?? 30;
      }
    }

    // Customer-facing invoice Notes and T&C from tenant settings
    let tenantNotes: string | null = null;
    let tenantTerms: string | null = null;
    let tenantTimezone: string | null = null;
    if (tenantId) {
      const cfg = await this.prisma.tenantConfig.findUnique({
        where: { tenantId },
        select: { invoiceNotes: true, invoiceTerms: true, ...TENANT_ZONE_SELECT },
      });
      tenantNotes = cfg?.invoiceNotes ?? null;
      tenantTerms = cfg?.invoiceTerms ?? null;
      tenantTimezone = configuredZone(cfg, { tenantId });
    }

    // A backdated order bills on its business date, and the payment term runs from
    // that date — not from when the invoice happened to be generated.
    const issueDate = orderInvoiceIssueDate(order.orderDate, tenantTimezone);
    const { dueDate, paymentTermsLabel } = orderInvoiceDue(
      overrides,
      issueDate,
      defaultTerms,
      dueDays,
    );
    const overrideTerms = overrides?.terms?.trim() || undefined;
    // Deposit resolution — the SAME rule as resolveDefaultTerms/createInvoiceFromOrder
    // (customer wins when SET: >0 = their percent, 0 = explicit opt-out; null/undefined
    // inherits the tenant default), adapted for this explicit-tenantId path: there is no
    // AsyncLocalStorage here, so the tenant key is read straight off SystemConfig by
    // tenantId, exactly like invoice.defaultTerms above. Without this the tenant-wide
    // deposit policy would apply ONLY to the awaited "New sale" flow and silently skip
    // every regular order placement (buyer portal + operator create), which is the
    // mainline case.
    let tenantDepositPercent: number | null = null;
    if (tenantId && customerDepositPercent == null) {
      const depCfg = await this.prisma.systemConfig.findFirst({
        where: { tenantId, key: "invoice.depositDefaultPercent" },
        select: { value: true },
      });
      tenantDepositPercent = depCfg?.value ? Number(depCfg.value) : null;
    }
    const effectiveDeposit = effectiveDepositPercent(customerDepositPercent, tenantDepositPercent);
    // Explicit overrides.depositPercent wins; no effective deposit leaves these keys
    // out entirely (byte-identical to before).
    const depositFields = orderDepositFields(overrides, effectiveDeposit, issueDate);
    const extraInvoiceData: Record<string, any> = {
      dueDate,
      terms: overrideTerms ?? tenantTerms ?? defaultTerms,
      paymentTermsLabel,
      issueDate,
      notes: tenantNotes ?? (order.orderNumber ? `Order #${order.orderNumber}` : null),
      ...depositFields,
      // F5: the invoice raised at shipment / delivery carries the order's carrier + tracking too.
      ...orderShipmentFields(order),
    };

    // W4: split by regulated category (fire-and-forget path). db = unscoped prisma
    // with an explicit tenantId, exactly as this method already used it.
    const created = await this.createSplitInvoices({
      order,
      remainingItems,
      isTaxExempt: !!customerForTax?.isTaxExempt,
      db: this.prisma,
      tenantId,
      extraInvoiceData,
      planOnly: opts.planOnly,
      planned: opts.planned,
      include: {
        customer: {
          select: { id: true, businessName: true, email: true, phone: true, mobile: true },
        },
        items: true,
        payments: true,
      },
    });
    if (opts.planOnly) return created;

    // Issuance at order placement for the REGULAR-order path (buyer portal + operator
    // create), gated identically to createInvoiceFromOrder: a deposit actually applies,
    // exactly ONE invoice was created (a SEPARATE_INVOICE split keeps DRAFT mirrors —
    // only open DRAFTs get sibling-aware rebuilds; see createInvoiceFromOrder for the
    // full rationale), the order isn't already delivered, and the tenant flag is on.
    //
    // The flip is done INLINE rather than through send(): send() runs on
    // this.prisma.forTenant(), and this method exists precisely because there is NO
    // request context here (fire-and-forget → AsyncLocalStorage is gone), so it would
    // resolve the wrong tenant or none at all. Status SENT + sentAt is everything
    // payability needs (web/mobile canRecordPayment is status-driven, and
    // recomputeStatus can advance a SENT invoice), so the mirror is fully payable.
    // Deliberately NOT replicated from send(): the INVOICE_SENT notification and the
    // socket emit — placement-issuance on this path is notification-less by design
    // (nothing is emailed; the buyer sees the deposit on the invoice itself), matching
    // the "issue without notifying" precedent the van-sale flow already relies on.
    // Credit auto-apply is likewise skipped: it is send()-scoped and still runs the
    // moment a payment/credit is applied through the normal flows.
    if (created.length === 1 && depositFields.depositPercent != null && tenantId) {
      const collectRaw = await this.prisma.systemConfig.findFirst({
        where: { tenantId, key: "invoice.depositCollectAtOrder" },
        select: { value: true },
      });
      if (
        collectRaw?.value === "true" &&
        !isPostDeliveryOrderStatus((order as any).status) &&
        !(await hasOpenReviewBlock(this.prisma, order.id, tenantId)) && // SA-1124 PR-1b: a flagged order stays DRAFT
        (await isOrderInStep(this.prisma.forTenant(), tenantId, order.id)) // B1659: so does one out of step with its order
      ) {
        // Update by primary key of the row this method just created for this tenant —
        // safe without a tenant filter (the id came from our own create), and the
        // unscoped client is the same handle the rest of this method uses.
        const issued = await this.prisma.invoice.update({
          where: { id: created[0].id },
          data: { status: InvoiceStatus.SENT, sentAt: new Date() },
          include: SAVED_INVOICE,
        });
        await invAudit.auditInvoiceMarkedSent(this.prisma, { id: issued.id, tenantId });
        // SA-827: no tx on the inline flip: resolve and write on one client (errors swallowed, line reads legacy).
        await du.freezeDraftIssueUnits(this.prisma, this.prisma, issued, this.entitlements);
        return [issued];
      }
    }

    return created;
  }

  /**
   * Create one of N partial invoices for an order. Operator picks which order items
   * (and how many of each) go on this invoice + a due date. Each call increments
   * OrderItem.invoicedQty so we never over-bill.
   */
  async createPartialFromOrder(
    orderId: string,
    dto: CreatePartialInvoiceDto,
    overrides?: {
      dueDate?: string;
      terms?: string;
      paymentTermsLabel?: string;
      /** Explicit per-invoice deposit — wins over the customer's defaultDepositPercent. */
      depositPercent?: number;
      depositDueDate?: string;
    },
    keyed = unkeyed,
  ) {
    const order = await orderToBill(this.prisma.forTenant(), { id: orderId });
    if (!order) throw new NotFoundException("Order not found");
    await assertInvoicesInStep(this.prisma.forTenant(), orderId, { rule: "billing" }); // SA-687: no 3rd bill

    const itemById = new Map<string, any>(order.lineItems.map((li: any) => [li.id, li]));

    // Validate every requested item exists on the order and qty is within remaining.
    assertPartialRequestShape(dto.items); // #2070 / SA-523: no duplicate lines, qty > 0
    // B760/SA-106/SA-113(ii): same evidence-keyed basis as createInvoiceFromOrder — see its
    // own comment. One derivation, shared; read only after the request shape is valid.
    const deliveredBasis = await deliveredBasisByLine(this.prisma.forTenant(), orderId);
    const itemsData: any[] = [];
    let subtotal = 0;
    await assertDeliveryLeft(order, deliveredBasis, this.featureConfig);
    for (const req of dto.items) {
      const li: any = itemById.get(req.orderItemId);
      if (!li) {
        throw new BadRequestException(
          `Order item ${req.orderItemId} not found on order ${orderId}`,
        );
      }
      const billable = billableQtyFromBasis(li, deliveredBasis);
      const remaining = remainingToBill(li, deliveredBasis, "evidence");
      if (req.qty > remaining + 0.001) {
        const delivered = billable < Number(li.qty) ? ` (delivered ${billable})` : "";
        throw new BadRequestException(
          `Requested qty ${req.qty} exceeds remaining ${Math.max(0, remaining)} for ${li.product?.name ?? li.productId}${delivered}`,
        );
      }
      // Reuse the shared builder. It copies the order line's stored money and
      // prorates partials via telescoping cumulative rounding keyed on how much
      // this line has already been billed, so repeated partials sum to exactly the
      // order line's subtotal.
      const itemData = this.buildInvoiceItemData(li, req.qty, this.prisma.getTenantId(), {
        priorBilledQty: Number(li.invoicedQty ?? 0),
      });
      subtotal += itemData.subtotal;
      itemsData.push(itemData);
    }
    stampFromOrder(itemsData, order.lineItems); // W-1187: source order, not request order
    // F2: a DRAFT order's partial SELLS these lines: refuse a banned one (standard 409) before the
    // number is reserved (no series gap), the transaction opens or the optional send runs.
    const partialIds = dto.items.map((req) => (itemById.get(req.orderItemId) as any)?.productId);
    const judged = await judgeDraftOrderSale(this, this.prisma.getTenantId(), order, partialIds);
    subtotal = roundMoney(subtotal);
    await this.applyMsrpSnapshots(this.prisma.forTenant(), order.customerId, itemsData);

    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: order.customerId }, select: { isTaxExempt: true } });
    const isTaxExempt = !!(customer as any)?.isTaxExempt;
    // B294: stamp the order's effective regular-tax rate onto every line so a
    // later applyPriceAdjustment recompute reproduces this partial's regular tax.
    applyOrderDerivedTaxRate(itemsData, order, isTaxExempt, discountModeOf(order)); // SA-1141 R4: the ORDER's mode
    // RF-4: fold each partial's share of the per-line category tax (exempt → 0 both).
    const categoryTax = foldCategoryTax(itemsData, isTaxExempt);

    // Resolve due date: explicit dto.dueDate wins, then a caller-supplied override,
    // else default term from the issue date. Customer-aware: the customer's own
    // defaultPaymentTerms (when set) wins over the tenant default.
    // Also carries the customer's defaultDepositPercent off the SAME row (no extra query).
    const {
      terms: defaultTerms,
      dueDays,
      effectiveDepositPercent: effectiveDeposit,
    } = await this.resolveDefaultTerms(order.customerId);
    const tenantDefaults = await this.resolveTenantInvoiceDefaults();
    // A backdated order bills on its business date, and the payment term runs from
    // that date — not from when the invoice happened to be generated.
    const issueDate = orderInvoiceIssueDate(order.orderDate, tenantDefaults.timezone);
    // W-1790: the due date and the stored label (the label always describes the arithmetic that set the date).
    const { dueDate, paymentTermsLabel } = resolvePartialInvoiceTerms({
      postedDueDate: dto.dueDate || overrides?.dueDate,
      postedLabel: dto.paymentTermsLabel?.trim() || overrides?.paymentTermsLabel?.trim(),
      issueDate,
      defaultTerms,
      defaultDays: dueDays,
    });
    const overrideTerms = overrides?.terms?.trim() || undefined;
    // Deposit default — see createInvoiceFromOrder for the full rationale. An explicit
    // deposit (dto.depositPercent, or a caller override) wins and is never clobbered;
    // otherwise the EFFECTIVE percent applies (customer override when set, else the
    // tenant-wide default), so a partial is consistent with the mirror it splits out
    // of. No effective deposit leaves these keys out entirely (byte-identical to
    // before). NO issuance here: partials are cut at delivery time, never at placement.
    const explicitDepositPercent = (dto as any)?.depositPercent ?? overrides?.depositPercent;
    const explicitDepositDueDate = (dto as any)?.depositDueDate ?? overrides?.depositDueDate;
    const depositFields: Record<string, any> =
      explicitDepositPercent != null
        ? {
            depositPercent: explicitDepositPercent,
            depositDueDate: dueStamp(explicitDepositDueDate, "depositDueDate") ?? issueDate,
          }
        : effectiveDeposit != null
          ? { depositPercent: effectiveDeposit, depositDueDate: issueDate }
          : {};
    const tenantId = this.prisma.getTenantId();

    // F03/R7/T-B85: the create + invoicedQty bump + credit-note settle run inside ONE
    // tenantTransaction — mirrors createSplitInvoices's runCreation(tx) shape. Previously this ran
    // with no transaction at all AND never settled the order's explicit-amount OrderCreditNote
    // selections, so a leftover selection was neither auto-applied (send()'s explicitIds exclusion
    // assumes settle already ran) nor settled here — stranding it. B100/F16b: the number is
    // reserved BEFORE this transaction opens, in reserveNext's own short transaction
    // (fix-round-2.md D1) — a failure below leaves a gap in the series. This method never receives
    // a caller tx; if it ever does, it must reserve INSIDE it with `generateInvoiceNumber(tenantId,
    // tx)`, the createSplitInvoices rule (fix-round-2b.md D7) — a hoisted reservation under a
    // caller's tx is the pool-starving nested open.
    const hoistedNumber = (await nextSplitNumber(this.prisma, tenantId, order.id))
      ? null
      : await this.generateInvoiceNumber(tenantId ?? undefined);
    const seededGrouping = await grouping.seedLineGrouping(this.systemConfig); // W-1485: frozen at create
    const locked = (write: (tx: any) => Promise<any>) => async (tx: any) => {
      await lockOrderRow(tx, tenantId, order.id); // SA-706: before the insert's FK takes KEY SHARE
      return keyed(write)(tx);
    };
    const runCreation = async (tx: any) => {
      // Split numbering: under the order lock, a later invoice of this order is `<root>-<n>` (split-number.ts).
      const invoiceNumber =
        (await nextSplitNumber(tx, tenantId, order.id)) ??
        hoistedNumber ??
        (await this.generateInvoiceNumber(tenantId ?? undefined, tx));
      const ids = dto.items.map((r) => r.orderItemId); // F2b: edited since the pre-check?
      await rejudgeDraftOrderInTx(tx, tenantId, order, ids, judged);
      const qty = new Map(dto.items.map((r) => [r.orderItemId, r.qty]));
      const share = await orderDiscountShare(tx, order, [{ goods: subtotal, qty }]); // W-3086: under the lock
      const discount = share.discounts[0];
      const taxAmount = partTax(order, itemsData, {
        tax: regularTaxShare(share.taxed, subtotal, isTaxExempt) + categoryTax,
        discount,
        isTaxExempt,
        siblings: share.siblings,
      });
      const shippingFee = await shippingLeft(tx, order, []); // the first partial carries the whole order fee
      const { total } = sumInvoiceTotalsStrict([{ subtotal }], {
        discount,
        shipping: shippingFee + taxAmount, // the tax is worked out above: an amount, like the fee
        discountBase: discountModeOf(order),
      });
      let created: any;
      try {
        created = await tx.invoice.create({
          data: {
            invoiceNumber,
            customerId: order.customerId,
            orderId: order.id,
            status: InvoiceStatus.DRAFT,
            subtotal,
            taxAmount,
            discount,
            shippingFee,
            total,
            dueDate,
            terms: newInvoiceText(dto.terms, overrideTerms ?? tenantDefaults.terms ?? defaultTerms), // B1579
            paymentTermsLabel,
            issueDate,
            notes: newInvoiceText(
              dto.notes,
              tenantDefaults.notes ?? (order.orderNumber ? `Order #${order.orderNumber}` : null),
            ),
            ...depositFields,
            lineGrouping: seededGrouping,
            items: { create: itemsData },
            ...(tenantId ? { tenantId } : {}),
          },
          include: SAVED_INVOICE,
        });
      } catch (err: any) {
        if (err?.code === "P2002")
          throw new ConflictException("Invoice number conflict — please retry.");
        throw err;
      }

      // #2070 / SA-523: each line's bump is a CAS on what was read; any miss rolls back the partial.
      await bumpInvoicedQtyCas(tx, dto.items, itemById);
      // SA-962 row 721: the partial's regulated lines book in this tx (under the Order lock above).
      await this.resyncInvoiceLedger(created.id, order.id, created.items ?? [], tx);

      await this.creditNotes.settleOrderCreditsInTx(tx, order.id, SYSTEM_RECORDER, tenantId);
      return created;
    };

    const invoice = await this.prisma.tenantTransaction(locked(runCreation));

    if (dto.send && !invoice.twin) {
      return sendAfterCommit({ invoiceId: invoice.id }, () => this.send(invoice.id));
    }
    return invoice;
  }

  /**
   * Generate the next invoice number via `NumberingService.reserveNext` — replaces
   * the former unscoped `prisma.invoice.findFirst` scan (B100/F16b, cause-ruling.md
   * §2 D2: that scan was both cross-tenant, :2778 `where` carried no `tenantId`, and
   * lexicographically wrong past 9999, :2779 `orderBy` sorted TEXT).
   *
   * `tx` is threaded in ONLY by a caller that is already inside a transaction (the
   * delivery path — routes stop completion → `recordDeliveryPaymentInTx` →
   * `createInvoiceFromOrder(orderId, tx)`): `reserveNext` then reserves on THAT
   * client, opening nothing, because a nested `$transaction` would need a second
   * pooled connection while this one is held and starves the pool under concurrent
   * mints (REG-B100-C). Such a caller holds the counter row lock until its own
   * commit — safe, since the office paths below reserve standalone and never hold
   * another row lock while holding the counter, so no lock-order cycle exists
   * (fix-round-2b.md D7).
   *
   * Omitted (every office path), `reserveNext` reserves in its OWN short transaction
   * and commits it before returning, so the caller's later transaction never holds
   * the `NumberingSequence` row lock (fix-round-2.md D1). The trade is explicit: a
   * rollback after this call leaves a gap in the series.
   *
   * `tenantId` is passed explicitly only on the fire-and-forget path that has no
   * request-context tenant (`createInvoiceFromOrderWithTenant`) — every other caller
   * relies on `NumberingService` resolving it from the request context as before.
   */
  private async generateInvoiceNumber(tenantId?: string, tx?: any): Promise<string> {
    const year = await numberYear(tx ?? this.prisma, tenantId ?? this.prisma.getTenantId());
    return this.numbering.reserveNext("INVOICE", { year, tenantId, ...(tx ? { tx } : {}) });
  }

  async findAll(query: ListInvoicesDto, user?: JwtPayload, opts?: { excludeIds?: string[] }) {
    // SA-065: the list page lives in invoice-list.ts (size ratchet), like the KPI tiles below.
    const deps = {
      prisma: this.prisma,
      resolveTenantInvoiceDefaults: () => this.resolveTenantInvoiceDefaults(),
    };
    return listInvoices(deps, query, user, opts);
  }

  /** B12: the invoices page's KPI tiles live in invoice-kpi-summary.ts (size ratchet). */
  async getKpiSummary(viewerToday: string, user: JwtPayload): Promise<InvoiceKpiSummary> {
    const deps = {
      prisma: this.prisma,
      resolveTenantInvoiceDefaults: () => this.resolveTenantInvoiceDefaults(),
    };
    return computeInvoiceKpiSummary(deps, viewerToday, user);
  }

  revisions(id: string) {
    return readInvoiceRevisions(this.prisma.forTenant(), id);
  }

  async findOne(id: string, user?: JwtPayload) {
    // The detail read lives in invoice-find-one.ts (size ratchet, W-1898); the tenant-defaults lookup stays here.
    const { prisma, systemConfig, featureConfig, entitlements } = this;
    const resolveTenantInvoiceDefaults = () => this.resolveTenantInvoiceDefaults();
    return findInvoiceOne(
      { prisma, systemConfig, featureConfig, entitlements, resolveTenantInvoiceDefaults },
      id,
      user,
    );
  }

  /** IF-2p: the read-only "What changes" step of `update()` (no lock, no write; invoice-edit-preview.ts). */
  previewEdit(id: string, dto: UpdateInvoiceDto, actor?: JwtPayload) {
    return previewInvoiceEdit(
      { ...this.creditDeps(), saleEditor: this.saleEditor },
      id,
      dto,
      actor,
    );
  }

  @onceForGoods
  async update(id: string, dto: UpdateInvoiceDto, actor?: JwtPayload, hdrs?: InvoiceEditHeaders) {
    assertFiniteInvoiceInput(dto); // N4: NaN is a 400, not a silent $0
    const warnNoToken = noTokenWarner(id, this.prisma.getTenantId(), hdrs); // H4 + SA-837 row 500 step 1
    assertNoDuplicateLineIds(dto.items, { keys: ["id"] }); // F3: the invoice line id only (orderItemId = source line)
    const inv = await this.findOneOrThrow(id); // a missing invoice is a 404 whatever else is wrong
    assertNoCustomerChangeInEdit(inv, dto); // W-1850 F4: a different customerId is a 400, never dropped
    const viaSale = await this.saleEditor?.edit(inv, dto, actor); // IF-1S PR 3: an invoice-led sale edits as one order edit
    if (viaSale) return viaSale as Awaited<ReturnType<InvoicesService["findOne"]>>;
    assertNoUnitLineOnIssuedEdit(dto.items, inv); // units_v1 (VU-4a, D3), after the sale edit; the IF-2p preview asks it too
    // W-3647: a discount sent without the lines moves a line that gave way to it
    const gaveWay = await share.gaveWayLines(this.prisma.forTenant(), inv, dto);
    if (gaveWay) dto = { ...dto, items: gaveWay };
    // IF-2c: who may edit an issued invoice, read live once before the transaction (a DRAFT never asks).
    const mayEdit =
      inv.status !== InvoiceStatus.DRAFT &&
      (await mayEditIssuedInvoice(this.prisma, actor, this.prisma.getTenantId()));
    const mode = editModeOf(
      inv,
      mayEdit,
      // IF-2a: only a PARTIAL or PAID invoice's mode depends on the switch; the lock re-reads it and decides
      (inv.status === InvoiceStatus.PAID || inv.status === InvoiceStatus.PARTIAL) &&
        (await readCorrectIssued(this.prisma.forTenant(), this.prisma.getTenantId())),
    ); // SA-1508: DRAFT, or an admin's issued edit
    await this.assertOrderInvoiceUnlocked(inv, { headerOnly: isHeaderOnlyEdit(dto) }); // W-2537 PR-B1
    resolveShipmentText(dto, inv); // row 507: a CHANGED formula-led carrier / tracking is a coded 400
    // B297 PR5 (D4a): a DRAFT can carry regulated SALE rows (split drafts book them at creation): a line,
    // discount or shipping edit re-syncs them, so it is refused when they sit in a LOCKED filing period.
    // (SA-819 MUST 4: after resolveShipmentText, whose 400 names a field the caller can fix.)
    if (
      mode === "DRAFT" &&
      (dto.items || dto.discount !== undefined || dto.shippingFee !== undefined)
    )
      await assertSalesNotLockedForEdit(this.prisma.forTenant(), {
        tenantId: iGate.tenantId(this.prisma),
        invoiceId: id,
      });
    const issueDate = editedIssueDate(dto.issueDate, inv.issueDate); // #2197 stamp; W-1757
    const due = dueDateStamps(dto); // #2256: and the due dates, before either rewrite path runs
    const creditCheck = await credit.issuedEditCreditCheck(() => this.creditDeps(), mode); // C-2: off-tx
    const edit = {
      mode,
      actor,
      tenantId: this.prisma.getTenantId(),
      mayEdit,
      dto,
      issueDate,
      due,
      creditCheck,
      paidCut: await paidCutAnswerOf(this.prisma, actor, dto.paidCut), // W-3353
    }; // SA-1508

    // units_v1: BOTH rewrite paths — the item replace (re-split at the LIVE pack) and the
    // discount/shipping recompute, whose order back-sync writes onto the linked order's lines.
    // Row 603: a null figure is ABSENT (intakeMoney keeps the stored value), so it triggers neither rewrite path.
    const figureSent = dto.discount != null || dto.shippingFee != null;
    if (mode === "DRAFT" && (dto.items || figureSent)) {
      await unitAware.assertInvoiceRewriteAllowed(this.prisma.forTenant(), inv);
    }

    const goodsDeps = {
      commissionEngine: this.commissionEngine,
      creditNotes: this.creditNotes,
      ledger: (i: string, o: any, r: any[], tx: any) => this.fromOrderDeps().ledger(i, o, r, tx),
      number: (tx: any) => this.generateInvoiceNumber(undefined, tx),
    }; // W-3415
    const items = dto.items;
    if (items) {
      // 681 (R5-5): the edited lines' products are proven in-tenant on the outer client, before the policy reads
      // and before the edit tx opens. Existence only: an archived product's round-tripped line still passes.
      await assertRefsInTenant(this.prisma, { productIds: items.map((it) => it.productId) });
      // F-05: netted per product (qtyDelta = requested - held); re-checked under the row lock in the tx below.
      const gate = await iGate.editParams(this.prisma, inv, items, actor, dto);
      const restriction = await this.sellingRestrictions.assertLinesSellable({
        ...gate.params, // L8: the order's kind (`orderFulfilmentKind`), or DELIVERY with no order
        channel: "STAFF",
      });
      await assertOrderItemIdsBelongToOrder(this.prisma.forTenant(), inv.orderId, items); // SA-093a rd6
      // Products (pack + regulated snapshot) and section tax config for the edited lines (mirrors create()).
      const staff = { isStaff: true, prisma: this.prisma, entitlements: this.entitlements };
      let catalog = await loadEditCatalog(this.prisma.forTenant(), items, staff);
      const override = await loadOverride(
        this.prisma,
        { ...inv, items },
        catalog.unitsByProduct,
        actor,
        "request",
        this.entitlements,
      );
      await primeIssuedDisplay(this.prisma, edit, inv, items, this.entitlements); // A1-M1

      const ownLines: LineDiscounts = { typed: false }; // W-3647
      const syncOrder = async (tx: any) =>
        inv.orderId && this.recomputeOrderFromInvoices(inv.orderId, tx, actor?.sub, ownLines);
      const { updated } = await saveWithOrder(this.prisma, syncOrder, async (tx: any) => {
        // Serialize concurrent saves of this invoice: rows are read AFTER the lock, so a second save
        // sees the first's rows and totals instead of writing over them (no P2025, total = its lines).
        // Lock order (SA-137/203): the ORDER row first, then the invoice (loadLockedInvoiceForEdit, B1043).
        const locked = await loadLockedInvoiceForEdit(tx, id, dto.expectedUpdatedAt, warnNoToken, {
          check: creditCheck,
          tenantId: edit.tenantId,
        });
        // W-3647: the lines as they are now: another save may have landed since they were read
        const items = gaveWay ? share.asSent(locked.storedRows) : dto.items!;
        if (gaveWay) catalog = await loadEditCatalog(tx, items, staff);
        const { productMap, categoryMap, unitsByProduct } = catalog;
        assertModeUnderLock(locked.invoice, mode, dto.expectedUpdatedAt); // r87: the mode re-checked under the lock
        assertSameOrderLink(locked.invoice, inv); // the pre-read order is the one we locked
        // SA-816: a NaN sibling refuses BEFORE any write; A's own surviving columns are guarded in buildEditedLines.
        await preflightOrderSiblings(tx, inv.orderId, id);
        await owed.dropBilled(tx, inv, actor?.sub); // W-2904
        // SA-674b / SA-689 a: with the carrier, the shipment invoice keeps its lines and quantities. Read
        // UNDER the row locks (an order shipped since the pre-reads is refused), never before the tx.
        const carrierLocked = await invoiceOrderWithCarrier(
          { featureConfig: this.featureConfig, prisma: { forTenant: () => tx } },
          inv.orderId,
        );
        await assertEditStillJudged(tx, id, items, gate.lines); // F-05: under the Invoice row lock
        const overridden = restriction?.recheck(locked.storedRows); // row 510: the override re-judged under it
        // SA-184/186: match the payload to THIS invoice's stored rows (by id, tenant-scoped; never by
        // productId), keep untouched rows verbatim and in place, re-price only changed lines. Rules
        // and reasoning: invoice-edit-plan.ts.
        const { isTaxExempt, invoice: cur, storedRows } = locked;
        // IF-2p: the line build is ONE body with the "What changes" preview (invoice-edit-figures.ts); the refusals that
        // judge the matches run first, before any line is built and before any write.
        const { matches, editLines } = await planEditedLines({
          readDb: tx,
          items,
          storedRows,
          restampRate: locked.recompute?.restampRate,
          productMap,
          categoryMap,
          unitsByProduct,
          override,
          off: inv.orderId
            ? [Number(cur.discount), Number(dto.discount ?? cur.discount)]
            : undefined,
          warn: (m) => this.logger.warn(`update(): invoiceId ${id} ${m}`),
          beforeBuild: (m) => {
            if (carrierLocked) assertCarrierLinesUnchanged(items, m, storedRows);
            assertEditAuthoredPrices(items, m, override); // SA-1034 rule 4
            assertNsfLinesUntaxed(
              items,
              m.map((x) => x.row),
            ); // #2656: 400
          },
        });
        if (mode === "DRAFT" && inv.orderId)
          await assertWholeSaleDraftNotBelowDelivered(tx, inv.orderId, editLines); // B1659 R2: 409 before any write
        const free = await writeIfFigureFree(tx, locked, editLines, edit); // SA-1508 A2-N1: a save that moves no money
        if (free) return { updated: free };
        await guardEditTax(tx, locked, edit, { items, matches, editLines }); // SA-814 R5-2; ISSUED: A3-H1 stamp
        const itemsData = editLines.map((l) => l.data);
        await stampEditedPositions(tx, storedRows, editLines, itemsData, inv.orderId); // W-1187: payload order, or the order's
        // B1026: the SAME discount-exceeds-line guard create() runs, over the lines THIS edit writes
        // (changed or new), before any write; a stored line the edit leaves verbatim is not re-judged.
        assertNoNegativeLineSubtotal(
          editLines.filter((l) => !l.untouched).map((l) => l.data as any),
        );
        await this.applyMsrpSnapshots(
          tx,
          inv.customerId,
          editLines.filter((l) => !l.untouched).map((l) => l.data as any),
        );
        const split = splitPaidBack(locked, editLines, dto); // W-3415: before any write; the preview's own
        const {
          discount: invDiscount,
          shipping,
          subtotal,
          tax: taxTotal,
          total,
          cut,
        } = split?.sum ?? (await editedDraftTotals(tx, itemsData as any[], cur, dto, isTaxExempt)); // IF-2p: one body with the preview; W-3086
        assertInvoiceTotalsSane(
          { discount: invDiscount, subtotal, total },
          storedInvoiceTotals(cur),
        ); // B1030 / SA-651: not worse than stored, before any write
        await judgeCutAgainstPaid(tx, locked, total, mode, split?.own?.total); // B1046, W-2600
        await assertEditableUnderLock(tx, locked, edit, {
          money: !split?.sameBill,
          newTotal: total,
          newTax: taxTotal,
          lines: editLines,
        }); // SA-1508
        // Rebuild the items AND re-sync the W5 ledger atomically: the delete-and-recreate
        // rotates invoiceItemIds and can change qty/price or add/remove a regulated line,
        // so the invoice's prior SALE rows must be reversed and re-written from the new
        // items (a no-op when neither the old nor new invoice carries a regulated line).
        // Matched rows stay IN PLACE (ledger, credit notes and returns reference their ids); only
        // rows the payload dropped are deleted and only changed rows are written.
        const keptIds = editLines.flatMap((l) => (l.rowId ? [l.rowId] : []));
        await tx.invoiceItem.deleteMany({ where: { invoiceId: id, id: { notIn: keptIds } } });
        for (const l of editLines) {
          const row = l.rowId && storedRows.find((r: any) => r.id === l.rowId);
          const patch = row ? inPlacePatch(l, row) : null;
          if (patch) await tx.invoiceItem.update({ where: { id: l.rowId }, data: patch });
        }
        await applyComposedLineEdits(tx, inv, editLines, storedRows, mode === "ISSUED"); // #2717 M3: case 18
        const u = await tx.invoice.update({
          where: { id },
          data: {
            subtotal,
            taxAmount: taxTotal,
            discount: invDiscount,
            shippingFee: shipping,
            total,
            dueDate: due.dueDate ?? undefined,
            issueDate,
            notes: dto.notes,
            terms: dto.terms,
            // "" from the composer's Terms dropdown means "no term" (the operator
            // hand-typed a due date) — store null, never an empty label.
            paymentTermsLabel: dto.paymentTermsLabel === "" ? null : dto.paymentTermsLabel,
            // Same "" → null convention: a blanked reference / subject is a
            // deliberate clear, not "leave unchanged".
            ...(dto.referenceNumber !== undefined && {
              referenceNumber: dto.referenceNumber || null,
            }),
            ...(dto.subject !== undefined && { subject: dto.subject || null }),
            ...(dto.depositPercent !== undefined && { depositPercent: dto.depositPercent }),
            ...(dto.depositDueDate !== undefined && {
              depositDueDate: due.depositDueDate,
            }),
            pdfUrl: null,
            items: {
              create: editLines
                .filter((l) => !l.rowId)
                .map((l) => ({ ...l.data, tenantId: this.prisma.getTenantId() })),
            },
            ...split?.write,
          },
          include,
        });
        const on = await moveGoodsInTx(goodsDeps, tx, u, edit, split); // W-3415: the invoice the added lines are on
        await auditAttestedPacks(tx, this.prisma.getTenantId(), on, editLines);
        ownLines.typed = await share.saveTyped(tx, cur.customerId, editLines);
        await overridden?.stamp(tx, on);
        const said = await moveCut(tx, { ...cur, items: storedRows }, u, cut); // W-3086
        const syncLines = orderSyncLines(editLines, storedRows, cur, invDiscount, shipping);
        // A save that changed no line leaves the ledger alone too (no reverse-and-rewrite churn).
        if (syncLines?.length)
          await this.resyncInvoiceLedger(id, inv.orderId ?? null, u.items ?? [], tx);
        const saved = await afterIssuedEditInTx(goodsDeps, tx, locked, u, edit, { money: true }); // SA-1508
        return { updated: { ...saved, ...said } };
      });
      // Backward sync: keep the linked order in step with the edited invoice.
      // SA-233/235: ALWAYS the full coverage recompute (no payload-shape gate); identical rows are skipped inside it.
      // W-3424: `saveWithOrder` ran it (`syncOrder`), behind both exits of the save above and in its transaction.
      return updated;
    }

    // RF-012 / B1043: a discount or shippingFee change re-prices the total from the stored lines.
    const needsRecalc = figureSent;
    const headerData = invoiceHeaderData(dto, due, issueDate); // SA-1508: one builder, shared with the issued gate
    // Totals untouched: nothing to lock. Totals touched: the SAME locks and locked reads as the items branch,
    // ONE update for the header fields + the totals (F4), the prior for the sanity guard from the LOCKED row.
    const updated =
      !needsRecalc && mode === "DRAFT"
        ? await updateHeaderOnly(this.prisma, id, dto, headerData, include, warnNoToken)
        : await this.prisma.tenantTransaction(async (tx: any) => {
            const locked = await loadLockedInvoiceForEdit(
              tx,
              id,
              dto.expectedUpdatedAt,
              warnNoToken,
              { check: creditCheck, tenantId: edit.tenantId },
            );
            assertModeUnderLock(locked.invoice, mode, dto.expectedUpdatedAt); // r87
            assertSameOrderLink(locked.invoice, inv);
            await preflightOrderSiblings(tx, inv.orderId, null); // SA-816: A's stored rows persist, so judge A too
            const free = await writeIfFigureFree(tx, locked, null, edit); // SA-1508: figures equal, nothing to re-price
            if (free) return free;
            const plan = planHeaderOnlyTotals(locked, dto, mode);
            const { subtotal, ...totals } = plan;
            assertInvoiceTotalsSane(
              { discount: totals.discount, subtotal, total: totals.total },
              storedInvoiceTotals(locked.invoice),
            ); // B1030 / SA-651
            const split = splitPaidBack(locked, null, dto); // W-3415
            await judgeCutAgainstPaid(tx, locked, totals.total, mode, split?.own?.total); // B1046, W-2600
            await assertEditableUnderLock(tx, locked, edit, {
              money: true,
              newTotal: totals.total,
              newTax: totals.taxAmount,
            });
            const u = await tx.invoice.update({
              where: { id },
              data: { ...headerOnlyWrite(headerData, plan, locked, mode), ...split?.write }, // R-302 M1
              include,
            });
            await moveGoodsInTx(goodsDeps, tx, u, edit, split);
            return afterIssuedEditInTx(goodsDeps, tx, locked, u, edit, { money: true }); // SA-1508
          });
    // Backward sync: discount/shipping changes alter the order total too (lines unchanged: no ledger resync).
    if (inv.orderId && needsRecalc) await this.recomputeOrderFromInvoices(inv.orderId);
    return updated;
  }

  /**
   * Set or clear carrier shipment tracking on an invoice. Unlike line-item edits
   * (DRAFT-only), this is allowed on any non-void invoice because goods are
   * usually shipped AFTER the invoice is sent. Clearing the tracking number also
   * clears `shippedAt`; the first time a number is set we stamp `shippedAt`.
   */
  async updateInvoiceShipment(id: string, dto: UpdateShipmentDto) {
    const inv = await this.prisma.forTenant().invoice.findFirst({ where: { id } });
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status === InvoiceStatus.VOID)
      throw new BadRequestException("Cannot update tracking on a voided invoice");

    const { carrier, tracking } = resolveShipmentText(dto, inv); // row 507: trim + formula guard
    return writeInvoiceTracking(this.prisma.forTenant(), id, carrier, tracking); // W-904: fill-only stamp
  }

  /** WP3: narrow post-issue correction (due date, terms label, reference, subject). Body: invoice-terms-edit.ts. */
  async updateTerms(id: string, dto: InvoiceTermsInput, actor?: TermsActor) {
    return updateInvoiceTerms({ prisma: this.prisma }, id, dto, actor); // W-1487: admins only after issue, audited
  }

  /**
   * Enforce "invoice after delivery": an order-linked DRAFT that is the order's
   * pending mirror (no deliveryBatchId) cannot be sent, or have its lines or money
   * edited, until delivery (header-only saves pass). Pre-delivery staff edit the
   * order, not the invoice. Van sales (delivered now) and standalone
   * no-order invoices are unaffected.
   *
   * `opts.allowPreDelivery` (WP-D1) is a narrow escape hatch used ONLY by
   * createInvoiceFromOrder's deposit-collect-at-order issuance: a tenant-configured
   * deposit mirror is DESIGNED to be sendable (SENT, no email) before delivery so the
   * deposit can be paid right away — that is the feature, not a bypass of it. It is
   * never set by the public send()/sendEmail() callers (controller, "New sale"
   * van-sale flow, reminders), so a plain pending mirror keeps refusing to be sent
   * pre-delivery exactly as before.
   */
  private assertOrderInvoiceUnlocked(
    inv: Parameters<typeof assertOrderInvoiceUnlockedFor>[2],
    opts?: Parameters<typeof assertOrderInvoiceUnlockedFor>[3],
  ): Promise<void> {
    // #2088: the body moved to invoice-send-state.ts, beside `sendLocked` - ONE predicate for both.
    return assertOrderInvoiceUnlockedFor(this.prisma, this.featureConfig, inv, opts);
  }

  async send(id: string, opts?: SendOpts) {
    const inv = await this.findOneOrThrow(id);
    const refusal = sendRefusal(inv.status); // #2255: fast pre-tx; markSent re-checks under the lock
    if (refusal) throw new BadRequestException(refusal);
    assertInvoiceCurrent(inv, opts?.expectedUpdatedAt); // W-3358: and again under the lock
    await this.assertOrderInvoiceUnlocked(inv, { ...opts, sending: true });
    if (inv.orderId) await assertOrderReviewed(this.prisma.forTenant(), inv.orderId); // SA-1124 PR-1b
    await credit.assertPlainInvoiceSendCredit(this.creditDeps(), inv, opts?.principal); // C-2
    // P5-13: SENT flip + oldest-first credit auto-apply are ONE atomic operation, idempotent on re-send; if the tx throws, the send fails (money first).
    const { updated, auto, issuing } = await credit.holdSendCredit(
      this.creditDeps(),
      inv,
      opts?.principal,
      () => this.markSent(id, inv.orderId, false, opts), // C3: under the customer-credit lock, Block only
    );
    this.gateway.emitInvoiceUpdated(this.prisma.getTenantId(), {
      invoiceId: updated.id,
      invoiceNumber: updated.invoiceNumber,
      customerId: updated.customerId,
      status: auto.invoiceStatus ?? updated.status,
      total: Number(updated.total),
    });
    // P6-5: INVOICE_SENT (EMAIL/PORTAL only: G12 blocks WA/SMS in the engine), once on the DRAFT→SENT flip (a re-send does not re-notify), system sender.
    // SA-655: `suppressNotify` = the counter sale's walk-in customer, who has no mailbox to tell.
    if (issuing && !opts?.suppressNotify) {
      this.messaging
        .notifyEvent(NotificationEvent.INVOICE_SENT, {
          customerId: updated.customerId,
          senderId: null,
          vars: {
            invoiceNumber: updated.invoiceNumber,
            invoiceTotal: formatMoney(updated.total),
            dueDate: formatDate(updated.dueDate),
          },
        })
        .catch(() => {});
    }
    if (auto.applied > 0 || auto.invoiceStatus != null) {
      const final = await this.prisma.forTenant().invoice.findUnique({ where: { id } });
      if (final) return final;
    }
    return updated;
  }

  /**
   * The SENT flip + credit settle/auto-apply shared by send() and sendEmail(): ONE Serializable tx, re-run on a write
   * conflict (#2255, SA-269 retryOnTxConflict). Everything it decides comes from the row it locks and re-reads first (SA-404),
   * so a retry can never write SENT over a VOID committed since the caller's read.
   */
  private async markSent(id: string, orderId: string | null, emailSent = false, opts?: SendOpts) {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: the tenant's due day, once per call
    const db = this.prisma.forTenant();
    const units = await du.resolveDraftIssueUnits(db, id, this.entitlements); // SA-827: resolved off-tx (no catalog read in the snapshot); written below only at DRAFT -> issued
    const words = await du.loadDraftBaseLabels(db, this.prisma.getTenantId(), id); // SA-1029: the base words, read off-tx and flag-free (SA-967)
    return retryCreditTx(`invoice mark-sent id=${id}`, () =>
      this.prisma.tenantTransaction(
        async (tx) => {
          // #2255 / SA-404: FIRST statement: lock (Order →) Invoice, then decide from the LOCKED row, never the pre-tx read.
          const locked = await lockInvoiceRow(tx, id, orderId);
          if (!locked) throw new NotFoundException("Invoice not found");
          if (orderId) await assertRevisionCurrent(tx, orderId, opts?.expectedRevision); // W-2706: under the order lock
          const refusal = sendRefusal(locked.status, emailSent);
          if (refusal) throw new BadRequestException(refusal);
          assertInvoiceCurrent(locked, opts?.expectedUpdatedAt);
          await assertSendInStep(tx, locked, emailSent, this.featureConfig); // B1659: the one gate on the locked row, every caller
          once.assertStillTheirs(locked, opts?.emailedFor);
          const nextStatus = nextSentStatus(locked.status);
          // SA-857: the ONE gate for money on a send. Only the DRAFT -> SENT issue settles order credits and runs the
          // oldest-first sweep; a re-send (Email again) of an issued invoice is a copy and moves no money.
          const issuing = locked.status === InvoiceStatus.DRAFT;
          await lockCreditsForSend(tx, this.prisma.getTenantId(), locked);
          const updated = await tx.invoice.update({
            where: { id },
            data: { status: nextStatus, sentAt: locked.sentAt ?? new Date() }, // #2088: a re-send keeps the FIRST sentAt
          });
          await du.writeIssueDisplayUnits(tx, id, locked.status === "DRAFT" ? units : null);
          if (issuing) await du.writeIssueBaseLabels(tx, id, this.prisma.getTenantId(), words); // SA-1029: never gated on a pieces line (D-R2)
          if (issuing && !emailSent)
            await invAudit.auditInvoiceMarkedSent(tx, { id, tenantId: this.prisma.getTenantId() });
          const auto = await runSendCredits(this.creditNotes, tx, id, issuing, updated, opts);
          // A credit pre-applied at order time can already cover this invoice. Auto-apply
          // returns {applied:0, invoiceStatus:null} on a zero balance, which used to leave
          // a fully-credited invoice stuck SENT — recompute from the payments it has.
          if (!auto.invoiceStatus) {
            const fresh = await tx.invoice.findUnique({
              where: { id },
              include: { payments: true },
            });
            if (fresh) {
              // F03/R1: CONFIRMED (PAID) payments only.
              const paid = roundMoney(sumConfirmed(fresh.payments));
              const st = statusFromPayments(
                paid,
                Number(fresh.total),
                fresh.dueDate,
                fresh.status,
                tz,
                "NOT_PAID",
              );
              if (st !== fresh.status) {
                await tx.invoice.update({
                  where: { id },
                  data: { status: st, paidAt: st === InvoiceStatus.PAID ? new Date() : null },
                });
                auto.invoiceStatus = st;
              }
            }
          }
          // Sales agents & commissions (flag-gated, no-op when off): the invoice
          // just flipped DRAFT→SENT (or was re-sent) — accrue/re-sync commission.
          await this.commissionEngine.syncInvoiceCommissionSafe(id, tx);
          return { updated, auto, issuing }; // issuing: THIS call flipped DRAFT -> SENT, read under the lock
        },
        { isolationLevel: "Serializable" },
      ),
    );
  }

  /** Send the invoice as an actual email and mark as SENT. W-3664: one send per invoice at a time; `actorId` is the sender, for the send record. */
  sendEmail(...args: SendEmailArgs) {
    return once.withInvoiceSendLock(this.prisma, args[0], () => this.deliverEmail(...args));
  }

  /** I-120 (SA-861 rule 8): the ONE completion email (every invoice of the order attached), the "Email again" path. */
  async sendCompletionEmail(orderId: string, invoiceIds: string[], actorId: string | null) {
    const [first, ...withInvoiceIds] = invoiceIds;
    const opts = { kind: "COUNTER_COMPLETE" as const, orderId, withInvoiceIds };
    const sent = await this.sendEmail(first, undefined, "final", actorId, opts);
    return { delivered: sent?.success === true };
  }

  private async deliverEmail(...args: SendEmailArgs) {
    const [id, overrideEmail, variant, actorId = null, opts] = args;
    // The cheap pre-read, for the fast guards and the recipient only: the document is built from the snapshot below (SA-860).
    const inv = await this.prisma.forTenant().invoice.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        orderId: true,
        deliveryBatchId: true,
        invoiceNumber: true,
        customerId: true,
        customer: { select: { businessName: true, email: true } },
      },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    const refusal = sendRefusal(inv.status); // #2255: fast pre-tx; markSent re-checks under the lock
    if (refusal) throw new BadRequestException(refusal);
    await this.assertOrderInvoiceUnlocked(inv, { sending: true });
    if (inv.orderId) await assertOrderReviewed(this.prisma.forTenant(), inv.orderId); // SA-1124 PR-1b
    const recipientEmail = resolveRecipientEmail(overrideEmail, inv.customer?.email);
    const { prisma, creditNotes, featureConfig, emailService, logger } = this;
    const sent = { id, actorId, to: recipientEmail, variant, kind: opts?.kind };
    const deps = { prisma, creditNotes, featureConfig };
    const out = await once.emailAlreadyOut(deps, { ...sent, opts });
    if (out?.issueAt) await this.issueEmailed(inv, { ...sent, ...out }, opts, [], out.issueAt);
    if (out) return { success: true, sentTo: recipientEmail, alreadyEmailed: true };
    await assertSendSlot(prisma.forTenant(), prisma.getTenantId(), id); // #2088: the 429
    await credit.assertPlainInvoiceSendCredit(this.creditDeps(), inv, opts?.principal); // C-2: before the email

    // R5: fail FAST when no email transport is configured: no PDF, no SENT, and (critically) never tell the operator it was emailed when it wasn't; guide them to configure it. The "configured but the send failed" case is caught after the attempt below.
    if (!(await this.emailService.isEmailConfigured())) {
      throw new BadRequestException({
        code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED,
        message:
          "Email isn't set up yet, so the invoice wasn't emailed. Configure your email/SMTP settings under Settings → Email, then try again.",
      });
    }

    // SA-860: ONE snapshot (taken after the real send-time credits, in a rolled-back dry run on the issuing path) feeds the PDF, the payload and the fingerprint. It replaces the SA-404a pre-check (VOID => 400, no email) and SA-857's A/B bracket.
    const send = [inv.orderId, this.featureConfig, opts?.expectedUpdatedAt] as const;
    const { snapshot } = await readSendSnapshot(this.prisma, this.creditNotes, id, ...send);
    const copyOut = await fingerprintOfSnapshot(featureConfig, prisma, snapshot, variant); // #2088: what this email shows
    const layout = await readInvoiceLayout(this.systemConfig); // R6a: the Paid / Balance Due switches; SA-1197 the account block
    const account = await acct.readInvoiceAccountBalance(this.prisma, snapshot, layout); // SA-1197 C4: ONE read, PDF + email

    // Get PDF URL (non-blocking) + its attachment; `variant` picks DRAFT vs FINAL.
    let pdfUrl: string | undefined, attachment: InvoiceEmailAttachment | undefined;
    try {
      pdfUrl = await this.pdfService.getOrGenerate(id, { variant, model: snapshot, account });
      if (pdfUrl) {
        const dl = this.storage.download.bind(this.storage);
        attachment = await buildInvoiceEmailAttachment(dl, this.logger, id, inv.invoiceNumber);
      }
    } catch {
      this.logger.warn(
        `Could not generate PDF for invoice ${id} — email will be sent without PDF link`,
      );
    }

    // F03/R9: the email honours the same layout as the PDF attached to it (read once above). The payload (the F03/R8/B421 paid basis, the item table, the deposit schedule) is built in invoice-email-payload.ts (the service is on the ratchet).
    const emailPayload = buildInvoiceEmailPayload(snapshot, {
      recipientEmail,
      pdfUrl,
      attachment,
      ...layout,
      account,
    });
    const parts = [this.prisma, this.pdfService, this.storage, this.logger, opts] as const;
    Object.assign(emailPayload, await completionEmailParts(...parts)); // I-120: COUNTER_COMPLETE only
    const ids = [id, ...(opts?.withInvoiceIds ?? [])]; // B1372 K2/N1: changed since sent, content only
    const changedSinceSent = await changedSinceSentNumbers(this.prisma, ids);
    Object.assign(emailPayload, { changedSinceSent });
    // IF-8b (PR 27): the business CC list on the INVOICE email only (never the reminder, the statement or the private copy).
    const cc = await resolveInvoiceCc(this.systemConfig, {
      staffSend: opts?.staffCc !== undefined,
      remove: opts?.staffCc?.remove,
      to: recipientEmail,
      also: inv.customer?.email,
    });
    if (cc.length > 0) Object.assign(emailPayload, { cc });
    await credit.gateEmailSend(this.creditDeps(), inv, opts?.principal); // C3: late judge, right before the email
    const sendResult = await this.emailService.sendInvoice(emailPayload);

    // R5: configured but not delivered: never mark SENT or report success; surface the real failure.
    if (!sendResult.delivered) {
      this.logger.warn(`Invoice ${id}: email send failed: ${sendResult.error}`); // W-2549: redacted at source
      throw new BadRequestException({
        code: API_ERROR_CODES.EMAIL_SEND_FAILED,
        message: `The invoice couldn't be emailed${sendResult.error ? ` (${sendResult.error})` : ""}. Check your email settings under Settings → Email and try again.`,
      });
    }

    // #2088: the send record (best-effort: the email went, a failed audit write is logged, never thrown).
    const rows = emailPayload.accountRows ?? []; // W-1476: what the body printed, from the one read
    const record = { ...sent, ...copyOut, customerId: inv.customerId };
    await recordInvoiceEmailed(this.prisma, { ...record, bodyAccountRows: rows });
    await this.issueEmailed(inv, record, opts, rows);
    // W-1443 (R-239 M1/M5): LAST, after the SENT flip, the audit and the emit; only the route's explicit copyActorId (never
    // the audit actor) can earn a copy, and it never throws.
    const copy = await sendInvoiceStaffCopy(
      { prisma, emailService, logger },
      { emailPayload, actorId: opts?.copyActorId ?? null, customerTo: recipientEmail },
    );
    // Non-blocking: the send succeeded (Resend rescued a failing tenant SMTP attempt),
    // but the operator's own mailbox is still broken and nobody else will tell them —
    // surface it as a warning, not a failure (the invoice really was emailed). The From
    // address silently changed too (tenant mailbox → platform address) — disclose it,
    // not bury it.
    return {
      success: true,
      sentTo: recipientEmail,
      ...(copy.copiedTo ? { copiedTo: copy.copiedTo } : {}),
      // R-1766 MF1: only the CC addresses a server took, never the list the send asked for
      ...(sendResult.ccDelivered?.length ? { ccTo: sendResult.ccDelivered } : {}),
      ...(sendResult.smtpFallbackReason ? { warning: sendResult.smtpFallbackReason } : {}),
      ...(sendResult.fromAddress ? { fromAddress: sendResult.fromAddress } : {}),
    };
  }

  /** The email is out (just now, or on a press that stopped here): mark as SENT, then tell the screens and the customer. */
  private async issueEmailed(
    inv: once.EmailedInvoice,
    sent: Parameters<typeof recheckEmailedFingerprint>[2],
    opts: SendEmailArgs[4],
    rows: unknown[],
    expectedUpdatedAt?: string,
  ) {
    // P5-13: SENT flip + oldest-first credit auto-apply are ONE atomic operation. PDF/email I/O stays OUTSIDE the tx (a retry never re-sends the email).
    const { updated, auto } = await once.issueAfterEmail(inv, sent.to, () =>
      credit.holdSendCredit(
        this.creditDeps(),
        inv,
        opts?.principal,
        () => this.markSent(inv.id, inv.orderId, true, { emailedFor: sent, expectedUpdatedAt }),
        true, // the email went: never refuse for credit now
      ),
    );
    // SA-860: verify after the commit; best-effort, never refuses (invoice-send-state.ts).
    await recheckEmailedFingerprint(this.prisma, this.featureConfig, sent, rows);
    this.gateway.emitInvoiceUpdated(this.prisma.getTenantId(), {
      invoiceId: updated.id,
      invoiceNumber: updated.invoiceNumber,
      customerId: updated.customerId,
      status: auto.invoiceStatus ?? updated.status,
      total: Number(updated.total),
    });
    // P6-5: INVOICE_SENT (EMAIL/PORTAL only — G12 blocks WA/SMS in the engine).
    if (inv.status !== InvoiceStatus.DRAFT) return; // once, on the DRAFT→SENT flip; System sender
    this.messaging
      .notifyEvent(NotificationEvent.INVOICE_SENT, {
        customerId: updated.customerId,
        senderId: null,
        vars: {
          invoiceNumber: updated.invoiceNumber,
          invoiceTotal: formatMoney(updated.total),
          dueDate: formatDate(updated.dueDate),
          customerName: inv.customer?.businessName ?? "Customer",
        },
      })
      .catch(() => {});
  }

  /** Send a payment reminder email without changing the invoice status (invoice-reminder-email.ts). */
  sendReminder(id: string, overrideEmail?: string) {
    const { prisma, emailService, pdfService, storage, systemConfig, logger } = this;
    const deps = { prisma, emailService, pdfService, storage, systemConfig, logger };
    return sendReminderEmail(deps, id, overrideEmail);
  }

  /** W-1504 PR-2: body in invoice-void-tx.ts (behaviour-neutral move); the order delete and the harness call it here. */
  async releaseWalletPaymentsInTx(tx: any, invoiceId: string) {
    return voidTx.releaseWalletApplicationsInTx(this.voidDeps(), tx, invoiceId);
  }

  /** W-1504 PR-2: the ONE void (snapshot, wallet release, the F03/R6/T-B84 claim, invoice.voided row): invoice-void-tx.ts. */
  async voidInvoiceInTx(tx: any, id: string, orderId: string | null, why: voidTx.InvoiceVoidWhy) {
    return voidTx.voidInvoiceAndAuditInTx(this.voidDeps(), tx, id, orderId, why);
  }

  /** The void core's collaborators; closures so a spy on this service still lands. */
  private voidDeps(): voidTx.InvoiceVoidDeps {
    return {
      creditNotes: this.creditNotes,
      commissionEngine: this.commissionEngine,
      ledger: this.ledger,
      rederiveInvoicedQty, // F2: after the VOID claim, the invoice itself left out
    };
  }

  async voidInvoice(id: string, user: TillUser, dto?: VoidInvoiceDto, inTurn = false) {
    await counterPay.voidScope(this.prisma, id, user); // W-870: VOID_SALE on a till invoice
    const inv = await this.prisma.forTenant().invoice.findUnique({
      where: { id },
      include: { payments: true },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    assertNotWrittenOff(inv.status, "invoice-void", inv.invoiceNumber); // W-1797: the coded 409 comes first
    // #2255 / SA-404: fast pre-tx refusal; the tx re-checks it on the locked row.
    const refusal = voidRefusal(externalPaidOn(inv.payments ?? []));
    if (refusal) throw new BadRequestException(refusal);
    const again = (): Promise<unknown> => this.voidInvoice(id, user, dto, true); // W-2860: read again once it is this sale's turn
    const voided = !inTurn && (await this.saleVoider?.voidUnissued(inv, dto?.reason, user, again));
    if (voided) return voided;
    // One transaction: the void + invoicedQty decrements are atomic. We free the qty on the source order so the operator can
    // re-split into multiple invoices after void — the user's "after delivering
    // an order, it should be possible to split it into multiple invoices"
    // scenario. The auto-create-on-DELIVERED captured all remaining qty; voiding
    // releases it so a fresh split can run.
    // #2255: re-run on a write conflict (SA-269); the claim in voidInvoiceInTx keeps it single.
    return retryOnTxConflict(`invoice void id=${id}`, () =>
      this.prisma.tenantTransaction(
        async (tx) => {
          // SA-404: FIRST statement — lock (Order →) Invoice, re-read payments, re-check the guard.
          const locked = await lockInvoiceRow(tx, id, inv.orderId);
          if (!locked) throw new NotFoundException("Invoice not found");
          await assertNoCashRefundOnInvoice(tx, id, inv.orderId); // 409 on a cash refund
          const lockedRefusal = await voidTx.lockedVoidRefusal(tx, inv, locked); // W-2620: delivered sale
          if (lockedRefusal) throw new BadRequestException(lockedRefusal);
          // W-1504 PR-2: the wallet release (a credit applied here goes back to its note) runs INSIDE the void, after
          // its before snapshot; the row names this user and the optional reason.
          return this.voidInvoiceInTx(tx, id, inv.orderId, {
            actor: auditActorOf(user),
            reason: dto?.reason ?? null,
            door: "invoice-void",
          });
        },
        // Serializable, matching the orders-side void caller (orders.service.ts ~:2770):
        // the default READ COMMITTED left a window between the cap's findMany/update pair
        // (below, in voidInvoiceInTx) where a concurrent applyToInvoice/settleOrderCreditsInTx
        // on a different invoice could raise a note's amountUsed, so the blind full-column
        // cap write could land at amount < amountUsed (F09 A5).
        { isolationLevel: "Serializable", timeout: 15_000 },
      ),
    );
  }

  /**
   * Adjust OrderItem.invoicedQty for every line on an invoice that came from an
   * order, by `direction` × the invoice line's qty:
   *   - direction -1 (void/delete): RELEASE the qty so `qty - invoicedQty` reflects
   *     what's still billable and the operator can re-split.
   *   - direction +1 (unvoid): RE-CLAIM the qty the invoice bills again, so a later
   *     invoice can't double-bill it. NOT clamped (B299): a line that no longer has the qty
   *     free (or is CANCELLED) throws 409 ORDER_BILLING_CHANGED before any write.
   *
   * Match is by the invoice line's `orderItemId` provenance — precise even when an
   * order has multiple lines for the same product. Legacy invoice rows that predate
   * the provenance column fall back to first-match-by-productId (the old behaviour).
   */
  private async adjustInvoicedQtyForInvoice(
    tx: any,
    invoiceId: string,
    orderId: string | null,
    direction: -1 | 1,
  ): Promise<void> {
    if (!orderId) return; // standalone invoice — nothing to adjust
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId },
      select: CLAIM_ITEMS,
    });
    if (items.length === 0) return;

    const orderItems = await tx.orderItem.findMany({
      where: { orderId },
      ...CLAIM_LINE_QUERY,
    });
    // Pure plan (unvoid-billing-claim.ts): a refusal happens before any write.
    const plan = planInvoicedQtyAdjustment(items, orderItems, direction);
    if ("refusal" in plan) {
      throw new ConflictException({
        code: API_ERROR_CODES.ORDER_BILLING_CHANGED,
        reason: plan.refusal,
        message: UNVOID_REFUSAL_COPY[plan.refusal],
      });
    }
    for (const { id, invoicedQty } of plan.writes) {
      await tx.orderItem.update({ where: { id }, data: { invoicedQty } });
    }
  }

  /** SA-1508: body in invoice-draft-return.ts (behaviour-neutral move). */
  async revertInvoiceToDraft(id: string, user?: JwtPayload) {
    return revertInvoiceToDraftFlow(this.draftReturnDeps(user), id);
  }

  /**
   * Brings an order's SENT pending-mirror invoices back to DRAFT before the order is edited (zero payments only; a
   * paid one throws). Body, rules and the WP-D1 deposit-mirror exemption: `revertLinkedInvoicesToDraft` in
   * order-edit-revert-set.ts (SA-065 extraction, row 460). Call BEFORE mutating the order.
   */
  async revertLinkedInvoicesForOrderEdit(
    orderId: string,
    tx?: any,
    opts?: Parameters<typeof revertLinkedInvoicesToDraft>[2], // B1372 N2: requireAck
  ): Promise<string[]> {
    const db = tx ?? this.prisma.forTenant();
    const reverted = await revertLinkedInvoicesToDraft(db, orderId, opts);
    for (const id of reverted) {
      await du.clearIssueDisplayUnits(db, id); // SA-827 rule 5 / B1275: a DRAFT renders live
      await this.commissionEngine.syncInvoiceCommissionSafe(id, db); // B1372 K5a: a DRAFT targets zero, as the manual revert
    }
    return reverted;
  }

  async unvoidInvoice(id: string, actor?: JwtPayload, ack?: uGate.UnvoidAck, inTx?: uGate.InTx) {
    const inv = await this.findOneOrThrow(id);
    if (inv.status !== InvoiceStatus.VOID) {
      throw new BadRequestException(
        `Only VOID invoices can be unvoided. Current status: ${inv.status}`,
      );
    }
    // Row 460 (SA-272): unvoid is a new sale of the whole invoice: every line judged (STAFF) before any write.
    const gate = await uGate.unvoidParams(this.prisma, inv, actor, ack);
    const restriction = await this.sellingRestrictions.assertLinesSellable({
      ...gate.params,
      channel: "STAFF",
    });
    // Voiding RELEASED this invoice's invoicedQty back to the order; bringing it
    // back to DRAFT re-claims that qty so a later invoice can't double-bill the
    // same lines, and re-books the regulated ledger (SA-839 / B706). Atomic with the status flip.
    const run: uGate.InTx = inTx ?? ((unvoid) => this.prisma.tenantTransaction(unvoid));
    return run(async (tx, taken) => {
      // SA-760 R-1: Order -> Invoice before the invoicedQty write; the VOID check is re-read under them.
      const locked = await lockInvoiceRow(tx, id, inv.orderId);
      if (locked?.status !== InvoiceStatus.VOID)
        throw new ConflictException({
          code: API_ERROR_CODES.ORDER_BILLING_CHANGED,
          message: "The invoice changed while it was being restored. Refresh and try again.",
        });
      await assertNoNetWriteOff(tx, id, inv.invoiceNumber); // W-1797
      await assertUnvoidOrderNotCancelled(tx, inv.orderId); // B693: 409 before any write
      await uGate.assertUnvoidCustomerParity(tx, locked, inv.customerId); // W-1909 D1 + D2: 409 before any write
      const held = await uGate.lockedUnvoidHeld(tx, id, gate.judged); // row 460: the judged lines, under the lock
      const overridden = restriction?.recheck(held);
      const invoicesRestated = await owed.giveBackTaken(tx, inv, this, this.featureConfig); // W-2938
      // B299 / SA-814 R4-5: the re-claim runs FIRST and is not clamped - if another invoice now bills these
      // goods (or the line is CANCELLED) it throws 409 ORDER_BILLING_CHANGED before the status flip writes.
      await this.adjustInvoicedQtyForInvoice(tx, id, inv.orderId, 1);
      const restored = await tx.invoice.update({
        where: { id },
        data: { status: InvoiceStatus.DRAFT },
      });
      await overridden?.stamp(tx, id); // row 460: the staff override of a restricted line
      await invAudit.auditInvoiceUnvoided(tx, restored, auditActorOf(actor), ack?.reason, taken); // W-1504 PR-2
      if (inv.orderId) await shiftDiscount(tx, inv.orderId, [id], undefined, "invoice-edit"); // W-3086
      await du.clearIssueDisplayUnits(tx, id); // SA-827 rule 5 / B1275: a DRAFT renders live
      // SA-839 F2 (B706): re-book from the items read in this tx, in the UNVOID's period (§3); the void's
      // rows stay. `amendedPeriod` (never a refusal): the void sat in a FILED month (SA-182 shape).
      const items = await tx.invoiceItem.findMany({ where: { invoiceId: id } });
      const { amendedPeriod } = await this.resyncInvoiceLedger(id, inv.orderId, items, tx, {
        restoresVoid: true,
      });
      const credit = await voidTx.reopenSourcedNotesInTx(tx, this.ledger, restored, !!inTx); // W-3626
      return { ...restored, amendedPeriod, invoicesRestated, credit };
    });
  }

  async reopenInvoice(id: string, user?: JwtPayload) {
    return reopenInvoiceFlow(this.draftReturnDeps(user), id);
  }

  /** The collaborators of the three DRAFT-return routes; closures so a spy on this service still lands. */
  private draftReturnDeps(user?: JwtPayload): InvoiceDraftReturnDeps {
    return {
      actor: auditActorOf(user), // W-1504 PR-2: the revert / reopen row
      prisma: this.prisma,
      commissionEngine: this.commissionEngine,
      findOneOrThrow: (id) => this.findOneOrThrow(id),
    };
  }

  async duplicate(id: string, actor?: JwtPayload, ack?: iGate.Ack, keyed = unkeyed) {
    const inv = await this.prisma.forTenant().invoice.findUnique({
      where: { id },
      include: {
        items: { include: { product: { select: LINE_NAME_PRODUCT_SELECT } } },
        ...DISCOUNT_SOURCE_SELECT, // SA-1141 R5: the source's mode, for the rate its stored tax implies
      },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    // RF-011: order-linked invoices must not be duplicated — the order is the
    // canonical billing source and a second copy would double-bill the customer.
    if (inv.orderId !== null) {
      throw new BadRequestException(
        "Cannot duplicate an order-linked invoice. Create a new invoice or issue a credit memo instead.",
      );
    }
    unitAware.assertNoUnitAwareLines(inv.items, "duplicated"); // the copy drops the unit
    // F-05: a copy is a new sale of every catalog line it carries.
    const tenant = iGate.tenantId(this.prisma);
    const restriction = await this.sellingRestrictions.assertLinesSellable({
      ...iGate.copy(tenant, inv.customerId, inv.items, actor, ack, {
        fulfilmentKind: await defaultSaleFulfilmentKind(this.prisma, tenant, inv.customerId),
      }),
      channel: "STAFF",
    });

    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: inv.customerId }, select: { isTaxExempt: true } });

    // Duplicate carries each line's already-correct stored subtotal + boxes/pieces
    // split verbatim (recomputing qty*unitPrice would over-charge boxed lines).
    const itemsData = inv.items.map((i) => ({
      description: displayLineDescription(i.description, i.product), // a copy is a NEW line: a bare variant name is stored composed
      productId: i.productId,
      qty: i.qty,
      unitPrice: i.unitPrice,
      pricedAt: pricedAtOf(i),
      discount: i.discount,
      taxRate: isNsfLine(i) ? 0 : i.taxRate, // #2656: the NSF line is never taxed, even when copied
      boxes: (i as any).boxes ?? null,
      pieces: (i as any).pieces ?? null,
      // The sale-time box size travels with the boxes/pieces: without it the copy depends on the LIVE
      // pack, and a client that rebuilds the line from it re-prices per piece (B644 sibling).
      unitsPerBox: (i as any).unitsPerBox ?? null,
      // Price markers and the per-line note travel too (a copy must not reset DISCOUNTED to STANDARD).
      originalPrice: (i as any).originalPrice != null ? Number((i as any).originalPrice) : null,
      priceType: (i as any).priceType ?? undefined, // undefined -> the schema default (STANDARD)
      overrideReason: (i as any).overrideReason ?? null, // H3b: travels with the override price
      overriddenBy: (i as any).overriddenBy ?? null,
      notes: (i as any).notes ?? null,
      // BUY_N_GET_M snapshot travels with the copy — the subtotal is verbatim, and
      // without the snapshot the copy's first edit would re-price the line to full.
      promoFreeUnits: (i as any).promoFreeUnits ?? null,
      // MSRP is copied VERBATIM, not re-resolved — a duplicate must show what the
      // source line showed, never a live re-read of the (possibly since-changed)
      // product/customer MSRP.
      msrp: (i as any).msrp != null ? Number((i as any).msrp) : null,
      subtotal: roundMoney(Number(i.subtotal)),
      // RF-4/B297: category tax + regulated snapshots (incl. the rate trio) travel to the copy.
      trackedCategoryId: (i as any).trackedCategoryId ?? null,
      trackedSubcategoryId: (i as any).trackedSubcategoryId ?? null,
      productCategoryLabel: (i as any).productCategoryLabel ?? null, // W-1485: the label travels with the line
      categoryTaxAmount: roundMoney(Number((i as any).categoryTaxAmount ?? 0)),
      categoryTaxType: (i as any).categoryTaxType ?? null,
      categoryTaxRate:
        (i as any).categoryTaxRate != null ? Number((i as any).categoryTaxRate) : null,
      categoryPriceIncludesTax: (i as any).categoryPriceIncludesTax ?? null,
      // #2169 (SA-395): a duplicated NSF fee line is still a real system-written NSF line —
      // carried verbatim, like every other snapshot column above.
      systemKind: i.systemKind ?? null,
      tenantId: this.prisma.getTenantId(),
    }));
    const isTaxExempt = !!(customer as any)?.isTaxExempt; // the CURRENT customer: a duplicate is a new invoice
    copyInvoicePositions(inv.items as any[], itemsData); // W-1187: a copy keeps the source's SHOWN order
    // Row 588: a legacy 0 / 4-dp-rounded rate is re-taken (verified inference, else the tenant rate), never copied.
    const src = {
      subtotal: inv.subtotal,
      taxAmount: inv.taxAmount,
      discount: inv.discount,
      discountBase: discountModeOf(inv),
      isTaxExempt,
    };
    await retakeDuplicateTaxRates(src, inv.items, itemsData, () =>
      configuredTaxRateFraction(this.prisma),
    );
    // RF-4: exempt → $0 of BOTH taxes (zeroed snapshots); the totals come from the ONE builder (B1043).
    zeroExemptCategoryTax(itemsData, isTaxExempt);
    const invDiscount = Number(inv.discount ?? 0);
    const shipping = Number(inv.shippingFee ?? 0);
    const discountStamp = stampDiscountMode(); // W-989: one instant for the mode and the insert
    const {
      subtotal,
      tax: taxTotal,
      total,
    } = sumInvoiceTotalsStrict(itemsData, {
      discount: invDiscount,
      shipping,
      isTaxExempt,
      discountBase: discountStamp.discountMode, // SA-1141 R4: a duplicate is a NEW document (its own createdAt)
    });
    // B89/L-047: stamp issueDate explicitly as UTC-midnight of today (tenant
    // calendar day) — every other issueDate write in this file holds this
    // invariant; omitting it here left it to whatever the schema default
    // (`now()`) resolves to, a real instant rather than a calendar stamp.
    const tenantDefaults = await this.resolveTenantInvoiceDefaults();
    const issueDate = startOfCalendarDay(new Date(), tenantDefaults.timezone);
    // The copy's due date runs from ITS issue date on the source's own terms — it had none, so a copy
    // could never become OVERDUE and never aged. A label that cannot drive a date is dropped WITH the date,
    // so `paymentTermsLabel` and `dueDate` always agree (finance.prisma invariant).
    const sourceTerms = String((inv as any).paymentTermsLabel ?? "").trim();
    const sourceDays = termDays(sourceTerms);
    const dueDate = sourceDays != null ? addCalendarDays(issueDate, sourceDays) : null;

    try {
      // B100/F16b: the number is reserved in reserveNext's OWN short transaction,
      // committed BEFORE the one below opens, so this transaction never holds the counter
      // row lock and never needs a second pooled connection (fix-round-2.md D1); a
      // failing insert therefore leaves a gap. `tx` auto-injects tenantId like forTenant().
      // duplicate() never receives a caller tx; if it ever does, reserve INSIDE it with
      // `generateInvoiceNumber(tenantId, tx)` per fix-round-2b.md D7.
      const invoiceNumber = await this.nextInvoiceNumber();
      const seededGrouping = await grouping.seedLineGrouping(this.systemConfig); // W-1485: the CURRENT setting, never the source's
      const write = keyed(async (tx: any) => {
        const copy = await tx.invoice.create({
          data: {
            invoiceNumber,
            createdAt: discountStamp.createdAt, // W-989
            customerId: inv.customerId,
            status: InvoiceStatus.DRAFT,
            issueDate,
            dueDate,
            subtotal,
            taxAmount: taxTotal,
            discount: invDiscount,
            shippingFee: shipping,
            total,
            notes: inv.notes,
            terms: inv.terms,
            // The "Net 30"-style label travels only when it drove the dueDate above (they must
            // agree). Deposit fields do NOT travel: a duplicate is a fresh invoice with its
            // own (unstarted) payment story, not a continuation of the source's deposit
            // schedule (out of scope: no InvoiceInstallment / deposit-aware statuses).
            paymentTermsLabel: dueDate ? sourceTerms : null,
            referenceNumber: (inv as any).referenceNumber ?? null,
            subject: (inv as any).subject ?? null,
            lineGrouping: seededGrouping,
            feeForPaymentId: isPaidBackCharge(inv) ? inv.feeForPaymentId : null, // W-3415: the copy is no sale either
            items: { create: itemsData },
          },
          include: {
            customer: { select: { id: true, businessName: true } },
            items: true,
            payments: true,
          },
        });
        await restriction?.stamp(tx, copy.id); // row 510: a copy is a new sale, judged afresh
        // B680: the copy's regulated lines get their own SALE rows, same path as create().
        if (itemsData.some((it) => it.trackedCategoryId != null))
          await this.writeCreatedInvoiceLedger(tx, copy);
        return copy;
      });
      return await this.prisma.tenantTransaction(write);
    } catch (err: any) {
      // B100/F16b (REG-B100-E): duplicate() had no P2002 catch — a concurrent
      // duplicate's unique-constraint hit propagated as a raw 500 instead of the
      // 409 every other mint site already returns (same message as :557-559).
      if (err?.code === "P2002")
        throw new ConflictException("Invoice number conflict — please retry.");
      throw err;
    }
  }

  // ─── List all payments (across all invoices) ─────────────────────────────

  listAllPayments(query: Parameters<typeof listAllPayments>[1]) {
    return listAllPayments(this.paymentListDeps(), query);
  }

  findPaymentById(paymentId: string) {
    return findPaymentById(this.prisma, paymentId);
  }

  private paymentListDeps() {
    return {
      prisma: this.prisma,
      resolveTenantInvoiceDefaults: () => this.resolveTenantInvoiceDefaults(),
    };
  }

  // Receipt/slip/check photos on a payment EVENT live in payment-image.ts (size ratchet).
  uploadPaymentImage(paymentId: string, buffer: Buffer, originalName: string, mimeType: string) {
    return uploadPaymentImage(this.paymentImageDeps(), paymentId, buffer, originalName, mimeType);
  }

  getPaymentImageUrl(paymentId: string) {
    return getPaymentImageUrl(this.paymentImageDeps(), paymentId);
  }

  deletePaymentImage(paymentId: string) {
    return deletePaymentImage(this.paymentImageDeps(), paymentId);
  }

  private paymentImageDeps(): PaymentImageDeps {
    return { prisma: this.prisma, storage: this.storage };
  }

  // ─── Payment recording ────────────────────────────────────────────────────

  recordPayment(
    id: string,
    dto: RecordInvoicePaymentDto,
    opts: RecordPaymentOpts & CounterPayOpts,
  ) {
    // SA-824: a keyed call claims in the money tx below (its first statement) or replays the stored result.
    return keyedPayment(this.prisma, invoicePaymentKey(id, dto), opts, (o) =>
      this.writeInvoicePayment(id, dto, o ?? opts),
    );
  }

  private async writeInvoicePayment(
    id: string,
    dto: RecordInvoicePaymentDto,
    opts: RecordPaymentOpts & CounterPayOpts,
  ) {
    return writeInvoicePayment(this.paymentDeps(), id, dto, opts);
  }

  /** The collaborators of the payment bodies in invoice-payments.ts (hygiene C1b, SA-065). */
  paymentDeps(): InvoicePaymentsDeps {
    return {
      prisma: this.prisma,
      gateway: this.gateway,
      commissionEngine: this.commissionEngine,
      numbering: this.numbering,
      creditNotes: this.creditNotes,
      svc: this,
    };
  }

  /**
   * B663: per delivered order, ensure a finalized invoice exists — reconcile an open
   * DRAFT "pending mirror" onto the DELIVERED quantities, or a SENT deposit mirror,
   * else create a fresh DRAFT from the order. Body lives in `delivered-reconcile.ts`
   * (size-ratchet: this file has no headroom for it) — see that file for the full
   * rationale and the `reconcileOrderIds` param.
   */
  async reconcileDeliveredOrdersInTx(
    tx: any,
    orderIds: string[],
    reconcileOrderIds?: string[],
    userId?: string,
  ): Promise<void> {
    await reconcileDeliveredOrdersInTxImpl(this, tx, orderIds, reconcileOrderIds, userId);
    // W-2904: only what this stop delivered; an order the office delivered before may be left short on purpose
    for (const orderId of reconcileOrderIds ?? orderIds)
      await owed.noteUnbilled(tx, { orderId, tenantId: this.prisma.getTenantId(), userId });
  }

  /** SA-827 / SA-967: the pre-tx half of the delivery freeze; routes loads it once before its tx (see recordDeliveryPaymentInTx). */
  loadUnitCatalog(stop: { customerId: string | null; orders: { id: string }[] }) {
    return du.loadStopDisplayUnitCatalog(this.prisma, stop, this.entitlements);
  }

  /** SA-1029 A-1: the other pre-tx half of the delivery freeze, the products' base words (no plan flag gates it). */
  loadBaseLabels(stop: { orders: { id: string }[] }) {
    return du.loadStopBaseLabels(this.prisma, stop);
  }

  /**
   * A driver-collected payment at stop completion, inside the caller's transaction. W-1503 A4: the body lives in
   * `delivery-payment-writer.ts` (one id-sorted lock, the `planAllocation` order, the advance linked to its first row).
   */
  async recordDeliveryPaymentInTx(
    tx: any,
    after: AfterCommit, // #2175: the caller's queue — its transaction owns the flush
    orderIds: string[],
    amount: number,
    method: string,
    catalog: du.DisplayUnitCatalog | null, // SA-967: REQUIRED, loaded BEFORE the tx (loadUnitCatalog); null = legacy
    baseLabels: ReadonlyMap<string, string> | null, // SA-1029: REQUIRED, loaded BEFORE the tx (loadBaseLabels); null = nothing freezes
    by: PaymentRecorder, // W-1503 K2a: REQUIRED, `recorderOf(user, "STOP")`
    context?: { runId?: string; stopId?: string },
  ): Promise<DeliveryPaymentResult> {
    const deps = {
      prisma: this.prisma,
      gateway: this.gateway,
      commissionEngine: this.commissionEngine,
      nextPaymentNumberInTx: (t: any) => this.nextPaymentNumberInTx(t),
    };
    return recordDeliveryPayment(
      deps,
      tx,
      after,
      orderIds,
      amount,
      method,
      catalog,
      baseLabels,
      by,
      context,
    );
  }

  /**
   * The one tenant policy every PAY site shares (D3): a payment number is only
   * ever minted from a counter row keyed on a NON-NULL tenantId — never from the
   * shared `"singleton"` row, which two tenants in that state would both mint
   * `PAY-SINGLE-0001` from. The number is unique per business (W-3329), like every
   * other document number. Reservation LIFETIME still differs by site: sites 1/2 mint on the
   * caller's transaction (hoisting would take a second pooled connection inside an
   * open tx — F16b — and would burn a number on every validation failure), site 3
   * reserves standalone before its tx.
   */
  requirePaymentTenant(): { tenantId: string; tenantShort: string } {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new BadRequestException("A tenant context is required to record a payment.");
    }
    return { tenantId, tenantShort: tenantId.slice(0, 6).toUpperCase() };
  }

  /** Tenant-scoped `PAY-XXXX-####` sequence — mirrors recordPayment's counter. */
  async nextPaymentNumberInTx(tx: any): Promise<string> {
    const { tenantId, tenantShort } = this.requirePaymentTenant();
    const counter = await tx.paymentCounter.upsert({
      where: { id: tenantId },
      update: { next: { increment: 1 } },
      // See recordPayment: explicit so a raw (unwrapped) tx client cannot land a
      // tenant-less counter row.
      create: { id: tenantId, next: 2, tenantId },
    });
    return `PAY-${tenantShort}-${String(counter.next - 1).padStart(4, "0")}`;
  }

  /**
   * Tenant-scoped `PAY-<tenantShort>-####` sequence for the standalone
   * (bulk-allocation) payment site — B269. Reserves `count` consecutive
   * numbers with a SHORT STANDALONE upsert on `this.prisma` (never `tx`),
   * committed BEFORE the caller opens its own payment transaction: a
   * rolled-back booking (e.g. a Stripe webhook redelivery whose allocation
   * fails validation) burns the reserved block instead of re-minting the same
   * number on retry — the permanent settlement stall
   * `cause-refutation.md` §2.3 describes. Never falls back to a "singleton"
   * counter: a null tenant is refused outright, matching sites 1/2's existing
   * `tenantShort` segment (never a bare `PAY-####`).
   */
  private async nextPaymentNumber(count = 1): Promise<{ tenantShort: string; start: number }> {
    const { tenantId, tenantShort } = this.requirePaymentTenant();
    const counter = await this.prisma.paymentCounter.upsert({
      where: { id: tenantId },
      // F6 (REG-B269-E, cause-ruling.md §2 D2 follow-up / findings #4 on run
      // 54): `tenantId` explicit on the UPDATE arm too, not just `create` —
      // every tenant that already recorded a payment before this helper
      // existed keeps a counter row at `id: tenantId` with `tenantId: NULL`,
      // and an update-only upsert never touches that column, so the comment
      // below's claim ("avoids the legacy shape backfill-legacy-tenant-ids.mjs
      // exists to repair") was false for the whole installed base — it only
      // held for a tenant minting its FIRST payment under this helper. This
      // repairs the row on first use going forward, same value either arm
      // takes since `id` already pins it to this tenant.
      update: { next: { increment: count }, tenantId },
      // `tenantId` explicitly: this upsert runs on the UNSCOPED client (it is
      // standalone, outside any tenant tx), so nothing injects the column the way
      // the tx proxy does for `upsert.create`. Without it the counter row lands
      // with tenantId NULL — the very legacy shape backfill-legacy-tenant-ids.mjs
      // exists to repair.
      create: { id: tenantId, tenantId, next: count + 1 },
    });
    return { tenantShort, start: counter.next - count };
  }

  async updatePayment(invoiceId: string, paymentId: string, dto: UpdatePaymentDto, opts: RefCtx) {
    return updatePayment(this.paymentDeps(), invoiceId, paymentId, dto, opts);
  }

  async deletePayment(invoiceId: string, paymentId: string, user: TillUser, ack?: StaffVoidBody) {
    return deletePayment(this.paymentDeps(), invoiceId, paymentId, user, ack);
  }

  // ─── Write-off ────────────────────────────────────────────────────────────
  async writeOff(id: string, dto: WriteOffDto, actorId: string | null = null) {
    return writeOffInvoice(this.paymentDeps(), await this.findOneOrThrow(id), dto, actorId);
  }
  async reinstate(id: string, dto: WriteOffDto, actorId: string | null = null) {
    return reinstateInvoice(this.paymentDeps(), await this.findOneOrThrow(id), dto, actorId);
  }

  // ─── Delete ───────────────────────────────────────────────────────────────

  async deleteInvoice(id: string, user?: JwtPayload) {
    return withAfterCommit(this.prisma, async (tx, after) => {
      // SA-608g (SA-214: Order -> Invoice -> CreditNote): read the invoice UNLOCKED only for its order,
      // lock the order, then the invoice (never the invoice first: rederiveInvoicedQty writes the
      // order's items below, so Invoice -> Order would invert SA-214 against an order-edit sync), and
      // RE-READ under the lock. Once the invoice is locked, a reissue's mint (KEY SHARE on it) waits, so
      // the sourced-note reads below cannot miss a note that commits in between and be SET NULL orphaned.
      const peek = await tx.invoice.findUnique({ where: { id }, select: { orderId: true } });
      if (!peek) throw new NotFoundException("Invoice not found");
      if (peek.orderId)
        await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${peek.orderId} FOR UPDATE`;
      await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;
      const inv = await tx.invoice.findUnique({
        where: { id },
        include: { payments: true },
      });
      if (!inv) throw new NotFoundException("Invoice not found");
      assertNotFeeInvoice(inv); // W-1903 R7: a returned-check fee invoice is voided, never deleted
      // The order was locked from the PEEK. If the link moved since (no writer re-points it today:
      // only A -> null), rederiveInvoicedQty below would write an order we never locked.
      if (inv.orderId !== peek.orderId)
        throw new ConflictException({
          code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
          message: "The invoice changed while it was being deleted. Try again.",
        });
      await assertNoCashRefundOnInvoice(tx, id, inv.orderId); // 409: cash already refunded
      // B214 (REG-B214): refuse while a credit note this invoice sourced still has spendable balance
      // (deleting would orphan it as provenance-less wallet money). Before any write, via this tx (L-081).
      await assertNoUnspentSourcedCredits(tx, [id]);
      // SA-1050 A-1 (REFUSE): a bad-debt history is a past period's ledger and its FK is RESTRICT — 409, before any write.
      await assertNoWriteOffHistory(tx, [id]);
      assertInvoiceDeletable(inv); // W-1504 PR-6 R15: only a DRAFT (409 INVOICE_ISSUED_USE_VOID), then the payment-history 400
      await invAudit.auditInvoiceDeleted(tx, inv, auditActorOf(user)); // W-1504 PR-2: before the delete, in its tx

      const before = inv.orderId ? await owed.linesNow(tx, inv.orderId) : [];
      // F2 (F-4): re-derive from the invoices left, BEFORE its lines go (only a DRAFT reaches here; a VOID is kept, R-1572 m1)
      await rederiveInvoicedQty(tx, inv.orderId, id);
      // W5: reverse this invoice's regulated ledger rows before the invoice + its
      // items are deleted (the ledger keeps its own snapshot; append-only, no FK).
      await this.ledger.settleRegulatedLedger(tx, { kind: "INVOICE_ZEROED", invoiceId: id });

      // Unlink the remaining (closed) credit notes this invoice sourced, marking each (#2848).
      await unlinkSourcedCredits(
        tx,
        [{ id, invoiceNumber: inv.invoiceNumber }],
        this.prisma.getTenantId(),
      );

      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });

      // Sales agents & commissions: throws ConflictException (409) if any
      // accrual on this invoice has claimedAmount > 0 — a zero-payment SENT
      // invoice can still carry claimed commission, so the delete must be
      // guarded, not silently strand/destroy the accrual.
      await this.commissionEngine.removeInvoiceCommission(id, tx);

      await detachInvoiceCollectionsRows(tx, inv.tenantId, [id]); // W-2358
      // Delete the invoice (also detaches orderId reference)
      await tx.invoice.delete({ where: { id } });
      await owed.noteDeleted(tx, inv, before, user?.sub); // W-2904

      // #2142 W1: a deleted DRAFT was never issued, so its number and total stay on the
      // operators' feed; the customer's room (the buyer portal) never hears of it (W-1504 PR-6: only a DRAFT is deleted).
      after.defer(this.gateway).emitInvoiceUpdated(
        this.prisma.getTenantId(),
        {
          invoiceId: id,
          invoiceNumber: inv.invoiceNumber,
          customerId: inv.customerId,
          status: "DELETED" as any,
          total: Number(inv.total),
        },
        { customerRoom: false },
      );

      return { id, message: "Invoice deleted successfully" };
    });
  }

  // ─── Standalone (bulk-allocation) payment ────────────────────────────────

  async recordStandalonePayment(dto: StandalonePaymentDto, opts: StandalonePaymentOpts) {
    // SA-824: a keyed call claims in the money tx below (its first statement) or replays the stored result.
    const writer = new StandalonePaymentWriter(this.prisma, this.commissionEngine, (count) =>
      this.nextPaymentNumber(count),
    );
    return keyedPayment(this.prisma, standalonePaymentKey(dto), opts, (o) =>
      writer.writeStandalonePayment(dto, o ?? opts),
    );
  }

  // ─── Void a single payment ────────────────────────────────────────────────

  voidPayment(invoiceId: string, paymentId: string, user: TillUser, body?: StaffVoidBody) {
    return voidPayment(this.paymentDeps(), invoiceId, paymentId, user, body); // W-1899: the one staff void opener
  }

  /** W-1899: what a staff void of this payment would reopen (read-only). */
  getPaymentVoidImpact(invoiceId: string, paymentId: string) {
    return getPaymentVoidImpact(this.paymentDeps(), invoiceId, paymentId);
  }

  /** SA-762r: the single-payment void inside a caller's tx (payment-void-tx.ts); the counter-sale void reuses it. */
  voidPaymentInTx(
    tx: any,
    after: AfterCommit,
    invoiceId: string,
    paymentId: string,
    tz: string | null,
    why: payAudit.PaymentVoidWhy,
    door: WrittenOffDoor,
    ack?: WriteOffGrowAck,
  ) {
    const deps: PaymentVoidTxDeps = {
      reverseRunAdvancesInTx: (...args) => this.reverseRunAdvancesInTx(...args),
      gateway: this.gateway,
      commissionEngine: this.commissionEngine,
      tenantId: this.prisma.getTenantId(),
    };
    return voidPaymentInTx(deps, tx, after, invoiceId, paymentId, tz, why, door, ack);
  }

  // ─── P5-12: check lifecycle (Recorded→Deposited→Cleared→Bounced) ──────────

  async setCheckStatus(invoiceId: string, paymentId: string, dto: SetCheckStatusDto, by: TillUser) {
    return setCheckStatus(this.paymentDeps(), invoiceId, paymentId, dto, by);
  }

  // ─── Export payments as CSV ───────────────────────────────────────────────

  exportPayments(params: Parameters<typeof exportPayments>[1]): Promise<string> {
    return exportPayments(this.paymentListDeps(), params);
  }

  // ─── Cron ─────────────────────────────────────────────────────────────────

  // ─── Retroactive Price Adjustment ─────────────────────────────────────────

  async applyPriceAdjustment(id: string, dto: PriceAdjustmentInput, actor?: JwtPayload) {
    const tz = await tenantTimeZone(this.prisma); // SA-495a: the tenant's due day, once per call
    const invoice = await this.prisma.forTenant().invoice.findUnique({
      where: { id },
      // F03/R4: CONFIRMED (PAID) payments only — feeds the status recompute below.
      include: { items: true, payments: { where: CONFIRMED_PAYMENT }, ...DISCOUNT_SOURCE_SELECT },
    });
    if (!invoice) throw new NotFoundException("Invoice not found");

    // Block adjustments on fully PAID invoices — create a credit note instead
    if (
      (invoice.status === InvoiceStatus.PAID && !paidByDiscounts(invoice)) ||
      invoice.status === InvoiceStatus.WRITTEN_OFF ||
      invoice.status === InvoiceStatus.VOID
    ) {
      throw new BadRequestException(
        `Cannot adjust prices on a ${invoice.status} invoice. Issue a credit memo instead.`,
      );
    }
    // units_v1: a bulk price is keyed by productId (a Case price would land on pack lines). The
    // SINGLE scope only re-prices this invoice's own lines in place, off each line's own numbers.
    if (dto.scope !== "SINGLE") {
      unitAware.assertNoUnitAwareLines(invoice.items, "re-priced across invoices");
    }
    // #2392 (d) / SA-478: the NSF bounce-fee line is a system charge, never re-priced by hand.
    const fee = invoice.items.find(
      (li) => isNsfLine(li) && dto.items.some((i) => i.itemId === li.id),
    );
    if (fee) throw new BadRequestException(feeLinePriceLocked(fee));

    // F03/R3: category (excise) tax follows the customer's exemption exactly like
    // the regular sales tax — foldCategoryTax zeroes every line's snapshot at creation
    // for an exempt customer, so the per-line recompute below must PRESERVE that zero
    // rather than re-derive a levy the customer does not owe. ALL_CUSTOMER_SINCE only
    // ever targets this same customer's invoices, so one read covers every target.
    const adjustmentCustomer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: invoice.customerId }, select: { isTaxExempt: true } });
    const isTaxExempt = !!(adjustmentCustomer as any)?.isTaxExempt;
    const creditOn = await credit.issuedEditCreditCheck(() => this.creditDeps(), "ISSUED"); // C-2b

    const priceMap = new Map(dto.items.map((i) => [i.itemId, i.newUnitPrice]));

    const labels = await adjustedLabel(this.prisma, invoice, actor, this.entitlements);
    let notice: string | undefined; // W-3647
    // Helper: update items on a single invoice and recalculate totals
    const applyToInvoice = async (
      inv: typeof invoice,
      localPriceMap: Map<string, number>,
      onCommitted?: () => void, // bulk: the tx committed (SA-651 MED-1), before the post-commit syncs
    ) => {
      const auditLine = `[${new Date().toLocaleDateString("en-US", { timeZone: tz ?? "UTC" })} — Price adjusted by operator]`;
      // B297 PR5 (D4a): a price change moves money on every adjusted line, so it is refused (409
      // FILED_PERIOD_LOCKED) when the invoice's regulated SALE rows sit in a LOCKED filing period.
      await assertSalesNotLockedForEdit(this.prisma.forTenant(), {
        tenantId: iGate.tenantId(this.prisma),
        invoiceId: inv.id,
        lineIds: { invoiceItemIds: [...localPriceMap.keys()] },
      });

      // B294 (SA-141): a legacy order/estimate-derived invoice (every line taxRate 0, a real
      // regular tax) keeps its tax — the inferred flat rate is stamped onto its lines first, in the
      // SAME transaction as the re-price below (B662: item writes, totals and ledger commit together).
      // B662 (N-1/N-2): the status guard, the lines and the payments are all re-read UNDER the Invoice
      // lock (lockInvoiceForPriceAdjustment), and the writes are built from THOSE lines.
      // B662: item writes, invoice totals and the regulated-ledger sync commit or fail TOGETHER.
      const syncOrder = async (tx: any) =>
        inv.orderId && this.recomputeOrderFromInvoices(inv.orderId, tx, actor?.sub);
      const lock = (tx: any) => withOrderBillingLock(tx, iGate.tenantId(this.prisma), inv.orderId!);
      const price = async (tx: any) => {
        // W-2009: customer-credit before the Invoice row lock (Block with a limit only), re-checked under it
        const creditFor = await lockRaiseCredit(tx, creditOn, iGate.tenantId(this.prisma), inv);
        const live = await lockInvoiceForPriceAdjustment(tx, inv); // Invoice FIRST, then its rows
        const prices = pricesNow(inv.items, live.items, localPriceMap); // W-3195
        assertRaiseKeyCurrent(creditFor, live.customerId);
        const tenantRate = await tenantPreferredRate(tx); // the tenant rate wins the inference when it reproduces the tax
        const { restampRate } = priceAdjustmentTaxState(live, isTaxExempt, tenantRate); // SA-814 R5-2 (409 if unverifiable)
        const { categoriesById, unitsPerBoxByProduct } = await loadPriceAdjustmentReference(
          tx,
          live.items,
          prices,
        );
        const itemUpdates = buildPriceAdjustmentUpdates({
          items: live.items,
          localPriceMap: prices,
          label: await labels(tx, inv.id),
          categoriesById,
          unitsPerBoxByProduct,
          isTaxExempt,
          invoiceStatus: live.status,
          off: live.discount,
          warn: (m) => this.logger.warn(m),
        });
        if (itemUpdates.length === 0 && onCommitted) return; // W-2012: a bulk repeat finds it already priced: no audit row
        assertAdjustedTotalsSane(live, itemUpdates, isTaxExempt); // B1031: totals stay sane, before any write
        if (restampRate != null) {
          await tx.invoiceItem.updateMany({
            where: { invoiceId: inv.id, taxRate: 0, AND: [notNsfLineWhere] }, // #2243: NSF stays 0
            data: { taxRate: restampRate },
          });
        }
        for (const u of itemUpdates)
          await tx.invoiceItem.update({ where: { id: u.id }, data: u.data });
        await commitPriceAdjustment({
          inv: live,
          itemUpdates,
          auditLine,
          tx,
          isTaxExempt,
          recomputeStatus: (p, t, d, st) => statusFromPayments(p, t, d, st, tz, "NOT_PAID"),
          ledger: this.ledger,
          resync: async (...a) => {
            await this.resyncInvoiceLedger(...a);
          },
          creditCheck: creditOn,
        });
      };
      const kept = await saveWithOrder(this.prisma, syncOrder, async (tx: any) => {
        if (!inv.orderId) return price(tx);
        await lock(tx); // W-3195: then the order's own change first, and the prices after it
        return pricedInStep(tx, () => bringDraftInStep(this, tx, inv), price, inv);
      });
      onCommitted?.();
      if (kept) notice = [notice, kept].filter(Boolean).join(" ");
      // Sales agents & commissions: still OUTSIDE the transaction above on purpose (B662 wrapped only
      // the invoice + ledger writes). Pass no tx; the Safe wrapper opens its own transaction, and the
      // hourly reconciliation cron heals the gap if the process dies mid-loop.
      await this.commissionEngine.syncInvoiceCommissionSafe(inv.id);
    };

    let sourceInScope = true;
    if (dto.scope === "SINGLE") {
      // SA-816: a NaN on the order's invoices (A included, its un-repriced lines persist) refuses BEFORE any write.
      // Read without the lock (before the price-adjust tx): the in-tx order sync stays the backstop.
      await preflightOrderSiblings(this.prisma.forTenant(), (invoice as any).orderId, null);
      await applyToInvoice(invoice, priceMap);
    } else {
      // ALL_CUSTOMER_SINCE: find all invoices for the same customer on or after sinceDate
      if (!dto.sinceDate) throw new BadRequestException("sinceDate is required for bulk scope");

      // W-2012: only the lines staff changed travel; the source is priced by line id.
      const { byLine, byProduct: productPriceMap } = bulkChangedPrices(invoice.items, priceMap);

      const targetInvoices = await this.prisma.forTenant().invoice.findMany({
        where: {
          customerId: invoice.customerId,
          // W-3064: from that day's midnight in the business's zone, not UTC's
          createdAt: { gte: tenantCalendarDayStart(new Date(dto.sinceDate).toISOString(), tz) },
          // W-3647: this invoice passed the check above, also when only its line discounts made it paid
          OR: [{ id: invoice.id }, ...BULK_TARGETS],
        },
        // F03/R4: CONFIRMED (PAID) payments only — feeds the status recompute below.
        include: { items: true, payments: { where: CONFIRMED_PAYMENT }, ...DISCOUNT_SOURCE_SELECT },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }], // B1058: applied / skipped follow a stable order
      });

      const matched: Array<{ inv: typeof invoice; localMap: Map<string, number> }> = [];
      for (const inv of targetInvoices) {
        const localMap = new Map<string, number>(inv.id === invoice.id ? byLine : []);
        for (const item of inv.items) {
          if (
            inv.id !== invoice.id &&
            item.productId &&
            !item.unitLabel &&
            productPriceMap.has(item.productId)
          ) {
            localMap.set(item.id, productPriceMap.get(item.productId)!);
          }
        }
        if (localMap.size > 0) matched.push({ inv, localMap });
      }
      const { plans, ...left } = leavePaid(matched, invoice.id);
      notice = left.notice;
      // W-2012: the source commits LAST, so a stop earlier leaves its price "changed" and a repeat finishes the rest.
      plans.sort((a, b) => Number(a.inv.id === invoice.id) - Number(b.inv.id === invoice.id));
      const leaveOut = new Set(dto.leaveOutInvoiceIds); // W-3095
      if (plans.every((p) => leaveOut.has(p.inv.id))) {
        throw new BadRequestException(
          `No invoices match from ${dto.sinceDate!.slice(0, 10)}. Nothing was changed.`,
        );
      }
      // B1031/B1058: judge every target (bad line, totals, overpayment) BEFORE writing any.
      const orderCounts = await countOrdersInvoices(
        this.prisma.forTenant(),
        plans.map((p) => p.inv.orderId),
      ); // SA-814e: the guard's per-order allocation tolerance
      const toWrite = await preflightBulkPriceAdjustment(
        plans,
        isTaxExempt,
        this.prisma.forTenant(),
        iGate.tenantId(this.prisma),
        orderCounts,
        creditOn,
        leaveOut,
      );
      const toKeep = plans.filter((p) => toWrite.has(p.inv.id));
      const kept = await bulkWriteOrder(this.prisma.forTenant(), toKeep, toWrite, creditOn);
      sourceInScope = kept.some((p) => p.inv.id === invoice.id);
      // SA-651 MED-1: each tx re-judges under its own lock; a race refusal is named, and a partial batch is reported.
      await applyBulkPriceAdjustment(kept, applyToInvoice, invoice.id);
    }

    const result = await this.prisma.forTenant().invoice.findUnique({
      where: { id }, // discount-source: exempt (a response read; no mode is derived from it)
      include: { items: true, customer: { select: { id: true, businessName: true } } },
    });
    // W-2012: the "from" date left this invoice out while others matched; the panel says so.
    const left = sourceInScope ? {} : { bulkSourceNotChanged: true };
    return { ...result, ...(notice && { notice }), ...left };
  }
}
