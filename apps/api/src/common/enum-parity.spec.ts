import * as fs from "fs";
import * as path from "path";
import * as PrismaEnums from "@prisma/client";
import {
  PLAN_KEYS as API_PLAN_KEYS,
  FLAG_KEYS as API_FLAG_KEYS,
} from "../billing/plan-catalog.constants";
import { BLOCKING_PAYMENT_STATUSES, SELL_LEVEL_VALUES } from "@routeflow/pricing";

/**
 * Guards the class of bug found by the Wave E DTO sweep (imp-10b): web and
 * mobile hand-type a client-side string union for every Prisma enum they
 * mirror, and those unions drift silently — a value invented (mobile
 * `VendorBillStatus` had `"FULL"`, which has never existed), a value renamed
 * (mobile `POStatus` had `"PARTIALLY_RECEIVED"` where the schema says
 * `PARTIAL`), a value omitted (mobile `BuyerPromotion.type` lacked
 * `"BUY_N_GET_M"`; both apps' `VendorBillStatus` omitted `OVERDUE`; both
 * apps' `EstimateStatus` invented a phantom `"EXPIRED"`).
 *
 * Fix: one const-array union per Prisma enum lives in
 * `packages/types/api/enums.ts`; both apps import it instead of hand-typing
 * their own. This spec has two layers:
 *
 * 1. A generic parity table — every shared array in `packages/types/api/enums.ts`
 *    must be set-equal to the corresponding `@prisma/client` enum's `Object.values()`.
 *    The import is guarded (never `require` at module scope unguarded) so a
 *    missing export fails on its OWN value (an empty actual array diffed
 *    against the real Prisma values), not a hard "Cannot find module" crash
 *    that kills every case in the file at once.
 * 2. A regression layer that reads the actual CURRENT source text of the
 *    specific web/mobile files that drifted and asserts they no longer
 *    hand-declare a conflicting literal union — this is what fails TODAY,
 *    before the fix, showing the real wrong values.
 */

const REPO_ROOT = path.resolve(__dirname, "../../../..");

function readSharedEnums(): Record<string, unknown> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require("@routeflow/types") as Record<string, unknown>;
  } catch {
    return {};
  }
}

const SHARED = readSharedEnums();

/** [array export name in packages/types/api/enums.ts, key on @prisma/client's enum namespace] */
const ENUM_TABLE: Array<[string, keyof typeof PrismaEnums]> = [
  ["ESTIMATE_STATUS_VALUES", "EstimateStatus"],
  ["COUNTER_DRAWER_EVENT_KIND_VALUES", "CounterDrawerEventKind"],
  ["SURFACE_KIND_VALUES", "SurfaceKind"],
  ["SURFACE_SCOPE_VALUES", "SurfaceScope"],
  ["EXPENSE_STATUS_VALUES", "ExpenseStatus"],
  ["INVOICE_STATUS_VALUES", "InvoiceStatus"],
  ["RETURN_STATUS_VALUES", "ReturnStatus"],
  ["RETURN_REASON_VALUES", "ReturnReason"],
  ["RETURN_KIND_VALUES", "ReturnKind"],
  ["CREDIT_NOTE_STATUS_VALUES", "CreditNoteStatus"],
  ["REGULATED_FILING_STATUS_VALUES", "RegulatedFilingStatus"],
  ["INVOICE_TREATMENT_VALUES", "InvoiceTreatment"],
  ["REPORT_CADENCE_VALUES", "ReportCadence"],
  ["TRACKED_CATEGORY_TAX_TYPE_VALUES", "TrackedCategoryTaxType"],
  ["INVOICE_SCAN_STATUS_VALUES", "InvoiceScanStatus"],
  ["SUPPLIER_STATEMENT_SCAN_STATUS_VALUES", "SupplierStatementScanStatus"],
  ["VENDOR_BILL_STATUS_VALUES", "VendorBillStatus"],
  ["PURCHASE_ORDER_STATUS_VALUES", "PurchaseOrderStatus"],
  ["PAYMENT_STATUS_VALUES", "PaymentStatus"],
  ["PRICE_TYPE_VALUES", "PriceType"],
  ["CHECK_STATUS_VALUES", "CheckStatus"],
  ["DOCUMENT_NUMBER_TYPE_VALUES", "DocumentNumberType"],
  ["COSTING_METHOD_VALUES", "CostingMethod"],
  ["AUTHORIZATION_STATUS_VALUES", "AuthorizationStatus"],
  ["AUTHORIZATION_SOURCE_VALUES", "AuthorizationSource"],
  ["PROMOTION_TYPE_VALUES", "PromotionType"],
  ["PROMOTION_SCOPE_VALUES", "PromotionScope"],
  ["MIGRATION_SOURCE_VALUES", "MigrationSource"],
  ["MIGRATION_JOB_STATUS_VALUES", "MigrationJobStatus"],
  ["STOCK_COUNT_STATUS_VALUES", "StockCountStatus"],
  ["SALES_AGENT_STATUS_VALUES", "SalesAgentStatus"],
  ["COMMISSION_RATE_SOURCE_VALUES", "CommissionRateSource"],
  ["COMMISSION_ACCRUAL_STATUS_VALUES", "CommissionAccrualStatus"],
  ["COMMISSION_STATEMENT_STATUS_VALUES", "CommissionStatementStatus"],
  ["COMMISSION_STATEMENT_LINE_KIND_VALUES", "CommissionStatementLineKind"],
  ["IMPORT_FILE_STATUS_VALUES", "ImportFileStatus"],
  ["IMPORT_BATCH_STATUS_VALUES", "ImportBatchStatus"],
  ["ROUTE_ORIGIN_KIND_VALUES", "RouteOriginKind"],
  ["ROUTE_END_KIND_VALUES", "RouteEndKind"],
  ["ROUTE_OPTIMIZE_METRIC_VALUES", "RouteOptimizeMetric"],
  ["CHANGE_REQUEST_TYPE_VALUES", "ChangeRequestType"],
  ["CHANGE_REQUEST_STATUS_VALUES", "ChangeRequestStatus"],
  ["ITEM_STATUS_VALUES", "ItemStatus"],
  ["PAYMENT_METHOD_VALUES", "PaymentMethod"],
  ["FULFILL_PATH_VALUES", "FulfillPath"],
  ["RECURRING_FREQUENCY_VALUES", "RecurringFrequency"],
  ["MOVEMENT_TYPE_VALUES", "MovementType"],
  ["CRM_CONNECTION_STATUS_VALUES", "CrmConnectionStatus"],
  ["CRM_TRIGGER_MODE_VALUES", "CrmTriggerMode"],
  ["MAILBOX_PROVIDER_VALUES", "MailboxProvider"],
  ["MAILBOX_CONNECTION_STATUS_VALUES", "MailboxConnectionStatus"],
  ["CRM_HANDOFF_STATUS_VALUES", "CrmHandoffStatus"],
  ["TENANT_CLASS_VALUES", "TenantClass"],
  // Multi-category labels + selling restrictions (2026-09-19): all three are
  // brand-new Prisma enums.
  ["LABEL_MODE_VALUES", "LabelMode"],
  ["RESTRICTION_JURISDICTION_VALUES", "RestrictionJurisdiction"],
  ["RESTRICTION_SURFACE_VALUES", "RestrictionSurface"],
  ["SNAPSHOT_REASON_VALUES", "SnapshotReason"],
  // SA-138 policy layer phase 1 (folded into the SA-603 bundle): brand-new Prisma enum.
  ["POLICY_SCOPE_TYPE_VALUES", "PolicyScopeType"],
  // Post-dated check payments PR-1 (2026-09-15): CheckReturnReason is a brand-new Prisma enum
  // (not a value added to an existing one) — see the triage tripwire below.
  ["CHECK_RETURN_REASON_VALUES", "CheckReturnReason"],
  // W-1469 H-4 (SA-1549 (b)): PaymentRecordedVia is a brand-new Prisma enum — see the triage tripwire below.
  ["PAYMENT_RECORDED_VIA_VALUES", "PaymentRecordedVia"],
  // SA-1552 PR0: two brand-new Prisma enums for CustomerRefund — see the triage tripwire below.
  ["CUSTOMER_REFUND_SOURCE_KIND_VALUES", "CustomerRefundSourceKind"],
  ["CUSTOMER_REFUND_STATUS_VALUES", "CustomerRefundStatus"],
  // Feature grants PR-1 (2026-09-16): FeatureOverrideEffect is a brand-new Prisma enum — see
  // the triage tripwire below.
  ["FEATURE_OVERRIDE_EFFECT_VALUES", "FeatureOverrideEffect"],
  // Public demo booking (2026-09-16): another brand-new Prisma enum, mirrored so the marketing
  // site's demo-booking client derives its status type instead of hand-typing a union.
  ["DEMO_BOOKING_STATUS_VALUES", "DemoBookingStatus"],
  // Feature grants v2 PR-0a/PR-3 (2026-09-17): two brand-new Prisma enums, mirrored immediately —
  // FeatureOverrideKind (enums.ts, read by console "why" trace + MRR-truth) and FeatureSource
  // (features.ts, the shared contract — the explain-trace/diff-log `source` field).
  ["FEATURE_OVERRIDE_KIND_VALUES", "FeatureOverrideKind"],
  ["FEATURE_SOURCE_VALUES", "FeatureSource"],
  // Order tracking (#2095): long-standing enums, newly mirrored for the shared tracking payload
  // (packages/types/api/order-tracking.ts) that web and mobile branch on. Existing enums, so the
  // triage count below does not move.
  ["ORDER_STATUS_VALUES", "OrderStatus"],
  // SA-1124 PR-0: brand-new Prisma enum, mirrored immediately — see the triage tripwire below.
  ["ORDER_REVIEW_FLAG_KIND_VALUES", "OrderReviewFlagKind"],
  // SA-1215 set 4 (P-85): two brand-new Prisma enums, mirrored immediately (123 -> 125).
  ["PURCHASE_ORDER_CHARGE_KIND_VALUES", "PurchaseOrderChargeKind"],
  ["PURCHASE_ORDER_CHARGE_BASIS_VALUES", "PurchaseOrderChargeBasis"],
  // W-1483 P2: a brand-new Prisma enum, mirrored immediately (131 -> 132).
  ["PURCHASE_ORDER_CHARGE_POSTING_MODE_VALUES", "PurchaseOrderChargePostingMode"],
  ["ROUTE_RUN_STATUS_VALUES", "RouteRunStatus"],
  ["ROUTE_RUN_STOP_STATUS_VALUES", "RouteRunStopStatus"],
  ["HANDOFF_REALM_VALUES", "HandoffRealm"],
  // M11: the usage meters (a long-standing enum, newly mirrored: the billing page's meter labels are
  // keyed on it, so a new server meter fails the web type-check instead of printing a raw key).
  ["METER_KEY_VALUES", "MeterKey"],
  // #2169 (SA-395): brand-new Prisma enum, mirrored immediately as
  // `INVOICE_ITEM_SYSTEM_KIND_VALUES` — see the triage tripwire below.
  ["INVOICE_ITEM_SYSTEM_KIND_VALUES", "InvoiceItemSystemKind"],
  // SA-436 (#2401): brand-new Prisma enum, mirrored immediately — see the triage tripwire below.
  ["CREDIT_NOTE_APPLY_BLOCK_REASON_VALUES", "CreditNoteApplyBlockReason"],
  // #2159 S1 (wholesaler onboarding): four brand-new Prisma enums, mirrored immediately in
  // packages/types/api/onboarding.ts (the back-office contract) — see the triage tripwire below.
  ["ONBOARDING_STAGE_VALUES", "OnboardingStage"],
  ["ONBOARDING_CASE_STATUS_VALUES", "OnboardingCaseStatus"],
  ["ONBOARDING_STEP_STATUS_VALUES", "OnboardingStepStatus"],
  ["ONBOARDING_ACTOR_TYPE_VALUES", "OnboardingActorType"],
  // #2159 S2 (onboarding intake link): two brand-new Prisma enums, mirrored in onboarding.ts.
  ["INTAKE_SECTION_KEY_VALUES", "IntakeSectionKey"],
  ["INTAKE_SECTION_STATUS_VALUES", "IntakeSectionStatus"],
  // #2717 M1 (SA-572a, #2728 P1): four brand-new Prisma enums, mirrored immediately in
  // packages/types/api/enums.ts — see the triage tripwire below.
  ["PRODUCT_KIND_VALUES", "ProductKind"],
  ["PACKAGING_LEVEL_VALUES", "PackagingLevel"],
  ["BARCODE_SYMBOLOGY_VALUES", "BarcodeSymbology"],
  ["BARCODE_ORIGIN_VALUES", "BarcodeOrigin"],
  // #2717 M2 (SA-574): RecipeStatus, mirrored immediately — see the triage tripwire below.
  ["RECIPE_STATUS_VALUES", "RecipeStatus"],
  // SA-603: EmailDeliveryStatus, mirrored immediately.
  ["EMAIL_DELIVERY_STATUS_VALUES", "EmailDeliveryStatus"],
  // #2717 M3 (SA-572): CompositionMode, mirrored immediately — see the triage tripwire below.
  ["COMPOSITION_MODE_VALUES", "CompositionMode"],
  // Per-operator feature groups: a brand-new Prisma enum, mirrored immediately — see the triage tripwire below.
  ["OPERATOR_PERMISSION_GROUP_VALUES", "OperatorPermissionGroup"],
  // SA-1050 PR-0: the write-off ledger's kind (WRITE_OFF | REINSTATE); the invoice history reads it on the web.
  ["INVOICE_WRITE_OFF_KIND_VALUES", "InvoiceWriteOffKind"],
  // Sitting 4 (SA-772 folders 1 and 3): two brand-new Prisma enums.
  ["TAX_RATE_SOURCE_VALUES", "TaxRateSource"],
  ["INVOICE_ORDER_BILLING_ROLE_VALUES", "InvoiceOrderBillingRole"],
  // SA-824: the payment Idempotency-Key scope, mirrored as the one source of `PaymentKeyScope`.
  ["PAYMENT_IDEMPOTENCY_SCOPE_VALUES", "PaymentIdempotencyScope"],
  // SA-827 PR2: Customer.invoiceUnitDefault, a brand-new Prisma enum.
  ["INVOICE_UNIT_DEFAULT_VALUES", "InvoiceUnitDefault"],
  ["ADJUSTMENT_REASON_VALUES", "AdjustmentReason"],
  // SA-1049 R5: the platform-admin badge's five status/plan enums, existing Prisma enums that were hand-typed.
  ["TENANT_STATUS_VALUES", "TenantStatus"],
  ["TENANT_PLAN_VALUES", "TenantPlan"],
  ["USER_STATUS_VALUES", "UserStatus"],
  ["BUYER_ACCOUNT_STATUS_VALUES", "BuyerAccountStatus"],
  ["CUSTOMER_LINK_STATUS_VALUES", "CustomerLinkStatus"],
  // SA-1295 A2: six brand-new Prisma enums of the QuickBooks history import, mirrored immediately; the existing
  // InvoiceItemSystemKind row above gains IMPORTED_SUMMARY (a value, not an enum). See the triage tripwire below.
  ["LEGACY_IMPORT_BATCH_STATUS_VALUES", "LegacyImportBatchStatus"],
  ["LEGACY_IMPORT_FILE_KIND_VALUES", "LegacyImportFileKind"],
  ["LEGACY_IMPORT_ISSUE_SEVERITY_VALUES", "LegacyImportIssueSeverity"],
  ["LEGACY_SALES_DOCUMENT_KIND_VALUES", "LegacySalesDocumentKind"],
  ["LEGACY_SALES_LINE_KIND_VALUES", "LegacySalesLineKind"],
  ["LEGACY_ITEM_MATCH_METHOD_VALUES", "LegacyItemMatchMethod"],

  // SA-1304 PR-2: BillingCycle, an EXISTING enum (no count change) whose union was hand-typed in four client files.
  ["BILLING_CYCLE_VALUES", "BillingCycle"],

  // SA-1313 / SA-1313 A1 (group N collections tables, migration 20261206000100_collections_tables): three brand-new enums.
  ["COLLECTION_ENTRY_KIND_VALUES", "CollectionEntryKind"],
  ["COLLECTION_OUTCOME_VALUES", "CollectionOutcome"],
  ["CONTACT_CHANNEL_VALUES", "ContactChannel"],
];

describe("enum parity: packages/types/api/enums.ts vs @prisma/client", () => {
  it.each(ENUM_TABLE)("%s matches Object.values(PrismaClient.%s)", (arrayExportName, prismaKey) => {
    const actual = Array.isArray((SHARED as Record<string, unknown>)[arrayExportName])
      ? ((SHARED as Record<string, unknown>)[arrayExportName] as unknown[])
      : [];
    const prismaEnum = PrismaEnums[prismaKey] as Record<string, string> | undefined;
    const expected = prismaEnum ? Object.values(prismaEnum) : [];
    expect(new Set(actual)).toEqual(new Set(expected));
    expect(expected.length).toBeGreaterThan(0); // guard against a bad table row silently vacuous-passing
  });
});

// ─── Triage: every generated Prisma enum is mirrored or deliberately unmirrored, by NAME (L-072) ──

/**
 * `ENUM_TABLE` above is the mirrored SUBSET: most generated enums have no client-side mirror and need none. What has
 * to be caught is a NEW enum arriving unnoticed, because the next thing that happens to it is web or mobile
 * hand-typing a union (the L-072 drift class). So every generated enum is triaged by name:
 *   - mirrored: exactly one `ENUM_TABLE` row, whose `*_VALUES` const has the Prisma members (set-equal, same length);
 *   - deliberately unmirrored: listed in `UNMIRRORED_PRISMA_ENUMS`.
 * And every mirror is real: an `ENUM_TABLE` row names a generated enum, every `*_VALUES` in packages/types/api/enums.ts
 * (the Prisma-mirror file) has a row or is listed in `ENUMS_TS_NON_PRISMA_VALUES`, and no `*_VALUES` export anywhere in
 * `@routeflow/types` is named after a Prisma enum without a row.
 *
 * W-1572 (2026-11-30): this replaced a pinned TOTAL count (`PINNED_PRISMA_ENUM_COUNT`, last 132). Two schema PRs that
 * each add a different enum could never both pass it (each pinned its own total: 133, 134, 135), the same collision
 * class as the ND3 pin C1 removed. Names never collide: a new enum adds its own row (or its own unmirrored entry) and
 * nothing else. The per-enum triage history the count carried is in git (`git log -p -- <this file>`).
 */
const UNMIRRORED_PRISMA_ENUMS: ReadonlySet<string> = new Set([
  // The 28 generated enums the count pin left unmirrored (132 total, 104 mirrored, 2026-11-30). To mirror one, add its
  // `*_VALUES` const and `ENUM_TABLE` row and remove it here. A NEW entry carries its reason on its line.
  "AddonUnit",
  "BuyerMergeRequestStatus",
  "BuyerPaymentRequestKind",
  "BuyerPaymentRequestStatus",
  "CommissionAdjustmentKind",
  "DisconnectedBy",
  "DriverStatus",
  "ImportEntityType",
  "InviteMethod",
  "LedgerEntryType",
  "MergeInitiator",
  "MessageChannel",
  "MutationType",
  "NotificationEvent",
  "OrderSource",
  "PaymentIdempotencyState", // SA-824: server-only; the clients read the by-key body's lowercase `state`
  "PlanVersionStatus",
  "Platform",
  "RouteKind",
  "StagingRecordStatus",
  "StockAlertStatus",
  "StockCountLineMode",
  "ThreadStatus",
  "TobaccoReportStatus",
  "TriageStatus",
  "TxnStatus",
  "UserRole",
  "WaApprovalStatus",
]);

/** `*_VALUES` exports of packages/types/api/enums.ts that are NOT generated Prisma enums (so they have no row). */
const ENUMS_TS_NON_PRISMA_VALUES: ReadonlySet<string> = new Set([
  "OPEN_INVOICE_STATUS_VALUES", // a subset of INVOICE_STATUS_VALUES (pinned by open-invoice-statuses-pin.spec.ts)
  "ORDER_STATUS_GROUP_VALUES", // UX guide B12: list status groups
  "RESTRICTION_ADDRESS_PRECEDENCE_VALUES", // a SystemConfig value, not a column enum
  "RETURN_HOLD_REASON_VALUES", // Return.holdReason is a plain-string column
  "RETURN_PRICE_SOURCE_VALUES", // a plain-string column
  "TO_COLLECT_METHOD_VALUES", // SA-1026: a subset of PAYMENT_METHOD_VALUES
  "TO_COLLECT_STATE_VALUES", // SA-1026: a derived wire state
]);

interface TriageInput {
  /** Generated enums by name: `@prisma/client`'s `$Enums`. */
  prismaEnums: Record<string, Record<string, string>>;
  table: ReadonlyArray<readonly [string, string]>;
  unmirrored: ReadonlySet<string>;
  /** Every export of `@routeflow/types`. */
  shared: Record<string, unknown>;
  /** The `*_VALUES` names packages/types/api/enums.ts exports. */
  enumsTsValues: readonly string[];
  enumsTsNonPrisma: ReadonlySet<string>;
}

/** "ESTIMATE_STATUS" and "EstimateStatus" both become "estimatestatus". */
const squash = (name: string) => name.replace(/_/g, "").toLowerCase();

/** Every way the mirrors and the generated enums disagree; [] when they agree. Pure: the red cases feed it fixtures. */
function triageProblems(i: TriageInput): string[] {
  const problems: string[] = [];
  const mirrorsOf = new Map<string, string[]>();
  const enumsOf = new Map<string, string[]>();
  for (const [c, e] of i.table) {
    mirrorsOf.set(e, [...(mirrorsOf.get(e) ?? []), c]);
    enumsOf.set(c, [...(enumsOf.get(c) ?? []), e]);
  }
  for (const [e, cs] of mirrorsOf)
    if (cs.length > 1)
      problems.push(`${e} has ${cs.length} mirrors (${cs.join(", ")}); exactly one`);
  for (const [c, es] of enumsOf)
    if (es.length > 1)
      problems.push(`${c} has ${es.length} ENUM_TABLE rows (${es.join(", ")}); exactly one`);

  for (const e of Object.keys(i.prismaEnums)) {
    const mirrored = mirrorsOf.has(e);
    const unmirrored = i.unmirrored.has(e);
    if (!mirrored && !unmirrored)
      problems.push(
        `Prisma enum ${e} is untriaged: add its *_VALUES mirror and ENUM_TABLE row, or list it in UNMIRRORED_PRISMA_ENUMS with a reason`,
      );
    if (mirrored && unmirrored)
      problems.push(`Prisma enum ${e} is both mirrored and listed unmirrored`);
  }
  for (const e of i.unmirrored)
    if (!(e in i.prismaEnums))
      problems.push(`UNMIRRORED_PRISMA_ENUMS lists ${e}, which is not a generated Prisma enum`);

  for (const [c, e] of i.table) {
    const prisma = i.prismaEnums[e];
    if (!prisma) {
      problems.push(
        `orphan mirror ${c}: ENUM_TABLE maps it to ${e}, which is not a generated Prisma enum`,
      );
      continue;
    }
    const actual = i.shared[c];
    if (!Array.isArray(actual)) {
      problems.push(`${c} (mirror of ${e}) is not an array export of @routeflow/types`);
      continue;
    }
    const expected = Object.values(prisma);
    const missing = expected.filter((v) => !actual.includes(v));
    const extra = actual.filter((v) => !expected.includes(v as string));
    if (missing.length > 0 || extra.length > 0 || actual.length !== expected.length)
      problems.push(
        `${c} does not match Prisma ${e}: missing [${missing.join(", ")}], extra [${extra.join(", ")}], ` +
          `${actual.length} members vs ${expected.length}`,
      );
  }

  const rowed = new Set(i.table.map(([c]) => c));
  for (const c of i.enumsTsValues)
    if (!rowed.has(c) && !i.enumsTsNonPrisma.has(c))
      problems.push(
        `orphan mirror ${c} in packages/types/api/enums.ts: no ENUM_TABLE row, and not listed in ENUMS_TS_NON_PRISMA_VALUES`,
      );
  for (const c of i.enumsTsNonPrisma)
    if (!i.enumsTsValues.includes(c))
      problems.push(
        `ENUMS_TS_NON_PRISMA_VALUES lists ${c}, which packages/types/api/enums.ts does not export`,
      );
  const enumBySquashed = new Map(Object.keys(i.prismaEnums).map((e) => [squash(e), e]));
  for (const c of Object.keys(i.shared)) {
    if (!c.endsWith("_VALUES") || rowed.has(c)) continue;
    const e = enumBySquashed.get(squash(c.slice(0, -"_VALUES".length)));
    if (e)
      problems.push(
        `${c} is named after Prisma enum ${e} but has no ENUM_TABLE row (an unpinned mirror)`,
      );
  }
  return problems;
}

const PRISMA_ENUMS = PrismaEnums.$Enums as unknown as Record<string, Record<string, string>>;
const ENUMS_TS_VALUES = Array.from(
  fs
    .readFileSync(path.join(REPO_ROOT, "packages/types/api/enums.ts"), "utf8")
    .matchAll(/^export const ([A-Z][A-Z0-9_]*_VALUES)\b/gm),
).map((m) => m[1]);
const REAL: TriageInput = {
  prismaEnums: PRISMA_ENUMS,
  table: ENUM_TABLE,
  unmirrored: UNMIRRORED_PRISMA_ENUMS,
  shared: SHARED,
  enumsTsValues: ENUMS_TS_VALUES,
  enumsTsNonPrisma: ENUMS_TS_NON_PRISMA_VALUES,
};

describe("enum triage (L-072, W-1572): every generated Prisma enum is mirrored or deliberately unmirrored, by name", () => {
  it("the real mirrors and the generated enums agree, with no count to bump", () => {
    expect(triageProblems(REAL)).toEqual([]);
    // Guards against a vacuous pass (an empty client, an unreadable enums.ts).
    expect(Object.keys(PRISMA_ENUMS).length).toBeGreaterThan(ENUM_TABLE.length);
    expect(ENUMS_TS_VALUES.length).toBeGreaterThan(ENUM_TABLE.length / 2);
  });

  it("RED: a Prisma enum with no mirror and no unmirrored entry", () => {
    const prismaEnums = { ...PRISMA_ENUMS, AcmeWidgetState: { OPEN: "OPEN" } };
    expect(triageProblems({ ...REAL, prismaEnums })).toEqual([
      expect.stringContaining("Prisma enum AcmeWidgetState is untriaged"),
    ]);
  });

  it("RED: a mirror missing a member, with an extra member, or with a duplicated member", () => {
    const real = SHARED.ESTIMATE_STATUS_VALUES as string[];
    const sameLengthMissing = [real[0], ...real.slice(0, -1)]; // the last member gone, a duplicate in its place
    for (const wrong of [
      real.slice(1),
      [...real, "EXPIRED"],
      [...real, real[0]],
      sameLengthMissing,
    ]) {
      const problems = triageProblems({
        ...REAL,
        shared: { ...SHARED, ESTIMATE_STATUS_VALUES: wrong },
      });
      expect(problems).toEqual([
        expect.stringContaining("ESTIMATE_STATUS_VALUES does not match Prisma EstimateStatus"),
      ]);
    }
  });

  it("RED: an orphan mirror (its enum gone, or a *_VALUES in enums.ts with no row)", () => {
    const { EstimateStatus: _gone, ...prismaEnums } = PRISMA_ENUMS;
    expect(triageProblems({ ...REAL, prismaEnums })).toEqual([
      expect.stringContaining("orphan mirror ESTIMATE_STATUS_VALUES"),
    ]);
    expect(
      triageProblems({ ...REAL, enumsTsValues: [...ENUMS_TS_VALUES, "ACME_GHOST_VALUES"] }),
    ).toEqual([expect.stringContaining("orphan mirror ACME_GHOST_VALUES")]);
  });

  it("RED: a *_VALUES export named after an unmirrored Prisma enum but left out of ENUM_TABLE", () => {
    const shared = { ...SHARED, ROUTE_KIND_VALUES: Object.values(PRISMA_ENUMS.RouteKind) };
    expect(triageProblems({ ...REAL, shared })).toEqual([
      expect.stringContaining("ROUTE_KIND_VALUES is named after Prisma enum RouteKind"),
    ]);
  });

  it("RED: a stale or contradictory unmirrored entry, two mirrors of one enum, a stale non-Prisma entry", () => {
    expect(
      triageProblems({ ...REAL, unmirrored: new Set([...UNMIRRORED_PRISMA_ENUMS, "AcmeRemoved"]) }),
    ).toEqual([expect.stringContaining("UNMIRRORED_PRISMA_ENUMS lists AcmeRemoved")]);
    expect(
      triageProblems({
        ...REAL,
        unmirrored: new Set([...UNMIRRORED_PRISMA_ENUMS, "EstimateStatus"]),
      }),
    ).toEqual([expect.stringContaining("EstimateStatus is both mirrored and listed unmirrored")]);
    const table = [...ENUM_TABLE, ["QUOTE_STATUS_VALUES", "EstimateStatus"] as const];
    const shared = { ...SHARED, QUOTE_STATUS_VALUES: SHARED.ESTIMATE_STATUS_VALUES };
    expect(triageProblems({ ...REAL, table, shared })).toEqual([
      expect.stringContaining("EstimateStatus has 2 mirrors"),
    ]);
    const twin = { ...PRISMA_ENUMS, AcmeTwinStatus: PRISMA_ENUMS.EstimateStatus };
    const twinTable = [...ENUM_TABLE, ["ESTIMATE_STATUS_VALUES", "AcmeTwinStatus"] as const];
    expect(triageProblems({ ...REAL, prismaEnums: twin, table: twinTable })).toEqual([
      expect.stringContaining("ESTIMATE_STATUS_VALUES has 2 ENUM_TABLE rows"),
    ]);
    expect(
      triageProblems({
        ...REAL,
        enumsTsNonPrisma: new Set([...ENUMS_TS_NON_PRISMA_VALUES, "ACME_OLD_VALUES"]),
      }),
    ).toEqual([expect.stringContaining("ENUMS_TS_NON_PRISMA_VALUES lists ACME_OLD_VALUES")]);
  });

  it("GREEN: a new enum AND its mirror need only the new row, no count edit", () => {
    const prismaEnums = { ...PRISMA_ENUMS, AcmeWidgetState: { OPEN: "OPEN", SHUT: "SHUT" } };
    const table = [...ENUM_TABLE, ["ACME_WIDGET_STATE_VALUES", "AcmeWidgetState"] as const];
    const shared = { ...SHARED, ACME_WIDGET_STATE_VALUES: ["OPEN", "SHUT"] };
    const enumsTsValues = [...ENUMS_TS_VALUES, "ACME_WIDGET_STATE_VALUES"];
    expect(triageProblems({ ...REAL, prismaEnums, table, shared, enumsTsValues })).toEqual([]);
  });

  it("GREEN: two PRs that each add a different enum both pass alone AND merged (the count pin's collision)", () => {
    const pr = (name: string, constName: string) => ({
      prismaEnums: { [name]: { A: "A" } },
      table: [[constName, name] as const],
      shared: { [constName]: ["A"] },
    });
    const a = pr("AcmeAlphaKind", "ACME_ALPHA_KIND_VALUES");
    const b = pr("AcmeBetaKind", "ACME_BETA_KIND_VALUES");
    const apply = (...prs: Array<ReturnType<typeof pr>>) =>
      triageProblems({
        ...REAL,
        prismaEnums: Object.assign({}, PRISMA_ENUMS, ...prs.map((p) => p.prismaEnums)),
        table: [...ENUM_TABLE, ...prs.flatMap((p) => p.table)],
        shared: Object.assign({}, SHARED, ...prs.map((p) => p.shared)),
        enumsTsValues: [...ENUMS_TS_VALUES, ...prs.flatMap((p) => p.table.map(([c]) => c))],
      });
    expect(apply(a)).toEqual([]);
    expect(apply(b)).toEqual([]);
    expect(apply(a, b)).toEqual([]);
  });
});

// ─── Regression layer: the four confirmed drifts (3 from the bug card + 1 sibling-sweep find) ──

/**
 * Extracts `export type <name> = "A" | "B" | ...;` from a file's raw text, or
 * null if not found — including when `<name>` is now a plain alias to an
 * IDENTIFIER (`export type POStatus = PurchaseOrderStatus;`, zero quoted
 * literals) rather than a hand-typed union: that shape is the fix, not the
 * drift, so it must fall through to the `importsFromSharedPackage` check too.
 */
function extractLocalLiteralUnion(filePath: string, typeName: string): string[] | null {
  const text = fs.readFileSync(filePath, "utf8");
  const re = new RegExp(`export type ${typeName}\\s*=([^;]+);`, "m");
  const m = text.match(re);
  if (!m) return null;
  const literals = Array.from(m[1].matchAll(/"([A-Z_]+)"/g)).map((mm) => mm[1]);
  return literals.length > 0 ? literals : null;
}

/** Extracts the inline literal union of a named field inside an `export interface <iface> { ... }` block. */
function extractInlineFieldUnion(
  filePath: string,
  ifaceName: string,
  fieldName: string,
): string[] | null {
  const text = fs.readFileSync(filePath, "utf8");
  const ifaceRe = new RegExp(`export interface ${ifaceName} \\{([\\s\\S]*?)\\n\\}`, "m");
  const ifaceMatch = text.match(ifaceRe);
  if (!ifaceMatch) return null;
  const fieldRe = new RegExp(`\\b${fieldName}\\s*:\\s*([^;\\n]+)[;\\n]`);
  const fieldMatch = ifaceMatch[1].match(fieldRe);
  if (!fieldMatch) return null;
  const literals = Array.from(fieldMatch[1].matchAll(/"([A-Z_]+)"/g)).map((mm) => mm[1]);
  return literals.length > 0 ? literals : null;
}

/** True once the file imports `typeName` from the shared package (post-fix expected state). */
function importsFromSharedPackage(filePath: string, typeName: string): boolean {
  const text = fs.readFileSync(filePath, "utf8");
  const importRe = new RegExp(
    `import[^;]*\\btype\\b[^;]*\\b${typeName}\\b[^;]*from ["']@routeflow/types["']|` +
      `import[^;]*\\{[^}]*\\b${typeName}\\b[^}]*\\}[^;]*from ["']@routeflow/types["']`,
  );
  return importRe.test(text);
}

describe("regression: hand-typed web/mobile enum mirrors must not re-drift (L-072)", () => {
  it.each([
    ["mobile", "apps/mobile/lib/api/vendor-bills.ts"],
    // Close-out review (2026-09-05): web hand-typed the same union, also missing
    // "OVERDUE" — pinned here the same way mobile was in wave E (L-072).
    ["web", "apps/web/lib/api/vendor-bills.ts"],
  ])("%s VendorBillStatus (%s) matches Prisma VendorBillStatus", (_app, relPath) => {
    const file = path.join(REPO_ROOT, relPath);
    const local = extractLocalLiteralUnion(file, "VendorBillStatus");
    const expected = Object.values(PrismaEnums.VendorBillStatus);
    if (local) {
      // Still hand-declared — this is what fails TODAY: "FULL" present, "OVERDUE" missing.
      expect(new Set(local)).toEqual(new Set(expected));
    } else {
      expect(importsFromSharedPackage(file, "VendorBillStatus")).toBe(true);
    }
  });

  it("mobile POStatus (apps/mobile/lib/api/purchase-orders.ts) matches Prisma PurchaseOrderStatus", () => {
    const file = path.join(REPO_ROOT, "apps/mobile/lib/api/purchase-orders.ts");
    const local = extractLocalLiteralUnion(file, "POStatus");
    const expected = Object.values(PrismaEnums.PurchaseOrderStatus);
    if (local) {
      // Fails TODAY: "PARTIALLY_RECEIVED" present instead of "PARTIAL".
      expect(new Set(local)).toEqual(new Set(expected));
    } else {
      expect(importsFromSharedPackage(file, "PurchaseOrderStatus")).toBe(true);
    }
  });

  it("mobile BuyerPromotion.type (apps/mobile/lib/api/buyer.ts) matches Prisma PromotionType", () => {
    const file = path.join(REPO_ROOT, "apps/mobile/lib/api/buyer.ts");
    const local = extractInlineFieldUnion(file, "BuyerPromotion", "type");
    const expected = Object.values(PrismaEnums.PromotionType);
    if (local) {
      // Fails TODAY: "BUY_N_GET_M" missing from the inline union.
      expect(new Set(local)).toEqual(new Set(expected));
    } else {
      // Post-fix: the whole `BuyerPromotion` interface (whose `type` field is
      // typed from the shared `PromotionType`) is imported, not just the enum
      // name in isolation — either marker proves the fix landed.
      expect(
        importsFromSharedPackage(file, "PromotionType") ||
          importsFromSharedPackage(file, "BuyerPromotion"),
      ).toBe(true);
    }
  });

  it.each([
    ["mobile", "apps/mobile/lib/api/estimates.ts"],
    ["web", "apps/web/lib/api/estimates.ts"],
  ])(
    "%s EstimateStatus (%s) matches Prisma EstimateStatus (sibling-sweep find: phantom EXPIRED)",
    (_app, relPath) => {
      const file = path.join(REPO_ROOT, relPath);
      const local = extractLocalLiteralUnion(file, "EstimateStatus");
      const expected = Object.values(PrismaEnums.EstimateStatus);
      if (local) {
        // Fails TODAY on both apps: "EXPIRED" is not a real EstimateStatus value.
        expect(new Set(local)).toEqual(new Set(expected));
      } else {
        expect(importsFromSharedPackage(file, "EstimateStatus")).toBe(true);
      }
    },
  );
});

// ─── REG-743-N6: TenantClass mirror is pinned (743 fix round, T1) ─────────────

describe("REG-743-N6: TenantClass mirror is pinned", () => {
  it("TenantClass mirror is pinned", () => {
    // No `TENANT_CLASS_VALUES` export exists in packages/types/api/enums.ts yet
    // (it was then left unmirrored by triage) — `SHARED` therefore
    // has no such key and `readSharedEnums()`'s import guard falls through to an
    // empty actual array, which can never equal the four real Prisma values.
    // Fails on head with the empty-array vs. 4-member mismatch; passes once
    // `packages/types/api/enums.ts` exports `TENANT_CLASS_VALUES`/`TenantClass`
    // set-equal to `@prisma/client`'s `TenantClass` enum.
    const actual = Array.isArray((SHARED as Record<string, unknown>)["TENANT_CLASS_VALUES"])
      ? ((SHARED as Record<string, unknown>)["TENANT_CLASS_VALUES"] as unknown[])
      : [];
    const expected = Object.values(PrismaEnums.TenantClass);
    expect(new Set(actual)).toEqual(new Set(expected));
    expect(expected.length).toBeGreaterThan(0);
  });
});

// ─── REG-743-F4: PLAN_KEYS's two independent mirrors must not drift (L-072) ────

/**
 * PLAN_KEYS is NOT a generated Prisma enum (it's the plans-as-data catalog vocabulary), so it
 * doesn't fit ENUM_TABLE above -- but `plan-catalog.constants.ts` deliberately mirrors it
 * locally rather than value-importing `@routeflow/types` (a boot-crash-class rule: the API
 * compiles to `dist/` via `nest build`, which does not bundle workspace deps, and
 * `@routeflow/types` ships raw TypeScript with no build step — see
 * `no-runtime-workspace-imports.spec.ts`). Two independent hand-typed copies of the same
 * vocabulary is exactly the L-072 drift class this file exists to catch, so pin them
 * set-equal here.
 */
describe("REG-743-F4: plan-catalog.constants PLAN_KEYS matches @routeflow/types PLAN_KEYS (L-072)", () => {
  it("the API's local PLAN_KEYS mirror is set-equal to the shared package's PLAN_KEYS", () => {
    const shared = Array.isArray((SHARED as Record<string, unknown>)["PLAN_KEYS"])
      ? ((SHARED as Record<string, unknown>)["PLAN_KEYS"] as unknown[])
      : [];
    expect(new Set(API_PLAN_KEYS)).toEqual(new Set(shared));
    expect(shared.length).toBeGreaterThan(0); // guard against a bad export silently vacuous-passing
  });
});

// ─── Regression: apps/mobile's hand-copied runtime stub must stay pinned (X2) ──

/**
 * `apps/mobile/__tests__/__mocks__/@routeflow/types.js` hand-copies every
 * `*_VALUES` const array it needs because ts-jest's transformIgnorePatterns
 * excludes node_modules, so the real `.ts` source can't be transformed
 * through the symlinked `@routeflow/types` package for pure-logic mobile
 * tests (see the stub's own header). That hand copy is exactly the kind of
 * drift-prone mirror this spec exists to catch — pin it directly: `require`
 * the stub by relative path and diff every `*_VALUES` export it defines
 * against `Object.values()` of the correspondingly-named `@prisma/client`
 * enum (strip `_VALUES`, PascalCase each `_`-separated part: e.g.
 * `VENDOR_BILL_STATUS_VALUES` → `VendorBillStatus`). A stub export whose
 * name maps to no Prisma enum fails naming that export (via the `%s` title).
 */
const MOBILE_STUB_PATH = path.join(
  __dirname,
  "../../../mobile/__tests__/__mocks__/@routeflow/types.js",
);

function readMobileStub(): Record<string, unknown> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(MOBILE_STUB_PATH) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const MOBILE_STUB = readMobileStub();
// Stub arrays that are SUBSETS of a Prisma enum, not enums themselves (pinned elsewhere).
const MOBILE_STUB_SUBSET_KEYS = new Set(["OPEN_INVOICE_STATUS_VALUES"]);
const MOBILE_STUB_VALUE_KEYS = Object.keys(MOBILE_STUB).filter(
  (k) => k.endsWith("_VALUES") && !MOBILE_STUB_SUBSET_KEYS.has(k),
);

/** `VENDOR_BILL_STATUS_VALUES` → `VendorBillStatus`. */
function stubKeyToPrismaEnumName(key: string): string {
  return key
    .slice(0, -"_VALUES".length)
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join("");
}

// ─── WP1 T2: LITE plan-key + FLAG_KEYS parity across enums.ts / plan-catalog.constants.ts ─────

/**
 * T2 (WP1, lite-L2 plan): fails TODAY because the shared `FLAG_KEYS` export in
 * `packages/types/api/billing.ts` doesn't exist yet (`[]` vs the expected 21 keys) and the
 * generated Prisma `TenantPlan` enum doesn't contain `"LITE"` yet.
 */
describe("WP1 T2: LITE PLAN_KEYS (5 members) + FLAG_KEYS (21 keys) parity, Prisma TenantPlan has LITE", () => {
  // SA-1254 V1 (P-41): 7 members now, with CORE and ALL_IN. The order is pinned by
  // billing/plan-key-mirror-order.parity.spec.ts.
  it("API PLAN_KEYS (7 members) is set-equal to the shared package's PLAN_KEYS (REG-743-F4, now with LITE, CORE, ALL_IN)", () => {
    const shared = Array.isArray((SHARED as Record<string, unknown>)["PLAN_KEYS"])
      ? ((SHARED as Record<string, unknown>)["PLAN_KEYS"] as unknown[])
      : [];
    expect(new Set(API_PLAN_KEYS)).toEqual(new Set(shared));
    expect(shared.length).toBe(7);
  });

  it("API FLAG_KEYS (21 keys) is set-equal to the shared package's FLAG_KEYS", () => {
    const shared = Array.isArray((SHARED as Record<string, unknown>)["FLAG_KEYS"])
      ? ((SHARED as Record<string, unknown>)["FLAG_KEYS"] as unknown[])
      : [];
    expect(new Set(API_FLAG_KEYS)).toEqual(new Set(shared));
    expect(shared.length).toBe(21);
  });

  it("generated Prisma TenantPlan enum contains LITE", () => {
    const values = Object.values(PrismaEnums.TenantPlan as unknown as Record<string, string>);
    expect(values).toContain("LITE");
  });
});

// ─── WP1 T3: additive-only LITE migration exists, exactly one dir, no destructive statements ──

/**
 * T3 (WP1, lite-L2 plan): fails TODAY because no `*_tenant_plan_lite` migration directory
 * exists yet under `apps/api/prisma/migrations/`.
 */
describe("WP1 T3: tenant-plan-lite migration is additive-only", () => {
  const MIGRATIONS_DIR = path.join(REPO_ROOT, "apps/api/prisma/migrations");

  it("exactly one migration dir matches *_tenant_plan_lite and its SQL is the exact additive statement", () => {
    const entries = fs.existsSync(MIGRATIONS_DIR) ? fs.readdirSync(MIGRATIONS_DIR) : [];
    const matches = entries.filter((name) => /_tenant_plan_lite$/.test(name));
    expect(matches.length).toBe(1);

    const migrationFile = path.join(MIGRATIONS_DIR, matches[0], "migration.sql");
    const raw = fs.readFileSync(migrationFile, "utf8");
    // Strip `--` line comments and blank lines, then compare the remaining SQL exactly.
    const stripped = raw
      .split("\n")
      .map((line) => line.replace(/--.*$/, "").trim())
      .filter((line) => line.length > 0)
      .join("\n");
    expect(stripped).toBe(`ALTER TYPE "TenantPlan" ADD VALUE 'LITE';`);

    expect(raw).not.toMatch(/\bDROP\b/i);
    expect(raw).not.toMatch(/\bRENAME\b/i);
    expect(raw).not.toMatch(/ALTER\s+COLUMN/i);
  });
});

// ─── SA-1204 PR-1: TenantPlan gains CORE and ALL_IN (schema only) ──────────────────────────

describe("SA-1204 PR-1 T2: Prisma TenantPlan has CORE and ALL_IN", () => {
  it("generated Prisma TenantPlan enum contains CORE and ALL_IN", () => {
    const values = Object.values(PrismaEnums.TenantPlan as unknown as Record<string, string>);
    expect(values).toContain("CORE");
    expect(values).toContain("ALL_IN");
  });
});

describe("SA-1204 PR-1 T3: tenant-plan-core-all-in migration is additive-only", () => {
  const MIGRATIONS_DIR = path.join(REPO_ROOT, "apps/api/prisma/migrations");

  it("exactly one migration dir matches *_tenant_plan_core_all_in and its SQL is the two additive statements", () => {
    const entries = fs.existsSync(MIGRATIONS_DIR) ? fs.readdirSync(MIGRATIONS_DIR) : [];
    const matches = entries.filter((name) => /_tenant_plan_core_all_in$/.test(name));
    expect(matches.length).toBe(1);

    const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, matches[0], "migration.sql"), "utf8");
    const stripped = raw
      .split("\n")
      .map((line) => line.replace(/--.*$/, "").trim())
      .filter((line) => line.length > 0)
      .join("\n");
    expect(stripped).toBe(
      [
        "BEGIN;",
        "SET LOCAL lock_timeout = '5s';",
        `ALTER TYPE "TenantPlan" ADD VALUE 'CORE';`,
        `ALTER TYPE "TenantPlan" ADD VALUE 'ALL_IN';`,
        "COMMIT;",
      ].join("\n"),
    );

    expect(stripped.match(/^BEGIN;$/gm)).toHaveLength(1);
    expect(stripped.match(/^SET LOCAL lock_timeout/gm)).toHaveLength(1);
    expect(stripped.match(/^COMMIT;$/gm)).toHaveLength(1);
    expect(raw).not.toMatch(/\bDROP\b/i);
    expect(raw).not.toMatch(/\bRENAME\b/i);
  });
});

// ─── (d) #2728 M1 follow-up, pre-merge BLOCK: sell-level values were a bare literal union with no
// parity pin against the generated PackagingLevel enum — pin it directly (a subset check, since
// PackagingLevel also has values SELL_LEVEL_VALUES deliberately excludes, e.g. any future level). ──

describe("d: SELL_LEVEL_VALUES ⊂ Prisma PackagingLevel", () => {
  it("every @routeflow/pricing SELL_LEVEL_VALUES member is a real Prisma PackagingLevel value", () => {
    const packagingLevelValues = Object.values(PrismaEnums.PackagingLevel);
    for (const level of SELL_LEVEL_VALUES) {
      expect(packagingLevelValues).toContain(level);
    }
    expect(SELL_LEVEL_VALUES.length).toBeGreaterThan(0);
  });
});

describe("regression: apps/mobile's @routeflow/types stub stays pinned to Prisma (X2)", () => {
  it("the stub declares at least one *_VALUES export (guards against a silently-vacuous suite)", () => {
    expect(MOBILE_STUB_VALUE_KEYS.length).toBeGreaterThan(0);
  });

  it.each(MOBILE_STUB_VALUE_KEYS)(
    "stub export %s maps to a real Prisma enum and set-equals its values",
    (key) => {
      const prismaEnumName = stubKeyToPrismaEnumName(key);
      const prismaEnum = PrismaEnums[prismaEnumName as keyof typeof PrismaEnums] as
        Record<string, string> | undefined;
      expect(prismaEnum).toBeDefined();
      const expected = Object.values(prismaEnum ?? {});
      expect(new Set(MOBILE_STUB[key] as unknown[])).toEqual(new Set(expected));
      expect(expected.length).toBeGreaterThan(0);
    },
  );

  // Post-dated check payments PR-1 (2026-09-15, MINOR 4 fix round): the stub's own header notes
  // `CHECK_TRANSITIONS` is deliberately named WITHOUT the `_VALUES` suffix (it isn't a Prisma
  // enum-values array, so the sweep above never reaches it) and is otherwise unguarded — a future
  // V2 change to the real table could drift from this hand copy with nothing to catch it. Pin it
  // directly against `packages/types/api/checks.ts`'s canonical export (via `SHARED`, the same
  // `@routeflow/types` require the rest of this file already uses).
  it("stub export CHECK_TRANSITIONS (unswept by the *_VALUES check above) stays deep-equal to the canonical @routeflow/types export", () => {
    const canonical = (SHARED as Record<string, unknown>)["CHECK_TRANSITIONS"];
    expect(canonical).toBeDefined();
    expect(MOBILE_STUB["CHECK_TRANSITIONS"]).toEqual(canonical);
  });
});

// SA-1304 PR-2 (test 18): the four client files that hand-typed the billing-cycle union now derive it from
// BILLING_CYCLE_VALUES (packages/types/api/enums.ts), which the ENUM_TABLE row above pins to @prisma/client.
describe("regression: the billing-cycle union is derived, never hand-typed (L-072, SA-1304)", () => {
  it.each([
    "packages/types/api/billing.ts",
    "packages/types/api/onboarding.ts",
    "packages/types/api/rf-invoices.ts",
    "apps/web/lib/api/billing.ts",
  ])("%s declares no literal MONTHLY | ANNUAL union", (relPath) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    expect(text).not.toMatch(/"MONTHLY"\s*\|\s*"ANNUAL"|"ANNUAL"\s*\|\s*"MONTHLY"/);
  });
});

// W-1503 K2a (carry 5): a payment status added to the schema must be decided as blocking or not. The blocking set plus the one
// non-blocking status (VOID) is every PaymentStatus, so a new status fails here until it is classified in packages/pricing.
describe("payment status classification (W-1503 K2a)", () => {
  const equalSets = (a: readonly string[], b: readonly string[]) =>
    [...a].sort().join("|") === [...b].sort().join("|");

  it("BLOCKING_PAYMENT_STATUSES plus VOID equals PaymentStatus", () => {
    const all = Object.values(
      (PrismaEnums as unknown as Record<string, Record<string, string>>).PaymentStatus,
    );
    expect(equalSets([...BLOCKING_PAYMENT_STATUSES, "VOID"], all)).toBe(true);
  });

  it("probe: a status missing from, or extra in, the classification makes the check fail", () => {
    const all = ["DRAFT", "PAID", "PENDING", "VOID"];
    expect(equalSets(["DRAFT", "PAID", "VOID"], all)).toBe(false);
    expect(equalSets(["DRAFT", "PAID", "PENDING", "VOID", "HELD"], all)).toBe(false);
    expect(equalSets(["VOID", "PENDING", "PAID", "DRAFT"], all)).toBe(true);
  });
});
