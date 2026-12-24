/**
 * W-2951: the Transaction ledger list summed only each invoice's NEWEST payment (`take: 1`), so its Paid figure was wrong
 * whenever there was more than one, while the transaction's own read was right. Both must give the same money.
 *
 * DB lane only; throwaway `qa-w2951-*` tenants. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbPaymentServices, createPaymentSeeder } from "../common/testing/payment-db-harness";

type Row = { amount: number; status?: string; method?: string };
/** Rows are given oldest first. Expected figures are findOne's rule: every PAID row, split by method. */
const CASES: {
  name: string;
  total: number;
  status: "PARTIAL" | "PAID";
  rows: Row[];
  refunded?: number;
  paid: number;
  credit?: number;
  advance?: number;
}[] = [
  {
    name: "60 then 30",
    total: 100,
    status: "PARTIAL",
    rows: [{ amount: 60 }, { amount: 30 }],
    paid: 90,
  },
  {
    name: "60 then a DRAFT 30",
    total: 100,
    status: "PARTIAL",
    rows: [{ amount: 60 }, { amount: 30, status: "DRAFT" }],
    paid: 60,
  },
  {
    name: "60 then a credit note 30",
    total: 100,
    status: "PARTIAL",
    rows: [{ amount: 60 }, { amount: 30, method: "CREDIT_NOTE" }],
    paid: 60,
    credit: 30,
  },
  {
    name: "60 then an advance 30",
    total: 100,
    status: "PARTIAL",
    rows: [{ amount: 60 }, { amount: 30, method: "ADVANCE" }],
    paid: 60,
    advance: 30,
  },
  {
    name: "overpaid 80 then 40",
    total: 100,
    status: "PAID",
    rows: [{ amount: 80 }, { amount: 40 }],
    paid: 120,
  },
  {
    name: "60 then a voided 30",
    total: 100,
    status: "PARTIAL",
    rows: [{ amount: 60 }, { amount: 30, status: "VOID" }],
    paid: 60,
  },
  // A refund is its own CustomerRefund row and never changes the payment rows.
  {
    name: "60 then 30, 15 refunded",
    total: 100,
    status: "PARTIAL",
    rows: [{ amount: 60 }, { amount: 30 }],
    refunded: 15,
    paid: 90,
  },
  {
    name: "30 paid, then an unconfirmed row",
    total: 30,
    status: "PAID",
    rows: [{ amount: 30 }, { amount: 30, status: "DRAFT" }],
    paid: 30,
  },
];

describeDb("W-2951 ledger list counts every payment, as the transaction itself does", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "w2951", "ledger-paid-all-payments.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.customerRefund.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  it.each(CASES)("$name", async (c) => {
    const tenantId = await seed.tenant("paid");
    const customerId = await seed.customer(tenantId);
    const invoiceId = await seed.invoice(tenantId, customerId, c.total, { status: c.status });
    const ids: string[] = [];
    for (const [i, row] of c.rows.entries()) {
      const p = await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId,
          amount: row.amount,
          method: (row.method ?? "CASH") as any,
          status: (row.status ?? "PAID") as any,
          createdAt: new Date(Date.UTC(2026, 2, 10, i)),
        },
      });
      ids.push(p.id);
    }
    if (c.refunded) {
      const advance = await prisma.advancePayment.create({
        data: { tenantId, customerId, amount: c.refunded, balance: 0, method: "CASH" },
      });
      await prisma.customerRefund.create({
        data: {
          tenantId,
          customerId,
          invoiceId,
          sourceKind: "ADVANCE",
          advancePaymentId: advance.id,
          amount: c.refunded,
          tender: "CASH",
          status: "PAID",
          reason: "acme",
          requestedById: "acme",
          requestedAt: new Date(),
          refundedAt: new Date(),
        },
      });
    }
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const [list, one] = await tenantCtx.run(tenantId, async () => [
      (await bookkeeping.findAll({})).data[0],
      await bookkeeping.findOne(invoiceId),
    ]);

    const money = {
      totalOwed: c.total,
      totalPaid: c.paid,
      creditApplied: c.credit ?? 0,
      advanceApplied: c.advance ?? 0,
      status: c.status,
    };
    expect(one).toMatchObject(money);
    expect(list).toMatchObject(money);
    // every row, newest first: the screen reads `payments` for what is owed
    expect(list.payments.map((p) => p.id)).toEqual([...ids].reverse());
    expect(one.payments.map((p) => p.id)).toEqual([...ids].reverse());
  });
});
