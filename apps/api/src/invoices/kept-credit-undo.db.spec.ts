/**
 * W-1899 PR W1899-1 (panel decision 2026-12-10, D1 and red teams 1 and 2): a staff void of money that never arrived takes
 * back the credit the receipt kept, and reopens the invoices that credit paid (the bounce's rule, one module), against
 * real Postgres. Run with `npm run local:test:db` or `RUN_DB_SPECS=1` on an `rf_dbspec_*` database.
 *
 * Fixture (testing/kept-credit-db-fixture.ts): a cash receipt of 150 pays invoice A (owes 100) and keeps 50 as credit.
 * SAFETY: throwaway `qa-w1899-*` tenants only; afterAll deletes what it made.
 */
import {
  buildInvoicesService,
  cleanupTenant,
  n,
  seedKeptCredit,
  type KeptCreditSeed,
} from "./testing/kept-credit-db-fixture";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { TILL_ADMIN } from "../testing/till-user";
import { KEPT_CREDIT_UNDO_MAX_USES } from "./kept-credit-undo";

describeDb("W-1899 a staff void of a receipt that kept credit — real Postgres", () => {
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
  beforeEach(() => commissionSync.mockClear());

  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  const seed = (label: string, opts?: Parameters<typeof seedKeptCredit>[2]) =>
    seedKeptCredit({ prisma, tenantCtx, invoices, tenantIds, commissionSync }, label, opts);

  /** The reason the one `payment.voided` row of a payment carries. */
  const voidReason = async (s: KeptCreditSeed, paymentId: string) => {
    const rows = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "payment.voided", entityId: paymentId },
    });
    return rows.map((r) => (r.meta as any)?.reason ?? null);
  };

  it("a STAFF_VOID of a receipt whose kept credit was spent reopens the invoice it paid", async () => {
    const s = await seed("spent");
    await s.applyCredit(s.invB.id, 50);
    expect(n((await s.ap()).balance)).toBe(0);
    const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect(await s.owes()).toBe(150);
    const use = await s.useOn(s.invB.id);
    expect(use?.status).toBe("VOID");
    expect(await voidReason(s, use!.id)).toEqual(["SOURCE_VOIDED"]);
    expect(await voidReason(s, s.rowA.id)).toEqual(["STAFF_VOID"]);
    const advance = await s.ap();
    expect(n(advance.balance)).toBe(0);
    expect(advance.reference).toMatch(/:REVERSED$/);
    expect(advance.notes).toMatch(/payment voided as never received \(payment /);
    expect((await s.inv(s.invB.id)).status).toBe("SENT");
    expect(result.voidedUseIds).toEqual([use!.id]);
  }, 60_000);

  it("partly spent: 30 used, 20 left", async () => {
    const s = await seed("partly", { receipt: 150 });
    await s.applyCredit(s.invB.id, 30);
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    // B reopens in full (50) and A owes 100: the 20 left is taken back, never kept for the customer.
    expect({ owes: await s.owes(), balance: n((await s.ap()).balance) }).toEqual({
      owes: 150,
      balance: 0,
    });
  }, 60_000);

  it("a leg voided as MISAPPLIED leaves the credit's uses paid", async () => {
    const s = await seed("misapplied", { receipt: 160, extraLeg: { total: 30, amount: 30 } });
    await s.applyCredit(s.invB.id, 30);
    await s.voidRow(s.invC!, s.rowC!, "MISAPPLIED");
    expect(await voidReason(s, s.rowC!.id)).toEqual(["MISAPPLIED"]);
    expect((await s.inv(s.invB.id)).status).toBe("PARTIAL");
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
    expect((await s.ap()).reference ?? "").not.toMatch(/:REVERSED$/);
    // B still owes its 20 and C owes its 30; the 30 of credit stays spent on B.
    expect(await s.owes()).toBe(50);
  }, 60_000);

  it("a confirmed row whose receipt kept credit, voided with no reason, is refused", async () => {
    const s = await seed("noreason");
    await s.applyCredit(s.invB.id, 50);
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "VOID_REASON_REQUIRED", impact: { useCount: 1 } },
    });
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
  }, 60_000);

  it("a use on a WRITTEN_OFF invoice is left and listed", async () => {
    const s = await seed("writtenoff");
    await s.applyCredit(s.invB.id, 30);
    await prisma.invoice.update({ where: { id: s.invB.id }, data: { status: "WRITTEN_OFF" } });
    const use = await s.useOn(s.invB.id);
    const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect(result.skippedUseIds).toEqual([use!.id]);
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("the undo appends one commission clawback on the reopened invoice", async () => {
    const s = await seed("commission");
    await s.applyCredit(s.invB.id, 50);
    commissionSync.mockClear();
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    // The one commission hook the void runs for a reopened invoice (a real clawback needs a claimed accrual).
    const onB = commissionSync.mock.calls.filter((c) => c[0] === s.invB.id);
    expect(onB).toHaveLength(1);
  }, 60_000);

  it("an advance whose balance does not match its uses refuses a STAFF_VOID", async () => {
    const s = await seed("unreconciled");
    await prisma.advancePayment.update({ where: { id: s.advance!.id }, data: { balance: 0 } });
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA, "STAFF_VOID"));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "KEPT_CREDIT_UNRECONCILED" },
    });
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
    expect(await s.owes()).toBe(50);
  }, 60_000);

  /** `count` live uses of 0.01 on `count` open invoices, written straight (the cap tests need many). */
  async function seedUses(s: KeptCreditSeed, count: number) {
    await prisma.advancePayment.update({
      where: { id: s.advance!.id },
      data: { amount: count / 100, balance: 0 },
    });
    const tenantId = s.tenantId;
    const stamp = Date.now();
    await prisma.invoice.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        tenantId,
        customerId: s.customer.id,
        invoiceNumber: `INV-W1899-CAP-${stamp}-${i}`,
        status: "PAID" as any,
        subtotal: 0.01,
        total: 0.01,
      })),
    });
    const rows = await prisma.invoice.findMany({
      where: { tenantId, invoiceNumber: { startsWith: `INV-W1899-CAP-${stamp}-` } },
      select: { id: true },
    });
    await prisma.invoicePayment.createMany({
      data: rows.map((r) => ({
        tenantId,
        invoiceId: r.id,
        amount: 0.01,
        method: "ADVANCE" as any,
        advancePaymentId: s.advance!.id,
        paidAt: new Date("2026-11-21T15:00:00Z"),
        status: "PAID" as any,
      })),
    });
  }

  it("one use above the cap is a coded refusal", async () => {
    const s = await seed("toowide");
    await seedUses(s, KEPT_CREDIT_UNDO_MAX_USES + 1);
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA, "STAFF_VOID"));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "KEPT_CREDIT_TOO_WIDE", useCount: KEPT_CREDIT_UNDO_MAX_USES + 1 },
    });
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 120_000);

  it("a void at the cap commits inside the budget", async () => {
    const s = await seed("atcap");
    await seedUses(s, KEPT_CREDIT_UNDO_MAX_USES);
    const t0 = Date.now();
    const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    const ms = Date.now() - t0;
    expect(result.voidedUseIds).toHaveLength(KEPT_CREDIT_UNDO_MAX_USES);
    expect(ms).toBeLessThan(7_500); // half of the 15 s transaction budget
  }, 120_000);

  it("GET void-impact names what will reopen", async () => {
    const s = await seed("impact");
    await s.applyCredit(s.invB.id, 50);
    const impact: any = await s.asTenant(() =>
      (invoices as any).getPaymentVoidImpact(s.invA.id, s.rowA.id, TILL_ADMIN),
    );
    expect(impact).toMatchObject({
      reasonRequired: true,
      useCount: 1,
      invoiceCount: 1,
      credit: 50,
      unspent: 0,
      tooWide: false,
      reconciled: true,
    });
    expect(impact.receiptLegs).toEqual([
      expect.objectContaining({ invoiceId: s.invA.id, amount: 100 }),
    ]);
    // read-only: nothing moved
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 60_000);

  it("no kept credit: a plain void as today, the reason recorded, no refusal", async () => {
    const s = await seed("plain", { receipt: 100 });
    await s.voidRow(s.invA, s.rowA);
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
    expect(await voidReason(s, s.rowA.id)).toEqual(["STAFF_VOID"]);
  }, 60_000);
});
