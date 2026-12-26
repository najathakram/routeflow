/**
 * W-2567, real Postgres: money received is what really came in that day. A payment counts in full on its own day, plus each
 * credit made from it at its first amount; using that credit later is never money received; cash paid out of it is money
 * out. Each case seeds its own `qa-*` tenant, so every figure is exact. Acme figures only. Only `Date` is faked.
 */
import { randomUUID } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { CustomersService } from "../customers/customers.service";
import { buildOperatorStatement } from "../customers/customer-statement";
import { listAllPayments } from "./payment-list-query";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2567: money received (db)", () => {
  const ctx = new TenantContextService();
  let prisma: PrismaService;
  let db: any;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    jest.useFakeTimers({
      now: new Date("2026-12-22T12:00:00Z"),
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    db = prisma;
  }, 120_000);

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    for (const model of [
      "customerRefund",
      "invoicePayment",
      "advancePayment",
      "creditNote",
      "invoice",
      "order",
      "customer",
      "user",
      "tenantConfig",
      "auditLog",
    ]) {
      await db[model].deleteMany({ where });
    }
    await db.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
    jest.useRealTimers();
  }, 120_000);

  async function business(extra: Record<string, unknown> = {}, zone?: string) {
    const slug = assertTestTenant(`qa-w2567-${run}-${++seq}`, "money-received.db.spec.ts");
    const tenantId: string = (await db.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const add = (model: string, data: Record<string, unknown>) =>
      db[model].create({ data: { tenantId, ...data } });
    if (zone) await add("tenantConfig", { timezone: zone });
    const userId: string = (
      await add("user", { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER" })
    ).id;
    const customerId: string = (
      await add("customer", { userId, businessName: "acme", contactName: "acme", ...extra })
    ).id;
    const invoice = async (total = 100) => {
      const orderId = (await add("order", { customerId })).id;
      return add("invoice", {
        customerId,
        orderId,
        invoiceNumber: `INV-${run}-${++seq}`,
        status: "PAID",
        subtotal: total,
        total,
        issueDate: new Date("2026-03-05T00:00:00Z"),
      });
    };
    const pay = async (amount: number, at: string, more: Record<string, unknown> = {}) =>
      add("invoicePayment", {
        invoiceId: (await invoice()).id,
        amount,
        method: "CASH",
        status: "PAID",
        paidAt: new Date(at),
        ...more,
      });
    const credit = (
      sourcePaymentId: string | null,
      amount = 20,
      more: Record<string, unknown> = {},
    ) =>
      add("advancePayment", {
        customerId,
        amount,
        balance: amount,
        method: "CASH",
        sourcePaymentId,
        ...more,
      });
    const use = (advancePaymentId: string | null, amount: number, at: string) =>
      pay(amount, at, { method: "ADVANCE", advancePaymentId });
    const payout = (advancePaymentId: string, amount: number, at: string, tender = "CASH") =>
      add("customerRefund", {
        customerId,
        sourceKind: "ADVANCE",
        advancePaymentId,
        amount,
        tender,
        reference: "1042",
        status: "PAID",
        reason: "credit paid out",
        requestedById: userId,
        requestedAt: new Date(at),
        refundedAt: new Date(at),
      });
    return { tenantId, customerId, add, pay, credit, use, payout };
  }
  type Biz = Awaited<ReturnType<typeof business>>;

  const unused = {} as any;
  const books = () => new BookkeepingService(prisma, unused, unused, unused, unused, unused);
  const inTenant = <T>(b: Biz, f: () => Promise<T>) => ctx.run(b.tenantId, f);

  /** Cash flow in/out and the payments-received total of one window (one UTC day, or a span). */
  async function window(b: Biz, from: string, to = from) {
    const flow = await inTenant(b, () => books().getCashFlow(from, to));
    const report = await inTenant(b, () => books().getPaymentsReceivedReport(from, to));
    return { in: flow.totalIn, out: flow.totalOut, report: report.total, rows: report.data };
  }
  /** The year-to-date "collected" tile. */
  const tile = async (b: Biz) =>
    (await inTenant(b, () => books().getMobileDashboard())).totalCollected;
  const figures = async (b: Biz, day: string) => {
    const w = await window(b, day);
    return [w.in, w.report];
  };

  it("paid 100.00, cut to 80.00 later: the day still reads 100.00 on every screen", async () => {
    const b = await business();
    const p = await b.pay(80, "2026-10-05T10:00:00Z");
    await b.credit(p.id);
    expect(await figures(b, "2026-10-05")).toEqual([100, 100]);
    expect(await tile(b)).toBe(100);
    expect((await window(b, "2026-10-05")).rows.map((r) => [r.id, r.amount])).toEqual([
      [p.id, 100],
    ]);

    const dash = await inTenant(b, () => books().getFinanceDashboard());
    expect(dash.monthlySales.totalReceipts).toBe(100);
    expect(dash.monthlySales.data[9].receipts).toBe(100);
    expect(dash.summaryTable.thisYear.receipts).toBe(100);

    const statement = await inTenant(b, () => buildOperatorStatement(prisma, b.customerId));
    expect(statement.lifetimeReceived).toBe(100);
    const customers = Object.assign(Object.create(CustomersService.prototype), { prisma });
    customers.findCustomerOrThrow = async () => undefined;
    const chart = await inTenant<Array<{ income: number }>>(b, () =>
      customers.getIncomeChart(b.customerId),
    );
    expect(chart.map((m) => m.income)).toEqual([0, 0, 0, 100, 0, 0]);
    const list = await inTenant(b, () =>
      listAllPayments(
        { prisma, resolveTenantInvoiceDefaults: async () => ({ timezone: "UTC" }) },
        { customerId: b.customerId, method: "CASH", search: "acme" },
      ),
    );
    expect(list.summary).toMatchObject({ totalReceived: 100, count: 1 });
    expect(list.data.map((r) => Number(r.amount))).toEqual([80]); // the list row is as stored
    const week = await inTenant(b, () => books().getSummary());
    expect(week.paymentsThisWeek).toBe(0); // nothing came in this week
  }, 120_000);

  it("paid in parts 60.00 and 40.00, cut to 30.00: the two days read 60.00 and 40.00", async () => {
    const b = await business();
    const first = await b.pay(30, "2026-03-05T10:00:00Z");
    const second = await b.pay(0, "2026-03-20T10:00:00Z");
    await b.credit(first.id, 30);
    await b.credit(second.id, 40);
    expect(await figures(b, "2026-03-05")).toEqual([60, 60]);
    expect(await figures(b, "2026-03-20")).toEqual([40, 40]);
    expect(await tile(b)).toBe(100);
  }, 60_000);

  it("120.00 taken on a 100.00 invoice is 120.00 that day", async () => {
    const b = await business();
    const p = await b.pay(100, "2026-03-10T12:00:00Z");
    await b.credit(p.id);
    expect(await figures(b, "2026-03-10")).toEqual([120, 120]);
    expect(await tile(b)).toBe(120);
  }, 60_000);

  it("a credit used on another invoice, partly or fully, is 0.00 that day and counted once", async () => {
    const b = await business();
    const p = await b.pay(80, "2026-03-10T12:00:00Z");
    const a = await b.credit(p.id, 20, { balance: 0 });
    await b.use(a.id, 5, "2026-04-02T12:00:00Z");
    await b.use(a.id, 15, "2026-05-02T12:00:00Z");
    expect(await figures(b, "2026-03-10")).toEqual([100, 100]);
    expect(await figures(b, "2026-04-02")).toEqual([0, 0]);
    expect(await figures(b, "2026-05-02")).toEqual([0, 0]);
    expect((await window(b, "2026-04-02")).rows).toEqual([]);
    expect(await tile(b)).toBe(100);
  }, 60_000);

  it.each(["CASH", "CHECK"])(
    "a linked credit paid out by %s is money out that day; money in unchanged",
    async (tender) => {
      const b = await business();
      const p = await b.pay(80, "2026-03-10T12:00:00Z");
      const a = await b.credit(p.id, 20, { balance: 0 });
      await b.payout(a.id, 20, "2026-06-03T12:00:00Z", tender);
      expect(await window(b, "2026-06-03")).toMatchObject({ in: 0, out: 20, report: 0 });
      expect(await figures(b, "2026-03-10")).toEqual([100, 100]);
      expect(await tile(b)).toBe(100);
    },
    60_000,
  );

  it("a taxed sale, 108.25 paid and cut to 86.60, is received whole", async () => {
    const b = await business();
    const p = await b.pay(86.6, "2026-03-10T12:00:00Z");
    await b.credit(p.id, 21.65);
    expect(await figures(b, "2026-03-10")).toEqual([108.25, 108.25]);
    expect(await tile(b)).toBe(108.25);
  }, 60_000);

  it("a card payment taken 30 September and settled 2 October counts with its credit in October", async () => {
    const b = await business();
    const p = await b.pay(80, "2026-09-30T18:00:00Z", {
      method: "CREDIT_CARD",
      settledAt: new Date("2026-10-02T12:00:00Z"),
    });
    await b.credit(p.id, 20, { method: "CREDIT_CARD" });
    expect(await figures(b, "2026-09-30")).toEqual([0, 0]);
    expect(await figures(b, "2026-10-02")).toEqual([100, 100]);
    expect(await tile(b)).toBe(100);
  }, 60_000);

  it("W-3064: 23:30 on 31 October in Chicago is October, whole", async () => {
    const b = await business({}, "America/Chicago");
    const p = await b.pay(80, "2026-11-01T04:30:00Z");
    await b.credit(p.id);
    expect(await window(b, "2026-10-01", "2026-10-31")).toMatchObject({ in: 100, report: 100 });
    expect((await window(b, "2026-11-01", "2026-11-30")).in).toBe(0);
    expect(await tile(b)).toBe(100);
  }, 60_000);

  // W-3064: the day filter's `equals` and `not` against real Postgres
  it("W-3064: a typed day and an 8 PM payment are both on that Chicago day, and on no other", async () => {
    const b = await business({}, "America/Chicago");
    await b.pay(80, "2026-10-30T00:00:00Z"); // typed "30 October"
    await b.pay(20, "2026-10-31T01:00:00Z"); // 30 October, 8 PM
    expect(await figures(b, "2026-10-30")).toEqual([100, 100]);
    expect(await figures(b, "2026-10-29")).toEqual([0, 0]);
    expect(await figures(b, "2026-10-31")).toEqual([0, 0]);
  }, 60_000);

  it("a voided, bounced or bounced-group payment adds nothing", async () => {
    const b = await business();
    const day = "2026-03-10T12:00:00Z";
    const voided = await b.pay(80, day, { status: "VOID" });
    await b.credit(voided.id);
    const bounced = await b.pay(80, day, {
      method: "CHECK",
      status: "VOID",
      checkStatus: "BOUNCED",
    });
    await b.credit(bounced.id);
    const group = randomUUID();
    const first = await b.pay(80, day, { paymentGroupId: group });
    await b.pay(10, day, { paymentGroupId: group, status: "VOID" });
    await b.credit(first.id);
    expect(await figures(b, "2026-03-10")).toEqual([80, 80]); // the group's one PAID row, without its credit
    expect(await tile(b)).toBe(80);
  }, 60_000);

  it("a payment voided as MISAPPLIED: its row is out, its standing credit counts on its day", async () => {
    const b = await business();
    const p = await b.pay(80, "2026-03-10T12:00:00Z", {
      status: "VOID",
      voidReason: "MISAPPLIED",
    });
    await b.credit(p.id);
    expect(await figures(b, "2026-03-10")).toEqual([20, 20]);
    expect((await window(b, "2026-03-10")).rows.map((r) => [r.id, r.amount])).toEqual([[p.id, 20]]);
    expect(await tile(b)).toBe(20);
  }, 60_000);

  it("a reversed credit, or a deleted source payment, adds nothing", async () => {
    const b = await business();
    const p = await b.pay(80, "2026-03-10T12:00:00Z");
    await b.credit(p.id, 20, { balance: 0, reference: "chk:REVERSED" });
    await b.credit(randomUUID());
    expect(await figures(b, "2026-03-10")).toEqual([80, 80]);
    expect(await tile(b)).toBe(80);
  }, 60_000);

  it("a credit memo, on the invoice or made with products, is never money received", async () => {
    const b = await business();
    const memo = await b.add("creditNote", {
      customerId: b.customerId,
      creditNoteNumber: `CM-${run}-on`,
      amount: 20,
    });
    await b.pay(20, "2026-03-10T12:00:00Z", { method: "CREDIT_NOTE", creditNoteId: memo.id });
    await b.add("creditNote", {
      customerId: b.customerId,
      creditNoteNumber: `CM-${run}-free`,
      amount: 30,
    });
    expect(await figures(b, "2026-03-10")).toEqual([0, 0]);
    expect(await tile(b)).toBe(0);
  }, 60_000);

  it("a plain deposit, its later use and its payout read as today", async () => {
    const b = await business();
    const a = await b.credit(null, 50, { receivedAt: new Date("2026-03-10T12:00:00Z") });
    await b.use(a.id, 20, "2026-04-02T12:00:00Z");
    await b.payout(a.id, 30, "2026-05-03T12:00:00Z");
    expect(await figures(b, "2026-03-10")).toEqual([0, 0]);
    expect(await figures(b, "2026-04-02")).toEqual([20, 20]);
    expect(await window(b, "2026-05-03")).toMatchObject({ in: 0, out: 0 });
    expect(await tile(b)).toBe(20);
  }, 60_000);

  it("a walk-in sale is unchanged", async () => {
    const b = await business({ isWalkIn: true });
    await b.pay(10, "2026-03-10T12:00:00Z");
    expect(await figures(b, "2026-03-10")).toEqual([10, 10]);
    expect(await tile(b)).toBe(10);
  }, 60_000);

  it("a void sale on a paid invoice (rows 0.00, all credit) keeps the full payment on its day", async () => {
    const b = await business();
    const p = await b.pay(0, "2026-03-10T12:00:00Z");
    await b.credit(p.id, 100);
    expect(await figures(b, "2026-03-10")).toEqual([100, 100]);
    expect((await window(b, "2026-03-10")).rows.map((r) => r.amount)).toEqual([100]);
    expect(await tile(b)).toBe(100);
  }, 60_000);

  it("a business with no linked credit reads its rows as stored: CASH, and ADVANCE with no advance", async () => {
    const b = await business();
    await b.pay(80, "2026-03-10T12:00:00Z");
    await b.use(null, 7, "2026-03-10T13:00:00Z");
    expect(await figures(b, "2026-03-10")).toEqual([87, 87]);
    expect(await tile(b)).toBe(87);
  }, 60_000);

  it("the same two rows still count beside a linked credit (the relation filter)", async () => {
    const b = await business();
    const p = await b.pay(80, "2026-03-10T12:00:00Z");
    await b.credit(p.id);
    await b.use(null, 7, "2026-03-10T13:00:00Z");
    expect(await figures(b, "2026-03-10")).toEqual([107, 107]);
    expect(await tile(b)).toBe(107);
  }, 60_000);
});
