/**
 * B1613 (W-1503-K C1): `debitAdvanceBalanceInTx` refuses an advance whose source is not spendable.
 *
 * The apply path filters first, but the debit is the one writer of the balance, so it checks the same one read
 * (`loadAdvanceSpendability`) after its conditional write has the advance row locked. A refused debit throws a coded
 * 409 ADVANCE_NOT_AVAILABLE and the transaction rolls the draw back: the balance stays. An amount is never refused here
 * (owner 2026-12-09: an overpayment stays customer credit), so an all-PAID group's excess debits as before.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL). Every tenant is a throwaway `qa-c1adv-*` slug
 * approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */
import { randomUUID } from "crypto";
import type { PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { createPaymentSeeder } from "../common/testing/payment-db-harness";
import { debitAdvanceBalanceInTx } from "./advance-balance-write";

describeDb("B1613: the debit refuses a not-spendable source", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "c1adv", "advance-balance-write.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A two-row check group (row 2 has `row2Status`), and a $100 advance sourced to row 1, the group's first row. */
  async function advanceFromGroup(label: string, row2Status: PaymentStatus) {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    const groupId = randomUUID();
    const mk = async (amount: number, status: PaymentStatus) => {
      const invoiceId = await seed.invoice(tenantId, customerId, amount, { status: "PAID" });
      return prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId,
          amount,
          method: "CHECK",
          status,
          checkStatus: "DEPOSITED",
          paymentGroupId: groupId,
        },
      });
    };
    const row1 = await mk(300, "PAID");
    await mk(100, row2Status);
    const advance = await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId,
        amount: 100,
        balance: 100,
        method: "CHECK",
        sourcePaymentId: row1.id,
      },
    });
    return { tenantId, advanceId: advance.id };
  }

  const debit = (tenantId: string, advanceId: string, amount: number) =>
    tenantCtx.run(tenantId, () =>
      prisma.tenantTransaction((tx: any) =>
        debitAdvanceBalanceInTx(tx, advanceId, amount, {
          refs: [],
          actor: { userId: null, impersonatedBy: null, via: "SYSTEM" },
        }),
      ),
    );
  const balanceOf = async (id: string) =>
    Number((await prisma.advancePayment.findUniqueOrThrow({ where: { id } })).balance);

  it("a debit of an advance whose source group is not all PAID is refused", async () => {
    for (const status of ["VOID", "PENDING", "DRAFT"] as const) {
      const w = await advanceFromGroup(`bad-${status.toLowerCase()}`, status);
      const caught: any = await debit(w.tenantId, w.advanceId, 100).catch((e: unknown) => e);
      expect(caught.getResponse?.()).toEqual(
        expect.objectContaining({ code: API_ERROR_CODES.ADVANCE_NOT_AVAILABLE }),
      );
      expect(await balanceOf(w.advanceId)).toBe(100);
    }
  });

  it("guard: an all-PAID group's excess debits in full (an overpay stays spendable credit)", async () => {
    const w = await advanceFromGroup("paid", "PAID");
    await expect(debit(w.tenantId, w.advanceId, 100)).resolves.toBe(100);
    expect(await balanceOf(w.advanceId)).toBe(0);
  });

  it("guard: an advance with no source payment debits as before", async () => {
    const tenantId = await seed.tenant("nosrc");
    const customerId = await seed.customer(tenantId);
    const ap = await prisma.advancePayment.create({
      data: { tenantId, customerId, amount: 50, balance: 50, method: "CASH" },
    });
    await expect(debit(tenantId, ap.id, 20)).resolves.toBe(20);
    expect(await balanceOf(ap.id)).toBe(30);
  });
});
