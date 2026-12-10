/**
 * W-1899 PR W1899-1 (D3): `PATCH status VOID` on a stored non-VOID row is the one staff void, not a direct write into VOID
 * that skips the advance returns and the run-advance reversal. Real Postgres; fixture in kept-credit.db-fixture.test.ts.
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

describeDb("W-1899 PATCH status VOID is the one void — real Postgres", () => {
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
  const patch = (s: KeptCreditSeed, dto: Record<string, unknown>) =>
    s.asTenant(() =>
      invoices.updatePayment(
        s.invA.id,
        s.rowA.id,
        { amount: 100, method: "CASH", ...dto } as any,
        { user: TILL_ADMIN } as any,
      ),
    );

  it("PATCH status VOID on a stop's only confirmed door row runs the one void", async () => {
    const s = await seed("door", { receipt: 100 });
    const tenantId = s.tenantId;
    const route = await prisma.route.create({ data: { name: "W1899 r", tenantId } });
    const routeStop = await prisma.routeStop.create({
      data: { routeId: route.id, customerId: s.customer.id, stopNumber: 1, tenantId },
    });
    const run = await prisma.routeRun.create({
      data: { routeId: route.id, scheduledDate: new Date("2026-11-20T12:00:00Z"), tenantId },
    });
    const runStop = await prisma.routeRunStop.create({
      data: {
        routeRunId: run.id,
        routeStopId: routeStop.id,
        customerId: s.customer.id,
        stopNumber: 1,
        tenantId,
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: s.customer.id,
        status: "DELIVERED",
        fulfillPath: "ROUTE",
        subtotal: 100,
        tax: 0,
        total: 100,
        routeRunId: run.id,
        routeRunStopId: runStop.id,
      },
    });
    await prisma.invoice.update({ where: { id: s.invA.id }, data: { orderId: order.id } });
    // The door's 20 over-collection, as the driver's writer books it: unlinked, on the stop's reference.
    const advance = await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId: s.customer.id,
        amount: 20,
        balance: 20,
        method: "CASH",
        reference: `RUN:${run.id}:STOP:${runStop.id}`,
        receivedAt: new Date("2026-11-20T15:00:00Z"),
      } as any,
    });
    await patch(s, { status: "VOID" });
    const after = await prisma.advancePayment.findUniqueOrThrow({ where: { id: advance.id } });
    expect({ balance: n(after.balance), reversed: after.reference?.endsWith(":REVERSED") }).toEqual(
      {
        balance: 0,
        reversed: true,
      },
    );
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
  }, 60_000);

  it("PATCH status VOID with a changed amount is refused", async () => {
    const s = await seed("mixed", { receipt: 100 });
    const refused = await s.refused(() => patch(s, { status: "VOID", amount: 60 }));
    expect(refused).toMatchObject({ status: 409, response: { code: "PAYMENT_VOID_EDIT_MIXED" } });
    expect({
      status: (await s.pay(s.rowA.id)).status,
      amount: n((await s.pay(s.rowA.id)).amount),
    }).toEqual({
      status: "PAID",
      amount: 100,
    });
  }, 60_000);

  it("PATCH status VOID of a receipt that kept credit asks for the reason", async () => {
    const s = await seed("needsreason");
    const refused = await s.refused(() => patch(s, { status: "VOID" }));
    expect(refused).toMatchObject({ status: 409, response: { code: "VOID_REASON_REQUIRED" } });
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 60_000);
});
