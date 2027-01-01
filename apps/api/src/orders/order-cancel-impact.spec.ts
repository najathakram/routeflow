import { cancelBlockers, cancelImpact } from "./order-cancel-impact";

describe("cancelImpact (SA-133/B785: deliveredQty is a cumulative column, unchanged by the evidence-basis move)", () => {
  it("sums a two-visit line's RECOMPUTED cumulative deliveredQty (6 + 4 = 10), blocking the cancel", async () => {
    const prisma = {
      forTenant: () => ({
        order: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: "o1", status: "PARTIALLY_DELIVERED", orderNumber: "SO-1" }),
        },
        invoice: { findMany: jest.fn().mockResolvedValue([]) },
        orderItem: {
          // deliveredQty: 10 is what SA-133's recompute lands on after two visits (6 at one
          // stop, 4 at another) — this function must keep summing it exactly as before.
          findMany: jest.fn().mockResolvedValue([{ qty: 10, deliveredQty: 10 }]),
        },
      }),
    };
    const creditNotes = { previewOrderCreditRelease: jest.fn().mockResolvedValue([]) };

    const impact = await cancelImpact(
      { prisma: prisma as any, creditNotes: creditNotes as any },
      "o1",
    );

    expect(impact.deliveredUnits).toBe(10);
    expect(impact.canCancel).toBe(false); // goods have left the warehouse -- cancel refused
  });
});

describe("cancelImpact with a WRITTEN_OFF invoice (W-1797)", () => {
  const cash40 = [{ method: "CASH", amount: 40, status: "PAID" }];
  const invoices = [
    { id: "i1", invoiceNumber: "INV-1001", status: "WRITTEN_OFF", total: 100, payments: cash40 },
    { id: "i2", invoiceNumber: "INV-1002", status: "PAID", total: 50, payments: cash40 },
  ];

  it("10. a WRITTEN_OFF invoice is the only blocker reported, before external money and credits", () => {
    expect(cancelBlockers(invoices)).toEqual([{ kind: "WRITTEN_OFF", invoiceNumber: "INV-1001" }]);
    // without the status the same rows still report the external money (void-sale reads no status)
    expect(cancelBlockers(invoices.map(({ status: _s, ...rest }) => rest))).toEqual([
      { invoiceNumber: "INV-1001", amount: 40 },
      { invoiceNumber: "INV-1002", amount: 40 },
    ]);
  });

  it("10. cancelImpact: canCancel false, no refund loop for old clients, writtenOff carries the sentence", async () => {
    const prisma = {
      forTenant: () => ({
        order: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: "o1", status: "CONFIRMED", orderNumber: "SO-1" }),
        },
        invoice: { findMany: jest.fn().mockResolvedValue(invoices) },
        orderItem: { findMany: jest.fn().mockResolvedValue([{ qty: 2, deliveredQty: 0 }]) },
      }),
    };
    const creditNotes = {
      previewOrderCreditRelease: jest.fn().mockResolvedValue([{ creditNoteId: "c1", amount: 30 }]),
    };
    const impact = await cancelImpact(
      { prisma: prisma as any, creditNotes: creditNotes as any },
      "o1",
    );
    expect(impact).toMatchObject({
      canCancel: false,
      blockingPayments: [],
      creditsToRestore: [],
      advanceToRestore: 0,
      writtenOff: {
        invoiceNumber: "INV-1001",
        message:
          "Invoice INV-1001 was written off, so this order can't be cancelled. Add anything missed on a new order. To change that, take the write-off back on the invoice first.",
      },
    });
  });
});
