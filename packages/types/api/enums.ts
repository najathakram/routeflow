// ─── Prisma-enum mirrors (wave E / imp-10b) ────────────────────────────────────
//
// One `const` array + derived type per Prisma enum that web and/or mobile
// hand-declare as a client-side string union. Values are copied EXACTLY from
// `apps/api/prisma/schema.prisma` — this file is the shared source for the
// pinned enums (see enum-parity.spec.ts for coverage — not every Prisma enum a
// client mirrors has a row here yet; see docs/IMPROVEMENTS.md item 10's
// follow-on), and `apps/api/src/common/enum-parity.spec.ts` pins every array
// here set-equal to the generated `@prisma/client` enum so a value can never
// silently drift again (a value invented, a value renamed, a value dropped).
//
// Convention: `export const X_VALUES = [...] as const;` +
// `export type X = (typeof X_VALUES)[number];` — never hand-write the union.

export const ESTIMATE_STATUS_VALUES = [
  "DRAFT",
  "SENT",
  "ACCEPTED",
  "DECLINED",
  "CONVERTED",
  "VOID",
] as const;
export type EstimateStatus = (typeof ESTIMATE_STATUS_VALUES)[number];

export const EXPENSE_STATUS_VALUES = ["PENDING", "RECEIVED", "PAID", "VOID"] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUS_VALUES)[number];

export const INVOICE_STATUS_VALUES = [
  "DRAFT",
  "SENT",
  "VIEWED",
  "PARTIAL",
  "PAID",
  "OVERDUE",
  "VOID",
  "WRITTEN_OFF",
] as const;
export type InvoiceStatus = (typeof INVOICE_STATUS_VALUES)[number];

/** SA-827: the customer-wide invoice unit (Customer.invoiceUnitDefault). LEGACY = not set (falls through). */
export const INVOICE_UNIT_DEFAULT_VALUES = ["LEGACY", "PIECES", "PACK"] as const;
export type InvoiceUnitDefault = (typeof INVOICE_UNIT_DEFAULT_VALUES)[number];

/**
 * SA-770: the OPEN invoice statuses - issued and not settled, so they can still be owed and can be overdue
 * (a reminder is sent for them, the Unpaid chip lists them). A SUBSET of INVOICE_STATUS_VALUES, not a Prisma
 * enum: the API keeps its own `OPEN_INVOICE_STATUSES` (invoice-status-sets.ts; it never value-imports this
 * package) and invoices/open-invoice-statuses-pin.spec.ts pins the two set-equal.
 */
export const OPEN_INVOICE_STATUS_VALUES = [
  "SENT",
  "VIEWED",
  "PARTIAL",
  "OVERDUE",
] as const satisfies readonly InvoiceStatus[];

export const RETURN_STATUS_VALUES = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "IN_TRANSIT",
  "RECEIVED",
  "REFUNDED",
  "PROCESSED",
  "CANCELLED",
] as const;
export type ReturnStatus = (typeof RETURN_STATUS_VALUES)[number];

export const RETURN_REASON_VALUES = [
  "DAMAGED",
  "WRONG_ITEM",
  "CUSTOMER_REFUSED",
  "QUALITY_ISSUE",
  "EXCESS_ORDER",
] as const;
export type ReturnReason = (typeof RETURN_REASON_VALUES)[number];

// Returns Inside Order Creation (PR-1a, 2026-09-15). ReturnKind is a real Prisma enum
// (pinned below in ENUM_TABLE); RETURN_HOLD_REASON_VALUES/RETURN_PRICE_SOURCE_VALUES are
// plain-string columns (same CREATE-TYPE-avoidance reasoning as Return.refundMethod), so
// they are NOT in ENUM_TABLE — there is no generated Prisma enum to pin them against.
export const RETURN_KIND_VALUES = ["STANDARD", "INLINE"] as const;
export type ReturnKind = (typeof RETURN_KIND_VALUES)[number];

export const RETURN_HOLD_REASON_VALUES = [
  "CAPTURE_PENDING",
  "CAPTURE_FAILED",
  "OVER_RETURN",
  "DRIVER_CAP",
  "ALREADY_RETURNED",
  "UNREFERENCED",
] as const;
export type ReturnHoldReason = (typeof RETURN_HOLD_REASON_VALUES)[number];

/** SA-1060 PR-1: the holds staff can approve or reject on an INLINE return. The one list the service and the approval screen both read. */
export const INLINE_HOLD_REASONS = [
  "DRIVER_CAP",
  "ALREADY_RETURNED",
] as const satisfies readonly ReturnHoldReason[];
export type InlineHoldReason = (typeof INLINE_HOLD_REASONS)[number];
export const isInlineHoldReason = (reason: string | null | undefined): reason is InlineHoldReason =>
  reason != null && (INLINE_HOLD_REASONS as readonly string[]).includes(reason);

export const RETURN_PRICE_SOURCE_VALUES = [
  "SOURCE_INVOICE",
  "CUSTOMER_PRICE",
  "TIER",
  "BASE",
  "MANUAL",
] as const;
export type ReturnPriceSource = (typeof RETURN_PRICE_SOURCE_VALUES)[number];

export const CREDIT_NOTE_STATUS_VALUES = ["ISSUED", "APPLIED", "VOID"] as const;
export type CreditNoteStatus = (typeof CREDIT_NOTE_STATUS_VALUES)[number];

export const REGULATED_FILING_STATUS_VALUES = ["GENERATED", "FAILED", "LOCKED"] as const;
export type RegulatedFilingStatus = (typeof REGULATED_FILING_STATUS_VALUES)[number];

export const INVOICE_TREATMENT_VALUES = [
  "SEPARATE_INVOICE",
  "SEPARATE_SECTION",
  "LINE_TAX",
] as const;
export type InvoiceTreatment = (typeof INVOICE_TREATMENT_VALUES)[number];

export const REPORT_CADENCE_VALUES = ["MONTHLY", "QUARTERLY", "ANNUAL"] as const;
export type ReportCadence = (typeof REPORT_CADENCE_VALUES)[number];

export const TRACKED_CATEGORY_TAX_TYPE_VALUES = [
  "EXCISE_PER_UNIT",
  "PERCENT_OF_SALE",
  "PER_VOLUME",
  "DEPOSIT_PER_CONTAINER",
  "NONE",
] as const;
export type TrackedCategoryTaxType = (typeof TRACKED_CATEGORY_TAX_TYPE_VALUES)[number];

export const INVOICE_SCAN_STATUS_VALUES = ["SCANNED", "POSTED", "DISCARDED", "DUPLICATE"] as const;
export type InvoiceScanStatus = (typeof INVOICE_SCAN_STATUS_VALUES)[number];

export const SUPPLIER_STATEMENT_SCAN_STATUS_VALUES = ["SCANNED", "APPLIED", "DISCARDED"] as const;
export type SupplierStatementScanStatus = (typeof SUPPLIER_STATEMENT_SCAN_STATUS_VALUES)[number];

/**
 * ⚠️ Drift fixed here (Wave E / imp-10b, L-072): mobile previously hand-typed
 * this union with a value `"FULL"` that has never existed in the schema, and
 * both apps omitted `OVERDUE`. This array is the corrected, pinned source —
 * see `enum-parity.spec.ts` for the regression guard and `.claude/lessons/LESSONS.md` L-072.
 */
export const VENDOR_BILL_STATUS_VALUES = [
  "DRAFT",
  "RECEIVED",
  "PARTIAL",
  "PAID",
  "OVERDUE",
  "VOID",
] as const;
export type VendorBillStatus = (typeof VENDOR_BILL_STATUS_VALUES)[number];

/**
 * ⚠️ Drift fixed here (Wave E / imp-10b, L-072): mobile previously hand-typed
 * this union (as `POStatus`) with `"PARTIALLY_RECEIVED"` where the schema says
 * `PARTIAL`. This array is the corrected, pinned source.
 */
export const PURCHASE_ORDER_STATUS_VALUES = [
  "DRAFT",
  "SENT",
  "PARTIAL",
  "RECEIVED",
  "CLOSED",
  "CANCELLED",
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUS_VALUES)[number];

// PENDING added (post-dated check payments PR-1, additive-only): a CHECK payment recorded and
// held but not yet clearable/bankable. See finance.prisma's PaymentStatus doc comment.
export const PAYMENT_STATUS_VALUES = ["DRAFT", "PAID", "VOID", "PENDING"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUS_VALUES)[number];

export const PRICE_TYPE_VALUES = ["STANDARD", "SPECIAL", "DISCOUNTED", "MANUAL", "PROMO"] as const;
export type PriceType = (typeof PRICE_TYPE_VALUES)[number];

export const CHECK_STATUS_VALUES = ["RECORDED", "DEPOSITED", "CLEARED", "BOUNCED"] as const;
export type CheckStatus = (typeof CHECK_STATUS_VALUES)[number];

// #2169 (SA-395): a system-written InvoiceItem purpose marker — today only the NSF bounce-fee
// line (the real Prisma enum: `InvoiceItemSystemKind.NSF_FEE`). NOTE: the API never value-imports
// this array (apps/api/src/common/no-runtime-workspace-imports.spec.ts forbids it —
// @routeflow/types ships raw TS, no build step, and would crash `node dist/main.js` at boot);
// apps/api/src/invoices/nsf-line.ts instead value-imports the real generated `@prisma/client`
// enum directly, and the one place that CANNOT do that either (the plain .mjs backfill script,
// apps/api/scripts/backfill-2169-nsf-system-kind.mjs) hand-copies the single string as
// `NSF_FEE_SYSTEM_KIND`, pinned there against the schema source in its own `--self-test`. This
// array is the shared mirror for web/mobile (and this file's own enum-parity pin).
export const INVOICE_ITEM_SYSTEM_KIND_VALUES = ["NSF_FEE", "IMPORTED_SUMMARY"] as const;
export type InvoiceItemSystemKind = (typeof INVOICE_ITEM_SYSTEM_KIND_VALUES)[number];

// SA-436 (#2401): why a (credit note, invoice) pair is never re-applied automatically — the
// CreditNoteApplyBlock row's reason. Mirrors the Prisma enum for the web/mobile "Applied credits"
// panel (SA-436 PR-3).
export const CREDIT_NOTE_APPLY_BLOCK_REASON_VALUES = [
  "UNAPPLIED",
  "UNTICKED",
  "VOID_REVERSAL",
] as const;
export type CreditNoteApplyBlockReason = (typeof CREDIT_NOTE_APPLY_BLOCK_REASON_VALUES)[number];

export const DOCUMENT_NUMBER_TYPE_VALUES = [
  "INVOICE",
  "ESTIMATE",
  "CREDIT_NOTE",
  "PAYMENT",
  "RETURN",
  "ORDER",
] as const;
export type DocumentNumberType = (typeof DOCUMENT_NUMBER_TYPE_VALUES)[number];

export const COSTING_METHOD_VALUES = ["FIFO", "LIFO", "AVCO", "STANDARD", "LAST_COST"] as const;
export type CostingMethod = (typeof COSTING_METHOD_VALUES)[number];

/**
 * SA-804 (1) / B1232: FIFO and LIFO stay in the Prisma enum (removing a Postgres enum value is destructive, and
 * old rows keep their value) but no write may SET them. A stored FIFO/LIFO is costed as AVCO (B1233). The API keeps
 * a literal mirror in `apps/api/src/inventory/costing-method-policy.ts` (it never value-imports this package);
 * `common/costing-method-retired.spec.ts` pins the two equal.
 */
export const RETIRED_COSTING_METHODS = ["FIFO", "LIFO"] as const;
export type RetiredCostingMethod = (typeof RETIRED_COSTING_METHODS)[number];
/** What a picker may offer: every method that is not retired. */
export const SELECTABLE_COSTING_METHODS = ["AVCO", "STANDARD", "LAST_COST"] as const;
export type SelectableCostingMethod = (typeof SELECTABLE_COSTING_METHODS)[number];

export const AUTHORIZATION_STATUS_VALUES = [
  "NONE",
  "PENDING_REVIEW",
  "VERIFIED",
  "EXPIRED",
  "REJECTED",
] as const;
export type AuthorizationStatus = (typeof AUTHORIZATION_STATUS_VALUES)[number];

export const AUTHORIZATION_SOURCE_VALUES = ["RETAILER_SUBMITTED", "WHOLESALER_ADDED"] as const;
export type AuthorizationSource = (typeof AUTHORIZATION_SOURCE_VALUES)[number];

/**
 * ⚠️ Drift fixed here (Wave E / imp-10b, L-072): mobile's `BuyerPromotion.type`
 * omitted `"BUY_N_GET_M"` (present in the schema, on web, and already in
 * `apps/mobile/lib/pricing.ts`'s own `PromotionType` — mobile's BOGO matcher
 * worked around the hole with an explicit `as PromotionType` cast, now removed).
 */
export const PROMOTION_TYPE_VALUES = ["PERCENT", "FIXED", "QTY_BREAK", "BUY_N_GET_M"] as const;
export type PromotionType = (typeof PROMOTION_TYPE_VALUES)[number];

export const PROMOTION_SCOPE_VALUES = ["ALL", "CATEGORY", "PRODUCTS"] as const;
export type PromotionScope = (typeof PROMOTION_SCOPE_VALUES)[number];

export const MIGRATION_SOURCE_VALUES = ["ZOHO", "QUICKBOOKS", "CSV", "PAPER"] as const;
export type MigrationSource = (typeof MIGRATION_SOURCE_VALUES)[number];

export const MIGRATION_JOB_STATUS_VALUES = [
  "FETCHING",
  "STAGED",
  "CONFIRMED",
  "UNDONE",
  "FAILED",
] as const;
export type MigrationJobStatus = (typeof MIGRATION_JOB_STATUS_VALUES)[number];

export const STOCK_COUNT_STATUS_VALUES = ["OPEN", "REVIEW", "COMMITTED", "DISCARDED"] as const;
export type StockCountStatus = (typeof STOCK_COUNT_STATUS_VALUES)[number];

export const SALES_AGENT_STATUS_VALUES = ["ACTIVE", "PAUSED", "STOPPED_FOR_NEW"] as const;
export type SalesAgentStatus = (typeof SALES_AGENT_STATUS_VALUES)[number];

export const COMMISSION_RATE_SOURCE_VALUES = [
  "ORDER_OVERRIDE",
  "CUSTOMER_RATE",
  "AGENT_DEFAULT",
  "NONE",
] as const;
export type CommissionRateSource = (typeof COMMISSION_RATE_SOURCE_VALUES)[number];

export const COMMISSION_ACCRUAL_STATUS_VALUES = [
  "PENDING",
  "PARTIAL",
  "PAYABLE",
  "SETTLED",
  "VOID",
] as const;
export type CommissionAccrualStatus = (typeof COMMISSION_ACCRUAL_STATUS_VALUES)[number];

export const COMMISSION_STATEMENT_STATUS_VALUES = ["PENDING", "APPROVED", "PAID", "VOID"] as const;
export type CommissionStatementStatus = (typeof COMMISSION_STATEMENT_STATUS_VALUES)[number];

export const COMMISSION_STATEMENT_LINE_KIND_VALUES = [
  "CLAIM",
  "ADJUSTMENT",
  "CARRYFORWARD",
] as const;
export type CommissionStatementLineKind = (typeof COMMISSION_STATEMENT_LINE_KIND_VALUES)[number];

export const IMPORT_FILE_STATUS_VALUES = [
  "QUEUED",
  "PROCESSING",
  "CLEAN",
  "NEEDS_REVIEW",
  "DUPLICATE",
  "FAILED",
  "POSTED",
] as const;
export type ImportFileStatus = (typeof IMPORT_FILE_STATUS_VALUES)[number];

export const IMPORT_BATCH_STATUS_VALUES = [
  "PROCESSING",
  "READY",
  "POSTED",
  "PARTIALLY_POSTED",
] as const;
export type ImportBatchStatus = (typeof IMPORT_BATCH_STATUS_VALUES)[number];

export const ROUTE_ORIGIN_KIND_VALUES = ["TENANT", "DRIVER", "ADDRESS"] as const;
export type RouteOriginKind = (typeof ROUTE_ORIGIN_KIND_VALUES)[number];

export const ROUTE_END_KIND_VALUES = ["NONE", "RETURN_TO_START", "DRIVER_HOME", "ADDRESS"] as const;
export type RouteEndKind = (typeof ROUTE_END_KIND_VALUES)[number];

export const ROUTE_OPTIMIZE_METRIC_VALUES = ["TIME", "DISTANCE"] as const;
export type RouteOptimizeMetric = (typeof ROUTE_OPTIMIZE_METRIC_VALUES)[number];

export const CHANGE_REQUEST_TYPE_VALUES = [
  "ADD_ITEM",
  "CHANGE_QTY",
  "REMOVE_ITEM",
  "NOTE",
] as const;
export type ChangeRequestType = (typeof CHANGE_REQUEST_TYPE_VALUES)[number];

export const CHANGE_REQUEST_STATUS_VALUES = ["PENDING", "APPROVED", "DECLINED"] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUS_VALUES)[number];

export const RECURRING_FREQUENCY_VALUES = ["WEEKLY", "BIWEEKLY", "MONTHLY"] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCY_VALUES)[number];

export const MOVEMENT_TYPE_VALUES = [
  "PURCHASE",
  "SALE",
  "ADJUSTMENT",
  "RETURN",
  "WRITE_OFF",
  "COST_BASIS",
  "LANDED_COST",
] as const;
export type MovementType = (typeof MOVEMENT_TYPE_VALUES)[number];

/**
 * SA-804(3): why a stock ADJUSTMENT was made (NULL on history and on every other movement type).
 * A write-off is DERIVED, never stored: a negative ADJUSTMENT whose reason is in
 * WRITE_OFF_ADJUSTMENT_REASONS (see `isWriteOff` in @routeflow/pricing). OTHER needs a note.
 */
export const ADJUSTMENT_REASON_VALUES = [
  "DAMAGED",
  "EXPIRED",
  "THEFT",
  "SAMPLE",
  "COUNT_CORRECTION",
  "OTHER",
] as const;
export type AdjustmentReason = (typeof ADJUSTMENT_REASON_VALUES)[number];

/** Labels shared by web and mobile, in picker order. */
export const ADJUSTMENT_REASON_LABELS: Record<AdjustmentReason, string> = {
  COUNT_CORRECTION: "Count correction",
  DAMAGED: "Damaged",
  EXPIRED: "Expired",
  THEFT: "Theft or loss",
  SAMPLE: "Sample",
  OTHER: "Other",
};

export const CRM_CONNECTION_STATUS_VALUES = [
  "CONNECTED",
  "NEEDS_ATTENTION",
  "DISCONNECTED",
] as const;
export type CrmConnectionStatus = (typeof CRM_CONNECTION_STATUS_VALUES)[number];

export const CRM_TRIGGER_MODE_VALUES = ["STAGE", "WON"] as const;
export type CrmTriggerMode = (typeof CRM_TRIGGER_MODE_VALUES)[number];

export const MAILBOX_PROVIDER_VALUES = ["GOOGLE", "MICROSOFT"] as const;
export type MailboxProvider = (typeof MAILBOX_PROVIDER_VALUES)[number];

export const MAILBOX_CONNECTION_STATUS_VALUES = ["CONNECTED", "REVOKED", "THROTTLED"] as const;
export type MailboxConnectionStatus = (typeof MAILBOX_CONNECTION_STATUS_VALUES)[number];

export const CRM_HANDOFF_STATUS_VALUES = [
  "PENDING",
  "CREATED",
  "LINKED",
  "WRITEBACK_PENDING",
  "NEEDS_REVIEW",
  "DRY_RUN",
  "SKIPPED",
  "FAILED",
] as const;
export type CrmHandoffStatus = (typeof CRM_HANDOFF_STATUS_VALUES)[number];

// REG-743-F1: the billing plan keys a tenant can be created/downgraded to. Mirrors
// `apps/api/src/billing/plan-catalog.constants.ts`'s `PLAN_KEYS` — the admin "New Tenant" form
// previously hand-typed `["STARTER", "PROFESSIONAL", "ENTERPRISE"]`, a non-existent
// "PROFESSIONAL" key with GROWTH/SCALE missing.
//
// WP1 (lite-L2, REG-743-F4): LITE is an invite-only tier ranked below every existing plan, so it
// leads the array — order pin, not hardcoded indices; keep set-equal to the API's local mirror
// (see `apps/api/src/common/enum-parity.spec.ts`'s REG-743-F4 case).
//
// SA-1254 V1 (P-41): CORE (Essentials) and ALL_IN (Pro) join by price. The order must equal the
// API's, not only the set (plan-key-mirror-order.parity.spec.ts).
export const PLAN_KEYS = [
  "LITE",
  "STARTER",
  "CORE",
  "GROWTH",
  "ALL_IN",
  "SCALE",
  "ENTERPRISE",
] as const;
export type PlanKey = (typeof PLAN_KEYS)[number];

// SA-1254 V2 (P-41): keys in the vocabulary that no published catalog version holds yet. The
// server refuses them on every write until a published row exists. This list keeps the admin
// plan pickers from offering them on their catalog-unavailable fallback, or in the tier preview.
// The v14 publish PR empties it in the same diff that publishes the rows.
export const PLAN_KEYS_AWAITING_CATALOG: readonly PlanKey[] = ["CORE", "ALL_IN"] as const;

// REG-743-N6: pinned set-equal to the generated Prisma `TenantClass` enum (see
// `enum-parity.spec.ts`'s `ENUM_TABLE` row) — consumed by `create-tenant.dto.ts`'s `@IsIn` and
// the admin "New Tenant" form.
export const TENANT_CLASS_VALUES = ["DEMO", "INTERNAL", "PRODUCTION", "TEST"] as const;

// Post-dated check payments PR-1 (additive-only): why a CHECK bounced. Pinned set-equal to the
// generated Prisma `CheckReturnReason` enum (see `enum-parity.spec.ts`'s `ENUM_TABLE` row). No
// read/write path sets or reads this yet — a later PR wires the check-lifecycle transition that
// does.
export const CHECK_RETURN_REASON_VALUES = [
  "NSF",
  "ACCOUNT_CLOSED",
  "STOP_PAYMENT",
  "OTHER",
] as const;
export type CheckReturnReason = (typeof CHECK_RETURN_REASON_VALUES)[number];

// SA-1552 PR0 (one refund model): what a CustomerRefund pays back, and its state. Pinned set-equal to the Prisma
// `CustomerRefundSourceKind` and `CustomerRefundStatus` enums by `enum-parity.spec.ts`.
export const CUSTOMER_REFUND_SOURCE_KIND_VALUES = ["RETURN", "ADVANCE", "CREDIT_NOTE"] as const;
export type CustomerRefundSourceKind = (typeof CUSTOMER_REFUND_SOURCE_KIND_VALUES)[number];
export const CUSTOMER_REFUND_STATUS_VALUES = [
  "REQUESTED",
  "PAID",
  "REJECTED",
  "CANCELLED",
  "VOID",
] as const;
export type CustomerRefundStatus = (typeof CUSTOMER_REFUND_STATUS_VALUES)[number];

// W-1469 H-4 (SA-1549 (b)): the surface a payment was recorded through (Prisma `PaymentRecordedVia`). Pinned set-equal
// by `enum-parity.spec.ts`. A null on the row means "Not recorded" (written before the column existed).
export const PAYMENT_RECORDED_VIA_VALUES = [
  "STAFF",
  "DRIVER",
  "COUNTER",
  "BUYER_ONLINE",
  "IMPORT",
  "SYSTEM",
] as const;
export type PaymentRecordedVia = (typeof PAYMENT_RECORDED_VIA_VALUES)[number];
export type TenantClass = (typeof TENANT_CLASS_VALUES)[number];

// Feature grants PR-1: per-tenant entitlement override effect. Pinned set-equal to the
// generated Prisma `FeatureOverrideEffect` enum (see `enum-parity.spec.ts`'s `ENUM_TABLE` row).
export const FEATURE_OVERRIDE_EFFECT_VALUES = ["GRANT", "DENY"] as const;
export type FeatureOverrideEffect = (typeof FEATURE_OVERRIDE_EFFECT_VALUES)[number];

// Feature grants v2 PR-3 (2026-09-17): why an override exists, for MRR-truth and the console's
// "why" popover — see FeatureOverrideKind in apps/api/prisma/schema/platform.prisma.
export const FEATURE_OVERRIDE_KIND_VALUES = [
  "PILOT",
  "SUPPORT",
  "COMP",
  "TRIAL",
  "GRANDFATHER",
] as const;
export type FeatureOverrideKind = (typeof FEATURE_OVERRIDE_KIND_VALUES)[number];

// Public demo booking (2026-09-16): pinned set-equal to the generated Prisma
// `DemoBookingStatus` enum (see `enum-parity.spec.ts`'s `ENUM_TABLE` row).
// Consumed by the marketing site's demo-booking client instead of a
// hand-typed local union (lesson L-072: a hand-typed mirror is how three
// real bugs shipped).
export const DEMO_BOOKING_STATUS_VALUES = ["CONFIRMED", "CANCELLED", "COMPLETED"] as const;
export type DemoBookingStatus = (typeof DEMO_BOOKING_STATUS_VALUES)[number];

// Multi-category labels (2026-09-19): pinned set-equal to the generated Prisma
// `LabelMode` enum (see `enum-parity.spec.ts`'s `ENUM_TABLE` row). L-072: a
// hand-typed local mirror is how three real bugs shipped.
export const LABEL_MODE_VALUES = ["INCLUDE", "EXCLUDE"] as const;
export type LabelMode = (typeof LABEL_MODE_VALUES)[number];

// Selling restrictions (2026-09-19): pinned set-equal to the generated Prisma
// `RestrictionJurisdiction` / `RestrictionSurface` enums (see
// `enum-parity.spec.ts`'s `ENUM_TABLE` rows).
export const RESTRICTION_JURISDICTION_VALUES = ["FEDERAL", "STATE"] as const;
export type RestrictionJurisdictionValue = (typeof RESTRICTION_JURISDICTION_VALUES)[number];

export const RESTRICTION_SURFACE_VALUES = ["ALL", "BUYER_PORTAL"] as const;
export type RestrictionSurfaceValue = (typeof RESTRICTION_SURFACE_VALUES)[number];

// Selling restrictions tenant policy (2026-09-19): NOT a Prisma enum — the value of the tenant's
// `SystemConfig` row `selling_restrictions.governing_address`. Which customer address TYPE governs a
// STATE rule first when the customer has DEFAULT addresses of both types (owner ruling D4).
export const RESTRICTION_ADDRESS_PRECEDENCE_VALUES = ["BILLING_FIRST", "SHIPPING_FIRST"] as const;
export type RestrictionAddressPrecedence = (typeof RESTRICTION_ADDRESS_PRECEDENCE_VALUES)[number];

/** Why a TenantFeatureConfigSnapshot was taken (Lane B A2): automatic on a downgrade, or by an admin. */
export const SNAPSHOT_REASON_VALUES = ["DOWNGRADE", "MANUAL"] as const;
export type SnapshotReasonValue = (typeof SNAPSHOT_REASON_VALUES)[number];

// Order tracking (#2095): the three statuses the tracking payload (`./order-tracking.ts`) carries,
// pinned set-equal to the generated Prisma `OrderStatus` / `RouteRunStatus` / `RouteRunStopStatus`
// enums (see `enum-parity.spec.ts`'s `ENUM_TABLE` rows). The derived types are `…Value`, not the
// bare names: `../index.ts` still exports hand-written legacy TS enums under `OrderStatus`,
// `RouteRunStatus` and `RouteRunStopStatus` (its `OrderStatus` lacks DRAFT and
// PARTIALLY_DELIVERED), and a local export silently shadows a same-named `export *`.
export const ORDER_STATUS_VALUES = [
  "DRAFT",
  "PENDING",
  "CONFIRMED",
  "OUT_FOR_DELIVERY",
  "PARTIALLY_DELIVERED",
  "DELIVERED",
  "CANCELLED",
  "REFUSED",
] as const;
export type OrderStatusValue = (typeof ORDER_STATUS_VALUES)[number];

/**
 * SA-1124 (SA-817 §6): why an order needs a person's look. Mirrors the Prisma `OrderReviewFlagKind`
 * (pinned by `enum-parity.spec.ts`); the Needs-review UI keys its reason text on it, so a new kind fails the type-check.
 */
export const ORDER_REVIEW_FLAG_KIND_VALUES = [
  "PRICE_CHANGED_OFFLINE",
  "RESTRICTED",
  "LICENSE_REQUIRED",
  "CREDIT_BLOCKED",
  "OPEN_ORDER_EXISTS",
  "BACKORDERED_OFFLINE",
] as const;
export type OrderReviewFlagKindValue = (typeof ORDER_REVIEW_FLAG_KIND_VALUES)[number];

/**
 * SA-1215 set 4 (P-85): whether a PO charge is an estimate or the actual (an ACTUAL points at its vendor bill). Mirrors the
 * Prisma `PurchaseOrderChargeKind` (pinned by `enum-parity.spec.ts`).
 */
export const PURCHASE_ORDER_CHARGE_KIND_VALUES = ["ESTIMATE", "ACTUAL"] as const;
export type PurchaseOrderChargeKindValue = (typeof PURCHASE_ORDER_CHARGE_KIND_VALUES)[number];

/**
 * SA-1215 set 4 (P-85): how a PO charge is spread over the PO's lines. Mirrors the Prisma `PurchaseOrderChargeBasis`
 * (pinned by `enum-parity.spec.ts`).
 */
export const PURCHASE_ORDER_CHARGE_BASIS_VALUES = ["VALUE", "QUANTITY", "MANUAL"] as const;
export type PurchaseOrderChargeBasisValue = (typeof PURCHASE_ORDER_CHARGE_BASIS_VALUES)[number];

/**
 * W-1483 P2 (SA-1540 3.3): how one PO-charge allocation share was booked by a posting. Only CAPITALISED may put money into stock.
 * Mirrors the Prisma `PurchaseOrderChargePostingMode` (pinned by `enum-parity.spec.ts`).
 */
export const PURCHASE_ORDER_CHARGE_POSTING_MODE_VALUES = [
  "CAPITALISED",
  "EXPENSED_STANDARD",
  "EXPENSED_NO_STOCK",
  "EXPENSED_LEDGER_GAP",
] as const;
export type PurchaseOrderChargePostingModeValue =
  (typeof PURCHASE_ORDER_CHARGE_POSTING_MODE_VALUES)[number];

/**
 * SA-1101: the order is done — not routable, not open, not cancellable, not releasable. ONE list, read by
 * the API, web and mobile by name; `terminal-order-status-lists.spec.ts` fails any new array that names
 * both DELIVERED and CANCELLED without REFUSED or this constant.
 */
export const TERMINAL_ORDER_STATUSES = ["DELIVERED", "REFUSED", "CANCELLED"] as const;
/**
 * UX guide B12: an order that is in progress (accepted, not done): what the buyer's "Active" tab and the dashboard
 * count mean. DRAFT, ACTIVE and TERMINAL partition `ORDER_STATUS_VALUES` (pinned in `terminal-order-status-lists.spec.ts`).
 */
export const ACTIVE_ORDER_STATUSES = [
  "PENDING",
  "CONFIRMED",
  "OUT_FOR_DELIVERY",
  "PARTIALLY_DELIVERED",
] as const;
/** UX guide B12: the status GROUPS a list may ask for instead of one status. */
export const ORDER_STATUS_GROUP_VALUES = ["ACTIVE"] as const;
export type OrderStatusGroupValue = (typeof ORDER_STATUS_GROUP_VALUES)[number];
/** SA-1101: the delivery visit happened, so billing is on the delivered basis (final draft, no mirror). */
export const POST_DELIVERY_ORDER_STATUSES = ["DELIVERED", "REFUSED"] as const;

export function isTerminalOrderStatus(status: string | null | undefined): boolean {
  return (TERMINAL_ORDER_STATUSES as readonly string[]).includes(status ?? "");
}
export function isPostDeliveryOrderStatus(status: string | null | undefined): boolean {
  return (POST_DELIVERY_ORDER_STATUSES as readonly string[]).includes(status ?? "");
}

/** Prisma `ItemStatus` — an order line's fulfilment status (#2703). */
export const ITEM_STATUS_VALUES = [
  "PENDING",
  "CONFIRMED",
  "PARTIAL",
  "DELIVERED",
  "CANCELLED",
] as const;
export type ItemStatus = (typeof ITEM_STATUS_VALUES)[number];

/** Prisma `PaymentMethod` — an invoice payment's method (#2703). */
export const PAYMENT_METHOD_VALUES = [
  "CASH",
  "CHECK",
  "ACH",
  "OTHER",
  "CREDIT_NOTE",
  "ADVANCE",
  "CREDIT_CARD",
  "ZELLE",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHOD_VALUES)[number];

/**
 * SA-1026: the methods staff may say they EXPECT to be paid by, with nothing in hand yet ("To collect"). A subset of
 * `PAYMENT_METHOD_VALUES`; cash or card later is one value here plus UI. Not a Prisma enum: the column reuses `PaymentMethod`.
 */
export const TO_COLLECT_METHOD_VALUES = ["CHECK"] as const;
export type ToCollectMethod = (typeof TO_COLLECT_METHOD_VALUES)[number];

/**
 * SA-1026: the derived "To collect" state of an invoice, an order or a sale, read from the wire (clients never compute it).
 * UNKNOWN is a status the rule has no answer for (a DRAFT or a new status): it is SHOWN as To collect, never hidden.
 */
export const TO_COLLECT_STATE_VALUES = ["TO_COLLECT", "NONE", "UNKNOWN"] as const;
export type ToCollectState = (typeof TO_COLLECT_STATE_VALUES)[number];

export const ROUTE_RUN_STATUS_VALUES = [
  "SCHEDULED",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
] as const;
export type RouteRunStatusValue = (typeof ROUTE_RUN_STATUS_VALUES)[number];

export const ROUTE_RUN_STOP_STATUS_VALUES = [
  "PENDING",
  "IN_PROGRESS",
  "COMPLETED",
  "SKIPPED",
] as const;
export type RouteRunStopStatusValue = (typeof ROUTE_RUN_STOP_STATUS_VALUES)[number];

// #2717 M1 (SA-572a): the catalog role of a Product row. Constant default; NOT backfilled in
// M1 and read by nothing in M1 (variant-ness stays parentProductId != null). Values beyond
// STANDARD are M2+.
export const PRODUCT_KIND_VALUES = ["STANDARD", "FAMILY", "VARIANT", "RECIPE"] as const;
export type ProductKind = (typeof PRODUCT_KIND_VALUES)[number];

// #2717 M1 (SA-572a): the packaging level a barcode or a ProductUnit sits at.
export const PACKAGING_LEVEL_VALUES = [
  "UNIT",
  "INNER",
  "BOX",
  "CASE",
  "DISPLAY",
  "PALLET",
] as const;
export type PackagingLevel = (typeof PACKAGING_LEVEL_VALUES)[number];

// #2717 M1 (SA-572a): the barcode symbology, inferred from the code
// (apps/api/src/common/barcode-symbology.ts).
export const BARCODE_SYMBOLOGY_VALUES = [
  "UPC_A",
  "UPC_E",
  "EAN_8",
  "EAN_13",
  "GTIN_14",
  "CODE128",
  "OTHER",
] as const;
export type BarcodeSymbology = (typeof BARCODE_SYMBOLOGY_VALUES)[number];

// #2717 M1 (SA-572a): ENTERED = a code someone entered or scanned for this level; COPIED = the
// owner's rule "one barcode ⇒ the units share it": the unit row copied from the box row.
export const BARCODE_ORIGIN_VALUES = ["ENTERED", "COPIED"] as const;
export type BarcodeOrigin = (typeof BARCODE_ORIGIN_VALUES)[number];

// #2717 M2 (SA-574): the lifecycle of one recipe version (a fixed mix of a family's variants sold
// as one RECIPE product). DRAFT is editable; ACTIVE and RETIRED are immutable (I3).
export const RECIPE_STATUS_VALUES = ["DRAFT", "ACTIVE", "RETIRED"] as const;
export type RecipeStatus = (typeof RECIPE_STATUS_VALUES)[number];

// SA-603: lifecycle of one outbound transactional email attempt (EmailDelivery.status).
export const EMAIL_DELIVERY_STATUS_VALUES = [
  "QUEUED",
  "SENT",
  "FAILED",
  "BOUNCED",
  "WOULD_SEND",
  "OPTED_OUT",
] as const;
export type EmailDeliveryStatus = (typeof EMAIL_DELIVERY_STATUS_VALUES)[number];

/** SA-138: the layer a tenant POLICY value applies to (PolicyValue.scopeType). */
export const POLICY_SCOPE_TYPE_VALUES = ["TENANT", "CATEGORY", "CUSTOMER"] as const;
export type PolicyScopeTypeValue = (typeof POLICY_SCOPE_TYPE_VALUES)[number];

/** #2653 (SA-542b): which realm minted a sign-in handoff code (Prisma `HandoffRealm`). */
export const HANDOFF_REALM_VALUES = ["STAFF", "BUYER"] as const;
export type HandoffRealm = (typeof HANDOFF_REALM_VALUES)[number];

// #2717 M3 (SA-572): how a document line was composed. NULL on the row = a plain single line
// (SINGLE is never materialised); FIXED = a RECIPE product with frozen component snapshots; FLEX is
// reserved for M3b.
export const COMPOSITION_MODE_VALUES = ["SINGLE", "FIXED", "FLEX"] as const;
export type CompositionMode = (typeof COMPOSITION_MODE_VALUES)[number];

// SA-650 (counter sales): how an order is fulfilled (Prisma `FulfillPath`). PICKUP = counter sale /
// in-store pickup; the API refuses it on every write DTO until the counter-sale API lands.
export const FULFILL_PATH_VALUES = ["ROUTE", "SHIP", "PICKUP"] as const;
export type FulfillPath = (typeof FULFILL_PATH_VALUES)[number];

// Per-operator feature groups (Prisma `OperatorPermissionGroup`, `User.deniedPermissionGroups`). The
// order here is the display order of the switches (see `PERMISSION_GROUPS` in ./permissions).
export const OPERATOR_PERMISSION_GROUP_VALUES = [
  "ORDERS",
  "DISPATCH",
  "CUSTOMERS",
  "CATALOG",
  "PRICING",
  "REGULATED",
  "FINANCE",
  "NOTIFICATIONS",
  "REPORTS",
  "BAD_DEBT",
  "COUNTER",
  "PAYMENT_SPLIT",
  "ISSUED_EDIT",
] as const;
export type OperatorPermissionGroup = (typeof OPERATOR_PERMISSION_GROUP_VALUES)[number];

// W-1496 T3a (SA-1550 #1): the saved-layout table (Prisma `SurfaceLayout`). `surface` names the screen, `scope` who the row applies to.
export const SURFACE_KIND_VALUES = ["NAV", "DASHBOARD"] as const;
export type SurfaceKind = (typeof SURFACE_KIND_VALUES)[number];
export const SURFACE_SCOPE_VALUES = ["TENANT", "ROLE", "USER"] as const;
export type SurfaceScope = (typeof SURFACE_SCOPE_VALUES)[number];

// SA-1050: the kind of a bad-debt write-off ledger row (Prisma `InvoiceWriteOffKind`). A WRITE_OFF has a positive
// amount; a REINSTATE is its exact negative. The invoice history reads it on the web.
export const INVOICE_WRITE_OFF_KIND_VALUES = ["WRITE_OFF", "REINSTATE"] as const;
export type InvoiceWriteOffKind = (typeof INVOICE_WRITE_OFF_KIND_VALUES)[number];

// M11: the billing usage meters (Prisma `MeterKey`, returned by `GET /billing/usage`). The web
// meter labels are keyed on this union, so a new server meter is a type error, not a raw key.
export const METER_KEY_VALUES = ["SEATS", "ROUTES", "SCANS", "MSGS", "CUSTOMERS"] as const;
export type MeterKey = (typeof METER_KEY_VALUES)[number];

// SA-761 / SA-772 folder 1 (sitting 4): where `Order.taxRate` was taken from when the order was stamped (Prisma
// `TaxRateSource`). LEGACY_INFERRED labels a pre-snapshot order whose rate the B294 backfill inferred from its totals.
export const TAX_RATE_SOURCE_VALUES = [
  "TENANT_DEFAULT",
  "CUSTOMER_EXEMPT",
  "LEGACY_INFERRED",
] as const;
export type TaxRateSource = (typeof TAX_RATE_SOURCE_VALUES)[number];

// SA-760 R-3 / SA-772 folder 3 (sitting 4): an order invoice's billing role (Prisma `InvoiceOrderBillingRole`,
// `Invoice.orderBillingRole`). Only MIRROR drafts are ever rebuilt automatically; a PARTIAL is never re-billed.
export const INVOICE_ORDER_BILLING_ROLE_VALUES = [
  "MIRROR",
  "PARTIAL",
  "REMAINDER",
  "MANUAL",
] as const;
export type InvoiceOrderBillingRole = (typeof INVOICE_ORDER_BILLING_ROLE_VALUES)[number];

// SA-824: the scope of a payment Idempotency-Key (Prisma `PaymentIdempotencyScope`): the three money-in writers
// that claim a key. Shared by the api and the key-status answers the web and mobile read (L-072).
export const PAYMENT_IDEMPOTENCY_SCOPE_VALUES = [
  "STANDALONE_PAYMENT",
  "INVOICE_PAYMENT",
  "ADVANCE_PAYMENT",
] as const;
export type PaymentIdempotencyScope = (typeof PAYMENT_IDEMPOTENCY_SCOPE_VALUES)[number];

/** W-819 / SA-930 section 4: what a counter drawer event records. OPENING_FLOAT today; cash drops and paid-outs are the seam. */
export const COUNTER_DRAWER_EVENT_KIND_VALUES = ["OPENING_FLOAT"] as const;
export type CounterDrawerEventKind = (typeof COUNTER_DRAWER_EVENT_KIND_VALUES)[number];

// SA-1049 R5: the status/plan enums the platform-admin badge renders (Prisma `TenantStatus`, `TenantPlan`,
// `UserStatus`, `BuyerAccountStatus`, `CustomerLinkStatus`). The derived types are `…Value`: `../index.ts` still
// exports a hand-written legacy `enum UserStatus`, and a local export would silently shadow it.
export const TENANT_STATUS_VALUES = [
  "TRIAL",
  "ACTIVE",
  "READ_ONLY",
  "SUSPENDED",
  "CANCELLED",
] as const;
export type TenantStatusValue = (typeof TENANT_STATUS_VALUES)[number];

export const TENANT_PLAN_VALUES = [
  "STARTER",
  "TEAM",
  "BUSINESS",
  "PROFESSIONAL",
  "ENTERPRISE",
  "GROWTH",
  "SCALE",
  "LITE",
  "CORE",
  "ALL_IN",
] as const;
export type TenantPlanValue = (typeof TENANT_PLAN_VALUES)[number];

export const USER_STATUS_VALUES = ["ACTIVE", "INACTIVE", "SUSPENDED"] as const;
export type UserStatusValue = (typeof USER_STATUS_VALUES)[number];

export const BUYER_ACCOUNT_STATUS_VALUES = ["ACTIVE", "SUSPENDED", "DELETED"] as const;
export type BuyerAccountStatusValue = (typeof BUYER_ACCOUNT_STATUS_VALUES)[number];

export const CUSTOMER_LINK_STATUS_VALUES = [
  "INVITED",
  "PENDING_SELLER_APPROVAL",
  "ACTIVE",
  "DISCONNECTED",
] as const;
export type CustomerLinkStatusValue = (typeof CUSTOMER_LINK_STATUS_VALUES)[number];

/**
 * SA-1295 A2 (QuickBooks history import, Sitting 1): the six brand-new Prisma enums the import screen reads. Each mirrors
 * its Prisma enum (pinned by `enum-parity.spec.ts`, L-072): batch status, file kind, issue severity, document kind, line
 * kind and item match method.
 */
export const LEGACY_IMPORT_BATCH_STATUS_VALUES = [
  "UPLOADED",
  "PARSING",
  "STAGED",
  "CONFIRMED",
  "DISCARDED",
  "FAILED",
] as const;
export type LegacyImportBatchStatusValue = (typeof LEGACY_IMPORT_BATCH_STATUS_VALUES)[number];

export const LEGACY_IMPORT_FILE_KIND_VALUES = [
  "SALES_LINES",
  "OPEN_ITEMS",
  "PAYMENTS",
  "CREDIT_MEMOS",
  "CUSTOMER_LIST",
  "ITEM_LIST",
  "API_PULL",
] as const;
export type LegacyImportFileKindValue = (typeof LEGACY_IMPORT_FILE_KIND_VALUES)[number];

export const LEGACY_IMPORT_ISSUE_SEVERITY_VALUES = ["ERROR", "WARNING"] as const;
export type LegacyImportIssueSeverityValue = (typeof LEGACY_IMPORT_ISSUE_SEVERITY_VALUES)[number];

export const LEGACY_SALES_DOCUMENT_KIND_VALUES = [
  "INVOICE",
  "CREDIT_MEMO",
  "SALES_RECEIPT",
  "REFUND_RECEIPT",
  "NEGATIVE_UNKNOWN",
  "PAYMENT",
] as const;
export type LegacySalesDocumentKindValue = (typeof LEGACY_SALES_DOCUMENT_KIND_VALUES)[number];

export const LEGACY_SALES_LINE_KIND_VALUES = [
  "PRODUCT",
  "SHIPPING",
  "DISCOUNT",
  "NOTE",
  "OTHER",
  "TAX",
] as const;
export type LegacySalesLineKindValue = (typeof LEGACY_SALES_LINE_KIND_VALUES)[number];

export const LEGACY_ITEM_MATCH_METHOD_VALUES = [
  "EXACT",
  "NORMALISED",
  "ALIAS",
  "MANUAL",
  "NONE",
] as const;
export type LegacyItemMatchMethodValue = (typeof LEGACY_ITEM_MATCH_METHOD_VALUES)[number];

/** SA-1304: TenantSubscription.cycle (Prisma BillingCycle). The one source of every client-side cycle type. */
export const BILLING_CYCLE_VALUES = ["MONTHLY", "ANNUAL"] as const;
export type BillingCycle = (typeof BILLING_CYCLE_VALUES)[number];

/**
 * SA-1313 + A1 (group N): CollectionEntry.kind (Prisma CollectionEntryKind). Every value of the group is declared at
 * once so no later sitting is needed; the one writer refuses a kind until its slice turns it on (NOT_YET).
 * W-1490: ANSWER, SNOOZE_CLEARED, REMINDER_SENT. W-1493: CONTACT … COLLECTOR_ASSIGNED. W-1475 / W-1493 Q7: STATEMENT_SENT.
 */
export const COLLECTION_ENTRY_KIND_VALUES = [
  "ANSWER",
  "SNOOZE_CLEARED",
  "REMINDER_SENT",
  "CONTACT",
  "PROMISE",
  "PROMISE_CLEARED",
  "DISPUTE_OPENED",
  "DISPUTE_RESOLVED",
  "COLLECTOR_ASSIGNED",
  "STATEMENT_SENT",
] as const;
export type CollectionEntryKindValue = (typeof COLLECTION_ENTRY_KIND_VALUES)[number];

/** SA-1313 (W-1490 owner Q1 (a)): the answer staff pick on a follow-up (Prisma CollectionOutcome). */
export const COLLECTION_OUTCOME_VALUES = [
  "NO_ANSWER",
  "LEFT_MESSAGE",
  "WILL_PAY",
  "PAID_ALREADY",
  "DISPUTED",
  "OTHER",
  "RECEIVED",
  "PARTIALLY_RECEIVED",
  "NOT_RECEIVED",
  "ALREADY_RECORDED",
  "REVIEW_LATER",
] as const;
export type CollectionOutcomeValue = (typeof COLLECTION_OUTCOME_VALUES)[number];

/** SA-1313 (W-1493): how staff reached the customer (Prisma ContactChannel). Only EMAIL is sent from RouteFlow. */
export const CONTACT_CHANNEL_VALUES = ["CALL", "EMAIL", "SMS", "VISIT"] as const;
export type ContactChannelValue = (typeof CONTACT_CHANNEL_VALUES)[number];
