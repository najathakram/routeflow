import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { recordInvoiceFirstDraft } from "./invoice-first-origin";
import { recordOrderDatedAndOrigin } from "./order-date";
import { saleCreateOptions } from "./sale-options";

/**
 * IF-1S.7 7b fix 1, the marker WRITE: an invoice-first draft's origin is ONE audit row written in create()'s own transaction
 * (so it cannot be missing for a draft that exists). No database; the real write is invoice-first-sale.db.spec.ts.
 */
const user = { sub: "u1", tenantId: "t1" } as never;
const created = { id: "o1", createdAt: new Date("2026-12-06T12:00:00Z"), orderNumber: "ORD-1" };
const tx = () => ({ auditLog: { create: jest.fn(async () => ({})) } });

describe("recordInvoiceFirstDraft", () => {
  it("writes ONE order.invoice-first-draft row for the order, through the tx it is given", async () => {
    const t = tx();
    await recordInvoiceFirstDraft(t, user, created, { invoiceFirstDraft: true });
    expect(t.auditLog.create).toHaveBeenCalledTimes(1);
    expect(t.auditLog.create).toHaveBeenCalledWith({
      data: {
        tenantId: "t1",
        userId: "u1",
        impersonatedBy: null,
        action: AUDIT_ACTIONS.ORDER_INVOICE_FIRST_DRAFT,
        entityType: "Order",
        entityId: "o1",
      },
    });
    expect(AUDIT_ACTIONS.ORDER_INVOICE_FIRST_DRAFT).toBe("order.invoice-first-draft");
  });

  it("writes nothing for any other order", async () => {
    const t = tx();
    await recordInvoiceFirstDraft(t, user, created, {});
    await recordInvoiceFirstDraft(t, user, created);
    expect(t.auditLog.create).not.toHaveBeenCalled();
  });
});

describe("create()'s one audit call (recordOrderDatedAndOrigin) carries the marker", () => {
  it("an invoice-first draft with NO date drift still gets its marker row", async () => {
    const t = tx();
    await recordOrderDatedAndOrigin(t, user, created, {
      orderDate: undefined,
      zone: null,
      options: { invoiceFirstDraft: true },
    });
    expect(t.auditLog.create).toHaveBeenCalledTimes(1);
    expect(t.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "order.invoice-first-draft", entityId: "o1" }),
    });
  });

  it("an ordinary undated order writes no audit row at all", async () => {
    const t = tx();
    await recordOrderDatedAndOrigin(t, user, created, {
      orderDate: undefined,
      zone: null,
      options: {},
    });
    expect(t.auditLog.create).not.toHaveBeenCalled();
  });
});

describe("saleCreateOptions", () => {
  it("hands the marker flag to create(), and only when the sale asks for it", () => {
    expect(
      saleCreateOptions({ invoiceFirstDraft: true }, undefined, () => undefined),
    ).toMatchObject({ invoiceFirstDraft: true });
    expect(saleCreateOptions({}, undefined, () => undefined)).not.toHaveProperty(
      "invoiceFirstDraft",
    );
  });
});
