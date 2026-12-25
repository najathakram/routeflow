import { readAuditHistory } from "./audit-history-query";

/** W-3020: an Activity line names the records it is about; History never carries the field. */
type Rec = { id: string; tenantId: string } & Record<string, unknown>;

const acme = { id: "c1", businessName: "Acme Deli" };
const parts = { id: "s1", name: "Parts Co" };
const DATA: Record<string, Rec[]> = {
  invoice: [{ id: "i1", tenantId: "t1", invoiceNumber: "INV-1", customer: acme }],
  creditNote: [
    { id: "cn1", tenantId: "t1", creditNoteNumber: "CM-1", customer: acme },
    { id: "cn0", tenantId: "t1", creditNoteNumber: "CM-0", customer: acme },
  ],
  // soft-deleted rows are read like any other: the reader never filters deletedAt
  customer: [{ ...acme, tenantId: "t1", deletedAt: new Date() }],
  product: [
    { id: "p1", tenantId: "t1", name: "Cola" },
    { id: "p1", tenantId: "t2", name: "Another business's product" },
  ],
  vendorBill: [{ id: "b1", tenantId: "t1", billNumber: "BILL-1", supplier: parts }],
  supplier: [{ ...parts, tenantId: "t1" }],
  user: [{ id: "u2", tenantId: "t1", username: "sam" }],
  advancePayment: [{ id: "a1", tenantId: "t1", customer: acme }],
  customerRefund: [{ id: "r1", tenantId: "t1", customer: acme }],
  return: [{ id: "rt1", tenantId: "t1", customer: acme }],
  supplierCredit: [{ id: "sc1", tenantId: "t1", supplier: parts }],
};

const row = (
  entityType: string,
  entityId: string,
  action: string,
  refs: unknown[] = [],
  n = 0,
) => ({
  id: `${action}-${entityId}-${n}`,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  userId: null,
  impersonatedBy: null,
  action,
  entityType,
  entityId,
  meta: { v: 1, refs },
});

function fakeDb(rows: unknown[]) {
  const models = Object.fromEntries(
    Object.entries(DATA).map(([model, records]) => [
      model,
      {
        findMany: jest.fn(async ({ where }: { where: any }) =>
          records.filter((r) => r.tenantId === where.tenantId && where.id.in.includes(r.id)),
        ),
      },
    ]),
  );
  return {
    ...models,
    auditLog: { findMany: jest.fn().mockResolvedValue(rows) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
    stockMovement: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;
}
const read = (db: unknown, more: object = {}) =>
  readAuditHistory(db as never, {
    tenantId: "t1",
    tenantContext: null,
    costVisible: true,
    limit: 50,
    ...more,
  });
const subjectsOf = async (r: ReturnType<typeof row>) =>
  (await read(fakeDb([r]))).entries[0].subjects;

const INV = { type: "Invoice", id: "i1", name: "INV-1" };
const CUST = { type: "Customer", id: "c1", name: "Acme Deli" };
const SUPP = { type: "Supplier", id: "s1", name: "Parts Co" };

describe("Activity subjects", () => {
  it.each([
    ["invoice", "i1", "invoice.voided", [INV, CUST]],
    ["CreditNote", "cn1", "VOIDED", [{ type: "CreditNote", id: "cn1", name: "CM-1" }, CUST]],
    ["Customer", "c1", "customer.price-tier-changed", [CUST]],
    ["Product", "p1", "product.cost-changed", [{ type: "Product", id: "p1", name: "Cola" }]],
    [
      "VendorBill",
      "b1",
      "supplier-bill.voided",
      [{ type: "VendorBill", id: "b1", name: "BILL-1" }, SUPP],
    ],
    ["Supplier", "s1", "supplier-payment.recorded", [SUPP]],
    ["User", "u2", "user.role-changed", [{ type: "User", id: "u2", name: "sam" }]],
    ["advance", "a1", "customer-credit.created", [CUST]],
    ["CustomerRefund", "r1", "refund.requested", [CUST]],
    ["Return", "rt1", "return.refund-recorded", [CUST]],
    ["SupplierCredit", "sc1", "supplier-credit.refunded", [SUPP]],
  ])("a %s line names its record", async (type, id, action, expected) => {
    expect(await subjectsOf(row(type, id, action))).toEqual(expected);
  });

  it("a payment line is named through its Invoice and Customer refs, each once", async () => {
    const refs = [
      { type: "Invoice", id: "i1" },
      { type: "Customer", id: "c1" },
    ];
    expect(await subjectsOf(row("payment", "pay1", "payment.voided", refs))).toEqual([INV, CUST]);
  });

  it("reads each type once for 50 lines, scoped to the reader's tenant", async () => {
    const db = fakeDb(
      Array.from({ length: 50 }, (_, n) =>
        n % 2
          ? row("Product", "p1", "product.cost-changed", [], n)
          : row("invoice", "i1", "invoice.voided", [], n),
      ),
    );
    const { entries } = await read(db);
    expect(entries).toHaveLength(50);
    expect(db.product.findMany).toHaveBeenCalledTimes(1);
    expect(db.invoice.findMany).toHaveBeenCalledTimes(1);
    expect(db.product.findMany.mock.calls[0][0].where).toEqual({
      tenantId: "t1",
      id: { in: ["p1"] },
    });
    // the other business's product of the same id is never read
    expect(entries.find((e) => e.action === "product.cost-changed")!.subjects![0].name).toBe(
      "Cola",
    );
  });

  it("a gone invoice keeps the number its ref stored, with no page to open", async () => {
    const ref = { type: "Invoice", id: "gone", label: "INV-9" };
    const gone = [{ type: "Invoice", id: "", name: "INV-9" }];
    expect(await subjectsOf(row("invoice", "gone", "invoice.deleted", [ref]))).toEqual(gone);
    expect(await subjectsOf(row("route-stop", "st1", "route-stop.customer-moved", [ref]))).toEqual(
      gone,
    );
    const bill = { type: "VendorBill", id: "gb", label: "BILL-9" };
    expect(await subjectsOf(row("VendorBill", "gb", "supplier-bill.deleted", [bill]))).toEqual([
      { type: "VendorBill", id: "", name: "BILL-9" },
    ]);
  });

  it("a gone record with no stored number gets no subject", async () => {
    expect(await subjectsOf(row("invoice", "gone", "invoice.voided"))).toBeUndefined();
    expect(await subjectsOf(row("Product", "gone", "product.cost-changed"))).toBeUndefined();
  });

  it("a reissued credit memo never shows the other memo", async () => {
    const other = [{ type: "CreditNote", id: "cn0", label: "CM-0" }];
    for (const action of ["REISSUED", "SUPERSEDED"])
      expect(
        (await subjectsOf(row("CreditNote", "cn1", action, other)))!.map((s) => s.name),
      ).toEqual(["CM-1", "Acme Deli"]);
  });

  it("settings and the many-products line get none", async () => {
    expect(await subjectsOf(row("SystemConfig", "k", "settings.changed"))).toBeUndefined();
    expect(await subjectsOf(row("Product", "p1", "products.prices-changed"))).toBeUndefined();
  });

  it("History never carries the field", async () => {
    const db = fakeDb([row("Product", "p1", "product.cost-changed")]);
    const { entries } = await read(db, { entity: { type: "Product", id: "p1" } });
    expect(entries[0]).not.toHaveProperty("subjects");
    expect(db.product.findMany).not.toHaveBeenCalled();
  });
});
