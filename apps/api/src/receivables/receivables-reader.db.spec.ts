/**
 * SA-1551 (row 38) R1: the receivables reader on a REAL Postgres. The fake-db spec beside it covers the guards and the
 * mapper; this file proves what only SQL can: the kinds and balances the one statement returns, tenant isolation,
 * PENDING payments, unapplied credit, and one statement for a tenant of 10,000 invoices.
 *
 * Every tenant is a throwaway `qa-sa1551-*` slug approved by `assertTestTenant` and deleted in `afterAll`. Dummy data
 * only; the customers are acme placeholders.
 */
import { randomUUID } from "crypto";
import type { InvoiceStatus, OrderStatus, PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import type { RawSqlDb } from "../invoices/invoice-balance-sql";
import { readReceivables } from "./receivables-reader";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "receivables-reader.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
let seq = 0;

// America/Chicago, 2026-12-01T05:30Z is the tenant's 2026-11-30.
const NOW = new Date("2026-12-01T05:30:00.000Z");
const ZONE = "America/Chicago";
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);

describeDb("readReceivables (SA-1551 R1), real Postgres", () => {
  let prisma: PrismaService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup never masks a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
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

  async function tenant(label: string) {
    seq += 1;
    const slug = assertTestTenant(`qa-sa1551-${RUN}-${seq}-${label}`, FILE) as string;
    const t = await prisma.tenant.create({ data: { slug, name: `SA1551 ${slug}` } });
    tenantIds.push(t.id);
    return t.id as string;
  }

  async function customer(tenantId: string, label = "acme") {
    seq += 1;
    const handle = `sa1551-${RUN}-${seq}`;
    const user = await prisma.user.create({
      data: { email: `${handle}@example.invalid`, username: handle, role: "CUSTOMER", tenantId },
    });
    const c = await prisma.customer.create({
      data: { userId: user.id, businessName: `${label} ${seq}`, contactName: label, tenantId },
    });
    return c.id as string;
  }

  async function order(tenantId: string, customerId: string, status: OrderStatus) {
    seq += 1;
    const o = await prisma.order.create({
      data: { tenantId, customerId, status, total: 0, orderNumber: `ORD-SA1551-${RUN}-${seq}` },
    });
    return o.id as string;
  }

  async function invoice(
    tenantId: string,
    customerId: string,
    total: number,
    opts: {
      status?: InvoiceStatus;
      orderId?: string;
      dueDate?: Date | null;
      issueDate?: Date;
      sentAt?: Date;
      depositPercent?: number;
      depositDueDate?: Date;
    } = {},
  ) {
    seq += 1;
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: opts.orderId,
        invoiceNumber: `INV-SA1551-${RUN}-${seq}`,
        status: opts.status ?? "SENT",
        subtotal: total,
        total,
        dueDate: opts.dueDate === undefined ? day("2026-11-15") : opts.dueDate,
        issueDate: opts.issueDate,
        sentAt: opts.sentAt,
        depositPercent: opts.depositPercent,
        depositDueDate: opts.depositDueDate,
      },
    });
    return inv.id as string;
  }

  async function pay(
    tenantId: string,
    invoiceId: string,
    amount: number,
    status: PaymentStatus = "PAID",
  ) {
    await prisma.invoicePayment.create({
      data: { tenantId, invoiceId, amount, method: "CASH", status },
    });
  }

  const read = (tenantId: string, extra: { customerIds?: string[] } = {}) =>
    readReceivables(prisma, { tenantId, now: NOW, zone: ZONE, tenantContext: null, ...extra });

  it("T1: a delivered DRAFT past its due date is delivered-not-invoiced, never owed and never aged", async () => {
    const t = await tenant("t1");
    const c = await customer(t);
    const o = await order(t, c, "DELIVERED");
    const id = await invoice(t, c, 50, { status: "DRAFT", orderId: o, dueDate: day("2026-09-01") });
    const { rows, summary } = await read(t);
    expect(rows).toEqual([
      expect.objectContaining({
        invoiceId: id,
        kind: "DELIVERED_NOT_INVOICED",
        balance: 50,
        bucket: null,
      }),
    ]);
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, overdue: 0, deliveredNotInvoiced: 50, openBalance: 50 }),
    );
    expect(summary.byBucket).toEqual({ current: 0, b1: 0, b2: 0, b3: 0, b4: 0 });
  });

  it("T5: an imported OVERDUE with no due date, issued 120 days ago, is Current", async () => {
    const t = await tenant("t5");
    const c = await customer(t);
    await invoice(t, c, 80, { status: "OVERDUE", dueDate: null, issueDate: day("2026-08-02") });
    const { rows, summary } = await read(t);
    expect(rows[0]).toEqual(
      expect.objectContaining({ dueDate: null, daysPastDue: 0, bucket: "current", balance: 80 }),
    );
    expect(summary.byBucket.current).toBe(80);
    expect(summary.overdue).toBe(0);
  });

  it("T6: a PAID invoice reopened to DRAFT on a delivered order, raised 100 to 120, is 20.00 delivered-not-invoiced", async () => {
    const t = await tenant("t6");
    const c = await customer(t);
    const o = await order(t, c, "DELIVERED");
    const id = await invoice(t, c, 120, {
      status: "DRAFT",
      orderId: o,
      sentAt: new Date("2026-11-01T15:00:00.000Z"),
    });
    await pay(t, id, 100);
    const { rows, summary } = await read(t);
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "DELIVERED_NOT_INVOICED",
        total: 120,
        confirmedPaid: 100,
        balance: 20,
        sentAt: new Date("2026-11-01T15:00:00.000Z"),
      }),
    ]);
    expect(summary.deliveredNotInvoiced).toBe(20);
    expect(summary.owed).toBe(0);
  });

  it("T6b: a no-order PAID invoice reopened to DRAFT (sentAt kept), raised 100 to 120, is 20.00 delivered-not-invoiced", async () => {
    const t = await tenant("t6b");
    const c = await customer(t);
    const id = await invoice(t, c, 120, {
      status: "DRAFT",
      dueDate: day("2026-09-01"), // long past: a DNI row is still never aged
      sentAt: new Date("2026-11-01T15:00:00.000Z"),
    });
    await pay(t, id, 100);
    const { rows, summary } = await read(t);
    expect(rows).toEqual([
      expect.objectContaining({
        invoiceId: id,
        kind: "DELIVERED_NOT_INVOICED",
        balance: 20,
        bucket: null,
        depositOverdue: false,
      }),
    ]);
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, overdue: 0, deliveredNotInvoiced: 20, openBalance: 20 }),
    );
    expect(summary.otherDrafts).toEqual({ count: 0, total: 0 });
    expect(summary.byBucket).toEqual({ current: 0, b1: 0, b2: 0, b3: 0, b4: 0 });
    // a second tenant never sees the row
    const other = await tenant("t6b-other");
    await customer(other);
    expect((await read(other)).rows).toEqual([]);
  });

  it("T6c: a sent no-order invoice voided then unvoided (sentAt kept), 50.00 unpaid, is 50.00 delivered-not-invoiced", async () => {
    const t = await tenant("t6c");
    const c = await customer(t);
    const id = await invoice(t, c, 50, {
      status: "DRAFT",
      sentAt: new Date("2026-10-20T15:00:00.000Z"),
    });
    const { rows, summary } = await read(t);
    expect(rows).toEqual([
      expect.objectContaining({ invoiceId: id, kind: "DELIVERED_NOT_INVOICED", balance: 50 }),
    ]);
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, deliveredNotInvoiced: 50, openBalance: 50 }),
    );
  });

  it("T14b (guard): a no-order DRAFT with sentAt null (never sent, or reverted from SENT) stays OTHER_DRAFT 15", async () => {
    const t = await tenant("t14b");
    const c = await customer(t);
    await invoice(t, c, 15, { status: "DRAFT" });
    const { rows, summary } = await read(t);
    expect(rows.map((r) => [r.kind, r.balance])).toEqual([["OTHER_DRAFT", 15]]);
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, deliveredNotInvoiced: 0, openBalance: 0 }),
    );
  });

  it("T14c (guard): a DRAFT with sentAt on a CONFIRMED order and one on a PARTIALLY_DELIVERED order stay OTHER_DRAFT", async () => {
    const t = await tenant("t14c");
    const c = await customer(t);
    const sentAt = new Date("2026-11-01T15:00:00.000Z");
    await invoice(t, c, 30, { status: "DRAFT", orderId: await order(t, c, "CONFIRMED"), sentAt });
    await invoice(t, c, 40, {
      status: "DRAFT",
      orderId: await order(t, c, "PARTIALLY_DELIVERED"),
      sentAt,
    });
    const { rows, summary } = await read(t);
    expect(rows.map((r) => r.kind)).toEqual(["OTHER_DRAFT", "OTHER_DRAFT"]);
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, deliveredNotInvoiced: 0, openBalance: 0 }),
    );
  });

  it("T8c (guard): a tenant-A DRAFT with sentAt whose orderId names tenant B's DELIVERED order stays OTHER_DRAFT", async () => {
    const a = await tenant("t8ca");
    const b = await tenant("t8cb");
    const ca = await customer(a);
    const cb = await customer(b);
    const foreignOrder = await order(b, cb, "DELIVERED");
    const id = await invoice(a, ca, 45, {
      status: "DRAFT",
      orderId: foreignOrder,
      sentAt: new Date("2026-11-01T15:00:00.000Z"),
    });
    const { rows, summary } = await read(a);
    expect(rows).toEqual([expect.objectContaining({ invoiceId: id, kind: "OTHER_DRAFT" })]);
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, deliveredNotInvoiced: 0, openBalance: 0 }),
    );
  });

  it("T8: reading tenant A never returns tenant B's rows; a customer filter narrows inside the tenant", async () => {
    const a = await tenant("t8a");
    const b = await tenant("t8b");
    const ca1 = await customer(a);
    const ca2 = await customer(a);
    const cb = await customer(b);
    const a1 = await invoice(a, ca1, 10);
    const a2 = await invoice(a, ca2, 20);
    await invoice(b, cb, 30);
    const all = await read(a);
    expect(all.rows.map((r) => r.invoiceId).sort()).toEqual([a1, a2].sort());
    expect(all.summary.owed).toBe(30);
    const one = await read(a, { customerIds: [ca2, cb] });
    expect(one.rows.map((r) => r.invoiceId)).toEqual([a2]);
  });

  it("T8b: a DRAFT in tenant A whose orderId names a DELIVERED order in tenant B is OTHER_DRAFT, not delivered", async () => {
    // Invoice.orderId's foreign key is on Order.id alone, so the cross-tenant link inserts; the reader must still read
    // only its own tenant's orders.
    const a = await tenant("t8ba");
    const b = await tenant("t8bb");
    const ca = await customer(a);
    const cb = await customer(b);
    const foreignOrder = await order(b, cb, "DELIVERED");
    const id = await invoice(a, ca, 45, { status: "DRAFT", orderId: foreignOrder });
    const { rows, summary } = await read(a);
    expect(rows).toEqual([expect.objectContaining({ invoiceId: id, kind: "OTHER_DRAFT" })]);
    expect(summary.otherDrafts).toEqual({ count: 1, total: 45 });
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, deliveredNotInvoiced: 0, openBalance: 0 }),
    );
  });

  it("T10: an overpaid invoice never lowers another of the same customer", async () => {
    const t = await tenant("t10");
    const c = await customer(t);
    const over = await invoice(t, c, 100);
    await pay(t, over, 110);
    await invoice(t, c, 30);
    const { rows, summary } = await read(t);
    expect(rows.map((r) => r.balance)).toEqual([30]);
    expect(summary.byCustomer[c].owed).toBe(30);
  });

  it("T11: unapplied credit notes and advances are never subtracted from owed", async () => {
    const t = await tenant("t11");
    const c = await customer(t);
    await invoice(t, c, 100);
    await prisma.creditNote.create({
      data: { tenantId: t, customerId: c, creditNoteNumber: `CN-SA1551-${RUN}-${seq}`, amount: 30 },
    });
    await prisma.advancePayment.create({
      data: { tenantId: t, customerId: c, amount: 20, balance: 20, method: "CASH" },
    });
    const { summary } = await read(t);
    expect(summary.owed).toBe(100);
    expect(summary.openBalance).toBe(100);
    expect(JSON.stringify(summary)).not.toMatch(/\b50\b/);
  });

  it("T12: a PENDING (and a DRAFT or VOID) payment never lowers owed; a confirmed credit or advance does", async () => {
    const t = await tenant("t12");
    const c = await customer(t);
    const id = await invoice(t, c, 100);
    await pay(t, id, 60, "PENDING");
    await pay(t, id, 10, "DRAFT");
    await pay(t, id, 5, "VOID");
    expect((await read(t)).summary.owed).toBe(100);
    await prisma.invoicePayment.create({
      data: { tenantId: t, invoiceId: id, amount: 25, method: "CREDIT_NOTE", status: "PAID" },
    });
    expect((await read(t)).summary.owed).toBe(75);
  });

  it("T14: REFUSED with nothing left is no row; open-order and no-order drafts are OTHER_DRAFT, in nothing else", async () => {
    const t = await tenant("t14");
    const c = await customer(t);
    const refused = await order(t, c, "REFUSED");
    await invoice(t, c, 0, { status: "DRAFT", orderId: refused });
    const open = await order(t, c, "PENDING");
    await invoice(t, c, 40, { status: "DRAFT", orderId: open });
    await invoice(t, c, 15, { status: "DRAFT" });
    const { rows, summary } = await read(t);
    expect(rows.map((r) => [r.kind, r.balance]).sort()).toEqual([
      ["OTHER_DRAFT", 15],
      ["OTHER_DRAFT", 40],
    ]);
    expect(summary.otherDrafts).toEqual({ count: 2, total: 55 });
    expect(summary).toEqual(
      expect.objectContaining({ owed: 0, deliveredNotInvoiced: 0, openBalance: 0 }),
    );
  });

  it("T15: a deposit due yesterday with expected method CHECK rides the row, every field defined", async () => {
    const t = await tenant("t15");
    const c = await customer(t);
    const id = await invoice(t, c, 200, {
      dueDate: day("2026-12-20"),
      depositPercent: 25,
      depositDueDate: day("2026-11-29"),
    });
    await prisma.invoice.update({ where: { id }, data: { expectedPaymentMethod: "CHECK" } });
    const { rows } = await read(t);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        balance: 200,
        bucket: "current",
        depositAmount: 50,
        depositDueDate: day("2026-11-29"),
        expectedPaymentMethod: "CHECK",
      }),
    );
    for (const v of Object.values(rows[0])) expect(v).not.toBeUndefined();
  });

  it("T16: one statement for a tenant of 10,000 invoices (2,000 open), and one for a page of 200 customers", async () => {
    const t = await tenant("t16");
    const CUSTOMERS = 250;
    const customers = [] as string[];
    for (let n = 0; n < CUSTOMERS; n += 1) customers.push(await customer(t));
    await prisma.invoice.createMany({
      data: Array.from({ length: 10_000 }, (_, n) => ({
        tenantId: t,
        customerId: customers[Math.floor(n / 5) % CUSTOMERS], // the open ones (every 5th): 8 a customer
        invoiceNumber: `INV-SA1551-${RUN}-bulk-${n}`,
        status: (n % 5 === 0 ? "SENT" : "PAID") as InvoiceStatus,
        subtotal: 1.01,
        total: 1.01,
        dueDate: day("2026-10-01"),
      })),
    });
    let statements = 0;
    const counting: RawSqlDb = {
      $queryRaw: (sql) => {
        statements += 1;
        return prisma.$queryRaw(sql);
      },
      $executeRaw: () => Promise.reject(new Error("the reader never writes")),
    };
    const all = await readReceivables(counting, {
      tenantId: t,
      now: NOW,
      zone: ZONE,
      tenantContext: null,
    });
    expect(statements).toBe(1);
    expect(all.rows).toHaveLength(2_000);
    expect(all.summary.owed).toBe(2_020); // 2,000 x 1.01
    expect(all.summary.byBucket.b2).toBe(2_020); // due 10-01, 60 days late on the tenant's 11-30
    const pageIds = customers.slice(0, 200);
    const page = await readReceivables(counting, {
      tenantId: t,
      now: NOW,
      zone: ZONE,
      tenantContext: null,
      customerIds: pageIds,
    });
    expect(statements).toBe(2);
    expect(page.rows).toHaveLength(1_600); // 200 customers x 8 open
    expect(new Set(page.rows.map((r) => r.customerId))).toEqual(new Set(pageIds));
  }, 180_000);
});
