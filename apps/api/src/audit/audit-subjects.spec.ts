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

  it.each([
    ["its Customer", "c1"],
    ["the memo it was paid from, once that customer was merged away", "gone"],
  ])("a refund line names its customer through %s, without reading the refund", async (_by, id) => {
    const refs = [
      { type: "CreditNote", id: "cn1" },
      { type: "Customer", id },
    ];
    expect(await subjectsOf(row("CustomerRefund", "r1", "refund.paid", refs))).toEqual([
      { type: "CreditNote", id: "cn1", name: "CM-1" },
      CUST,
    ]);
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

describe("Activity subjects: one line that stands for many", () => {
  const invoices = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `m${i + 1}`,
      tenantId: "t1",
      invoiceNumber: `INV-${i + 1}`,
      customer: acme,
    }));
  const part = (i: number, amount: number) => ({
    ...row("payment", `pay${i}`, i === 1 ? "payment.recorded" : "payment.recorded-part", [
      { type: "Invoice", id: `m${i}` },
      { type: "PaymentGroup", id: "g1" },
    ]),
    meta: {
      v: 1,
      after: { amount },
      refs: [
        { type: "Invoice", id: `m${i}` },
        { type: "PaymentGroup", id: "g1" },
      ],
    },
  });
  async function split(amounts: number[]) {
    const rows = amounts.map((a, i) => part(i + 1, a));
    DATA.invoice.push(...invoices(amounts.length));
    const db = fakeDb([]);
    db.auditLog.findMany.mockResolvedValueOnce([rows[0]]).mockResolvedValueOnce(rows);
    try {
      return (await read(db)).entries[0];
    } finally {
      DATA.invoice.splice(1);
    }
  }
  const numbers = (e: { subjects?: { type: string; name: string }[] }) =>
    e.subjects!.filter((x) => x.type === "Invoice").map((x) => x.name);

  it("a split payment names every invoice beside its total, and the customer once", async () => {
    const e = await split([300, 600]);
    expect(e.after).toEqual({ amount: 900 });
    expect(numbers(e)).toEqual(["INV-1", "INV-2"]);
    expect(e.subjects!.filter((x) => x.type === "Customer")).toEqual([CUST]);
    expect(e).not.toHaveProperty("moreSubjects");
  });

  it.each([
    [3, undefined],
    [4, { Invoice: 1 }],
    [500, { Invoice: 497 }],
  ])("a split over %p invoices names three and counts the rest", async (n, more) => {
    const e = await split(Array(n).fill(1));
    expect(numbers(e)).toEqual(["INV-1", "INV-2", "INV-3"]);
    expect(e.moreSubjects).toEqual(more);
  });

  it("a page of 50 lines over 500 bills asks for three bills a line", async () => {
    const db = fakeDb(
      Array.from({ length: 50 }, (_, n) =>
        row(
          "Supplier",
          "s1",
          "supplier-payment.recorded",
          Array.from({ length: 500 }, (_, i) => ({ type: "VendorBill", id: `${n}-${i}` })),
          n,
        ),
      ),
    );
    await read(db);
    expect(db.vendorBill.findMany.mock.calls[0][0].where.id.in).toHaveLength(150);
  });
});

describe("Activity subjects: the right names", () => {
  const today = { id: "cg", businessName: "Gamma" };
  beforeAll(() => {
    DATA.invoice.push({ id: "i2", tenantId: "t1", invoiceNumber: "INV-2", customer: today });
    DATA.customer.push(
      { id: "ca", tenantId: "t1", businessName: "Alpha" },
      { id: "cb", tenantId: "t1", businessName: "Beta" },
    );
    DATA.product.push({ id: "blank", tenantId: "t1", name: " " });
    DATA.vendorBill.push({ id: "b2", tenantId: "t1", billNumber: "BILL-2", supplier: null });
  });
  const names = async (r: ReturnType<typeof row>) => (await subjectsOf(r))?.map((x) => x.name);
  const inv = { type: "Invoice", id: "i2" };
  const cust = (id: string) => ({ type: "Customer", id });

  it("a line with its own customer never adds the invoice's customer of today", async () => {
    const moved = row("invoice", "i2", "invoice.customer-changed", [inv, cust("ca"), cust("cb")]);
    expect(await names(moved)).toEqual(["INV-2", "Alpha", "Beta"]);
    expect(await names(row("invoice", "i2", "invoice.customer-changed", [inv]))).toEqual(["INV-2"]);
    expect(await names(row("route-stop", "st", "route-stop.customer-moved", [inv]))).toEqual([
      "INV-2",
    ]);
    const released = row("payment", "pay", "payment.released", [inv, cust("ca")]);
    expect(await names(released)).toEqual(["INV-2", "Alpha"]);
    expect(await names(row("invoice", "i2", "invoice.voided"))).toEqual(["INV-2", "Gamma"]);
  });

  it("a blank name is no subject", async () => {
    expect(await subjectsOf(row("Product", "blank", "product.cost-changed"))).toBeUndefined();
  });

  it("a bill without a supplier is named alone", async () => {
    expect(await names(row("VendorBill", "b2", "supplier-bill.voided"))).toEqual(["BILL-2"]);
  });

  const ref = (type: string, label: string) => ({ type, id: "gone", label });

  it.each([
    ["invoice", "invoice.customer-changed", "Invoice"],
    ["SupplierCredit", "supplier-credit.applied", "VendorBill"],
    ["Supplier", "supplier-payment.recorded", "VendorBill"],
  ])("a gone record on a %s %s line keeps its stored number", async (type, action, kind) => {
    const r = row(type, "x", action, [ref(kind, "N-9")]);
    expect(await subjectsOf(r)).toEqual([{ type: kind, id: "", name: "N-9" }]);
  });

  it.each([
    ["payment", "payment.voided", "Invoice"],
    ["CreditNote", "SOURCE_DELETED", "Invoice"],
    ["invoice", "invoice.voided", "CreditNote"],
    ["Return", "return.refund-recorded", "VendorBill"],
    ["invoice", "invoice.deleted", "VendorBill"],
    ["SupplierCredit", "supplier-credit.applied", "Invoice"],
  ])("a stored label on a %s %s line is never a %s name", async (type, action, kind) => {
    expect(await subjectsOf(row(type, "x", action, [ref(kind, "N-9")]))).toBeUndefined();
  });
});

describe("Activity subjects: the count is per kind", () => {
  beforeAll(() => {
    DATA.creditNote.push(
      ...[2, 3, 4].map((n) => ({
        id: `m${n}`,
        tenantId: "t1",
        creditNoteNumber: `CM-M${n}`,
        customer: acme,
      })),
    );
    DATA.invoice.push(
      ...[1, 2, 3, 4, 5, 6].map((n) => ({
        id: `q${n}`,
        tenantId: "t1",
        invoiceNumber: `Q-${n}`,
        customer: acme,
      })),
    );
  });
  const line = async (r: ReturnType<typeof row>) => (await read(fakeDb([r]))).entries[0];
  const refs = (type: string, ...ids: string[]) => ids.map((id) => ({ type, id }));

  it("an invoice voided with four memos counts a memo, not an invoice", async () => {
    const memos = refs("CreditNote", "cn1", "m2", "m3", "m4");
    const e = await line(row("invoice", "i1", "invoice.voided", memos));
    expect(e.moreSubjects).toEqual({ CreditNote: 1 });
  });

  it("gone records are among the more, beside the ones that are named", async () => {
    const some = refs("Invoice", "q1", "gone1", "gone2");
    const e = await line(row("CreditNote", "cn1", "VOIDED", some));
    expect(e.moreSubjects).toEqual({ Invoice: 2 });
  });

  it("supplier bills are counted as their own kind", async () => {
    const bills = refs("VendorBill", "b1", "x1", "x2", "x3", "x4");
    const e = await line(row("Supplier", "s1", "supplier-payment.recorded", bills));
    expect(e.moreSubjects).toEqual({ VendorBill: 4 });
  });

  it("a kind with no name left gets no words and no count", async () => {
    const two = refs("Invoice", "gone1", "gone2");
    const credit = await line(row("advance", "a1", "customer-credit.created", two));
    expect(credit.subjects).toEqual([CUST]);
    expect(credit).not.toHaveProperty("moreSubjects");
    const one = await line(row("CreditNote", "cn1", "VOIDED", refs("Invoice", "gone1")));
    expect(one).not.toHaveProperty("moreSubjects");
  });

  it("a released payment whose customer was merged away names the invoice's customer", async () => {
    const merged = [...refs("Invoice", "i1"), ...refs("Customer", "merged")];
    expect((await line(row("payment", "pay", "payment.released", merged))).subjects).toEqual([
      INV,
      CUST,
    ]);
  });

  const part = (n: number, group: string, at: string, head: boolean) => {
    const r = row("payment", `p${n}`, head ? "payment.recorded" : "payment.recorded-part");
    const stored = [...refs("Invoice", `q${n}`), { type: "PaymentGroup", id: group }];
    return { ...r, createdAt: new Date(at), meta: { v: 1, after: { amount: 1 }, refs: stored } };
  };
  const numbersOf = async (heads: unknown[], all: unknown[]) => {
    const db = fakeDb([]);
    db.auditLog.findMany.mockResolvedValueOnce(heads).mockResolvedValueOnce(all);
    return (await read(db)).entries.map((e) =>
      e.subjects!.filter((x) => x.type === "Invoice").map((x) => x.name),
    );
  };

  it.each([
    ["two splits on one page", "g2", "2026-12-01T10:00:00.000Z"],
    ["the same group paid again", "g1", "2026-12-01T10:04:00.000Z"],
  ])("%s: each line names only its own invoices", async (_, group, at) => {
    const first = "2026-12-01T09:59:00.000Z";
    const a = part(1, "g1", first, true);
    const b = part(3, group, at, true);
    const all = [a, part(2, "g1", first, false), b, part(4, group, at, false)];
    expect(await numbersOf([b, a], all)).toEqual([
      ["Q-3", "Q-4"],
      ["Q-1", "Q-2"],
    ]);
  });
});
