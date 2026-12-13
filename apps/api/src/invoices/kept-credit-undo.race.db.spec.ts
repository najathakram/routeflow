/**
 * W-1899 (panel red team 2): a staff void of a receipt and an apply of the credit it kept, started together, never leave a
 * live use on a voided source. Both take the customer's order-merge lock, so one runs after the other: either the apply
 * lands first and the void undoes it, or the void lands first (the credit is frozen) and the apply is refused.
 * Real Postgres; throwaway `qa-w1899-*` tenants only.
 */
import {
  buildInvoicesService,
  cleanupTenant,
  n,
  seedKeptCredit,
} from "./testing/kept-credit-db-fixture";
import { InvoicesService } from "./invoices.service";
import { TILL_ADMIN } from "../testing/till-user";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

describeDb("W-1899 a staff void and an advance apply race — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  const commissionSync = jest.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx, commissionSync);
  });
  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  it.each([1, 2, 3])(
    "round %s: never a live use on a voided source",
    async (round) => {
      const s = await seedKeptCredit(
        { prisma, tenantCtx, invoices, tenantIds, commissionSync },
        `race${round}`,
      );
      await Promise.allSettled([
        s.voidRow(s.invA, s.rowA, "STAFF_VOID"),
        s.applyCredit(s.invB.id, 50),
      ]);
      expect((await s.pay(s.rowA.id)).status).toBe("VOID");
      const use = await s.useOn(s.invB.id);
      expect(use == null || use.status === "VOID").toBe(true);
      // the credit is frozen (balance 0) whichever ran first, and the customer owes both invoices again
      expect(n((await s.ap()).balance)).toBe(0);
      expect(await s.owes()).toBe(150);
    },
    120_000,
  );

  it.each([1, 2, 3])(
    "W-1503 K2b round %s: a MISAPPLIED void and an apply never spend the credit twice or lose it",
    async (round) => {
      const s = await seedKeptCredit(
        { prisma, tenantCtx, invoices, tenantIds, commissionSync },
        `misrace${round}`,
      );
      const done = await Promise.allSettled([
        s.voidRow(s.invA, s.rowA, "MISAPPLIED"),
        s.applyCredit(s.invB.id, 50),
      ]);
      expect(done.map((d) => d.status)).toEqual(["fulfilled", "fulfilled"]);
      expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
      expect(n((await s.ap()).balance)).toBe(0);
      expect(await s.owes()).toBe(100); // A is owed again, B is paid
    },
    120_000,
  );

  it.each([1, 2, 3])(
    "W-1503 K2b round %s: a MISAPPLIED void and a bounce of the same cleared check, exactly one wins",
    async (round) => {
      const s = await seedKeptCredit(
        { prisma, tenantCtx, invoices, tenantIds, commissionSync },
        `misbounce${round}`,
      );
      await prisma.invoicePayment.update({
        where: { id: s.rowA.id },
        data: { method: "CHECK", checkStatus: "CLEARED" },
      });
      const done = await Promise.allSettled([
        s.voidRow(s.invA, s.rowA, "MISAPPLIED"),
        s.asTenant(() =>
          invoices.setCheckStatus(
            s.invA.id,
            s.rowA.id,
            { status: "BOUNCED", nsfFeeAmount: 25 } as any,
            TILL_ADMIN as any,
          ),
        ),
      ]);
      const won = done.map((d) => d.status === "fulfilled");
      expect(won.filter(Boolean)).toHaveLength(1);
      const row = await s.pay(s.rowA.id);
      expect(row.status).toBe("VOID");
      expect(row.voidReason).toBe(won[0] ? "MISAPPLIED" : "BOUNCED");
    },
    120_000,
  );
});
