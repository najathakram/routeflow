/**
 * W-1504 PR-3a (R7; spec T15, T16; brief T15v, T15p, T15r, T15x), real Postgres: every write of an advance's balance
 * leaves one `customer-credit.*` row on the advance itself, written inside the one balance writer
 * (advance-balance-write.ts), in the writer's transaction. Before is read under the row lock, after is re-read.
 * Throwaway `qa-pr3adv-*` tenants (assertTestTenant), deleted in afterAll. Dummy data only.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { PrismaService } from "../prisma/prisma.service";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbPaymentServices, createPaymentSeeder } from "../common/testing/payment-db-harness";
import { AfterCommit } from "../common/after-commit";
import { InvoicesService } from "../invoices/invoices.service";
import { releaseWalletApplicationsInTx } from "../invoices/invoice-void-tx";
import { voidPaymentInTx } from "../invoices/payment-void-tx";

describeDb("W-1504 PR-3a: customer credit (advance) audit rows", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "pr3adv", "advance-audit-rows.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** The advance's own rows, oldest first: stored action, before, after, refs (as `Type:id`). */
  const rows = async (advanceId: string) =>
    (
      await prisma.auditLog.findMany({
        where: { entityType: "advance", entityId: advanceId },
        orderBy: { createdAt: "asc" },
      })
    ).map((r: any) => ({
      action: r.action,
      before: r.meta?.before ?? null,
      after: r.meta?.after ?? null,
      refs: (r.meta?.refs ?? []).map((x: any) => `${x.type}:${x.id}`),
    }));
  const balance = async (id: string) =>
    Number((await prisma.advancePayment.findUniqueOrThrow({ where: { id } })).balance);

  /** T15's world: a $100.00 advance recorded through createAdvancePayment, then $60.00 applied to a $100.00 invoice. */
  async function applied(label: string, prismaFor = prisma) {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const { customers } = buildDbPaymentServices(prisma);
    const advance: any = await tenantCtx.run(tenantId, () =>
      customers.createAdvancePayment(
        customerId,
        { amount: 100, method: "CASH" as any },
        TEST_RECORDER,
      ),
    );
    const apply = () =>
      tenantCtx.run(tenantId, () =>
        buildDbPaymentServices(prismaFor).customers.applyAdvancePaymentToInvoice(
          advance.id,
          { invoiceId, amount: 60 },
          customerId,
          TEST_RECORDER,
        ),
      );
    return { tenantId, customerId, invoiceId, advanceId: advance.id as string, apply };
  }
  const paymentOf = (invoiceId: string) =>
    prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId, method: "ADVANCE" as any } });

  it("T15: create writes customer-credit.created (after 100); the $60.00 apply writes customer-credit.applied 100 -> 40", async () => {
    const w = await applied("t15");
    await w.apply();
    const ip = await paymentOf(w.invoiceId);
    expect(await rows(w.advanceId)).toEqual([
      { action: "customer-credit.created", before: null, after: { balance: 100 }, refs: [] },
      {
        action: "customer-credit.applied",
        before: { balance: 100 },
        after: { balance: 40 },
        refs: [`Invoice:${w.invoiceId}`, `InvoicePayment:${ip.id}`],
      },
    ]);
  });

  it("T15v: the invoice void's release writes customer-credit.released 40 -> 100, refs the invoice", async () => {
    const w = await applied("t15v");
    await w.apply();
    const ip = await paymentOf(w.invoiceId);
    const creditNotes = { releaseInvoiceCreditsInTx: async () => 0 } as any;
    await tenantCtx.run(w.tenantId, () =>
      prisma.tenantTransaction((tx) =>
        releaseWalletApplicationsInTx({ creditNotes }, tx, w.invoiceId),
      ),
    );
    expect(await balance(w.advanceId)).toBe(100);
    expect((await rows(w.advanceId)).slice(2)).toEqual([
      {
        action: "customer-credit.released",
        before: { balance: 40 },
        after: { balance: 100 },
        refs: [`Invoice:${w.invoiceId}`, `InvoicePayment:${ip.id}`],
      },
    ]);
  });

  it("T15p: voiding the ADVANCE application through voidPaymentInTx writes customer-credit.recredited 40 -> 100", async () => {
    const w = await applied("t15p");
    await w.apply();
    const ip = await paymentOf(w.invoiceId);
    const deps = {
      reverseRunAdvancesInTx: async () => 0,
      gateway: { emitInvoiceUpdated: () => undefined },
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      tenantId: w.tenantId,
    };
    const why = {
      reason: "STAFF_VOID",
      actor: { userId: null, impersonatedBy: null, via: "SYSTEM" },
    } as any;
    await tenantCtx.run(w.tenantId, () =>
      prisma.tenantTransaction((tx) =>
        voidPaymentInTx(deps, tx, new AfterCommit(), w.invoiceId, ip.id, null, why, "payment-void"),
      ),
    );
    expect((await rows(w.advanceId)).slice(2)).toEqual([
      {
        action: "customer-credit.recredited",
        before: { balance: 40 },
        after: { balance: 100 },
        refs: [`InvoicePayment:${ip.id}`, `Invoice:${w.invoiceId}`],
      },
    ]);
  });

  it("T15r (guard): a failing audit insert rolls the apply back: balance 100, no ADVANCE payment, no applied row", async () => {
    // A read-only stand-in (never assign onto the client: it would replace the real $transaction): its transactions hand
    // the writer a tx whose audit insert fails, and tenantTransaction runs against it.
    const bound = (t: any, k: string | symbol) => {
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    };
    const failTx = (tx: any) =>
      new Proxy(tx, {
        get: (t, k) =>
          k === "auditLog"
            ? { create: () => Promise.reject(new Error("audit down")) }
            : bound(t, k),
      });
    const failing: any = new Proxy(prisma, {
      get: (t, k) =>
        k === "$transaction"
          ? (fn: any, o: any) => t.$transaction((tx: any) => fn(failTx(tx)), o)
          : k === "tenantTransaction"
            ? (fn: any, o: any) => PrismaService.prototype.tenantTransaction.call(failing, fn, o)
            : bound(t, k),
    });
    const w = await applied("t15r", failing);
    await expect(w.apply()).rejects.toThrow("audit down");
    expect(await balance(w.advanceId)).toBe(100);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: w.invoiceId } })).toBe(0);
    expect((await rows(w.advanceId)).map((r) => r.action)).toEqual(["customer-credit.created"]);
  });

  it("T15x (guard, W-1556 KEPT): an apply to a :REVERSED advance is a 409, writes no row, keeps the balance", async () => {
    const w = await applied("t15x");
    await prisma.advancePayment.update({
      where: { id: w.advanceId },
      data: { reference: "RUN:r:STOP:s:REVERSED" },
    });
    await expect(w.apply()).rejects.toMatchObject({
      response: { code: "ADVANCE_BALANCE_CHANGED" },
    });
    expect(await balance(w.advanceId)).toBe(100);
    expect((await rows(w.advanceId)).map((r) => r.action)).toEqual(["customer-credit.created"]);
  });

  it("T15d (R-1473 LOW-1): a driver at-door over-collection books its advance through the door: customer-credit.created (after 25), refs run and stop, via DRIVER", async () => {
    const tenantId = await seed.tenant("t15d");
    const customerId = await seed.customer(tenantId);
    // no payable invoice on the order: the whole $25.00 is the excess, booked as one advance for the order's customer
    const orderId = await seed.order(tenantId, customerId, "DELIVERED", 25);
    const invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
    }) as InvoicesService;
    const res = await tenantCtx.run(tenantId, () =>
      prisma.tenantTransaction((tx) =>
        invoices.recordDeliveryPaymentInTx(
          tx,
          new AfterCommit(),
          [orderId],
          25,
          "CASH",
          null,
          null,
          TEST_RECORDER,
          {
            runId: "run-t15d",
            stopId: "stop-t15d",
          },
        ),
      ),
    );
    expect(res.advancePaymentId).not.toBeNull();
    expect(await balance(res.advancePaymentId!)).toBe(25);
    expect(await rows(res.advancePaymentId!)).toEqual([
      {
        action: "customer-credit.created",
        before: null,
        after: { balance: 25 },
        refs: ["RouteRun:run-t15d", "RouteRunStop:stop-t15d"],
      },
    ]);
    const [row] = await prisma.auditLog.findMany({
      where: { entityType: "advance", entityId: res.advancePaymentId! },
    });
    expect((row.meta as any).via).toBe("DRIVER");
  });

  it("T16: the run reversal of a $35.00 RUN:r:STOP:s advance writes one customer-credit.reversed 35 -> 0, refs run and stop", async () => {
    const tenantId = await seed.tenant("t16");
    const customerId = await seed.customer(tenantId);
    const ap = await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId,
        amount: 35,
        balance: 35,
        method: "CASH",
        reference: "RUN:run-t16:STOP:stop-t16",
      },
    });
    const reverse = InvoicesService.prototype.reverseRunAdvancesInTx;
    const n = await tenantCtx.run(tenantId, () =>
      prisma.tenantTransaction((tx) =>
        reverse.call(undefined as unknown as InvoicesService, tx, {
          runId: "run-t16",
          stopId: "stop-t16",
          reason: "door payments voided",
        }),
      ),
    );
    expect(n).toBe(1);
    expect(await rows(ap.id)).toEqual([
      {
        action: "customer-credit.reversed",
        before: { balance: 35 },
        after: { balance: 0 },
        refs: ["RouteRun:run-t16", "RouteRunStop:stop-t16"],
      },
    ]);
  });
});
