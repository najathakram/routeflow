/**
 * W-2410 enforcer 1 and 3 (message standard, .claude/MESSAGE-STANDARD.md): every API error code has a home for its
 * words, and every coded sentence ends in a next step. Both ledgers below only shrink: a row whose code gained a home
 * (or whose sentence now ends in an action) fails with "remove it", and a code in no home and not listed fails.
 *
 * A code has a home when: it has a CODE_COPY sentence, it is in HANDLED_CODES (a guided flow), some other web source
 * or shared copy module in packages/types names it as `API_ERROR_CODES.<NAME>` outside a comment (an area mapper; the code
 * list api/error-codes.ts and the onboarding code list api/onboarding.ts are not copy and do not count), it is a MAILBOX_* code-as-message (home: MailboxCard.tsx), or it
 * sits in NEVER_SHOWN with its reason. Code names are used as strings only here (the parity scan skips test files).
 */
import * as fs from "fs";
import * as path from "path";
import { API_ERROR_CODES } from "@routeflow/types";
import { CODED_COPY, CODED_COPY_CODES } from "./generic-toast-copy";
import { HANDLED_CODES } from "./mutation-error-toast";

// The shared generated-folder list (generated-dirs.pin.spec): web jest renames temp files under .jest-cache mid-walk.
const { GENERATED_DIRS } = require("../../../scripts/lib/generated-dirs.cjs") as {
  GENERATED_DIRS: readonly string[];
};

const WEB_ROOT = path.resolve(__dirname, "..");
const TYPES_ROOT = path.resolve(__dirname, "../../../packages/types");
/** Files in packages/types that name codes without giving them words: the code list itself and the onboarding code list. */
const NOT_COPY = new Set(["api/error-codes.ts", "api/onboarding.ts"]);
const SKIP_DIRS = new Set([...GENERATED_DIRS, "e2e", "__tests__"]);
const TEST_FILE = /\.(spec|test)\.[cm]?[tj]sx?$/;
const SOURCE_FILE = /\.[cm]?[tj]sx?$/;
/** The shortest last sentence that can name an action and where (words). */
const MIN_NEXT_STEP_WORDS = 3;

const NEXT_STEP_VERBS = [
  "Open",
  "Check",
  "Ask",
  "Contact",
  "Try",
  "Refresh",
  "Reload",
  "Sign",
  "Choose",
  "Pick",
  "Add",
  "Remove",
  "Fix",
  "Import",
  "Take",
  "Wait",
  "Turn",
  "Use",
  "Give",
  "Review",
  "Create",
  "Issue",
  "Move",
  "Void",
  "Set",
  "Go",
  "Enter",
  "Change",
  "Edit",
  "Upgrade",
  "Select",
  "Update",
  "Save",
  "Mark",
  "Send",
  "Connect",
  "Lower",
  "Raise",
  "Split",
  "Return",
  "Collect",
  "Record",
  "Reopen",
  "Revert",
];
const SAYS_WHAT_SAVED = /nothing was|wasn't saved|was saved|no changes|nothing changed/i;

/** Codes the user never sees as a message, with the reason. */
const NEVER_SHOWN: Record<string, string> = {
  PLAN_GATE: "turned into a plan notice by the response interceptor in lib/api-client.ts",
};

/** The ledgers only shrink: each sweep PR lowers these caps with its rows, and no row can be added. */
const KNOWN_OPEN_MAX = 215;
const KNOWN_OPEN_WORDING_MAX = 66;

/** Codes with no home yet: the sweep PRs (W-2410) remove rows from here. Sorted, exact. */
const KNOWN_OPEN: string[] = [
  "ADDON_CHECKOUT_ITEM_MISSING",
  "ADDON_CHECKOUT_ITEM_UNREADABLE",
  "ADDON_COMP_MANAGED_BY_SUPPORT",
  "ADDON_DEFAULT_GRANTED",
  "ADDON_UNCOMP_STRIPE_UNAVAILABLE",
  "ADVANCE_CUSTOMER_MISMATCH",
  "AI_MODEL_UNKNOWN",
  "BILLING_PORTAL_UNAVAILABLE",
  "BILL_STATE_CHANGED",
  "BILL_VOID",
  "BUYER_EDIT_INPUT_NOT_ALLOWED",
  "BUYER_LINE_QTY_OVER_MAX",
  "CATCHUP_NEEDS_RULING",
  "CATCHUP_SUBSCRIPTION",
  "CHECKOUT_LINK_NOT_EXPIRED",
  "CHECKOUT_PAYMENT_IN_PROGRESS",
  "CHECKOUT_SLOT_UNAVAILABLE",
  "CLEANUP_IMPORTED_DISABLED",
  "COMPONENT_SUM_MISMATCH",
  "COMPOSED_LINE_EDIT",
  "COMPOSED_UNIT_LINE",
  "COST_UNIT_CHECK",
  "COST_UNIT_STALE",
  "COUNTER_EXPECTED_METHOD_NEEDS_ON_ACCOUNT",
  "COUNTER_FLOAT_ALREADY_COUNTED",
  "COUNTER_FLOAT_CHANGED",
  "COUNTER_FLOAT_NOT_COUNTED",
  "COUNTER_FLOAT_WINDOW_NOT_OPEN",
  "COUNTER_PAYMENT_NOT_RECORDED",
  "COUNTER_SALES_DAY_INVALID",
  "COUNTER_SALE_METHOD_INVALID",
  "COUNT_DUPLICATE_UNIT",
  "CREDIT_BLOCK_NOT_READY",
  "CUSTOMER_MERGE_TENANT_MISMATCH",
  "DRAFT_NOT_FOUND",
  "DRIVER_HAS_OPEN_RUN",
  "DRIVER_VIA_DRIVERS_PAGE",
  "EMAIL_SEND_THROTTLED",
  "FEATURES_UNAVAILABLE",
  "FEATURE_MODE",
  "FILING_LOCK_NOT_READY",
  "FINANCIAL_WIPE_BLOCKED_REGULATED",
  "FIRST_RUN_INVALID",
  "FIXED_WHOLE_BOXES",
  "FULFILMENT_SELF_SERVE_OFF",
  "FULFILMENT_SETTING_INVALID",
  "FULFILMENT_TENANT_MISMATCH",
  "HANDOFF_NOT_CONFIGURED",
  "HANDOFF_ROLE_NOT_ALLOWED",
  "IDEMPOTENCY_KEY_REQUIRED",
  "IMPORT_INVOICE_FILE_REFUSED",
  "IMPORT_JOB_FAILED",
  "INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS",
  "INLINE_RETURN_ORDER_NOT_FOUND",
  "INLINE_RETURN_PACK_CONFLICT",
  "INLINE_RETURN_PACK_UNKNOWN",
  "INLINE_RETURN_PRIOR_BASIS_UNKNOWN",
  "INLINE_RETURN_STATE_RACE_RETRY",
  "INLINE_RETURN_USE_INLINE_ENDPOINTS",
  "INSIGHT_WINDOW_INVALID",
  "INSUFFICIENT_UNASSIGNED",
  "INTAKE_ANSWERS_INVALID",
  "INTAKE_ORDER_NOT_READY",
  "INTAKE_SECTION_LOCKED",
  "INTAKE_SECTION_NOT_REVIEWABLE",
  "INVALID_RESOLUTION_FOR_TYPE",
  "INVENTORY_SETTING_INVALID",
  "INVOICE_CHANGED_DURING_EDIT",
  "INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT",
  "INVOICE_RECIPIENT_MISSING",
  "INVOICE_SEND_AFTER_CREATE_FAILED",
  "LANDED_COST_UNPLACEABLE",
  "LAYOUT_NO_TENANT",
  "LAYOUT_ROLE_NOT_ALLOWED",
  "LEGACY_IMPORT_BATCH_NOT_FOUND",
  "LEGACY_IMPORT_BATCH_STATE",
  "LEGACY_IMPORT_COMMITTED_REF",
  "LEGACY_IMPORT_DATE_CONFLICT",
  "LEGACY_IMPORT_DATE_ORDER",
  "LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH",
  "LEGACY_IMPORT_DUPLICATE_FILE",
  "LEGACY_IMPORT_FILE_INVALID",
  "LEGACY_IMPORT_JOB_REFUSED",
  "LEGACY_IMPORT_NOTHING_STAGED",
  "LEGACY_IMPORT_OPENING_BATCH",
  "LINES_REPLACE_AFTER_DELIVERY",
  "LOW_STOCK_TOO_MANY",
  "MONEY_INVARIANT",
  "NSF_FEE_INVOICE_LINKED",
  "NSF_LINE_UNTAXED",
  "OFFLINE_CREDITS_ONLINE_ONLY",
  "OFFLINE_IMMEDIATE_DELIVERY_ONLINE_ONLY",
  "OFFLINE_PAYMENT_ONLINE_ONLY",
  "OFFLINE_QUOTE_REQUIRED",
  "OFFLINE_STAFF_ONLY",
  "ONBOARDING_BOOKING_HAS_CASE",
  "ONBOARDING_CASE_CLOSED",
  "ONBOARDING_CASE_NOT_OPEN",
  "ONBOARDING_GATE_BLOCKED",
  "ONBOARDING_SIGN_OFF_NOT_AVAILABLE",
  "ONBOARDING_STEP_BEHIND_GATE",
  "ONBOARDING_STEP_NOT_PENDING",
  "ONBOARDING_STEP_NOT_REACHED",
  "ONBOARDING_STEP_WAIVED",
  "ORDER_DRAFT_CANNOT_DELIVER_NOW",
  "ORDER_DRAFT_STAFF_ONLY",
  "ORDER_INVOICE_SETTLE_FAILED",
  "ORDER_MERGE_DISCOUNTED",
  "ORDER_NOT_READYABLE",
  "ORDER_REVIEW_FLAG_NOT_MANUAL",
  "ORDER_REVIEW_REQUIRED",
  "PARKED_REVERSALS_UNRESOLVED",
  "PARKED_REVERSAL_UNRESOLVABLE",
  "PAYMENT_KEY_NOT_FOUND",
  "PERMISSION_GROUP_LOCKED",
  "PLAN_CHANGED_DURING_SUBSCRIBE",
  "PLAN_CHANGE_STRIPE_AHEAD",
  "PLAN_PRICE_INVALID",
  "POS_MODE_NOT_PERMITTED",
  "PO_DRAFT_GONE",
  "PO_HAS_LINKED_BILL",
  "PO_HAS_POSTED_CHARGES",
  "PO_LINK_BROKEN",
  "PO_LINK_CONFLICT",
  "PO_LOT_PARTIALLY_CONSUMED",
  "PO_SUPPLIER_EMAIL_MISSING",
  "PRICE_ADJUSTMENT_REFUSED",
  "PRICE_OVERRIDE_STRIPE_AHEAD",
  "PRODUCT_PACK_PRECONDITION_REQUIRED",
  "PRODUCT_PACK_STALE",
  "PRODUCT_PARENT_INVALID",
  "PROMOTION_ZERO_PRICE",
  "RECEIPT_EMAIL_NOT_SENT",
  "RECEIVABLES_AT_NOT_DAY_END",
  "RECEIVABLES_AT_NOT_PAST",
  "RECEIVABLES_AT_ORDER_UNSUPPORTED",
  "RECIPE_ACTIVE_CONFLICT",
  "RECIPE_CATEGORY_LOCKED",
  "RECIPE_FAMILY_LOCKED",
  "RECIPE_IMMUTABLE",
  "RECIPE_INVALID",
  "RECIPE_VERSION_CONFLICT",
  "REFUND_NOT_ALLOWED",
  "RESET_ALL_ADMIN_ONLY",
  "RESET_COUNT_LOCKED",
  "RESET_IN_PROGRESS",
  "RESET_NOTHING_TO_CHANGE",
  "RESET_REQUEST_ID_TAKEN",
  "RESET_SCOPE_CHANGED",
  "RESET_TOO_MANY_PRODUCTS",
  "RESET_UNKNOWN_PRODUCTS",
  "RETURN_BASIS_UNRESOLVED",
  "RETURN_CREDIT_CHANGED",
  "RETURN_DROPPED_PART_BILLED",
  "RETURN_EXCEEDS_SALE",
  "RETURN_HAS_CREDIT_USE_UNDO",
  "RETURN_LINE_MIXED_WITH_POOLED",
  "RETURN_LINE_NOT_ON_ORDER",
  "RETURN_LINE_REMOVED",
  "RETURN_UNIT_REQUIRED",
  "REVIEW_GROUP_TOO_WIDE",
  "RF_INVOICE_ALREADY_PAID",
  "RF_INVOICE_IS_VOID",
  "RF_INVOICE_NOTHING_TO_ISSUE",
  "RF_INVOICE_NOT_MANUAL",
  "RF_INVOICE_NOT_PAID",
  "RF_INVOICE_NO_PRICE",
  "RF_INVOICE_PAID_AT_IN_FUTURE",
  "RF_INVOICE_PAID_AT_TOO_OLD",
  "RF_INVOICE_REFERENCE_LOOKS_LIKE_CARD",
  "RF_INVOICE_REFERENCE_REQUIRED",
  "RF_INVOICING_OFF",
  "ROUTE_HAS_DELIVERY_EVIDENCE",
  "RULE_ADMIN_ONLY",
  "RUN_COUNT_TOO_LARGE",
  "SALE_INVOICE_CREATE_FAILED",
  "SCAN_ALREADY_POSTED",
  "SCHEDULED_PRICE_CHANGE_REFUSED",
  "SELLING_RESTRICTIONS_NOT_READY",
  "SETTING_PLATFORM_ONLY",
  "SET_COST_DUPLICATE_PRODUCT",
  "SIGN_IN_ROUTE_RETIRED",
  "SOURCE_SALE_INVALID",
  "SOURCE_SALE_REQUIRED",
  "STAFF_CC_INVALID",
  "STATEMENT_APPLY_BILL_DRAFT",
  "STATEMENT_APPLY_BILL_VOID",
  "STATEMENT_APPLY_DISCARDED",
  "STATEMENT_APPLY_DUPLICATE_BILL",
  "STATEMENT_APPLY_NOTHING",
  "STATEMENT_APPLY_NOT_MATCHED",
  "STATEMENT_APPLY_NO_BACKING_LINE",
  "STATEMENT_APPLY_OVER_BALANCE",
  "STATEMENT_APPLY_OVER_LINE",
  "STATEMENT_APPLY_WRONG_SUPPLIER",
  "STATEMENT_LEDGER_BAD_INPUT",
  "STATEMENT_LEDGER_MISMATCH",
  "STATEMENT_LEDGER_NEGATIVE_OPENING",
  "STATEMENT_LEDGER_OPENING_MISMATCH",
  "STOCK_COUNT_ID_TAKEN",
  "STOCK_REFERENCE_RESERVED",
  "STOP_SKIPPED",
  "SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT",
  "SUPPLIER_ALLOCATION_BILL_VOID",
  "SUPPLIER_ALLOCATION_OVER_BALANCE",
  "SUPPLIER_ALLOCATION_WRONG_SUPPLIER",
  "SUPPLIER_PAYMENT_FULLY_PAID",
  "SUPPLIER_PAYMENT_NOT_POSITIVE",
  "SUPPLIER_PAYMENT_OVER_BALANCE",
  "SYSTEM_CONFIG_TENANT_REQUIRED",
  "TENANT_BUCKET_SCAN_CAP_EXCEEDED",
  "TENANT_CONTEXT_REQUIRED",
  "UNEXPLAINED_DIFFS",
  "WALK_IN_PROTECTED",
  "WALK_IN_WITH_CUSTOMER",
];

/** CODE_COPY sentences whose last sentence is not yet a next step. Sorted, exact. */
const KNOWN_OPEN_WORDING: string[] = [
  "ADDON_NOT_STACKABLE",
  "BARCODE_TAKEN",
  "BILL_EXCEEDS_PO",
  "BILL_LINE_LOT_ON_EDIT",
  "BILL_NEVER_RECEIVED",
  "BILL_PAYMENT_NOT_CASH",
  "BILL_PAYMENT_NO_SUPPLIER",
  "BILL_PO_SUPPLIER_LOCKED",
  "CATCHUP_PENDING",
  "CATCHUP_SESSION_OPEN",
  "CHANGE_REQUEST_PACK_CHANGED",
  "CHANGE_REQUEST_SPLIT_MISMATCH",
  "CHECKOUT_PAYMENT_PROCESSING",
  "CHECK_REFERENCE_MISMATCH",
  "CHOOSE_PLAN_AT_CHECKOUT",
  "COMPOSITION_CORRUPT",
  "COUNTER_SALE_VOID_HAS_RETURN",
  "FILING_ALREADY_LOCKED",
  "FILING_NOT_LOCKABLE",
  "FILING_PERIOD_RUNNING",
  "FILING_STALE",
  "FULFIL_METHOD_NOT_OFFERED",
  "INLINE_RETURN_ORDER_CANCELLED",
  "INLINE_RETURN_ORDER_CUSTOMER_MISMATCH",
  "INVOICE_ALREADY_WRITTEN_OFF",
  "INVOICE_HAS_LIVE_RETURN_CREDIT",
  "INVOICE_HAS_UNSPENT_CREDIT",
  "INVOICE_HAS_WRITE_OFF_HISTORY",
  "INVOICE_WITH_CARRIER_NO_LINE_CHANGE",
  "KEPT_CREDIT_AMOUNT_LOCKED",
  "LINE_ALREADY_DELIVERED",
  "LIVE_PAYMENTS_OFF",
  "LOT_QTY_NOT_WHOLE",
  "ORDER_DELIVERED_ON_ROUTE_STOP",
  "ORDER_DELIVERY_QUANTITIES_MISSING",
  "ORDER_EDIT_EMPTIES_INVOICE",
  "ORDER_EDIT_WOULD_OVERPAY",
  "ORDER_HAS_RETURN",
  "ORDER_SAVED_CREDITS_PENDING",
  "OVERDUE_FILTER_TOO_BROAD",
  "PAYMENT_NOT_DUE",
  "PAYMENT_OVERDUE",
  "PAYMENT_STATE_UNKNOWN",
  "PAYMENT_TERMS_CHANGED",
  "PO_ALREADY_BILLED",
  "PRODUCT_CHAIN_UNREADABLE",
  "PRODUCT_IN_OPEN_COUNT",
  "PROMOTIONS_OFF",
  "RECEIVE_PARTIAL_UNIT",
  "RECIPE_PACK_MISMATCH",
  "REFUND_CREDIT_CHANGED",
  "REFUND_NOT_AVAILABLE",
  "REFUND_REGISTER_UNKNOWN",
  "REFUND_REQUEST_INVALID",
  "REMINDER_NOT_ISSUED",
  "REMINDER_NO_BALANCE_DUE",
  "REMINDER_OPENING_INVOICE",
  "RULE_END_USE_LIFT",
  "RULE_NEEDS_A_TARGET",
  "RULE_NOT_EDITABLE",
  "STORED_LINE_PACK_UNREADABLE",
  "UNIT_ARCHIVED",
  "UNIT_AWARE_LINE",
  "VARIANT_NAME_PREFIX_ONLY",
  "VOID_REASON_REQUIRED",
  "WRITE_OFF_NOTHING_DUE",
];

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
}

/** Source text with block and line comments blanked out, so a code named in prose never counts (as the parity spec does). */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

function referencedNames(): Set<string> {
  const files: string[] = [];
  walk(WEB_ROOT, files);
  const typeFiles: string[] = [];
  walk(TYPES_ROOT, typeFiles);
  for (const f of typeFiles) {
    if (!NOT_COPY.has(path.relative(TYPES_ROOT, f).split(path.sep).join("/"))) files.push(f);
  }
  const names = new Set<string>();
  for (const file of files) {
    if (file.endsWith("error-copy-coverage.test.ts")) continue;
    const text = withoutComments(fs.readFileSync(file, "utf8"));
    for (const m of text.matchAll(/API_ERROR_CODES\.([A-Z0-9_]+)/g)) {
      names.add(m[1]);
    }
  }
  return names;
}

const lastSentence = (text: string): string => {
  const parts = text.trim().split(/(?<=[.!?])\s+/);
  return parts[parts.length - 1];
};

function endsInNextStep(text: string): boolean {
  const last = lastSentence(text);
  const words = last.replace(/[.!?]+$/, "").split(/\s+/);
  const bare = /^(please )?try again$/i.test(last.replace(/[.!?]+$/, "").trim());
  if (bare) return SAYS_WHAT_SAVED.test(text);
  if (words.length < MIN_NEXT_STEP_WORDS) return false;
  return NEXT_STEP_VERBS.includes(words[0]) || /\b(ask|contact) \S+/i.test(last);
}

describe("a code named only in a comment has no home", () => {
  it("strips block and line comments", () => {
    const text = "// API_ERROR_CODES.AAA\n/* API_ERROR_CODES.BBB */ const x = API_ERROR_CODES.CCC;";
    expect(
      [...withoutComments(text).matchAll(/API_ERROR_CODES\.([A-Z]+)/g)].map((m) => m[1]),
    ).toEqual(["CCC"]);
  });
});

describe("every API error code has a home for its words (W-2410)", () => {
  const entries = Object.entries(API_ERROR_CODES) as [string, string][];
  const homed = new Set<string>([...CODED_COPY_CODES, ...HANDLED_CODES]);
  const named = referencedNames();

  const hasHome = ([name, value]: [string, string]) =>
    homed.has(value) || named.has(name) || name.startsWith("MAILBOX_") || name in NEVER_SHOWN;

  it("every code has a sentence, a guided flow, an area mapper, a carve-out or a ledger row", () => {
    const orphans = entries.filter((e) => !hasHome(e)).map(([name]) => name);
    expect(orphans.filter((n) => !KNOWN_OPEN.includes(n))).toEqual([]);
  });

  it("a ledger row whose code gained a home is removed", () => {
    const names = new Set(entries.map(([n]) => n));
    const stale = KNOWN_OPEN.filter(
      (n) => !names.has(n) || hasHome([n, API_ERROR_CODES[n as keyof typeof API_ERROR_CODES]]),
    );
    expect(stale).toEqual([]); // remove it from KNOWN_OPEN
  });

  it("the open-code ledger never grows past its cap", () => {
    expect(KNOWN_OPEN.length).toBeLessThanOrEqual(KNOWN_OPEN_MAX); // lower the cap with the rows you remove
  });

  it("the open-code ledger is sorted and has no repeats", () => {
    expect(KNOWN_OPEN).toEqual([...new Set(KNOWN_OPEN)].sort());
  });
});

describe("every coded sentence ends with a next step (W-2410)", () => {
  const miss = (code: string) => !endsInNextStep(CODED_COPY[code]);

  it("every coded sentence ends with a next step", () => {
    expect(CODED_COPY_CODES.filter(miss).filter((c) => !KNOWN_OPEN_WORDING.includes(c))).toEqual(
      [],
    );
  });

  it("a wording ledger row whose sentence now ends in an action is removed", () => {
    const stale = KNOWN_OPEN_WORDING.filter((c) => !(c in CODED_COPY) || !miss(c));
    expect(stale).toEqual([]); // remove it from KNOWN_OPEN_WORDING
  });

  it("the wording ledger never grows past its cap", () => {
    expect(KNOWN_OPEN_WORDING.length).toBeLessThanOrEqual(KNOWN_OPEN_WORDING_MAX); // lower the cap with the rows you remove
  });

  it("the wording ledger is sorted and has no repeats", () => {
    expect(KNOWN_OPEN_WORDING).toEqual([...new Set(KNOWN_OPEN_WORDING)].sort());
  });

  it("a junk next step is told apart from a real one", () => {
    expect(endsInNextStep("Nothing was saved. Try again.")).toBe(true);
    expect(endsInNextStep("This failed. Try again.")).toBe(false);
    expect(endsInNextStep("That can only be on once.")).toBe(false);
    expect(endsInNextStep("This is locked. Ask your admin to unlock it.")).toBe(true);
  });
});
