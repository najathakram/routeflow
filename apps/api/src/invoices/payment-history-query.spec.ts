/**
 * W-1469 H-6a: the customer payment-history reader. Mocked at the db boundary; every figure must be the stored value.
 */
import {
  loadPaymentHistory,
  PAYMENT_HISTORY_LIMIT,
  RELEASED_INVOICE_SCAN_MAX,
} from "./payment-history-query";

const pay = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  paymentNumber: `PAY-${id}`,
  invoiceId: "inv-1",
  invoice: { invoiceNumber: "INV-1" },
  amount: "125.50",
  method: "CHECK",
  status: "PAID",
  reference: null,
  checkNumber: "1001",
  bankName: "Acme Bank",
  checkStatus: null,
  bounceReason: null,
  paidAt: new Date("2026-12-01T10:00:00Z"),
  settledAt: null,
  voidedAt: null,
  bouncedAt: null,
  paymentGroupId: "grp-1",
  replacesPaymentId: null,
  recordedById: null,
  recordedVia: null,
  voidedById: null,
  voidReason: null,
  ...over,
});

function makeDb(
  opts: {
    payments?: any[];
    logs?: any[];
    released?: any[];
    users?: any[];
    advances?: any[];
    sources?: any[];
    uses?: any[];
    invoices?: any[];
  } = {},
) {
  return {
    invoicePayment: {
      // the history rows first; then, by its `where`, the credit uses (an advance id) or the advance source statuses
      findMany: jest.fn().mockImplementation(async (args: any) => {
        if (args.where?.invoice?.customerId) return opts.payments ?? [];
        if (args.where?.advancePaymentId) return opts.uses ?? [];
        return opts.sources ?? [];
      }),
    },
    // the released rows are asked for by action; the per-payment events by entity id
    auditLog: {
      findMany: jest
        .fn()
        .mockImplementation(async (args: any) =>
          args.where?.action === "payment.released" ? (opts.released ?? []) : (opts.logs ?? []),
        ),
    },
    user: { findMany: jest.fn().mockResolvedValue(opts.users ?? []) },
    advancePayment: { findMany: jest.fn().mockResolvedValue(opts.advances ?? []) },
    invoice: { findMany: jest.fn().mockResolvedValue(opts.invoices ?? []) },
  } as any;
}

describe("loadPaymentHistory", () => {
  it("scopes the payment read to the customer and leaves out credit-note and advance applications", async () => {
    const db = makeDb();
    await loadPaymentHistory(db, "cust-1");
    const args = db.invoicePayment.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      invoice: { customerId: "cust-1" },
      method: { notIn: ["CREDIT_NOTE", "ADVANCE"] },
    });
    expect(db.advancePayment.findMany.mock.calls[0][0].where).toEqual({ customerId: "cust-1" });
  });

  it("returns the stored amount to the cent and keeps the group key", async () => {
    const db = makeDb({ payments: [pay("p1")] });
    const out = await loadPaymentHistory(db, "cust-1");
    expect(out.payments[0]).toMatchObject({
      id: "p1",
      amount: 125.5,
      paymentGroupId: "grp-1",
      invoiceNumber: "INV-1",
      events: [],
    });
    expect(out.hasMore).toBe(false);
  });

  it("names the actor and reason of a void, and marks a support write without its id", async () => {
    const db = makeDb({
      payments: [pay("p1", { status: "VOID" }), pay("p2")],
      logs: [
        {
          entityId: "p1",
          action: "payment.voided",
          createdAt: new Date("2026-12-02T09:00:00Z"),
          userId: "u1",
          impersonatedBy: null,
          meta: { via: "STAFF", reason: "Entered twice" },
        },
        {
          entityId: "p2",
          action: "payment.edited",
          createdAt: new Date("2026-12-02T10:00:00Z"),
          userId: null,
          impersonatedBy: "sa-9",
          meta: { via: "STAFF" },
        },
      ],
      users: [{ id: "u1", username: "acme-clerk" }],
    });
    const out = await loadPaymentHistory(db, "cust-1");
    expect(out.payments[0].events).toEqual([
      {
        action: "payment.voided",
        at: new Date("2026-12-02T09:00:00Z"),
        actor: "acme-clerk",
        bySupport: false,
        via: "STAFF",
        reason: "Entered twice",
      },
    ]);
    expect(out.payments[1].events[0]).toMatchObject({ actor: null, bySupport: true });
    expect(JSON.stringify(out)).not.toContain("sa-9");
    const logArgs = db.auditLog.findMany.mock.calls[0][0];
    expect(logArgs.where.entityId).toEqual({ in: ["p1", "p2"] });
    expect(logArgs.where.entityType).toBe("payment");
  });

  it("lists an unavailable advance with its reason and the stored balance", async () => {
    const db = makeDb({
      advances: [
        {
          id: "ap-1",
          customerId: "cust-1",
          amount: "200.00",
          balance: "200.00",
          method: "CHECK",
          reference: null,
          receivedAt: new Date("2026-12-01T10:00:00Z"),
          sourcePaymentId: "pay-src",
        },
      ],
      sources: [{ id: "pay-src", status: "PENDING", paymentGroupId: null }],
    });
    const out = await loadPaymentHistory(db, "cust-1");
    expect(out.advances).toEqual([
      expect.objectContaining({
        id: "ap-1",
        amount: 200,
        balance: 200,
        available: false,
        unavailableReason: "pending",
      }),
    ]);
  });

  it("names who recorded a payment, how, who voided it and why, from the row's own columns", async () => {
    const db = makeDb({
      payments: [
        pay("p1", {
          status: "VOID",
          recordedById: "u1",
          recordedVia: "COUNTER",
          voidedById: "u2",
          voidReason: "MISAPPLIED",
        }),
        pay("p2"), // an old row: nothing recorded
      ],
      users: [
        { id: "u1", username: "acme-cashier" },
        { id: "u2", username: "acme-clerk" },
      ],
    });
    const out = await loadPaymentHistory(db, "cust-1");
    const sel = db.invoicePayment.findMany.mock.calls[0][0].select;
    expect(sel).toMatchObject({
      recordedById: true,
      recordedVia: true,
      voidedById: true,
      voidReason: true,
    });
    expect(out.payments[0]).toMatchObject({
      recordedBy: "acme-cashier",
      recordedVia: "COUNTER",
      voidedBy: "acme-clerk",
      voidReason: "MISAPPLIED",
    });
    expect(out.payments[1]).toMatchObject({
      recordedBy: null,
      recordedVia: null,
      voidedBy: null,
      voidReason: null,
    });
    expect(JSON.stringify(out)).not.toContain('"u1"'); // names, never user ids
  });

  it("lists a released payment row, which no longer exists, with who released it", async () => {
    const db = makeDb({
      invoices: [{ id: "inv-1" }, { id: "inv-2" }],
      released: [
        {
          entityId: "gone-1",
          action: "payment.released",
          createdAt: new Date("2026-12-03T09:00:00Z"),
          userId: "u1",
          impersonatedBy: null,
          meta: {
            via: "STAFF",
            before: { amount: 40, method: "CASH" },
            refs: [{ type: "Invoice", id: "inv-2" }],
          },
        },
      ],
      users: [{ id: "u1", username: "acme-clerk" }],
    });
    const out = await loadPaymentHistory(db, "cust-1");
    const args = db.auditLog.findMany.mock.calls.find(
      (c: any[]) => c[0].where.action === "payment.released",
    )![0];
    expect(args.where.entityType).toBe("payment");
    expect(JSON.stringify(args.where)).toContain("inv-2");
    expect(out.released).toEqual([
      {
        paymentId: "gone-1",
        at: new Date("2026-12-03T09:00:00Z"),
        actor: "acme-clerk",
        bySupport: false,
        via: "STAFF",
        invoiceId: "inv-2",
        amount: 40,
        method: "CASH",
      },
    ]);
  });

  it("still lists a payment released by an order delete, whose invoice is gone, by its Customer ref", async () => {
    const db = makeDb({
      invoices: [], // the order delete removed every invoice
      released: [
        {
          entityId: "gone-2",
          action: "payment.released",
          createdAt: new Date("2026-12-03T09:00:00Z"),
          userId: null,
          impersonatedBy: null,
          meta: {
            via: "STAFF",
            before: { amount: 15, method: "CASH" },
            refs: [
              { type: "Invoice", id: "deleted-inv" },
              { type: "Customer", id: "cust-1" },
            ],
          },
        },
      ],
    });
    const out = await loadPaymentHistory(db, "cust-1");
    const args = db.auditLog.findMany.mock.calls.find(
      (c: any[]) => c[0].where.action === "payment.released",
    )![0];
    expect(JSON.stringify(args.where.OR)).toContain('"type":"Customer","id":"cust-1"');
    expect(out.released).toHaveLength(1);
    expect(out.released[0]).toMatchObject({
      paymentId: "gone-2",
      invoiceId: "deleted-inv",
      amount: 15,
    });
    expect(out.releasedHasMore).toBe(false);
  });

  it("says there is more released history when the invoice search or the row list hits its cap", async () => {
    const manyInvoices = Array.from({ length: RELEASED_INVOICE_SCAN_MAX + 1 }, (_, i) => ({
      id: `inv-${i}`,
    }));
    const a = await loadPaymentHistory(makeDb({ invoices: manyInvoices }), "cust-1");
    expect(a.releasedHasMore).toBe(true);
    const row = (i: number) => ({
      entityId: `g${i}`,
      createdAt: new Date("2026-12-03T09:00:00Z"),
      userId: null,
      impersonatedBy: null,
      meta: {},
    });
    const manyRows = Array.from({ length: PAYMENT_HISTORY_LIMIT + 1 }, (_, i) => row(i));
    const b = await loadPaymentHistory(makeDb({ released: manyRows }), "cust-1");
    expect(b.released).toHaveLength(PAYMENT_HISTORY_LIMIT);
    expect(b.releasedHasMore).toBe(true);
  });

  it("shows how a payment's kept credit was used later, with each use's status", async () => {
    const db = makeDb({
      payments: [pay("p1")],
      advances: [
        {
          id: "ap-1",
          customerId: "cust-1",
          amount: "30.00",
          balance: "10.00",
          method: "CHECK",
          reference: null,
          receivedAt: new Date("2026-12-01T10:00:00Z"),
          sourcePaymentId: "p1",
        },
      ],
      sources: [{ id: "p1", status: "PAID", paymentGroupId: null }],
      uses: [
        {
          id: "use-1",
          advancePaymentId: "ap-1",
          invoiceId: "inv-9",
          invoice: { invoiceNumber: "INV-9" },
          amount: "20.00",
          status: "VOID",
          paidAt: new Date("2026-12-04T10:00:00Z"),
        },
      ],
    });
    const out = await loadPaymentHistory(db, "cust-1");
    const usesArgs = db.invoicePayment.findMany.mock.calls
      .map((c: any[]) => c[0])
      .find((a: any) => a.where?.advancePaymentId);
    expect(usesArgs.where.advancePaymentId).toEqual({ in: ["ap-1"] });
    expect(out.payments[0].creditUses).toEqual([
      {
        id: "use-1",
        advancePaymentId: "ap-1",
        invoiceId: "inv-9",
        invoiceNumber: "INV-9",
        amount: 20,
        status: "VOID",
        paidAt: new Date("2026-12-04T10:00:00Z"),
      },
    ]);
  });

  it("caps the list and says there is more", async () => {
    const many = Array.from({ length: PAYMENT_HISTORY_LIMIT + 1 }, (_, i) => pay(`p${i}`));
    const out = await loadPaymentHistory(makeDb({ payments: many }), "cust-1");
    expect(out.payments).toHaveLength(PAYMENT_HISTORY_LIMIT);
    expect(out.hasMore).toBe(true);
  });
});
