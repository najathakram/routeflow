/**
 * SA-1552 R1, real Postgres: what the money-out readers count. Only PAID payouts of the tenant: REQUESTED, REJECTED and
 * CANCELLED never, another tenant's never; an ADVANCE payout shows in refund history. Rows seeded directly; two throwaway
 * `qa-*` tenants; run by `npm run local:test:db`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { readWindowFacts } from "../orders/counter-sale/day-close/day-close-facts";
import { expectedCashOf, foldDayClose } from "../orders/counter-sale/day-close/day-close-fold";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { payoutWorld } from "./testing/payout-world";

const WINDOW = { start: new Date("2026-10-08T04:00:00Z"), end: new Date("2026-10-09T04:00:00Z") };

describeDb("SA-1552 R1: the money-out readers count only this tenant's PAID payouts", () => {
  let ctx: TenantContextService;
  let prisma: PrismaService;
  let service: BookkeepingService;
  let a: Awaited<ReturnType<typeof payoutWorld>>;
  let b: Awaited<ReturnType<typeof payoutWorld>>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const unused = {} as any;
    service = new BookkeepingService(prisma, unused, unused, unused, unused, unused);
    a = await payoutWorld(
      prisma,
      "refund-money-out.db.spec.ts",
      "r1-out-a",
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
    b = await payoutWorld(
      prisma,
      "refund-money-out.db.spec.ts",
      "r1-out-b",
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
    await a?.cleanup();
    await b?.cleanup();
    await prisma?.$disconnect();
  }, 120_000);

  /** [expected cash of register main from 1000.00, cash-flow totalOut, refund-history rows] for tenant A. */
  const readA = async () => {
    const fold = foldDayClose(await readWindowFacts(prisma as any, a.tenantId, "main", WINDOW));
    const flow = await ctx.run(a.tenantId, () => service.getCashFlow("2026-10-08", "2026-10-08"));
    const history = await ctx.run(a.tenantId, () =>
      service.getRefundHistory("2026-10-08", "2026-10-08"),
    );
    return [expectedCashOf(1000, fold), flow.totalOut, history.data.length] as const;
  };

  it("REQUESTED, REJECTED and CANCELLED rows are never counted by the fold, cash flow or refund history", async () => {
    for (const status of ["REQUESTED", "REJECTED", "CANCELLED"])
      await a.payout({ status, tender: "CASH", amount: 70, registerKey: "main" });
    expect(await readA()).toEqual([1000, 0, 0]);
  });

  it("a PAID payout of tenant B is invisible to tenant A's fold, cash flow and refund history", async () => {
    await b.payout({ tender: "CASH", amount: 70, registerKey: "main" });
    expect(await readA()).toEqual([1000, 0, 0]);
  });

  it("an ADVANCE payout of 40.00 by check lists one refund-history row typed CREDIT_PAYOUT", async () => {
    await a.payout({ sourceKind: "ADVANCE", tender: "CHECK", amount: 40 });
    const history = await ctx.run(a.tenantId, () =>
      service.getRefundHistory("2026-10-08", "2026-10-08"),
    );
    expect(history.data).toHaveLength(1);
    expect(history.data[0]).toMatchObject({ type: "CREDIT_PAYOUT", method: "CHECK", amount: 40 });
    expect(history.refundTotal).toBe(40);
  });
});
