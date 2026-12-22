/**
 * SA-1552 R1, real Postgres: a credit memo paid out is cash out; a plain deposit's payout stays out while B441 stands (a
 * linked credit's payout is out, W-2567: invoices/money-received.db.spec.ts). Rows are
 * seeded directly. One throwaway `qa-*` tenant; run by `npm run local:test:db`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { payoutWorld } from "../refunds/testing/payout-world";
import { TenantContextService } from "../tenant/tenant-context.service";
import { BookkeepingService } from "./bookkeeping.service";

describeDb("SA-1552 R1: cash flow counts credit-memo payouts out", () => {
  let ctx: TenantContextService;
  let prisma: PrismaService;
  let service: BookkeepingService;
  let w: Awaited<ReturnType<typeof payoutWorld>>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const unused = {} as any;
    service = new BookkeepingService(prisma, unused, unused, unused, unused, unused);
    w = await payoutWorld(
      prisma,
      "cash-flow-payouts.db.spec.ts",
      "r1-cashflow",
      async ({ tenantId, customerId, run }) => ({
        advanceId: (
          await prisma.advancePayment.create({
            data: { tenantId, customerId, amount: 100, balance: 100, method: "CASH" },
          })
        ).id,
        creditNoteId: (
          await prisma.creditNote.create({
            data: { tenantId, customerId, creditNoteNumber: `CM-${run}`, amount: 50 } as any,
          })
        ).id,
      }),
    );
  }, 120_000);
  afterAll(async () => {
    await w?.cleanup();
    await prisma?.$disconnect();
  }, 120_000);

  const flow = (from: string, to: string) =>
    ctx.run(w.tenantId, () => service.getCashFlow(from, to));
  const figures = (r: { totalIn: number; totalOut: number; netCashFlow: number }) => [
    r.totalIn,
    r.totalOut,
    r.netCashFlow,
  ];

  it("a plain deposit's payout leaves totalIn, totalOut and netCashFlow unchanged while B441 stands", async () => {
    await w.payout({ sourceKind: "ADVANCE", tender: "CASH", amount: 40 });
    expect(figures(await flow("2026-10-08", "2026-10-08"))).toEqual([0, 0, 0]);
  });

  it("a 120.00 CASH payout of a credit memo adds 120.00 to totalOut on its refundedAt day", async () => {
    await w.payout({ tender: "CASH", amount: 120 });
    expect(figures(await flow("2026-10-08", "2026-10-08"))).toEqual([0, 120, -120]);
    expect(figures(await flow("2026-10-01", "2026-10-07"))).toEqual([0, 0, 0]);
    expect(figures(await flow("2026-10-09", "2026-10-31"))).toEqual([0, 0, 0]);
  });
});
