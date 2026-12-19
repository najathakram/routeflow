/**
 * W-1491 P3 (D9, D10; T16b, T17, T18, T19, T20, T21b): the bulk match, preview and apply, on a REAL Postgres through the
 * real planner and the real customer-apply door. Throwaway `qa-p3m-*` tenants (assertTestTenant), dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { TEST_RECORDER } from "../common/testing/test-recorder";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  buildDbPaymentServices,
  createPaymentSeeder,
  invoiceMoney,
} from "../common/testing/payment-db-harness";
import { PaymentMatchService } from "./payment-match";

describeDb("W-1491 P3 bulk match on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;
  let match: PaymentMatchService;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "p3m", "payment-match.db.spec.ts");
    match = new PaymentMatchService(prisma, buildDbPaymentServices(prisma).customers);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.invoiceFollowUpState.deleteMany(where).catch(swallow);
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

  async function world(label: string) {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    return { tenantId, customerId };
  }
  const advance = async (
    tenantId: string,
    customerId: string,
    amount: number,
    extra: Record<string, unknown> = {},
  ) =>
    (
      await prisma.advancePayment.create({
        data: { tenantId, customerId, amount, balance: amount, method: "CASH", ...extra },
      })
    ).id as string;
  const balanceOf = async (id: string) =>
    Number((await prisma.advancePayment.findUniqueOrThrow({ where: { id } })).balance);
  const numberOf = async (id: string) =>
    (await prisma.invoice.findUniqueOrThrow({ where: { id } })).invoiceNumber as string;

  it("T20: a 500.00 advance with a 500.00 sent draft, a disputed 120.00 and an open 80.00: only 80.00, unticked, deposit named [INV-1 120 and INV-2 80 both selected]", async () => {
    const { tenantId, customerId } = await world("deposit");
    const disputed = await seed.invoice(tenantId, customerId, 120);
    const open = await seed.invoice(tenantId, customerId, 80);
    const draft = await seed.invoice(tenantId, customerId, 500, { status: "DRAFT" });
    await prisma.invoice.update({ where: { id: draft }, data: { sentAt: new Date() } });
    await prisma.invoiceFollowUpState.create({
      data: { tenantId, invoiceId: disputed, disputeOpenedAt: new Date(), disputeReason: "price" },
    });
    const ap = await advance(tenantId, customerId, 500);

    const out = await tenantCtx.run(tenantId, () => match.preview([ap]));

    expect(out.skipped).toEqual([]);
    const c = out.customers[0];
    expect(c.rows).toEqual([
      {
        advanceId: ap,
        invoiceId: open,
        invoiceNumber: await numberOf(open),
        amount: 80,
        seenBalance: 80,
      },
    ]);
    expect(c.leftOut).toEqual([
      { invoiceId: disputed, invoiceNumber: await numberOf(disputed), reason: "IN_DISPUTE" },
    ]);
    expect(c.maybeDepositFor).toEqual([await numberOf(draft)]);
    expect(c.selected).toBe(false);
  });

  it("T16b: an invoice with an unconfirmed payment is left out as UNCONFIRMED and gets no plan row [planned 40.00]", async () => {
    const { tenantId, customerId } = await world("unconfirmed");
    const inv = await seed.invoice(tenantId, customerId, 100);
    await prisma.invoicePayment.create({
      data: { tenantId, invoiceId: inv, amount: 60, method: "CASH", status: "DRAFT" },
    });
    const ap = await advance(tenantId, customerId, 100);

    const out = await tenantCtx.run(tenantId, () => match.preview([ap]));

    expect(out.customers[0].rows).toEqual([]);
    expect(out.customers[0].leftOut).toEqual([
      { invoiceId: inv, invoiceNumber: await numberOf(inv), reason: "UNCONFIRMED" },
    ]);
  });

  it("T17 + T19: two advances of one customer on one invoice both apply in one request, no outer lock [row 2 refused, same seen 100.00]", async () => {
    const { tenantId, customerId } = await world("two");
    const i1 = await seed.invoice(tenantId, customerId, 100);
    const i2 = await seed.invoice(tenantId, customerId, 30);
    const a1 = await advance(tenantId, customerId, 60, { receivedAt: new Date("2026-11-01") });
    const a2 = await advance(tenantId, customerId, 50, { receivedAt: new Date("2026-11-02") });

    const out = await tenantCtx.run(tenantId, () => match.preview([a2, a1]));
    const rows = out.customers[0].rows;
    expect(
      rows.map(({ advanceId, invoiceId, amount, seenBalance }) => ({
        advanceId,
        invoiceId,
        amount,
        seenBalance,
      })),
    ).toEqual([
      { advanceId: a1, invoiceId: i1, amount: 60, seenBalance: 100 },
      { advanceId: a2, invoiceId: i1, amount: 40, seenBalance: 40 },
      { advanceId: a2, invoiceId: i2, amount: 10, seenBalance: 30 },
    ]);
    expect(out.customers[0].selected).toBe(true);

    const res = await tenantCtx.run(tenantId, () => match.apply(rows, TEST_RECORDER));

    expect(res.results.map((r) => [r.outcome, r.appliedAmount])).toEqual([
      ["APPLIED", 60],
      ["APPLIED", 40],
      ["APPLIED", 10],
    ]);
    expect(await invoiceMoney(prisma, i1)).toMatchObject({ status: "PAID", paid: 100, rows: 2 });
    expect(await invoiceMoney(prisma, i2)).toMatchObject({ paid: 10 });
    expect([await balanceOf(a1), await balanceOf(a2)]).toEqual([0, 0]);
  });

  it("T18: two staff applying the same rows at once: one wins, the other is a coded refusal, advance 0.00 and never negative", async () => {
    const { tenantId, customerId } = await world("race");
    const inv = await seed.invoice(tenantId, customerId, 100);
    const ap = await advance(tenantId, customerId, 100);
    const preview = await tenantCtx.run(tenantId, () => match.preview([ap]));
    const rows = preview.customers[0].rows;

    const [x, y] = await Promise.all([
      tenantCtx.run(tenantId, () => match.apply(rows, TEST_RECORDER)),
      tenantCtx.run(tenantId, () => match.apply(rows, TEST_RECORDER)),
    ]);

    const outcomes = [x.results[0], y.results[0]].map((r) => r.outcome).sort();
    expect(outcomes).toEqual(["APPLIED", "CHANGED"]);
    const lost = [x.results[0], y.results[0]].find((r) => r.outcome === "CHANGED");
    expect(["ALLOCATION_BALANCE_CHANGED", "ADVANCE_BALANCE_CHANGED"]).toContain(lost?.code);
    expect(await balanceOf(ap)).toBe(0);
    expect(await invoiceMoney(prisma, inv)).toMatchObject({ paid: 100, rows: 1 });
  });

  it("T21b: an advance whose source cheque bounced is not listed at preview and is ADVANCE_NOT_AVAILABLE at apply", async () => {
    const { tenantId, customerId } = await world("bounced");
    const inv = await seed.invoice(tenantId, customerId, 100);
    const src = await prisma.invoicePayment.create({
      data: { tenantId, invoiceId: inv, amount: 100, method: "CHECK", status: "VOID" },
    });
    const ap = await advance(tenantId, customerId, 100, { sourcePaymentId: src.id });

    const out = await tenantCtx.run(tenantId, () => match.preview([ap]));
    expect(out.customers).toEqual([]);
    expect(out.skipped).toEqual([{ advanceId: ap, code: "ADVANCE_NOT_AVAILABLE" }]);

    const res = await tenantCtx.run(tenantId, () =>
      match.apply(
        [{ advanceId: ap, invoiceId: inv, invoiceNumber: "", amount: 100, seenBalance: 100 }],
        TEST_RECORDER,
      ),
    );
    expect(res.results[0]).toMatchObject({ outcome: "NOT_APPLIED", code: "ADVANCE_NOT_AVAILABLE" });
    expect(await balanceOf(ap)).toBe(100);
  });
});
