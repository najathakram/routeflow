/**
 * P5 (AUDIT-7 F4): `CustomersService.applyAdvancePaymentToInvoice` on a REAL Postgres. Before this file it had 10 mock
 * specs and no DB spec, so nothing saw its locks, its transaction or the rounding of the stored amounts.
 *
 * Checked here: a full, a partial and an over-sized apply; a refused apply that writes nothing; cent rounding of the
 * stored payment and the advance's balance; and two races, made deterministic with a barrier after each transaction's
 * first advance read (see `prismaPausingAfterFirstRead`):
 *  - one advance applied to two invoices at once (B310): the customer-keyed `order-merge` advisory lock serialises the
 *    two, so the advance is spent once, never below zero;
 *  - two advances applied to one invoice at once: the invoice row lock keeps the invoice from being overpaid.
 * Every amount assertion names the exact cents, so a writer that lost a lock or a roundMoney goes red on the value.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL; `requireLocalDatabaseUrl()` refuses anything else).
 * Every tenant is a throwaway `qa-p5adv-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BadRequestException } from "@nestjs/common";
import type { PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import {
  buildDbPaymentServices,
  createPaymentSeeder,
  invoiceMoney,
  makeBarrier,
  prismaPausingAfterFirstRead,
} from "../common/testing/payment-db-harness";

describeDb("P5 applyAdvancePaymentToInvoice on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "p5adv", "advance-apply.db.spec.ts");
  });

  afterAll(async () => {
    await dropSeededTenants();
    await prisma?.$disconnect();
  });

  /** Deletes exactly the tenants this file seeded, in FK order. A failed cleanup never masks a test's result. */
  async function dropSeededTenants() {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
  }

  async function seedPayment(
    tenantId: string,
    invoiceId: string,
    amount: number,
    status: PaymentStatus = "PAID",
  ) {
    const p = await prisma.invoicePayment.create({
      data: { tenantId, invoiceId, amount, method: "CASH", status },
    });
    return p.id as string;
  }

  async function seedAdvance(tenantId: string, customerId: string, amount: number) {
    const ap = await prisma.advancePayment.create({
      data: { tenantId, customerId, amount, balance: amount, method: "CASH" },
    });
    return ap.id as string;
  }

  async function balanceOf(advanceId: string) {
    const ap = await prisma.advancePayment.findUniqueOrThrow({ where: { id: advanceId } });
    return Number(ap.balance);
  }

  async function world(label: string) {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    return { tenantId, customerId };
  }

  it("full: a $100 advance on a $100 invoice pays it, PAID, balance 0, one ADVANCE row, commission hook ran", async () => {
    const { tenantId, customerId } = await world("full");
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const apId = await seedAdvance(tenantId, customerId, 100);
    const { customers, commissionSync } = buildDbPaymentServices(prisma);

    const res: any = await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId),
    );

    expect(res.appliedAmount).toBe(100);
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 1,
      amounts: [100],
    });
    const row = await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId } });
    expect(row.method).toBe("ADVANCE");
    expect(row.advancePaymentId).toBe(apId);
    expect(await balanceOf(apId)).toBe(0);
    expect(commissionSync).toHaveBeenCalledWith(invoiceId, expect.anything());
  });

  it("partial: $40 of a $100 advance on a $100 invoice, PARTIAL, paid 40, balance 60", async () => {
    const { tenantId, customerId } = await world("partial");
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const apId = await seedAdvance(tenantId, customerId, 100);
    const { customers } = buildDbPaymentServices(prisma);

    const res: any = await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId, amount: 40 }, customerId),
    );

    expect(res.appliedAmount).toBe(40);
    expect(await invoiceMoney(prisma, invoiceId)).toMatchObject({ status: "PARTIAL", paid: 40 });
    expect(await balanceOf(apId)).toBe(60);
  });

  it("over: a $150 advance (asked for $500) on a $100 invoice applies only $100 and keeps $50", async () => {
    const { tenantId, customerId } = await world("over");
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const apId = await seedAdvance(tenantId, customerId, 150);
    const { customers } = buildDbPaymentServices(prisma);

    const res: any = await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId, amount: 500 }, customerId),
    );

    expect(res.appliedAmount).toBe(100);
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 1,
      amounts: [100],
    });
    expect(await balanceOf(apId)).toBe(50);
  });

  it("refused: applying to a PAID invoice is a 400 and writes nothing", async () => {
    const { tenantId, customerId } = await world("refused");
    const invoiceId = await seed.invoice(tenantId, customerId, 100, { status: "PAID" });
    await seedPayment(tenantId, invoiceId, 100);
    const apId = await seedAdvance(tenantId, customerId, 100);
    const { customers } = buildDbPaymentServices(prisma);

    const caught = await tenantCtx
      .run(tenantId, () => customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId))
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 1,
      amounts: [100],
    });
    expect(await balanceOf(apId)).toBe(100);
  });

  it("rounding: $33.333 is stored as $33.33 and the balance left is $66.67", async () => {
    const { tenantId, customerId } = await world("round");
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const apId = await seedAdvance(tenantId, customerId, 100);
    const { customers } = buildDbPaymentServices(prisma);

    const res: any = await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId, amount: 33.333 }, customerId),
    );

    expect(res.appliedAmount).toBe(33.33);
    expect(await invoiceMoney(prisma, invoiceId)).toMatchObject({ paid: 33.33, amounts: [33.33] });
    expect(await balanceOf(apId)).toBe(66.67);
  });

  it("rounding: $0.10 then $0.20 on a $0.30 invoice reads PAID, never PARTIAL off a float remainder", async () => {
    const { tenantId, customerId } = await world("float");
    const invoiceId = await seed.invoice(tenantId, customerId, 0.3);
    const apId = await seedAdvance(tenantId, customerId, 1);
    const { customers } = buildDbPaymentServices(prisma);

    await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId, amount: 0.1 }, customerId),
    );
    expect((await invoiceMoney(prisma, invoiceId)).status).toBe("PARTIAL");
    await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId, amount: 0.2 }, customerId),
    );

    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 0.3,
      rows: 2,
      amounts: [0.1, 0.2],
    });
    expect(await balanceOf(apId)).toBe(0.7);
  });

  it("race (B310): one $100 advance applied to two $80 invoices at once is spent once: $100 total, balance 0", async () => {
    const { tenantId, customerId } = await world("race-one-adv");
    const a = await seed.invoice(tenantId, customerId, 80);
    const b = await seed.invoice(tenantId, customerId, 80);
    const apId = await seedAdvance(tenantId, customerId, 100);
    await warmLockPool("order-merge", 2);
    const barrier = makeBarrier();
    const { customers } = buildDbPaymentServices(
      prismaPausingAfterFirstRead(prisma, "advancePayment", "findUnique", barrier),
    );
    const apply = (invoiceId: string) =>
      tenantCtx.run(tenantId, () =>
        customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId),
      );

    const results = await Promise.allSettled([apply(a), apply(b)]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const [ma, mb] = [await invoiceMoney(prisma, a), await invoiceMoney(prisma, b)];
    // Without the lock both transactions read balance 100 and apply $80 each: $160 out of a $100 advance, balance -60.
    expect(Math.round((ma.paid + mb.paid) * 100) / 100).toBe(100);
    expect([ma.paid, mb.paid].sort((x, y) => x - y)).toEqual([20, 80]);
    expect([ma.status, mb.status].sort()).toEqual(["PAID", "PARTIAL"]);
    expect(await balanceOf(apId)).toBe(0);
  }, 60_000);

  it("race: two $80 advances applied to one $100 invoice at once never overpay it: $100 paid, $60 left", async () => {
    const { tenantId, customerId } = await world("race-one-inv");
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const ap1 = await seedAdvance(tenantId, customerId, 80);
    const ap2 = await seedAdvance(tenantId, customerId, 80);
    await warmLockPool("order-merge", 2);
    const barrier = makeBarrier();
    const { customers } = buildDbPaymentServices(
      prismaPausingAfterFirstRead(prisma, "invoice", "findUnique", barrier),
    );
    const apply = (apId: string) =>
      tenantCtx.run(tenantId, () =>
        customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId),
      );

    const results = await Promise.allSettled([apply(ap1), apply(ap2)]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    // Without a lock both read the invoice unpaid and apply $80 each: $160 on a $100 invoice.
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 2,
      amounts: [20, 80],
    });
    expect((await balanceOf(ap1)) + (await balanceOf(ap2))).toBe(60);
  }, 60_000);
});
