/**
 * P5 (AUDIT-7 F4): `CustomersService.applyAdvancePaymentToInvoice` on a REAL Postgres. Before this file it had 10 mock
 * specs and no DB spec, so nothing saw its locks, its transaction or the rounding of the stored amounts.
 *
 * Checked here: a full, a partial and an over-sized apply; a refused apply that writes nothing; cent rounding of the
 * stored payment and the advance's balance; and three races, made deterministic with a barrier after each transaction's
 * first read (see `prismaPausingAfterFirstRead`):
 *  - one advance applied to two invoices at once (B310): the customer-keyed `order-merge` advisory lock serialises the
 *    two, so the advance is spent once, never below zero;
 *  - two advances applied to one invoice at once: also serialised by that same customer advisory lock, so this row
 *    proves the invoice is never overpaid by two applies, NOT that the invoice row lock works (removing the
 *    `FOR UPDATE` alone leaves it green);
 *  - cross-writer: an advance apply against a ledger `recordPayment` on the same invoice. They share no advisory key,
 *    so only the advance's invoice `SELECT ... FOR UPDATE` orders them: this is the row that goes red without it
 *    ($140 paid on a $100 invoice, 3 of 3 runs) and green with it.
 * Every amount assertion names the exact cents, so a writer that lost a lock or a roundMoney goes red on the value.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL; `requireLocalDatabaseUrl()` refuses anything else).
 * Every tenant is a throwaway `qa-p5adv-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BadRequestException } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import type { PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import {
  BARRIER_MS,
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
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId, TEST_RECORDER),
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
      customers.applyAdvancePaymentToInvoice(
        apId,
        { invoiceId, amount: 40 },
        customerId,
        TEST_RECORDER,
      ),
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
      customers.applyAdvancePaymentToInvoice(
        apId,
        { invoiceId, amount: 500 },
        customerId,
        TEST_RECORDER,
      ),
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
      .run(tenantId, () =>
        customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId, TEST_RECORDER),
      )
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

  it("rounding: $33.335 is applied as $33.34 by the app, and the advance keeps exactly $66.66", async () => {
    // Chosen so app rounding and Postgres's own NUMERIC(…,2) rounding disagree: the app decrements the advance by
    // roundMoney(33.335) = 33.34, leaving 66.66; a decrement by the raw 33.335 would leave 66.665, which Postgres
    // stores as 66.67 (and $100.01 would exist across payment + advance). `appliedAmount` is the app-side value,
    // returned before any column rounds it.
    const { tenantId, customerId } = await world("round");
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const apId = await seedAdvance(tenantId, customerId, 100);
    const { customers } = buildDbPaymentServices(prisma);

    const res: any = await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(
        apId,
        { invoiceId, amount: 33.335 },
        customerId,
        TEST_RECORDER,
      ),
    );

    expect(res.appliedAmount).toBe(33.34);
    expect(await invoiceMoney(prisma, invoiceId)).toMatchObject({ paid: 33.34, amounts: [33.34] });
    expect(await balanceOf(apId)).toBe(66.66);
  });

  it("guard: $0.70 then $0.10 (0.7999999999999999 in floats) on a $0.80 invoice ends PAID at exactly $0.80", async () => {
    // A GUARD, not a red row: every write here is rounded and the shared status rule has a 0.001 tolerance
    // (invoices/invoice-status.ts), so no single dropped roundMoney flips this end state. The B812 inputs pin it anyway;
    // the roundMoney-removal probes live in the $33.335 row above.
    const { tenantId, customerId } = await world("float");
    const invoiceId = await seed.invoice(tenantId, customerId, 0.8);
    const apId = await seedAdvance(tenantId, customerId, 1);
    const { customers } = buildDbPaymentServices(prisma);

    await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(
        apId,
        { invoiceId, amount: 0.7 },
        customerId,
        TEST_RECORDER,
      ),
    );
    expect((await invoiceMoney(prisma, invoiceId)).status).toBe("PARTIAL");
    const res: any = await tenantCtx.run(tenantId, () =>
      customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId, TEST_RECORDER),
    );

    expect(res.appliedAmount).toBe(0.1);
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PAID",
      paid: 0.8,
      rows: 2,
      amounts: [0.1, 0.7],
    });
    expect(await balanceOf(apId)).toBe(0.2);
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
        customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId, TEST_RECORDER),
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
        customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId, TEST_RECORDER),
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

  /**
   * R-519 L1: the cross-writer race in a FIXED order, one row per order, so both outcomes run on every pass (the old single
   * row asserted whichever writer happened to win the invoice lock, and only "ledger first" had ever run). The first writer
   * runs through a client that pauses for `BARRIER_MS` right after its first invoice read, which each writer makes only
   * after taking the invoice row lock (`SELECT ... FOR UPDATE` in customers.service.ts; `lockInvoicesForPayment` in the
   * ledger). The second writer starts only once the first holds that lock and is paused, so with the lock it waits and
   * reads the first one's committed payment; without the advance's `FOR UPDATE` either order pays $140 on a $100 invoice.
   */
  async function crossWriterInOrder(first: "advance" | "ledger") {
    const { tenantId, customerId } = await world(`race-cross-${first}`);
    const invoiceId = await seed.invoice(tenantId, customerId, 100);
    const apId = await seedAdvance(tenantId, customerId, 80);
    await warmLockPool("order-merge", 1);
    const hold = holdAfterFirstRead();
    const paused = buildDbPaymentServices(
      prismaPausingAfterFirstRead(prisma, "invoice", "findUnique", hold),
    );
    const plain = buildDbPaymentServices(prisma);
    const advance = (s: typeof plain) =>
      tenantCtx.run(tenantId, () =>
        s.customers.applyAdvancePaymentToInvoice(apId, { invoiceId }, customerId, TEST_RECORDER),
      );
    const ledger = (s: typeof plain) =>
      tenantCtx.run(tenantId, () =>
        s.bookkeeping.recordPayment(
          invoiceId,
          { amount: 60, method: "CASH" } as any,
          TEST_RECORDER,
        ),
      );

    let firstDoneAt = Infinity;
    const firstRun = (first === "advance" ? advance(paused) : ledger(paused)).finally(() => {
      firstDoneAt = Date.now();
    });
    await hold.reachedWithin(10_000); // the first writer holds the invoice lock and is paused
    const secondStartedAt = Date.now();
    const secondRun = first === "advance" ? ledger(plain) : advance(plain);
    const [r1, r2] = await Promise.allSettled([firstRun, secondRun]);
    // The second writer really overlapped the first (it did not simply start after the first had committed).
    expect(secondStartedAt).toBeLessThan(firstDoneAt);
    const byWriter =
      first === "advance" ? { advance: r1, ledger: r2 } : { advance: r2, ledger: r1 };
    return { invoiceId, apId, ...byWriter, money: await invoiceMoney(prisma, invoiceId) };
  }

  it("race (cross-writer, advance first): the $80 advance applies, the ledger's $60 is refused against the $20 left", async () => {
    const { apId, advance, ledger, money } = await crossWriterInOrder("advance");
    expect(advance.status).toBe("fulfilled");
    expect(ledger.status).toBe("rejected");
    expect((ledger as PromiseRejectedResult).reason.message).toBe(
      "Payment of 60 exceeds remaining balance of 20.00",
    );
    // Without the advance's row lock the ledger reads the invoice unpaid during the pause: $140 paid, 2 rows.
    expect(money).toEqual({ status: "PARTIAL", paid: 80, rows: 1, amounts: [80] });
    expect(await balanceOf(apId)).toBe(0);
  }, 60_000);

  it("race (cross-writer, ledger first): the ledger's $60 lands, the advance applies only the $40 left and keeps $40", async () => {
    const { apId, advance, ledger, money } = await crossWriterInOrder("ledger");
    expect(ledger.status).toBe("fulfilled");
    expect(advance.status).toBe("fulfilled");
    // Without the advance's row lock it reads the invoice unpaid while the ledger holds the row: $80 lands, $140 paid.
    expect(money).toEqual({ status: "PAID", paid: 100, rows: 2, amounts: [40, 60] });
    expect(await balanceOf(apId)).toBe(40);
  }, 60_000);
});

/**
 * R-519 L1: a one-party stand-in for `makeBarrier` (same shape, so `prismaPausingAfterFirstRead` takes it). `arrive()`
 * signals `reached` and then holds the transaction open for `ms`, so the test can start the second writer while the
 * first one holds its lock. `reachedWithin` fails the test instead of hanging if the first writer never gets there.
 */
function holdAfterFirstRead(ms = BARRIER_MS) {
  let arrived = 0;
  let signal!: () => void;
  const reached = new Promise<void>((r) => (signal = r));
  return {
    get arrived() {
      return arrived;
    },
    async arrive() {
      arrived += 1;
      signal();
      await new Promise((r) => setTimeout(r, ms));
    },
    reachedWithin(timeoutMs: number) {
      return Promise.race([
        reached,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("the first writer never reached its invoice read")),
            timeoutMs,
          ),
        ),
      ]);
    },
  };
}
