import type { AuditArea, AuditRef, AuditSnapshot } from "@routeflow/types";
import { CREDIT_WORDS_API } from "../common/credit-words";
import type { HistoryFields } from "./audit-history-fields";

/**
 * W-1504 PR-7b (R12, spec §5.3): the actions stored before the v1 envelope, one adapter each. An adapter applies only
 * on its writer's stored entity type, and reads only the meta keys that writer is known to store, as scalars: ids,
 * states and figures (an email's recipient too: the invoice screen already shows it), never a person's or a product's
 * name, never a nested object or list. Anything else in the meta
 * is left behind, so a row renders as its adapter allows and no more.
 */
export type LegacyMapped = Partial<
  Pick<HistoryFields, "label" | "before" | "after" | "reason" | "refs">
>;
export type LegacyAdapter = {
  /** The entity type the action's writer stores; a row on any other type is not this adapter's. */
  entityType: string;
  area: AuditArea;
  label: string;
  map: (meta: Record<string, unknown>) => LegacyMapped;
};

type Meta = Record<string, unknown>;
const obj = (v: unknown): Meta | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Meta) : null;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const scalar = (v: unknown): unknown =>
  v === null || typeof v === "number" || typeof v === "string" || typeof v === "boolean"
    ? v
    : undefined;

/** Only the named keys (`{shown: stored}`), only scalar values; null when nothing is left. */
function snap(m: Meta | null, keys: Readonly<Record<string, string>>): AuditSnapshot | null {
  if (!m) return null;
  const out: AuditSnapshot = {};
  for (const [to, from] of Object.entries(keys)) {
    const v = scalar(m[from]);
    if (v !== undefined) out[to] = v;
  }
  return Object.keys(out).length ? out : null;
}
/** A snapshot whose shown keys are its stored keys. */
const same = (keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, k]));

const ref = (type: string, id: unknown, label?: unknown): AuditRef[] => {
  const i = text(id);
  if (!i) return [];
  const l = text(label);
  return [l ? { type, id: i, label: l } : { type, id: i }];
};
const refsOf = (type: string, ids: unknown): AuditRef[] =>
  Array.isArray(ids) ? ids.flatMap((id) => ref(type, id)) : [];
const reason = (m: Meta) => text(m.reason);
const refund = (m: Meta): LegacyMapped => ({
  after: snap(m, { amount: "amount", tender: "tender" }),
  reason: reason(m),
  refs: refsOf("Invoice", m.invoiceIds),
});

/** The credit-note edit's stored before/after keys (`credit-notes.service` EDITED). */
const CREDIT_NOTE_EDIT = same(["reason", "expiresAt"]);
/** A tracked category's stored fields (`tracked-categories.service`): settings, never a product. */
const TRACKED_CATEGORY = same([
  "name",
  "taxType",
  "rate",
  "unitBasis",
  "priceIncludesTax",
  "invoiceTreatment",
  "requiresLicense",
  "active",
]);

/**
 * The price table's save and undo rows (Undo and retry read their meta, so it keeps its shape). `history` is the added
 * key holding the standard, tier and unit prices they moved; rows from before it have no values.
 */
const priceTable = (label: string): LegacyAdapter => ({
  entityType: "Product",
  area: "PRICES",
  label,
  map: (m) => {
    const side = (v: unknown) => {
      const o = obj(v);
      return snap(o, same(Object.keys(o ?? {})));
    };
    const history = obj(m.history);
    const customer = text(history?.customerId);
    return {
      before: side(history?.before),
      after: side(history?.after),
      refs: customer ? [{ type: "Customer", id: customer }] : [],
    };
  },
});

/** W-3148: the invoice date and the due date of a revision that moved them (nested under `before`/`after`). */
function withDays(m: Meta, side: "before" | "after", shown: AuditSnapshot | null) {
  const days: AuditSnapshot = {};
  for (const key of ["issueDate", "dueDate"] as const) {
    const [was, is] = [m.before, m.after].map((v) => (v as Meta | undefined)?.[key]);
    if (was !== is) days[key] = (m[side] as Meta | undefined)?.[key];
  }
  return Object.keys(days).length ? { ...shown, ...days } : shown;
}

/** One adapter per stored pre-v1 action, keyed by that action. */
export const LEGACY_AUDIT_ADAPTERS: Readonly<Record<string, LegacyAdapter>> = {
  // meta {to, fp, sentAt, ...}; a row with `note` corrects the email already listed (invoice-send-state.ts).
  "invoice.emailed": {
    entityType: "invoice",
    area: "INVOICES",
    label: "Invoice emailed",
    map: (m) =>
      text(m.note)
        ? { label: "Emailed copy may be out of date" }
        : { after: snap(m, { sentTo: "to" }) },
  },
  "invoice.written_off": {
    entityType: "invoice",
    area: "INVOICES",
    label: "Invoice written off",
    map: (m) => ({
      after: { status: "WRITTEN_OFF", ...snap(m, { amount: "amount", preTax: "preTax" }) },
      reason: reason(m),
    }),
  },
  "invoice.revised": {
    entityType: "invoice",
    area: "INVOICES",
    label: "Invoice changed",
    map: (m) => ({
      before: withDays(
        m,
        "before",
        snap(m, { total: "totalBefore", status: "fromStatus", tax: "taxBefore" }),
      ),
      after: withDays(
        m,
        "after",
        snap(m, {
          total: "totalAfter",
          status: "toStatus",
          tax: "taxAfter",
          linesChanged: "linesChanged",
        }),
      ),
      reason: reason(m),
      refs: ref("Order", m.orderId),
    }),
  },
  "invoice.issued-out-of-step": {
    entityType: "invoice",
    area: "INVOICES",
    label: "Invoice issued out of step with its order",
    map: (m) => ({ after: snap(m, { reasons: "codes" }), refs: ref("Order", m.orderId) }),
  },
  "invoice.deliberate-overpayment": {
    entityType: "invoice",
    area: "PAYMENTS",
    label: "Overpayment accepted",
    map: (m) => ({ after: snap(m, { overpaidBy: "overpaidBy" }) }),
  },
  "invoice.overpaid-after-restatement": {
    entityType: "invoice",
    area: "PAYMENTS",
    label: "Invoice overpaid after a change",
    map: (m) => ({ after: snap(m, { paid: "paid", total: "total", overpaidBy: "overpaidBy" }) }),
  },
  EDITED: {
    entityType: "CreditNote",
    area: "CREDIT",
    label: "Credit memo edited",
    map: (m) => ({
      before: snap(obj(m.before), CREDIT_NOTE_EDIT),
      after: snap(obj(m.after), CREDIT_NOTE_EDIT),
    }),
  },
  VOIDED: {
    entityType: "CreditNote",
    area: "CREDIT",
    label: "Credit memo voided",
    map: (m) => ({ after: { status: "VOID" }, reason: reason(m) }),
  },
  SUPERSEDED: {
    entityType: "CreditNote",
    area: "CREDIT",
    label: "Credit memo replaced",
    map: (m) => ({ refs: ref("CreditNote", m.replacedById, m.replacedByNumber) }),
  },
  REISSUED: {
    entityType: "CreditNote",
    area: "CREDIT",
    label: "Credit memo reissued",
    map: (m) => ({ refs: ref("CreditNote", m.replaces, m.replacesNumber) }),
  },
  SOURCE_DELETED: {
    entityType: "CreditNote",
    area: "CREDIT",
    // The ref names the invoice number (SA-C 7330285417).
    label: "Its invoice was deleted",
    map: (m) => ({ refs: ref("Invoice", m.invoiceId, m.invoiceNumber) }),
  },
  // The cash handed back is a nested tender breakdown: not read.
  "counter-sale.voided": {
    entityType: "Order",
    area: "INVOICES",
    label: "Counter sale voided",
    map: (m) => ({ after: { status: "VOID" }, reason: reason(m) }),
  },
  COUNTER_FLOAT_CORRECTED: {
    entityType: "CounterDrawerEvent",
    area: "PAYMENTS",
    label: "Opening float corrected",
    map: (m) => ({
      before: snap(m, { float: "from" }),
      after: snap(m, { float: "to" }),
      reason: reason(m),
    }),
  },
  // Its meta's `snapshot` is the closed day as stored, with staff names and notes: no value is read.
  COUNTER_DAY_CLOSE_REOPENED: {
    entityType: "CounterDayClose",
    area: "PAYMENTS",
    label: "Day close reopened",
    map: () => ({ after: { reopened: true } }),
  },
  "return.refund-recorded": {
    entityType: "Return",
    area: "REFUNDS",
    label: "Refund recorded",
    map: refund,
  },
  "inline_return.refund": {
    entityType: "Return",
    area: "REFUNDS",
    label: "Return refunded",
    map: refund,
  },
  "inline_return.store_credit_instead": {
    entityType: "Return",
    area: "REFUNDS",
    // The house credit word, never the retired one (SA-C 7330285417): "Refund kept as credit".
    label: `Refund ${CREDIT_WORDS_API.kept.toLowerCase()}`,
    map: (m) => ({
      before: snap(m, { state: "from" }),
      after: snap(m, { state: "to", amount: "amount" }),
      refs: ref("CreditNote", m.creditNoteId),
    }),
  },
  "vendor-bill.payment-moved-to-credit": {
    entityType: "VendorBill",
    area: "SUPPLIER_BILLS",
    label: "Bill payment moved to supplier credit",
    map: (m) => ({
      before: snap(m, { status: "statusBefore" }),
      after: snap(m, { status: "statusAfter", amount: "amount" }),
      refs: [
        ...ref("VendorBillPayment", m.paymentId),
        ...ref("SupplierCredit", m.supplierCreditId),
      ],
    }),
  },
  // Its meta's lot lists carry product names: no value is read.
  "vendor-bill.void-without-receipt": {
    entityType: "VendorBill",
    area: "SUPPLIER_BILLS",
    label: "Supplier bill voided without receipt records",
    map: () => ({}),
  },
  "vendor-bill.ledger-excess": {
    entityType: "VendorBill",
    area: "SUPPLIER_BILLS",
    label: "Bill posted more stock than was received",
    map: (m) => ({
      after: snap(m, { posted: "posted", received: "received" }),
      refs: ref("Product", m.productId),
    }),
  },
  "product.prices-saved": priceTable("Prices saved"),
  "product.prices-undone": priceTable("Price change undone"),
  "product.prices-per-piece": {
    entityType: "Product",
    area: "PRICES",
    label: "Prices kept per piece for the new box size",
    map: (m) => ({ before: snap(m, { packSize: "from" }), after: snap(m, { packSize: "to" }) }),
  },
  "product.box-size-changed": {
    entityType: "Product",
    area: "PRICES",
    label: "Box size changed",
    map: (m) => ({
      label: `Box size changed from ${Number(scalar(m.from))} to ${Number(scalar(m.to))}`,
    }),
  },
  // Carries cost figures, so it is a COST row: hidden from a caller without cost access (R13).
  "product.pack_introduced": {
    entityType: "Product",
    area: "COST",
    label: "Pack size introduced",
    map: (m) => ({
      before: snap(m, { packSize: "from", stock: "stockBefore", cost: "costBefore" }),
      after: snap(m, { packSize: "to", stock: "stockAfter", cost: "costAfter" }),
    }),
  },
  "tracked-category.created": {
    entityType: "TrackedCategory",
    area: "SETTINGS",
    label: "Tracked category added",
    map: (m) => ({ after: snap(obj(m.after), TRACKED_CATEGORY) }),
  },
  "tracked-category.updated": {
    entityType: "TrackedCategory",
    area: "SETTINGS",
    label: "Tracked category changed",
    map: (m) => ({
      before: snap(obj(m.before), TRACKED_CATEGORY),
      after: snap(obj(m.after), TRACKED_CATEGORY),
    }),
  },
  TENANT_TIMEZONE_CHANGED: {
    entityType: "TenantConfig",
    area: "SETTINGS",
    label: "Time zone changed",
    map: (m) => ({ before: snap(m, { timezone: "old" }), after: snap(m, { timezone: "new" }) }),
  },
  // The per-product corrections list is not read; the count and the reason are.
  INVENTORY_RECOMPUTE_COSTS_APPLY: {
    entityType: "inventory",
    area: "COST",
    label: "Costs recomputed",
    map: (m) => ({ after: snap(m, { processed: "processed" }), reason: reason(m) }),
  },
};

/** The adapter for a stored row: its action's, and only on its writer's entity type. */
export function legacyAdapterFor(action: string, entityType: string): LegacyAdapter | undefined {
  if (!Object.prototype.hasOwnProperty.call(LEGACY_AUDIT_ADAPTERS, action)) return undefined;
  const a = LEGACY_AUDIT_ADAPTERS[action];
  return a.entityType === entityType ? a : undefined;
}
