/**
 * P5 (AUDIT-7 F4): `BookkeepingService.recordPayment` (its private `writeLedgerPayment`) on a REAL Postgres. Before this
 * file it had 5 mock specs and no DB spec, so nothing saw its row locks, its transaction or the stored cents.
 *
 * Checked here: a full payment; a partial payment and then the rest; an overpayment refused with nothing written; cent
 * rounding (a sub-cent amount, and B812's 0.70 + 0.10 float remainder); a DRAFT refused; and two payments on one invoice
 * at once, made deterministic with a barrier after each transaction's invoice read: `lockInvoicesForPayment` (the
 * invoice row lock taken before that read) makes the second payment see the first, so one is refused and the invoice is
 * never overpaid. Every amount assertion names the exact cents.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL; `requireLocalDatabaseUrl()` refuses anything else).
 * Every tenant is a throwaway `qa-p5led-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BadRequestException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  buildDbPaymentServices,
  createPaymentSeeder,
  invoiceMoney,
  makeBarrier,
  prismaPausingAfterFirstRead,
} from "../common/testing/payment-db-harness";

describeDb("P5 writeLedgerPayment (BookkeepingService.recordPayment) on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "p5led", "ledger-payment.db.spec.ts");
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

  async function invoiceFor(label: string, total: number, status = "SENT") {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    const invoiceId = await seed.invoice(tenantId, customerId, total, { status });
    return { tenantId, invoiceId };
  }

  function pay(
    svc: ReturnType<typeof buildDbPaymentServices>["bookkeeping"],
    tenantId: string,
    invoiceId: string,
    amount: number,
  ) {
    return tenantCtx.run(tenantId, () =>
      svc.recordPayment(invoiceId, { amount, method: "CASH" } as any),
    ) as Promise<any>;
  }

  it("full: $100 on a $100 invoice, PAID, one CASH row, ledger status PAID, commission hook ran", async () => {
    const { tenantId, invoiceId } = await invoiceFor("full", 100);
    const { bookkeeping, commissionSync } = buildDbPaymentServices(prisma);

    const res = await pay(bookkeeping, tenantId, invoiceId, 100);

    expect(res.status).toBe("PAID");
    expect(res.totalPaid).toBe(100);
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 1,
      amounts: [100],
    });
    expect(commissionSync).toHaveBeenCalledWith(invoiceId, expect.anything());
  });

  it("partial then the rest: $40 is PARTIAL, $60 more is PAID, and a further $1 is refused", async () => {
    const { tenantId, invoiceId } = await invoiceFor("partial", 100);
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const first = await pay(bookkeeping, tenantId, invoiceId, 40);
    expect(first.status).toBe("PARTIAL");
    expect(await invoiceMoney(prisma, invoiceId)).toMatchObject({ status: "PARTIAL", paid: 40 });

    const second = await pay(bookkeeping, tenantId, invoiceId, 60);
    expect(second.status).toBe("PAID");
    expect(second.totalPaid).toBe(100);

    const caught: any = await pay(bookkeeping, tenantId, invoiceId, 1).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(BadRequestException);
    expect(caught.message).toBe("Transaction is already fully paid");
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 2,
      amounts: [40, 60],
    });
  });

  it("over: $120 on a $100 invoice is refused with the remaining $100.00 named, and nothing is written", async () => {
    const { tenantId, invoiceId } = await invoiceFor("over", 100);
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const caught: any = await pay(bookkeeping, tenantId, invoiceId, 120).catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(caught.message).toBe("Payment of 120 exceeds remaining balance of 100.00");
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "SENT",
      paid: 0,
      rows: 0,
      amounts: [],
    });
  });

  it("refused: a DRAFT invoice takes no payment and nothing is written", async () => {
    const { tenantId, invoiceId } = await invoiceFor("draft", 100, "DRAFT");
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const caught = await pay(bookkeeping, tenantId, invoiceId, 50).catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "DRAFT",
      paid: 0,
      rows: 0,
      amounts: [],
    });
  });

  it("rounding: $10.005 is stored as $10.01, and $89.99 more pays the $100 invoice", async () => {
    const { tenantId, invoiceId } = await invoiceFor("round", 100);
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const first = await pay(bookkeeping, tenantId, invoiceId, 10.005);
    expect(first.totalPaid).toBe(10.01);
    const second = await pay(bookkeeping, tenantId, invoiceId, 89.99);

    expect(second.status).toBe("PAID");
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 100,
      rows: 2,
      amounts: [10.01, 89.99],
    });
  });

  it("rounding (B812): $0.70 then $0.10 on a $0.80 invoice is PAID, and a further $0.01 is refused as fully paid", async () => {
    const { tenantId, invoiceId } = await invoiceFor("b812", 0.8);
    const { bookkeeping } = buildDbPaymentServices(prisma);

    await pay(bookkeeping, tenantId, invoiceId, 0.7);
    const second = await pay(bookkeeping, tenantId, invoiceId, 0.1);
    expect(second.status).toBe("PAID");

    const caught: any = await pay(bookkeeping, tenantId, invoiceId, 0.01).catch((e: unknown) => e);
    expect(caught.message).toBe("Transaction is already fully paid");
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 0.8,
      rows: 2,
      amounts: [0.1, 0.7],
    });
  });

  // KNOWN DEFECT (found by P5, not fixed in this tests-only PR): the response's `totalPaid` is
  // `splitConfirmed(...).cash` (packages/pricing payment-confirmation.ts), a float sum with no roundMoney, so
  // $0.70 + $0.10 comes back as 0.7999999999999999. The stored rows and the status are right (the row above).
  // `it.failing` passes while the defect is there; the fix makes this row fail, and then it becomes a plain `it`.
  it.failing(
    "response totalPaid after $0.70 + $0.10 is exactly 0.8 (splitConfirmed does not round)",
    async () => {
      const { tenantId, invoiceId } = await invoiceFor("b812-resp", 0.8);
      const { bookkeeping } = buildDbPaymentServices(prisma);

      await pay(bookkeeping, tenantId, invoiceId, 0.7);
      const second = await pay(bookkeeping, tenantId, invoiceId, 0.1);

      expect(second.totalPaid).toBe(0.8);
    },
  );

  it("race: two $60 payments on one $100 invoice at once: one lands, one is refused, $60 paid, PARTIAL", async () => {
    const { tenantId, invoiceId } = await invoiceFor("race", 100);
    const barrier = makeBarrier();
    const { bookkeeping } = buildDbPaymentServices(
      prismaPausingAfterFirstRead(prisma, "invoice", "findUnique", barrier),
    );

    const results = await Promise.allSettled([
      pay(bookkeeping, tenantId, invoiceId, 60),
      pay(bookkeeping, tenantId, invoiceId, 60),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(BadRequestException);
    expect(refused.reason.message).toBe("Payment of 60 exceeds remaining balance of 40.00");
    // Without the row lock both transactions read $0 paid and both write $60: $120 on a $100 invoice.
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PARTIAL",
      paid: 60,
      rows: 1,
      amounts: [60],
    });
  }, 60_000);
});
