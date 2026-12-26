/**
 * W-3064: each buyer read of a payment carries `day`, the business's day, beside the unchanged moment.
 * Built bare (no Nest module), as buyer.controller.analytics-sa770.spec.ts.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BuyerController } from "./buyer.controller";
import { createMockPrisma } from "../testing/prisma-mock";

const EVENING = "2026-12-01T02:00:00.000Z"; // 8 PM Nov 30 in Chicago
const TYPED = "2026-11-30T00:00:00.000Z"; // a typed day

describe("buyer reads name the business's day for a payment (W-3064)", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let controller: BuyerController;
  const ctx = { customerId: "cust-1" };
  const rows = (paidAts: string[]) =>
    paidAts.map((at, i) => ({
      id: `pay-${i}`,
      invoiceId: "inv-1",
      invoice: { invoiceNumber: "INV-1" },
      amount: 10,
      method: "CASH",
      status: "PAID",
      paidAt: new Date(at),
    }));

  beforeEach(() => {
    prisma = createMockPrisma();
    prisma.order.findMany.mockResolvedValue([]);
    prisma.invoice.findMany.mockResolvedValue([]);
    prisma.invoice.count.mockResolvedValue(0);
    controller = Object.create(BuyerController.prototype) as BuyerController;
    (controller as any).prisma = prisma;
  });

  const inZone = (timezone: string | null, paidAts: string[]) => {
    prisma.tenantConfig.findUnique.mockResolvedValue({ timezone });
    prisma.invoicePayment.findMany.mockResolvedValue(rows(paidAts));
    prisma.invoicePayment.count.mockResolvedValue(paidAts.length);
    (controller as any).invoicesService = {
      findOne: jest.fn().mockResolvedValue({
        id: "inv-1",
        customerId: "cust-1",
        status: "PAID",
        viewedAt: new Date(TYPED),
        items: [],
        payments: rows(paidAts),
      }),
    };
  };

  it.each([
    ["America/Chicago", [EVENING, TYPED], ["2026-11-30", "2026-11-30"]],
    ["Australia/Sydney", ["2026-11-30T14:00:00.000Z"], ["2026-12-01"]],
    [null, [EVENING], ["2026-12-01"]],
  ])("zone %s: payments, invoice detail and analytics", async (zone, paidAts, days) => {
    inZone(zone, paidAts);
    const list = await controller.getPayments(ctx);
    expect(list.data.map((p) => p.day)).toEqual(days);
    expect(list.data.map((p) => p.paidAt)).toEqual(paidAts);

    const detail = (await controller.getInvoice("inv-1", ctx)) as any;
    expect(detail.payments.map((p: any) => p.day)).toEqual(days);
    expect(detail.payments.map((p: any) => p.paidAt.toISOString())).toEqual(paidAts);

    const analytics = await controller.getAnalytics(ctx);
    expect(analytics.recentPayments.map((p) => p.day)).toEqual(days);
    expect(analytics.recentPayments.map((p) => p.date)).toEqual(paidAts);
  });
});
