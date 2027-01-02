// ─── W-1504: the audited-action registry and the v1 audit envelope ──────────────
//
// `AuditLog` is the one event store (SA-1549: no new table). Every money, permission or settings change W-1504 audits
// is one row written by `writeAuditEvent` (`apps/api/src/audit/audit-event.ts`) inside the writer's own transaction,
// with `meta` = `AuditEnvelopeV1`. This registry is the one list of those actions: the API refuses an action that is
// not here, the reader (PR-7) renders `label`, and web and mobile never show a raw action code.
//
// The API keeps a literal copy (`apps/api/src/audit/audit-event-registry.ts`) because it never value-imports this
// package at runtime; `audit-event-registry.spec.ts` pins the copy equal to this file (the L-072 pattern).
//
// Status: `live` rows may be written. `reserved` rows belong to a lane that has not built its writer yet (SA-1549 H-2
// payments, SA-1552 refunds, W-1496 T3c/T4 roles); that lane flips the row to `live` with its writer and owns the final
// name. `writeAuditEvent` refuses a reserved row.

import { PAYMENT_RECORDED_VIA_VALUES, type OperatorPermissionGroup } from "./enums";

/** Who or what made the change (SA-1549's `PaymentRecordedVia` words): the one pinned list, never a second hand-typed copy (L-072). */
export const AUDIT_VIA_VALUES = PAYMENT_RECORDED_VIA_VALUES;
export type AuditVia = (typeof AUDIT_VIA_VALUES)[number];

/** The History and Activity filter areas. */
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
] as const;
export type AuditArea = (typeof AUDIT_AREA_VALUES)[number];

/**
 * The STORED `AuditLog.entityType` of each registry row, spelled as the area's existing rows already spell it
 * (`invoice`, `CreditNote`, `VendorBill`, `Return`, `Product`, `User`, `SystemConfig`, `tenant`) and as SA-1549 ruled
 * for payments (`payment`, `advance`), so one record's history is one `(entityType, entityId)` lookup.
 */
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
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPE_VALUES)[number];

/** Who may read a row's history: an operator permission group, or the tenant admin role. */
export type AuditReadAccess = { group: OperatorPermissionGroup } | { role: "TENANT_ADMIN" };

export type AuditEventRule = {
  /** The STORED action string: the registry id, except SA-442's credit-note words (`VOIDED`, `EDITED`, ...). */
  action: string;
  entityType: AuditEntityType;
  area: AuditArea;
  readAccess: AuditReadAccess;
  /** `required`: the API refuses a blank reason (400 AUDIT_REASON_REQUIRED). `optional`: stored when sent. `none`: not asked. */
  reason: "required" | "optional" | "none";
  /** What a person reads in History ("Invoice voided"). */
  label: string;
  status: "live" | "reserved";
};

/** A reason is trimmed and cut to this length (the credit-note void DTO's `MaxLength(500)`). */
export const AUDIT_REASON_MAX = 500;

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

/** Ids, states and figures only, never names (names are resolved when History is read). Money is already rounded. */
export type AuditSnapshot = Record<string, unknown>;

/** Another record the event touched. `type` is the model (`Order`, `InvoicePayment`); `label` a document number, never a name. */
export type AuditRef = { type: string; id: string; label?: string };

/** `AuditLog.meta` of every row `writeAuditEvent` writes. `extra` keeps an adopted row's old keys (replays read them). */
export type AuditEnvelopeV1 = {
  v: 1;
  via: AuditVia;
  before: AuditSnapshot | null;
  after: AuditSnapshot | null;
  reason: string | null;
  refs: AuditRef[];
  extra?: Record<string, unknown>;
};

/** History starts here (W-1504 PR-1 #4697 merged 2026-12-01): an empty panel reads "No changes recorded since" it. */
export const AUDIT_HISTORY_SINCE = "2026-12-01";

/** History and Activity page sizes (SA-1549's `PAYMENT_HISTORY_PAGE_MAX` is the same 50). */
export const AUDIT_HISTORY_PAGE = 25;
export const AUDIT_HISTORY_PAGE_MAX = 50;
/** An invoice's history reads at most this many of its payments and applied credit notes (= `MAX_ALLOCATION_ROWS`). */
export const AUDIT_HISTORY_CHILD_MAX = 200;
/** The Activity feed reads the last this-many days when no `from` is sent (SA-Q7: a bounded range until PR-S). */
export const AUDIT_ACTIVITY_DEFAULT_DAYS = 30;
/**
 * A row written under impersonation shows this actor to the business (SA-Q9), never the platform user's name. `{brand}`
 * is the product name from the one brand constant (`@routeflow/types/brand`, kept off this package's root so the API
 * never loads it); SA-C 7324815241.
 */
export const AUDIT_SUPPORT_ACTOR_TEMPLATE = "{brand} support";

/** The support actor's name for a brand name: "{product} support". Pure. */
export function auditSupportActorName(brandName: string): string {
  return AUDIT_SUPPORT_ACTOR_TEMPLATE.split("{brand}").join(brandName);
}

/** One line of History or Activity. `actor: null` reads "Not recorded" (L-125). */
export type AuditHistoryEntry = {
  id: string;
  /** ISO instant. */
  at: string;
  /** The stored action (`invoice.voided`, `VOIDED`, `stock.adjustment`). */
  action: string;
  /** What a person reads; web and mobile never show `action`. */
  label: string;
  area: AuditArea | null;
  actor: { id: string | null; name: string } | null;
  /** Written by RouteFlow support under impersonation. */
  bySupport: boolean;
  /** `null` on rows written before v1. */
  via: AuditVia | null;
  before: AuditSnapshot | null;
  after: AuditSnapshot | null;
  reason: string | null;
  refs: AuditRef[];
  source: "AUDIT" | "STOCK_LEDGER";
  /** A row written before the v1 envelope: its values come from an adapter and may be partial or absent. */
  legacy: boolean;
  /** W-1949: only on an `invoice.customer-changed` row. Names come from the customers' rows; null when one cannot be read. */
  customerMove?: AuditCustomerMove;
  /** W-3902: cost lines only. Are its figures per piece as packed today, and the old cost in today's pieces (null: none). */
  cost?: { perPiece: boolean; putBack: number | null };
  /** W-3020: Activity only, what the line is about, names read live. `id` is "" for a gone record (no page to open). */
  subjects?: { type: string; id: string; name: string }[];
  /** W-3020: per type, how many more records the line stores than `subjects` names (at most 3 of a type). */
  moreSubjects?: Record<string, number>;
};

/** W-1949: what an invoice's History shows of a customer move. `paidByName` is the customer who paid, else null (no answer asked). */
export type AuditCustomerMove = {
  fromName: string | null;
  toName: string | null;
  paidByName: string | null;
  /** The row is an Undo (the invoice went back where it was). */
  undo: boolean;
};

export type AuditHistoryPage = { entries: AuditHistoryEntry[]; nextCursor: string | null };
