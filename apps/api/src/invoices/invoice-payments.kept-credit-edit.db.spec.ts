/**
 * W-1899 PR W1899-1 (D4 and the reopen guard): on a row whose receipt kept credit, a changed amount or an un-confirm is
 * refused (the credit would stay for money that never arrived), every other field still saves, and a row voided by a
 * void that reversed its kept credit cannot be reopened. Real Postgres; fixture in kept-credit.db-fixture.test.ts.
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

describeDb("W-1899 editing a payment whose receipt kept credit — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx);
  });
  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  const seed = (label: string, opts?: Parameters<typeof seedKeptCredit>[2]) =>
    seedKeptCredit({ prisma, tenantCtx, invoices, tenantIds }, label, opts);
  const edit = (s: KeptCreditSeed, dto: Record<string, unknown>) =>
    s.asTenant(() =>
      invoices.updatePayment(
        s.invA.id,
        s.rowA.id,
        { amount: 100, method: "CASH", ...dto } as any,
        { user: TILL_ADMIN } as any,
      ),
    );

  it("lowering the amount of a row whose receipt kept credit is refused", async () => {
    const s = await seed("lower");
    const refused = await s.refused(() => edit(s, { amount: 80 }));
    expect(refused).toMatchObject({ status: 409, response: { code: "KEPT_CREDIT_AMOUNT_LOCKED" } });
    expect(n((await s.pay(s.rowA.id)).amount)).toBe(100);
    expect(n((await s.ap()).balance)).toBe(50);
  }, 60_000);

  it("un-confirming such a row is refused", async () => {
    const s = await seed("unconfirm");
    const refused = await s.refused(() => edit(s, { status: "DRAFT" }));
    expect(refused).toMatchObject({ status: 409, response: { code: "KEPT_CREDIT_AMOUNT_LOCKED" } });
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 60_000);

  it("method, reference, notes and dates on a kept-credit row still save", async () => {
    const s = await seed("fields");
    await edit(s, { notes: "counted twice", reference: "REF 7", method: "ZELLE" });
    const row = await s.pay(s.rowA.id);
    expect({ notes: row.notes, reference: row.reference, method: row.method }).toEqual({
      notes: "counted twice",
      reference: "REF 7",
      method: "ZELLE",
    });
  }, 60_000);

  it("a reopen of a row whose kept credit was reversed is 409", async () => {
    const s = await seed("reopen");
    await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { status: "VOID" } });
    await prisma.advancePayment.update({
      where: { id: s.advance!.id },
      data: { balance: 0, reference: ":REVERSED" },
    });
    const refused = await s.refused(() => edit(s, { status: "PAID" }));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "PAYMENT_REOPEN_ADVANCE_REVERSED" },
    });
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("PATCH status VOID on an unconfirmed row still succeeds, with no reason", async () => {
    const s = await seed("draft");
    await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { status: "DRAFT" } });
    await edit(s, { status: "VOID" });
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
  }, 60_000);
});
