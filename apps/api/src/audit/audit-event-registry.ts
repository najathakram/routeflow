import type {
  AuditArea,
  AuditEntityType,
  AuditEventRule,
  AuditReadAccess,
  AuditVia,
} from "@routeflow/types";
import { PaymentRecordedVia } from "@prisma/client";
import { BRAND } from "../common/brand";

/**
 * W-1504 PR-1: the API's literal copy of `packages/types/api/audit-events.ts` (the audited-action registry). The API
 * never value-imports `@routeflow/types` at runtime (`no-runtime-workspace-imports.spec.ts`), so the values live here
 * too; `audit-event-registry.spec.ts` pins every exported value equal to the shared one. Edit both files together.
 */
export type { AuditEventRule } from "@routeflow/types";

// Prisma's own enum, never a hand-typed copy (L-072); the registry spec pins it equal to the shared list.
export const AUDIT_VIA_VALUES = Object.values(PaymentRecordedVia) satisfies readonly AuditVia[];

export const AUDIT_AREA_VALUES = [
  "PAYMENTS",
  "INVOICES",
  "CREDIT",
  "REFUNDS",
  "SUPPLIER_BILLS",
  "COST",
  "STOCK",
  "PRICES",
  "PEOPLE",
  "SETTINGS",
] as const satisfies readonly AuditArea[]; // compile-time half of the parity pin

export const AUDIT_ENTITY_TYPE_VALUES = [
  "invoice",
  "CreditNote",
  "advance",
  "VendorBill",
  "Supplier",
  "SupplierCredit",
  "Return",
  "Product",
  "User",
  "SystemConfig",
  "tenant",
  "payment",
  "CustomerRefund",
  "StaffRole",
  "SurfaceLayout",
  "stock-count",
  "route-stop",
  "Order",
  "Customer",
  "SalesAgent",
] as const satisfies readonly AuditEntityType[]; // compile-time half of the parity pin

/** A reason is trimmed and cut to this length (the credit-note void DTO's `MaxLength(500)`). */
export const AUDIT_REASON_MAX = 500;

/** W-1504 PR-7 (R12): History and Activity page sizes (the shared copies in @routeflow/types; parity-pinned). */
export const AUDIT_HISTORY_PAGE = 25;
export const AUDIT_HISTORY_PAGE_MAX = 50;
/** An invoice's history reads at most this many of its payments and applied credit notes. */
export const AUDIT_HISTORY_CHILD_MAX = 200;
/** The Activity feed reads the last this-many days when no `from` is sent (SA-Q7). */
export const AUDIT_ACTIVITY_DEFAULT_DAYS = 30;
/**
 * A row written under impersonation shows this actor (SA-Q9), never the platform user's name. `{brand}` is the product
 * name from the one brand constant (SA-C 7324815241), so the name lives in one place.
 */
export const AUDIT_SUPPORT_ACTOR_TEMPLATE = "{brand} support";
export const AUDIT_SUPPORT_ACTOR_NAME = AUDIT_SUPPORT_ACTOR_TEMPLATE.split("{brand}").join(
  BRAND.name,
);

/**
 * Credential words. A stored meta key (anywhere: before, after, extra, refs, any depth) is refused when, lowercased
 * with `_`, `-` and `.` removed, it CONTAINS one of these (`smtpPassword`, `client_secret`, `refreshToken`,
 * `api-key`), and so is a `{ key }` object whose key names one while it still carries a value.
 */
export const AUDIT_SECRET_WORDS = ["password", "secret", "token", "apikey"] as const;

/** Refused only as the whole normalised key (`pinned` and `spinner` are ordinary keys). */
export const AUDIT_SECRET_EXACT_KEYS = ["pin", "pinhash"] as const;

type Reason = AuditEventRule["reason"];
/** One registry row in a table: [id, reason, label, overrides]. The stored action is the id unless overridden. */
type Row = readonly [
  id: string,
  reason: Reason,
  label: string,
  opts?: { action?: string; entityType?: AuditEntityType; status?: "reserved" },
];

/** Builds one area's rows; the ids stay literal types, so a writer naming an unknown id fails to compile. */
function area<const R extends readonly Row[]>(
  areaName: AuditArea,
  entityType: AuditEntityType,
  readAccess: AuditReadAccess,
  rows: R,
): { [K in R[number][0]]: AuditEventRule } {
  const out: Record<string, AuditEventRule> = {};
  for (const [id, reason, label, opts] of rows)
    out[id] = {
      action: opts?.action ?? id,
      entityType: opts?.entityType ?? entityType,
      area: areaName,
      readAccess,
      reason,
      label,
      status: opts?.status ?? "live",
    };
  return out as { [K in R[number][0]]: AuditEventRule };
}

const FINANCE = { group: "FINANCE" } as const;
const CATALOG = { group: "CATALOG" } as const;
const CUSTOMERS = { group: "CUSTOMERS" } as const;
const TENANT_ADMIN = { role: "TENANT_ADMIN" } as const;
const RESERVED = { status: "reserved" } as const;

export const AUDIT_EVENT_REGISTRY = {
  ...area("INVOICES", "invoice", FINANCE, [
    // optional here: the staff doors (invoices.controller void/unvoid, void-sale) call assertReasonGiven; order cancel does not
    ["invoice.voided", "optional", "Invoice voided"],
    ["invoice.unvoided", "optional", "Void undone"],
    ["invoice.reverted-to-draft", "optional", "Invoice returned to draft"],
    ["invoice.customer-changed", "optional", "Invoice moved to another customer"],
    ["invoice.reopened", "optional", "Invoice reopened"],
    ["invoice.deleted", "optional", "Invoice deleted"],
    ["invoice.written_off", "required", "Invoice written off"],
    ["invoice.reinstated", "required", "Write-off taken back"],
    ["invoice.terms-changed", "none", "Payment terms changed"],
    ["invoice.marked-sent", "none", "Invoice issued, not emailed"],
    ["invoice.addresses-changed", "none", "Addresses changed"],
    ["invoice.note-changed", "none", "Private note changed"], // W-3530: that it changed, never the text
  ]),
  // W-1913 PR-B: a delivered route order moved to another customer marks its stop (the guard reads this row).
  ...area("INVOICES", "route-stop", FINANCE, [
    ["route-stop.customer-moved", "optional", "Delivery stop moved to another customer"],
    ["order.customer-moved", "none", "Order moved to another customer", { entityType: "Order" }],
  ]),
  // Credit notes: the adopted rows keep SA-442's stored words.
  ...area("CREDIT", "CreditNote", FINANCE, [
    ["credit-note.created", "optional", "Credit memo created"],
    ["credit-note.applied", "optional", "Credit memo applied"],
    ["credit-note.unapplied", "optional", "Credit memo taken off an invoice"],
    ["credit-note.cancelled", "optional", "Credit memo cancelled"],
    ["credit-note.capped", "none", "Credit memo reduced to what was used"], // W-1504 PR-3b: invoice void, used note
    ["credit-note.reopened", "none", "Credit memo back with its invoice"], // W-3626: invoice unvoid
    ["credit-note.emailed", "none", "Credit memo emailed"], // W-3658: written only for a delivered email
    // optional here: both credit-notes.controller void routes call assertReasonGiven; the cascade void with an invoice does not
    ["credit-note.voided", "optional", "Credit memo voided", { action: "VOIDED" }],
    ["credit-note.edited", "none", "Credit memo edited", { action: "EDITED" }],
    ["credit-note.reissued", "optional", "Credit memo reissued", { action: "REISSUED" }],
    ["credit-note.superseded", "none", "Credit memo replaced", { action: "SUPERSEDED" }],
  ]),
  // Customer credit (advance payments), SA-1549's entity type.
  ...area("CREDIT", "advance", FINANCE, [
    ["customer-credit.created", "none", "Customer credit added"],
    ["customer-credit.applied", "none", "Customer credit applied"],
    ["customer-credit.released", "none", "Customer credit released"],
    ["customer-credit.reversed", "none", "Customer credit reversed"],
    ["customer-credit.bounced", "none", "Customer check bounced"],
    ["customer-credit.recredited", "none", "Customer credit given back"],
    ["customer-credit.refunded", "none", "Customer credit paid out"],
  ]),
  ...area("SUPPLIER_BILLS", "VendorBill", FINANCE, [
    // optional here: vendor-bills.controller void calls assertReasonGiven
    ["supplier-bill.voided", "optional", "Supplier bill voided"],
    ["supplier-bill.reverted", "optional", "Supplier bill returned to draft"],
    ["supplier-bill.deleted", "optional", "Supplier bill deleted"],
    ["supplier-bill.payment-recorded", "optional", "Supplier bill payment recorded"],
    ["supplier-bill.payment-edited", "none", "Supplier bill payment corrected"],
    ["supplier-bill.payment-removed", "none", "Supplier bill payment removed"],
    ["supplier-bill.invoice-number-edited", "none", "Supplier's invoice number changed"],
    ["supplier-bill.details-edited", "none", "Supplier bill details changed"],
    [
      "supplier-payment.recorded",
      "optional",
      "Supplier payment recorded",
      { entityType: "Supplier" },
    ],
    [
      "supplier-credit.applied",
      "optional",
      "Supplier credit applied",
      { entityType: "SupplierCredit" },
    ],
    [
      "supplier-credit.refunded",
      "optional",
      "Supplier credit refunded",
      { entityType: "SupplierCredit" },
    ],
    ["vendor-bill.payment-moved-to-credit", "none", "Bill payment moved to supplier credit"],
    ["vendor-bill.void-without-receipt", "none", "Supplier bill voided without receipt records"],
    ["po-charge.posted", "optional", "Freight or duty put into stock cost"],
    ["po-charge.reversed", "optional", "Freight or duty taken back out of stock cost"],
  ]),
  ...area("REFUNDS", "Return", FINANCE, [
    ["return.refund-recorded", "optional", "Refund recorded"],
  ]),
  ...area("COST", "Product", CATALOG, [["product.cost-changed", "none", "Cost changed"]]),
  // W-2963 (products/price-audit.ts). A `-part` row is in the product's History, never in Activity.
  ...area("PRICES", "Product", CATALOG, [
    ["product.price-changed", "none", "Price changed"],
    ["product.price-changed-part", "none", "Price changed"],
    ["products.prices-changed", "none", "Prices changed"], // one save that moved many products
    ["product.customer-price-changed", "none", "Customer price changed"],
    ["product.customer-price-changed-part", "none", "Customer price changed"],
  ]),
  // W-3030: a customer's general price tier; whoever may open the customer reads it there (owner, 2026-12-25).
  ...area("PRICES", "Customer", CUSTOMERS, [
    ["customer.price-tier-changed", "none", "Price tier changed"],
  ]),
  // W-1504 PR2: stock adjust and count-accept (inventory/stock-audit.ts); a product's own History reads the ledger instead.
  // W-3428: `stock.counted` is a typed count that fits what RouteFlow has; it moves nothing.
  ...area("STOCK", "Product", CATALOG, [
    ["stock.adjusted", "optional", "Stock adjusted"],
    ["stock.counted", "optional", "Stock counted"],
  ]),
  // Row 562 S2b: a stock reset is a marked count session; the started row is its marker (inventory/stock-reset-marker.ts).
  ...area("STOCK", "stock-count", CATALOG, [
    ["stock-count.reset.started", "none", "Stock reset started"],
    ["stock-count.reset.committed", "none", "Stock reset applied"],
  ]),
  // People: never a credential in the stored meta (AUDIT_SECRET_WORDS).
  ...area("PEOPLE", "User", TENANT_ADMIN, [
    ["user.created", "none", "Staff member added"],
    ["user.role-changed", "none", "Role changed"],
    ["user.permissions-changed", "none", "Permissions changed"],
    ["user.status-changed", "none", "Status changed"],
    ["user.admin-changed", "none", "Admin access changed"],
    ["user.driver-permit-changed", "none", "Driving permission changed"],
    ["user.unlocked", "none", "Account unlocked"],
    ["user.password-reset", "none", "Password reset"],
  ]),
  // W-3037: a same-day agent or percentage change. Never on "Customer": its History is open without commission access.
  ...area("PEOPLE", "SalesAgent", TENANT_ADMIN, [
    ["sales-agent.customer-moved", "none", "Sales agent changed"],
    ["sales-agent.rate-changed", "none", "Commission rate changed"],
  ]),
  ...area("SETTINGS", "SystemConfig", TENANT_ADMIN, [
    ["settings.changed", "none", "Setting changed"],
    ["tenant.financial-data-cleared", "none", "Financial data cleared", { entityType: "tenant" }],
    // IF-3c PR 24a: one row per customer posted per call (callId, actor, acknowledgement and its source, documents); the entity is the business.
    ["import.opening-posted", "none", "Opening balances posted", { entityType: "tenant" }],
    // W-1504 PR-5b: W-1499 S1 (#4660) writes these two itself, never-throw as built (SA-Q2); registered so the reader
    // renders them. Same stored strings, same entity type.
    ["settings.navLayout.update", "none", "Sidebar layout changed"],
    ["settings.navLayout.reset", "none", "Sidebar layout reset"],
    // W-1497 PR-A: the dashboard layout store writes these two (a support save names the platform admin in impersonatedBy).
    [
      "layout.dashboard.update",
      "none",
      "Dashboard layout changed",
      { entityType: "SurfaceLayout" },
    ],
    ["layout.dashboard.reset", "none", "Dashboard layout reset", { entityType: "SurfaceLayout" }],
  ]),
  // W-1503 H-2 writes the payment rows (invoices/payment-audit.ts); support-recorded is live with K2a. SA-1552 PR1 writes the refund rows
  // (requested, decided, paid; voided stays reserved); reserved: W-1496 T3c/T4 the role rows.
  ...area("PAYMENTS", "payment", FINANCE, [
    ["payment.recorded", "none", "Payment recorded"],
    // a later invoice of one split payment: in that invoice's History, never in Activity
    ["payment.recorded-part", "none", "Payment recorded"],
    ["payment.edited", "none", "Payment edited"],
    ["payment.voided", "none", "Payment voided"],
    ["payment.bounced", "none", "Payment bounced"],
    ["payment.recorded-by-support", "none", "Payment recorded by RouteFlow support"],
    // a later invoice of a split support recorded: History only, as payment.recorded-part
    ["payment.recorded-by-support-part", "none", "Payment recorded by RouteFlow support"],
    ["payment.released", "none", "Payment released"],
    // W-1491 P2: the payment review writer (payment-review/payment-review-writer.ts). Marks and flags change no money.
    ["payment.review-kept", "none", "Payment checked, kept"],
    ["payment.review-restored", "none", "Payment brought back to review"],
    ["payment.flagged", "required", "Payment flagged"],
    ["payment.flag-cleared", "none", "Payment flag cleared"],
  ]),
  ...area("PAYMENTS", "advance", FINANCE, [
    ["advance.review-kept", "none", "Advance checked, kept as credit"],
    ["advance.review-restored", "none", "Advance brought back to review"],
  ]),
  ...area("REFUNDS", "CustomerRefund", FINANCE, [
    ["refund.requested", "optional", "Refund requested"],
    ["refund.decided", "optional", "Refund decided"],
    ["refund.paid", "optional", "Refund paid"],
    ["refund.cancelled", "optional", "Refund cancelled"],
    ["refund.moved", "optional", "Refund moved to its own credit memo"],
    ["refund.voided", "optional", "Refund voided", RESERVED],
  ]),
  ...area("PEOPLE", "StaffRole", TENANT_ADMIN, [
    ["staff-role.created", "none", "Role created", RESERVED],
    ["staff-role.updated", "none", "Role updated", RESERVED],
    ["staff-role.deleted", "none", "Role deleted", RESERVED],
    [
      "user.capabilities-changed",
      "none",
      "Capabilities changed",
      { entityType: "User", status: "reserved" },
    ],
  ]),
};

export type AuditEventId = keyof typeof AUDIT_EVENT_REGISTRY;

/**
 * The registry's own rules (T4), as a pure function so its spec can watch a doctored registry fail: each
 * (entityType, action) pair belongs to one row, and every row has a known area and entity type, a label and read access.
 */
export function auditRegistryProblems(registry: Record<string, AuditEventRule>): string[] {
  const problems: string[] = [];
  const pairs = new Map<string, string>();
  const areas = new Set<string>(AUDIT_AREA_VALUES);
  const types = new Set<string>(AUDIT_ENTITY_TYPE_VALUES);
  for (const [id, r] of Object.entries(registry)) {
    const pair = `(${r.entityType}, ${r.action})`;
    const owner = pairs.get(pair);
    if (owner) problems.push(`${id}: ${pair} is also registry row "${owner}"`);
    else pairs.set(pair, id);
    if (!areas.has(r.area)) problems.push(`${id}: area ${r.area} is not an AUDIT_AREA value`);
    if (!types.has(r.entityType))
      problems.push(`${id}: entity type ${r.entityType} is not an AUDIT_ENTITY_TYPE value`);
    if (!r.label?.trim()) problems.push(`${id}: no label`);
    const access = r.readAccess as { group?: string; role?: string } | undefined;
    if (!access?.group && !access?.role) problems.push(`${id}: no read access`);
  }
  return problems;
}
