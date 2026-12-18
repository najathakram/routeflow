import { InvoicesService } from "./invoices.service";

/**
 * W-2128: each invoice payment row carries `paidOnline`, true only when a SETTLED card request wrote its payment
 * group (online-payment-kind.ts). Harness as find-one-components.spec.ts.
 */
function serviceReturning(inv: object, settledCardGroups: string[]) {
  const service = new (InvoicesService as unknown as new (...a: unknown[]) => InvoicesService)(
    ...Array(14).fill(undefined),
  );
  const buyerPaymentRequest = {
    findMany: jest.fn(async ({ where }: any) =>
      settledCardGroups
        .filter((g) => where.paymentGroupId.in.includes(g))
        .map((g) => ({ paymentGroupId: g })),
    ),
  };
  Object.assign(service, {
    prisma: {
      getTenantId: () => null,
      forTenant: () => ({
        invoice: { findUnique: jest.fn().mockResolvedValue(inv) },
        buyerPaymentRequest,
        auditLog: {
          groupBy: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
    },
    systemConfig: {
      get: jest.fn().mockResolvedValue(null),
      getAll: jest.fn().mockResolvedValue({}),
    },
  });
  return service;
}

describe("InvoicesService.findOne paidOnline (W-2128)", () => {
  it("invoice payments carry paidOnline: true for the settled card row, false for a staff check row", async () => {
    const service = serviceReturning(
      {
        id: "inv-1",
        status: "PAID",
        total: 90,
        dueDate: null,
        items: [],
        payments: [
          { id: "p-card", method: "CREDIT_CARD", status: "PAID", paymentGroupId: "g-card" },
          { id: "p-check", method: "CHECK", status: "PAID", paymentGroupId: "g-check" },
          { id: "p-old", method: "CASH", status: "PAID", paymentGroupId: null },
        ],
      },
      ["g-card"],
    );
    const out = (await service.findOne("inv-1")) as unknown as {
      payments: Array<{ id: string; paidOnline: boolean }>;
    };
    expect(Object.fromEntries(out.payments.map((p) => [p.id, p.paidOnline]))).toEqual({
      "p-card": true,
      "p-check": false,
      "p-old": false,
    });
  });
});
