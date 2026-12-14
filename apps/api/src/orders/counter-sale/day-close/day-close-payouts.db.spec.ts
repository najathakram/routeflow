/**
 * SA-1552 R1, real Postgres: a CASH credit payout of a register's drawer lowers that window's expected cash. Rows are
 * seeded directly (no route writes them yet). One throwaway `qa-*` tenant (`assertTestTenant`); run by `npm run local:test:db`.
 */
import { describeDb, requireLocalDatabaseUrl } from "../../../common/testing/db-spec";
import { PrismaService } from "../../../prisma/prisma.service";
import { payoutWorld } from "../../../refunds/testing/payout-world";
import { TenantContextService } from "../../../tenant/tenant-context.service";
import { readWindowFacts } from "./day-close-facts";
import { expectedCashOf, foldDayClose } from "./day-close-fold";

const WINDOW = { start: new Date("2026-10-08T04:00:00Z"), end: new Date("2026-10-09T04:00:00Z") };

describeDb("SA-1552 R1: day close subtracts CASH credit payouts of the register", () => {
  let prisma: PrismaService;
  let w: Awaited<ReturnType<typeof payoutWorld>>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    w = await payoutWorld(
      prisma,
      "day-close-payouts.db.spec.ts",
      "r1-close",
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

  const expected = async (registerKey: string) =>
    expectedCashOf(
      1000,
      foldDayClose(await readWindowFacts(prisma as any, w.tenantId, registerKey, WINDOW)),
    );

  it("a 50.00 CASH credit payout at register main lowers that window's expected cash by 50.00", async () => {
    expect(await expected("main")).toBe(1000);
    await w.payout({ tender: "CASH", amount: 50, registerKey: "main" });
    expect(await expected("main")).toBe(950);
  });

  it("a CHECK payout, or a CASH payout with registerKey null, changes expected cash by 0.00; a payout at register main does not move register back", async () => {
    await w.payout({ tender: "CHECK", amount: 30, registerKey: "main" });
    await w.payout({ tender: "CASH", amount: 20, registerKey: null });
    await w.payout({ sourceKind: "ADVANCE", tender: "CASH", amount: 10, registerKey: "main" });
    expect(await expected("main")).toBe(940); // only the 10.00 advance cash joins the first 50.00
    expect(await expected("back")).toBe(1000);
  });

  it("a payout outside the window (refundedAt at the window's end) is not counted", async () => {
    await w.payout({ tender: "CASH", amount: 5, registerKey: "main", refundedAt: WINDOW.end });
    expect(await expected("main")).toBe(940);
  });
});
