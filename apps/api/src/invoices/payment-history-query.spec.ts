/**
 * W-1469 H-6a: the customer payment-history reader. Mocked at the db boundary; every figure must be the stored value.
 */
import { loadPaymentHistory, PAYMENT_HISTORY_LIMIT } from "./payment-history-query";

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
  ...over,
});

function makeDb(
  opts: { payments?: any[]; logs?: any[]; users?: any[]; advances?: any[]; sources?: any[] } = {},
) {
  return {
    invoicePayment: {
      // first call: the history rows; second call: the advance source statuses
      findMany: jest
        .fn()
        .mockResolvedValueOnce(opts.payments ?? [])
        .mockResolvedValue(opts.sources ?? []),
    },
    auditLog: { findMany: jest.fn().mockResolvedValue(opts.logs ?? []) },
    user: { findMany: jest.fn().mockResolvedValue(opts.users ?? []) },
    advancePayment: { findMany: jest.fn().mockResolvedValue(opts.advances ?? []) },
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

  it("caps the list and says there is more", async () => {
    const many = Array.from({ length: PAYMENT_HISTORY_LIMIT + 1 }, (_, i) => pay(`p${i}`));
    const out = await loadPaymentHistory(makeDb({ payments: many }), "cust-1");
    expect(out.payments).toHaveLength(PAYMENT_HISTORY_LIMIT);
    expect(out.hasMore).toBe(true);
  });
});
