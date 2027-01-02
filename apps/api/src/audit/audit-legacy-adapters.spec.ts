import { CREDIT_WORDS_API } from "../common/credit-words";
import {
  AUDIT_AREA_VALUES,
  AUDIT_EVENT_REGISTRY,
  type AuditEventRule,
} from "./audit-event-registry";
import { auditReadableActions, toHistoryFields, type StoredAuditRow } from "./audit-history-fields";
import { LEGACY_AUDIT_ADAPTERS } from "./audit-legacy-adapters";

/**
 * W-1504 PR-7b (R12; T31, legacy rows): a row written before the v1 envelope renders through the ONE adapter for its
 * stored `(entityType, action)`, which reads only the meta keys its writer is known to store (ids, states, figures;
 * never a person's or a product's name). Anything else stays a "Changed" line with no values.
 */
const row = (action: string, entityType: string, meta: unknown): StoredAuditRow => ({
  id: "a1",
  createdAt: new Date("2026-11-30T12:00:00Z"),
  userId: "u1",
  impersonatedBy: null,
  action,
  entityType,
  entityId: "e1",
  meta,
});

describe("legacy audit rows map through one adapter per stored action (T31)", () => {
  it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
    [
      "invoice.written_off",
      "invoice",
      { invoiceId: "e1", actor: "u1", amount: 40, preTax: 37.5, reason: " bad debt " },
      {
        label: "Invoice written off",
        area: "INVOICES",
        after: { status: "WRITTEN_OFF", amount: 40, preTax: 37.5 },
        reason: "bad debt",
      },
    ],
    [
      "invoice.revised",
      "invoice",
      {
        before: { issueDate: "2026-12-10T00:00:00.000Z", dueDate: "2026-12-25T00:00:00.000Z" },
        after: { issueDate: "2026-12-05T00:00:00.000Z", dueDate: "2026-12-20T00:00:00.000Z" },
      },
      {
        label: "Invoice changed",
        before: { issueDate: "2026-12-10T00:00:00.000Z", dueDate: "2026-12-25T00:00:00.000Z" },
        after: { issueDate: "2026-12-05T00:00:00.000Z", dueDate: "2026-12-20T00:00:00.000Z" },
        refs: [],
      },
    ],
    [
      "invoice.revised",
      "invoice",
      {
        invoiceId: "e1",
        actor: "u1",
        orderId: "o1",
        totalBefore: 100,
        totalAfter: 90,
        linesChanged: 2,
      },
      {
        label: "Invoice changed",
        before: { total: 100 },
        after: { total: 90, linesChanged: 2 },
        refs: [{ type: "Order", id: "o1" }],
      },
    ],
    [
      "invoice.revised",
      "invoice",
      {
        source: "issued-invoice-edit",
        fromStatus: "SENT",
        toStatus: "SENT",
        totalBefore: 100,
        totalAfter: 90,
        linesChanged: 1,
        taxBefore: 8,
        taxAfter: 7.2,
        before: { lines: [{ id: "l1", productId: "p1", qty: 2 }] },
        after: { lines: [{ id: "l1", productId: "p1", qty: 1 }] },
      },
      {
        before: { total: 100, status: "SENT", tax: 8 },
        after: { total: 90, status: "SENT", tax: 7.2, linesChanged: 1 },
        refs: [],
      },
    ],
    [
      "invoice.issued-out-of-step",
      "invoice",
      { invoiceId: "e1", orderId: "o1", codes: "BROKEN_LINK,OVER_BILLED" },
      {
        label: "Invoice issued out of step with its order",
        area: "INVOICES",
        after: { reasons: "BROKEN_LINK,OVER_BILLED" },
        refs: [{ type: "Order", id: "o1" }],
      },
    ],
    [
      "invoice.deliberate-overpayment",
      "invoice",
      { invoiceId: "e1", paymentGroupId: "g1", overpaidBy: 5, actor: "u1" },
      { label: "Overpayment accepted", area: "PAYMENTS", after: { overpaidBy: 5 } },
    ],
    [
      "invoice.overpaid-after-restatement",
      "invoice",
      { invoiceId: "e1", paid: 100, total: 90, overpaidBy: 10, actor: "u1" },
      { area: "PAYMENTS", after: { paid: 100, total: 90, overpaidBy: 10 } },
    ],
    [
      "VOIDED",
      "CreditNote",
      { reversed: [], reason: "wrong customer" },
      {
        label: "Credit memo voided",
        area: "CREDIT",
        after: { status: "VOID" },
        reason: "wrong customer",
      },
    ],
    [
      "EDITED",
      "CreditNote",
      { before: { reason: "a", note: "x" }, after: { reason: "b", expiresAt: "2027-01-01" } },
      { before: { reason: "a" }, after: { reason: "b", expiresAt: "2027-01-01" } },
    ],
    [
      "REISSUED",
      "CreditNote",
      { replaces: "c0", replacesNumber: "CN-7", unapplied: [] },
      { refs: [{ type: "CreditNote", id: "c0", label: "CN-7" }] },
    ],
    [
      "SUPERSEDED",
      "CreditNote",
      { replacedById: "c2", replacedByNumber: "CN-9" },
      { refs: [{ type: "CreditNote", id: "c2", label: "CN-9" }] },
    ],
    [
      "SOURCE_DELETED",
      "CreditNote",
      { invoiceId: "i9", invoiceNumber: null },
      { label: "Its invoice was deleted", refs: [{ type: "Invoice", id: "i9" }] },
    ],
    [
      "counter-sale.voided",
      "Order",
      { orderId: "e1", reason: "rang twice", handBack: { cash: 5 }, actor: "u1" },
      { label: "Counter sale voided", after: { status: "VOID" }, reason: "rang twice" },
    ],
    [
      "COUNTER_FLOAT_CORRECTED",
      "CounterDrawerEvent",
      {
        registerKey: "r1",
        windowStart: "2026-11-30",
        kind: "OPEN",
        from: 100,
        to: 120,
        reason: "miscount",
      },
      { before: { float: 100 }, after: { float: 120 }, reason: "miscount" },
    ],
    [
      "return.refund-recorded",
      "Return",
      {
        returnId: "e1",
        returnNumber: "R-3",
        invoiceIds: ["i1"],
        amount: 9,
        tender: "CARD",
        actor: "u1",
      },
      {
        area: "REFUNDS",
        after: { amount: 9, tender: "CARD" },
        refs: [{ type: "Invoice", id: "i1" }],
      },
    ],
    [
      "inline_return.refund",
      "Return",
      { amount: 12.5, tender: "CASH", invoiceIds: ["i1", "i2"], reason: null },
      {
        label: "Return refunded",
        after: { amount: 12.5, tender: "CASH" },
        reason: null,
        refs: [
          { type: "Invoice", id: "i1" },
          { type: "Invoice", id: "i2" },
        ],
      },
    ],
    [
      "inline_return.store_credit_instead",
      "Return",
      { from: "REFUND", to: "STORE_CREDIT", amount: 4, creditNoteId: "c5" },
      {
        label: "Refund kept as credit",
        before: { state: "REFUND" },
        after: { state: "STORE_CREDIT", amount: 4 },
        refs: [{ type: "CreditNote", id: "c5" }],
      },
    ],
    [
      "vendor-bill.payment-moved-to-credit",
      "VendorBill",
      {
        billNumber: "B-1",
        paymentId: "vp1",
        supplierCreditId: "sc1",
        amount: 20,
        statusBefore: "PAID",
        statusAfter: "OPEN",
      },
      {
        area: "SUPPLIER_BILLS",
        before: { status: "PAID" },
        after: { status: "OPEN", amount: 20 },
        refs: [
          { type: "VendorBillPayment", id: "vp1" },
          { type: "SupplierCredit", id: "sc1" },
        ],
      },
    ],
    [
      "vendor-bill.ledger-excess",
      "VendorBill",
      { billNumber: "B-1", productId: "p1", posted: 12, received: 10, action: "post" },
      { after: { posted: 12, received: 10 }, refs: [{ type: "Product", id: "p1" }] },
    ],
    [
      "product.box-size-changed",
      "Product",
      { from: 24, to: 12, usedAt: null },
      { label: "Box size changed from 24 to 12", area: "PRICES", before: null, after: null },
    ],
    [
      "product.pack_introduced",
      "Product",
      {
        from: null,
        to: 12,
        reading: "box",
        stockBefore: 24,
        stockAfter: 2,
        costBefore: 1,
        costAfter: 12,
      },
      {
        label: "Pack size introduced",
        area: "COST",
        before: { packSize: null, stock: 24, cost: 1 },
        after: { packSize: 12, stock: 2, cost: 12 },
      },
    ],
    [
      "tracked-category.updated",
      "TrackedCategory",
      {
        before: { name: "Vapor", rate: 0.1, active: true, extra: { deep: 1 } },
        after: { name: "Vapor", rate: 0.12, active: true },
      },
      {
        area: "SETTINGS",
        before: { name: "Vapor", rate: 0.1, active: true },
        after: { name: "Vapor", rate: 0.12, active: true },
      },
    ],
    [
      "TENANT_TIMEZONE_CHANGED",
      "TenantConfig",
      { old: "America/Chicago", new: "America/New_York" },
      { before: { timezone: "America/Chicago" }, after: { timezone: "America/New_York" } },
    ],
    [
      "INVENTORY_RECOMPUTE_COSTS_APPLY",
      "inventory",
      {
        reason: "drift",
        processed: 3,
        corrections: [{ productId: "p1", oldAvgCost: 1, newAvgCost: 2 }],
      },
      { area: "COST", after: { processed: 3 }, reason: "drift" },
    ],
  ])("%s (%s) maps its stored meta", (action, entityType, meta, expected) => {
    const f = toHistoryFields(row(action, entityType, meta));
    expect(f.legacy).toBe(true);
    expect(f.via).toBeNull();
    expect(f).toMatchObject(expected);
  });

  it("never reads a name: a voided bill's lots and a reopened day close's snapshot give no value", () => {
    const bill = toHistoryFields(
      row("vendor-bill.void-without-receipt", "VendorBill", {
        billNumber: "B-1",
        lotsLeft: [{ productId: "p1", name: "Acme Widget", lotIds: [], remainingQty: "2" }],
        lotsUnmatched: [{ productId: "p2", name: "Acme Gadget", lotIds: [], remainingQty: "1" }],
      }),
    );
    expect(JSON.stringify(bill)).not.toMatch(/Acme/);
    expect(bill).toMatchObject({ before: null, after: null, refs: [] });

    const reopened = toHistoryFields(
      row("COUNTER_DAY_CLOSE_REOPENED", "CounterDayClose", {
        registerKey: "r1",
        snapshot: { closedByName: "acme-closer", notes: "short by 5", countedCash: 95 },
      }),
    );
    expect(JSON.stringify(reopened)).not.toMatch(/acme-closer|short by 5/);
    expect(reopened).toMatchObject({ label: "Day close reopened", after: { reopened: true } });
  });

  it("no legacy label uses the retired credit word; the kept-as-credit label reads CREDIT_WORDS.kept (SA-C)", () => {
    for (const a of Object.values(LEGACY_AUDIT_ADAPTERS)) {
      expect(a.label).not.toMatch(/store credit/i);
    }
    expect(LEGACY_AUDIT_ADAPTERS["inline_return.store_credit_instead"].label).toBe(
      `Refund ${CREDIT_WORDS_API.kept.toLowerCase()}`,
    );
  });

  it("every adapter that shows a cost figure is a COST row, so it stays hidden without cost access (R13)", () => {
    // A probe meta answers every key, at the top level (a scalar) and one level down (an object of scalars), so each
    // adapter shows every key it can ever show; a shown key that names a cost must sit in the COST area.
    const scalars = new Proxy({}, { get: (_t, k) => (typeof k === "string" ? 1 : undefined) });
    const nested = new Proxy({}, { get: (_t, k) => (typeof k === "string" ? scalars : undefined) });
    const showsCost: string[] = [];
    for (const [action, a] of Object.entries(LEGACY_AUDIT_ADAPTERS)) {
      const shown = [
        a.map(scalars as Record<string, unknown>),
        a.map(nested as Record<string, unknown>),
      ]
        .flatMap((f) => [f.before, f.after])
        .flatMap((snap) => Object.keys(snap ?? {}));
      if (shown.some((k) => /cost/i.test(k))) showsCost.push(action);
    }
    expect(showsCost).toContain("product.pack_introduced");
    for (const action of showsCost) {
      expect([action, LEGACY_AUDIT_ADAPTERS[action].area]).toEqual([action, "COST"]);
    }
  });

  it("an adapter applies only on its own entity type", () => {
    expect(toHistoryFields(row("VOIDED", "VendorBill", { reason: "x" }))).toMatchObject({
      label: "Changed",
      after: null,
      reason: null,
      legacy: true,
    });
  });

  it("a nested object or array under a mapped key is never copied", () => {
    const f = toHistoryFields(
      row("invoice.written_off", "invoice", { amount: { cents: 4000 }, preTax: [1], reason: "x" }),
    );
    expect(f.after).toEqual({ status: "WRITTEN_OFF" });
  });

  it("a null or malformed meta never throws", () => {
    expect(toHistoryFields(row("invoice.written_off", "invoice", null))).toMatchObject({
      label: "Invoice written off",
      reason: null,
    });
    expect(
      toHistoryFields(row("inline_return.refund", "Return", { invoiceIds: "nope" })).refs,
    ).toEqual([]);
    expect(
      toHistoryFields(row("tracked-category.created", "TrackedCategory", "junk")).after,
    ).toBeNull();
  });

  it("an adapter on a registered action agrees with the registry row's entity type and area", () => {
    const rules = Object.values(AUDIT_EVENT_REGISTRY as Record<string, AuditEventRule>);
    for (const [action, a] of Object.entries(LEGACY_AUDIT_ADAPTERS)) {
      const rule = rules.find((r) => r.action === action && r.entityType === a.entityType);
      const sameAction = rules.filter((r) => r.action === action);
      if (sameAction.length) expect([action, rule?.area]).toEqual([action, a.area]);
      expect([
        action,
        (AUDIT_AREA_VALUES as readonly string[]).includes(a.area),
        a.label.length > 0,
      ]).toEqual([action, true, true]);
    }
  });

  it("the Activity feed reads the legacy actions too, by area", () => {
    expect(auditReadableActions()).toEqual(
      expect.arrayContaining(["SOURCE_DELETED", "TENANT_TIMEZONE_CHANGED"]),
    );
    expect(auditReadableActions("SETTINGS")).toContain("TENANT_TIMEZONE_CHANGED");
    expect(auditReadableActions("CREDIT")).not.toContain("TENANT_TIMEZONE_CHANGED");
  });
});
