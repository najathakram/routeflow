/**
 * SA-1551 (row 38) R2 on a REAL Postgres: the bookkeeping readers through `readReceivables`. The unit spec beside it
 * (`receivables-switch.spec.ts`) pins the shapes on a pinned clock; this proves what only SQL can: the status set (T3:
 * VIEWED is in the aging details), the delivered-draft join (T1, T6) and one total across the dashboard and the report
 * (T4). Dates are relative to today on a UTC tenant, so the real clock is safe.
 *
 * SAFETY: one throwaway `qa-sa1551r2-*` tenant (`assertTestTenant`), deleted in `afterAll`. Acme dummy data only.
 * Collected only by `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import type { InvoiceStatus, OrderStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";

// Loading the real InvoicePdfService pulls in @react-pdf/renderer (ESM-only); these reads never use it.
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { BookkeepingService } from "./bookkeeping.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "receivables-switch.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const DAY = 24 * 60 * 60 * 1000;
/** The UTC calendar day `offset` days from today, as the stored UTC-midnight stamp. */
const dayStamp = (offset: number) =>
  new Date(`${new Date(Date.now() + offset * DAY).toISOString().slice(0, 10)}T00:00:00.000Z`);

describeDb("SA-1551 R2: bookkeeping readers on the one receivables reader (real Postgres)", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let service: BookkeepingService;
  let tenantId: string;
  let customerId: string;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const unused = {} as any; // these reads touch only prisma
    service = new BookkeepingService(prisma, unused, unused, unused, unused, unused);
    const slug = assertTestTenant(`qa-sa1551r2-${RUN}`, SPEC) as string;
    tenantId = (await prisma.tenant.create({ data: { slug, name: `ACME ${slug}` } })).id;
    const user = await prisma.user.create({
      data: {
        email: `sa1551r2-${RUN}@example.invalid`,
        username: `sa1551r2-${RUN}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    customerId = (
      await prisma.customer.create({
        data: { userId: user.id, businessName: "Acme Deli", contactName: "Sample", tenantId },
      })
    ).id;
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup never masks a test's result
    if (tenantId) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  // Each case wipes the tenant's invoices first, so its figures are its own.
  beforeEach(async () => {
    await prisma.invoicePayment.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.order.deleteMany({ where: { tenantId } });
  });

  async function order(status: OrderStatus) {
    seq += 1;
    return (
      await prisma.order.create({
        data: { tenantId, customerId, status, total: 0, orderNumber: `ORD-R2-${RUN}-${seq}` },
      })
    ).id;
  }

  async function invoice(
    total: number,
    opts: {
      status?: InvoiceStatus;
      orderId?: string;
      dueDate?: Date | null;
      sentAt?: Date;
      paid?: number;
      issueDate?: Date;
    } = {},
  ) {
    seq += 1;
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: opts.orderId,
        invoiceNumber: `INV-R2-${RUN}-${seq}`,
        status: opts.status ?? "SENT",
        subtotal: total,
        total,
        dueDate: opts.dueDate === undefined ? dayStamp(10) : opts.dueDate,
        issueDate: opts.issueDate ?? dayStamp(-60),
        sentAt: opts.sentAt,
      },
    });
    if (opts.paid)
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: inv.id, amount: opts.paid, method: "CASH", status: "PAID" },
      });
    return inv.id;
  }

  const as = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

  it("T1: a delivered DRAFT of 50.00 past its due date is its own line, never Current or the total", async () => {
    const id = await invoice(50, {
      status: "DRAFT",
      orderId: await order("DELIVERED"),
      dueDate: dayStamp(-90),
    });
    const report: any = await as(() => service.getArAgingInvoices());
    expect(report.totals.total).toBe(0);
    expect(report.buckets.current).toEqual([]);
    expect(report.deliveredNotInvoiced).toBe(50);
    expect(report.deliveredInvoices.map((e: any) => e.id)).toEqual([id]);
    const { arAging } = await as(() => service.getFinanceDashboard());
    expect(arAging).toMatchObject({ total: 0, current: 0, deliveredNotInvoiced: 50 });
  });

  it("T3: a VIEWED invoice 10 days late is in the aging details at 1-30, 100.00", async () => {
    const id = await invoice(100, { status: "VIEWED", dueDate: dayStamp(-10) });
    const { data } = await as(() => service.getArAgingDetails());
    expect(data).toEqual([
      expect.objectContaining({
        id,
        status: "VIEWED",
        ageDays: 10,
        balance: 100,
        customerName: "Acme Deli",
      }),
    ]);
    const report: any = await as(() => service.getArAgingInvoices());
    expect(report.buckets.days1_30.map((e: any) => e.id)).toEqual([id]);
  });

  it("aging details are ordered by Postgres: newest issue date first, then invoice number (no in-memory sort)", async () => {
    // due-date order (the reader's default) would read old, tieB, tieA: the details order must not
    const old = await invoice(10, { issueDate: dayStamp(-30), dueDate: dayStamp(-5) });
    const tieA = await invoice(20, { issueDate: dayStamp(-10), dueDate: dayStamp(20) });
    const tieB = await invoice(30, { issueDate: dayStamp(-10), dueDate: dayStamp(-1) });
    const numberOf = async (id: string) =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id } })).invoiceNumber;
    const tie = [
      [await numberOf(tieA), tieA],
      [await numberOf(tieB), tieB],
    ].sort(([x], [y]) => (x < y ? -1 : 1));
    const { data } = await as(() => service.getArAgingDetails());
    expect(data.map((r: any) => r.id)).toEqual([tie[0][1], tie[1][1], old]);
  });

  it("T4: the dashboard aging total equals the report total and the summary tiles, with a delivered draft present", async () => {
    await invoice(50, {
      status: "DRAFT",
      orderId: await order("DELIVERED"),
      dueDate: dayStamp(-90),
    });
    await invoice(100, { dueDate: dayStamp(-40) }); // T2: 31-60 on both
    await invoice(30.1, { status: "PARTIAL", dueDate: dayStamp(5), paid: 10 });
    await invoice(0.2, { status: "OVERDUE", dueDate: dayStamp(-200) });
    const { arAging } = await as(() => service.getFinanceDashboard());
    const report: any = await as(() => service.getArAgingInvoices());
    expect(arAging.total).toBe(120.3);
    expect(report.totals.total).toBe(arAging.total);
    expect(arAging.days31_60).toBe(100);
    expect(report.totals.days31_60).toBe(100);
    expect((await as(() => service.getSummary())).outstandingReceivables).toBe(120.3);
    expect((await as(() => service.getMobileDashboard())).totalOutstanding).toBe(120.3);
  });

  it("T6: reopened PAID to DRAFT, total raised 100 to 120 with 100 paid: delivered 20.00, owed 0", async () => {
    const id = await invoice(120, {
      status: "DRAFT",
      orderId: await order("DELIVERED"),
      sentAt: dayStamp(-30),
      paid: 100,
    });
    const report: any = await as(() => service.getArAgingInvoices());
    expect(report.deliveredNotInvoiced).toBe(20);
    expect(report.deliveredInvoices).toEqual([expect.objectContaining({ id, balance: 20 })]);
    expect(report.totals.total).toBe(0);
    const { data } = (await as(() => service.getCustomerBalanceSummary())) as any;
    expect(data[0]).toMatchObject({ balance: 20, deliveredNotInvoiced: 20, overdue: 0 });
  });

  it("getCustomerBalanceSummary lists a customer whose only invoice is a reopened no-order DRAFT 120 paid 100 (W-1552)", async () => {
    const id = await invoice(120, {
      status: "DRAFT",
      dueDate: dayStamp(-90), // long past: never aged
      sentAt: dayStamp(-100),
      paid: 100,
    });
    const report: any = await as(() => service.getArAgingInvoices());
    expect(report.deliveredNotInvoiced).toBe(20);
    expect(report.deliveredInvoices).toEqual([expect.objectContaining({ id, balance: 20 })]);
    expect(report.totals.total).toBe(0);
    const { data } = (await as(() => service.getCustomerBalanceSummary())) as any;
    expect(data).toEqual([
      expect.objectContaining({
        balance: 20,
        deliveredNotInvoiced: 20,
        overdue: 0,
        invoicedAmount: 120,
        receivedAmount: 100,
      }),
    ]);
  });
});
