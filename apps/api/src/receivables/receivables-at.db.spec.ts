/**
 * W-1475 S1 (SA-1557 B1 / B7): the receivables reader's HISTORICAL mode (`at`) on a real Postgres.
 *
 * - T4-T7 + SA-1557 reds 1-3 and 8, at reader level: what was owed at the end of a past tenant day (10-31,
 *   America/Chicago), each invoice with its balance then, aged on that day.
 * - T12: the historical body at `now` equals today's body row for row and cent for cent on a consistent fixture
 *   (the exported SQL is called directly, since `readReceivables` refuses `at >= now`).
 * - T32: tenant B's rows never reach tenant A's historical read.
 * - R-613 (binding on S3): the day boundary is exact. Real instants (collection, reversal, write-off) are cut at the
 *   local midnight `at`, half-open; the calendar-date `issueDate` is cut at the stamp of the day `at` begins.
 * - Ruling (c): a collection typed as a day (`paidAt` / `settledAt` at exactly 00:00:00.000Z) is a stamp and is cut like
 *   `issueDate`; any other value is an instant. The SQL and `collectedDayOf` agree.
 *
 * Every tenant is a throwaway `qa-w1475s1-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data,
 * `acme` names only.
 */
import { randomUUID } from "crypto";
import {
  InvoiceStatus,
  OrderStatus,
  Prisma,
  type PaymentMethod,
  type PaymentStatus,
} from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  addCalendarDays,
  collectedDayOf,
  startOfLocalDay,
  tenantTodayDay,
} from "../common/calendar-date";
import { POST_DELIVERY_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { collectedBeforeSql, confirmedPaidAtSql } from "../invoices/invoice-balance-sql";
import {
  readReceivables,
  receivablesAtCut,
  receivablesAtSql,
  receivablesSql,
} from "./receivables-reader";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "receivables-at.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const ZONE = "America/Chicago";
/** The end of tenant day 2026-10-31 in Chicago: local midnight after it (2026-11-01T05:00Z). */
const AT = startOfLocalDay("2026-11-01", ZONE);
/** A pinned "now" after every fixture date (L-353: no wall clock in a money proof). */
const NOW = new Date("2026-12-01T18:00:00.000Z");

/** A stored calendar date (UTC midnight of the day it names), the shape issueDate / dueDate are written in. */
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
/** A real instant mid-afternoon Chicago time on day `d` (20:00Z = 15:00 CDT / 14:00 CST). */
const inst = (d: string) => new Date(`${d}T20:00:00.000Z`);
/** 1 ms before AT: 23:59:59.999 CDT on 10-31, already UTC day 11-01. */
const JUST_BEFORE = new Date(AT.getTime() - 1);

interface PaymentSeed {
  amount: number;
  status: PaymentStatus;
  method?: PaymentMethod;
  paidAt: Date;
  settledAt?: Date;
  voidedAt?: Date;
  bouncedAt?: Date;
}

interface InvoiceSeed {
  number: string;
  status: InvoiceStatus;
  total: number;
  issueDate: Date;
  dueDate?: Date | null;
  writtenOffAt?: Date | null;
  /** W-3625: bad-debt ledger rows [amount, at] */
  writeOffs?: [number, Date | null][];
  orderStatus?: OrderStatus | null;
  /** Link the invoice to an order of ANOTHER tenant (the R1 order-join guard). */
  foreignOrderId?: string;
  sentAt?: Date | null;
  /** `Invoice.paidAt` (W-2099: with the last confirmed payment's day, a PAID invoice's settle day) */
  paidAt?: Date | null;
  payments?: PaymentSeed[];
}

describeDb("readReceivables historical mode (`at`), W-1475 S1, real Postgres", () => {
  let prisma: PrismaService;
  const tenantIds: string[] = [];
  const ids = new Map<string, string>(); // invoice number -> id
  const paymentIds = new Map<string, string>(); // label -> payment id
  let tenantA = "";
  let tenantB = "";
  let tenantP = "";
  let tenantE = "";
  let tenantC = "";
  let tenantS = "";
  let customerB = "";
  let foreignDeliveredOrder = "";

  async function makeTenant(tag: string): Promise<{ tenantId: string; customerId: string }> {
    const slug = assertTestTenant(`qa-w1475s1-${tag}-${RUN}`, FILE) as string;
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `W1475S1 ${slug}` } })).id;
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customerId = (
      await prisma.customer.create({
        data: { userId: user.id, businessName: `acme ${tag}`, contactName: "acme", tenantId },
      })
    ).id;
    return { tenantId, customerId };
  }

  async function seedInvoice(
    tenantId: string,
    customerId: string,
    s: InvoiceSeed,
  ): Promise<string> {
    const orderId =
      s.foreignOrderId ??
      (s.orderStatus
        ? (
            await prisma.order.create({
              data: {
                tenantId,
                customerId,
                status: s.orderStatus,
                total: 0,
                orderNumber: `ORD-${s.number}-${RUN}`,
              },
            })
          ).id
        : undefined);
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId,
        invoiceNumber: `${s.number}-${RUN}`,
        status: s.status,
        subtotal: s.total,
        total: s.total,
        issueDate: s.issueDate,
        dueDate: s.dueDate ?? null,
        writtenOffAt: s.writtenOffAt ?? null,
        sentAt: s.sentAt ?? null,
        paidAt: s.paidAt ?? null,
      },
    });
    ids.set(s.number, inv.id);
    for (const [amount, at] of s.writeOffs ?? [])
      await prisma.invoiceWriteOffEvent.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          kind: amount > 0 ? "WRITE_OFF" : "REINSTATE",
          amount,
          preTax: amount,
          at,
          reason: "acme",
        },
      });
    for (const [n, p] of (s.payments ?? []).entries()) {
      const row = await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          amount: p.amount,
          method: p.method ?? "CASH",
          status: p.status,
          paidAt: p.paidAt,
          settledAt: p.settledAt ?? null,
          voidedAt: p.voidedAt ?? null,
          bouncedAt: p.bouncedAt ?? null,
        },
      });
      paymentIds.set(`${s.number}#${n}`, row.id);
    }
    return inv.id;
  }

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();

    // Tenant B first: its delivered order is the foreign order a tenant-A draft points at (R1 guard).
    const b = await makeTenant("b");
    tenantB = b.tenantId;
    customerB = b.customerId;
    foreignDeliveredOrder = (
      await prisma.order.create({
        data: {
          tenantId: tenantB,
          customerId: customerB,
          status: OrderStatus.DELIVERED,
          total: 0,
          orderNumber: `ORD-B-${RUN}`,
        },
      })
    ).id;
    await seedInvoice(tenantB, customerB, {
      number: "B-1",
      status: InvoiceStatus.SENT,
      total: 70,
      issueDate: day("2026-10-01"),
      dueDate: day("2026-10-31"),
    });

    // Tenant A: fixture F1 (spec section 6) plus the SA-1557 reds.
    const a = await makeTenant("a");
    tenantA = a.tenantId;
    const seeds: InvoiceSeed[] = [
      // T4: 60 by cheque paid 10-20, settled 10-22 (< AT) counts; 40 paid 11-05 does not. PAID today.
      {
        number: "INV-1",
        status: InvoiceStatus.PAID,
        total: 100,
        issueDate: day("2026-09-10"),
        dueDate: day("2026-10-10"),
        payments: [
          {
            amount: 60,
            status: "PAID",
            method: "CHECK",
            paidAt: inst("2026-10-20"),
            settledAt: inst("2026-10-22"),
          },
          { amount: 40, status: "PAID", paidAt: inst("2026-11-05") },
        ],
      },
      // T4: credit 25 applied 10-15 counts; a cheque of 70 paid 10-28 and bounced 11-02 (> AT) counted then.
      {
        number: "INV-2",
        status: InvoiceStatus.PARTIAL,
        total: 200,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-10-31"),
        payments: [
          { amount: 25, status: "PAID", method: "CREDIT_NOTE", paidAt: inst("2026-10-15") },
          {
            amount: 70,
            status: "VOID",
            method: "CHECK",
            paidAt: inst("2026-10-28"),
            bouncedAt: inst("2026-11-02"),
          },
        ],
      },
      // T5: written off 11-10 (> AT) is still owed at AT.
      {
        number: "INV-5",
        status: InvoiceStatus.WRITTEN_OFF,
        total: 80,
        issueDate: day("2026-08-01"),
        dueDate: day("2026-08-31"),
        writtenOffAt: inst("2026-11-10"),
      },
      // T5: a VOID invoice is out at every date (B1).
      {
        number: "INV-6",
        status: InvoiceStatus.VOID,
        total: 50,
        issueDate: day("2026-10-05"),
        dueDate: day("2026-11-04"),
      },
      // WRITTEN_OFF with no date: out at every date. Written off before AT: out.
      {
        number: "INV-WO-NULL",
        status: InvoiceStatus.WRITTEN_OFF,
        total: 80,
        issueDate: day("2026-08-01"),
        dueDate: day("2026-08-31"),
      },
      {
        number: "INV-WO-EARLY",
        status: InvoiceStatus.WRITTEN_OFF,
        total: 80,
        issueDate: day("2026-08-01"),
        dueDate: day("2026-08-31"),
        writtenOffAt: inst("2026-10-20"),
      },
      // T7 / red 2: cheque paidAt 10-30 (< AT), settledAt 11-02 (> AT): not counted at AT. PAID today.
      {
        number: "INV-T7",
        status: InvoiceStatus.PAID,
        total: 100,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-11-15"),
        payments: [
          {
            amount: 100,
            status: "PAID",
            method: "CHECK",
            paidAt: inst("2026-10-30"),
            settledAt: inst("2026-11-02"),
          },
        ],
      },
      // Red 1: PAID collected the day before AT counts; VOID voided after AT counts; VOID with no dates never
      // counted (no updatedAt fallback); PENDING and DRAFT never count. 100 - 30 - 20 = 50.
      {
        number: "INV-R1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-11-30"),
        payments: [
          { amount: 30, status: "PAID", paidAt: inst("2026-10-31") },
          {
            amount: 20,
            status: "VOID",
            paidAt: inst("2026-10-10"),
            voidedAt: inst("2026-11-05"),
          },
          { amount: 10, status: "VOID", paidAt: inst("2026-10-10") },
          { amount: 5, status: "PENDING", paidAt: inst("2026-10-10") },
          { amount: 5, status: "DRAFT", paidAt: inst("2026-10-10") },
        ],
      },
      // Red 8 / B7: a deposit collected 10-17, three days before the 10-20 issue, is dated on the issue day.
      {
        number: "INV-DEP",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        issueDate: day("2026-10-20"),
        dueDate: day("2026-11-19"),
        payments: [{ amount: 30, status: "PAID", paidAt: inst("2026-10-17") }],
      },
      // A delivered draft is DELIVERED_NOT_INVOICED; a draft on an undelivered order is out.
      {
        number: "INV-DRAFT-DEL",
        status: InvoiceStatus.DRAFT,
        total: 50,
        issueDate: day("2026-10-20"),
        orderStatus: OrderStatus.DELIVERED,
      },
      {
        number: "INV-DRAFT-PEND",
        status: InvoiceStatus.DRAFT,
        total: 50,
        issueDate: day("2026-10-20"),
        orderStatus: OrderStatus.PENDING,
      },
      // R1 guard: a tenant-A draft on tenant B's DELIVERED order reads no order status, so it is out.
      {
        number: "INV-DRAFT-FOREIGN",
        status: InvoiceStatus.DRAFT,
        total: 50,
        issueDate: day("2026-10-20"),
        foreignOrderId: foreignDeliveredOrder,
      },
      // W-1552: a no-order invoice issued, paid 100, then reopened and raised to 120 (sentAt kept) is a receivable draft.
      {
        number: "INV-DRAFT-REOPENED-NOORDER",
        status: InvoiceStatus.DRAFT,
        total: 120,
        issueDate: day("2026-10-20"),
        sentAt: inst("2026-10-20"),
        payments: [{ amount: 100, status: "PAID", paidAt: inst("2026-10-21") }],
      },
      // Issued after AT: out. Paid in full before AT: out.
      {
        number: "INV-LATER",
        status: InvoiceStatus.SENT,
        total: 60,
        issueDate: day("2026-11-05"),
        dueDate: day("2026-12-05"),
      },
      {
        number: "INV-PAID-BEFORE",
        status: InvoiceStatus.PAID,
        total: 50,
        issueDate: day("2026-09-01"),
        dueDate: day("2026-10-01"),
        payments: [{ amount: 50, status: "PAID", paidAt: inst("2026-09-15") }],
      },
    ];
    for (const s of seeds) await seedInvoice(tenantA, a.customerId, s);

    // Tenant E: the R-613 day boundary at AT (11-01T05:00Z, local midnight after 10-31).
    const e = await makeTenant("e");
    tenantE = e.tenantId;
    const edge: InvoiceSeed[] = [
      // issued (stamped) 11-01: 11-01T00:00Z is before the instant AT, but its day is after the statement's day
      {
        number: "E-ISSUE",
        status: InvoiceStatus.SENT,
        total: 40,
        issueDate: day("2026-11-01"),
        dueDate: day("2026-12-01"),
      },
      // 100 - 10 - 30 - 9 = 51
      {
        number: "E-PAY",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-11-30"),
        payments: [
          { amount: 10, status: "PAID", paidAt: JUST_BEFORE }, // collected 23:59:59.999 local: counts
          { amount: 20, status: "PAID", paidAt: AT }, // collected at local midnight: the next day
          { amount: 4, status: "PAID", paidAt: inst("2026-10-25"), settledAt: AT }, // settled at midnight: not yet
          { amount: 30, status: "VOID", paidAt: inst("2026-10-10"), voidedAt: AT }, // reversed next day: counted
          { amount: 5, status: "VOID", paidAt: inst("2026-10-10"), voidedAt: JUST_BEFORE }, // reversed on 10-31
          {
            amount: 7,
            status: "VOID",
            paidAt: inst("2026-10-10"),
            voidedAt: inst("2026-10-31"),
            bouncedAt: inst("2026-11-03"),
          }, // voidedAt wins over bouncedAt: reversed on 10-31
          { amount: 9, status: "VOID", method: "CHECK", paidAt: inst("2026-10-10"), bouncedAt: AT }, // counted
        ],
      },
      // written off at local midnight: still open at the end of 10-31; 1 ms earlier: out
      {
        number: "E-WO-AT",
        status: InvoiceStatus.WRITTEN_OFF,
        total: 25,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-11-30"),
        writtenOffAt: AT,
      },
      {
        number: "E-WO-BEFORE",
        status: InvoiceStatus.WRITTEN_OFF,
        total: 25,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-11-30"),
        writtenOffAt: JUST_BEFORE,
      },
    ];
    for (const s of edge) await seedInvoice(tenantE, e.customerId, s);

    // Tenant C: ruling (c), typed days beside instants. 100 - 25 - 6 = 69 at the end of 10-31.
    const c = await makeTenant("c");
    tenantC = c.tenantId;
    await seedInvoice(tenantC, c.customerId, {
      number: "C-TYPED",
      status: InvoiceStatus.PARTIAL,
      total: 100,
      issueDate: day("2026-10-01"),
      dueDate: day("2026-11-30"),
      payments: [
        { amount: 15, status: "PAID", paidAt: day("2026-11-01") }, // typed 11-01: OUT of 10-31
        { amount: 25, status: "PAID", paidAt: new Date("2026-11-01T04:30:00.000Z") }, // 23:30 CDT 10-31: IN
        { amount: 6, status: "PAID", paidAt: day("2026-10-31") }, // typed 10-31: IN
        { amount: 8, status: "PAID", paidAt: inst("2026-10-20"), settledAt: day("2026-11-01") }, // settles 11-01
      ],
    });

    // Tenant S: W-2099, a PAID invoice is owed at a past date only before its settle day.
    const s = await makeTenant("s");
    tenantS = s.tenantId;
    const paidBase = {
      status: InvoiceStatus.PAID,
      total: 100,
      issueDate: day("2026-10-10"),
      dueDate: day("2026-11-10"),
    };
    const part60 = { amount: 60, status: "PAID" as const, paidAt: inst("2026-10-20") };
    const settleSeeds: InvoiceSeed[] = [
      { ...paidBase, number: "S-SHORT", paidAt: day("2026-11-15"), payments: [part60] },
      {
        ...paidBase, // a payment voided after paidAt: its day never moves the settle day
        number: "S-VOID",
        paidAt: day("2026-11-15"),
        payments: [
          part60,
          { amount: 30, status: "VOID", paidAt: inst("2026-12-03"), voidedAt: inst("2026-12-04") },
        ],
      },
      {
        ...paidBase, // import: the payment is collected after paidAt
        number: "S-IMPORT",
        paidAt: day("2026-11-15"),
        payments: [{ amount: 100, status: "PAID", paidAt: inst("2026-12-03") }],
      },
      { ...paidBase, number: "S-MARKED", paidAt: day("2026-11-15") },
      { ...paidBase, number: "S-NULL" },
    ];
    for (const seed of settleSeeds) await seedInvoice(tenantS, s.customerId, seed);

    // Tenant P: the T12 parity matrix, consistent data (every date in the past, a PAID invoice is paid in full,
    // a write-off is dated, a voided payment's reversal date is in the past).
    const p = await makeTenant("p");
    tenantP = p.tenantId;
    const past = inst("2026-10-10");
    const PAYMENT_SETS: PaymentSeed[][] = [
      [],
      [{ amount: 40, status: "PAID", paidAt: past }],
      [{ amount: 100, status: "PAID", paidAt: past }],
      [{ amount: 110, status: "PAID", paidAt: past }],
      [{ amount: 60, status: "PENDING", paidAt: past }],
      [
        { amount: 33.33, status: "PAID", paidAt: past, settledAt: inst("2026-10-12") },
        { amount: 50, status: "DRAFT", paidAt: past },
        { amount: 10, status: "VOID", paidAt: past, voidedAt: inst("2026-10-11") },
        { amount: 15, status: "VOID", method: "CHECK", paidAt: past, bouncedAt: past },
        { amount: 5, status: "VOID", paidAt: past },
      ],
    ];
    const fullyPaid = (set: PaymentSeed[]) =>
      set.reduce((s, x) => s + (x.status === "PAID" ? x.amount : 0), 0) >= 100;
    let n = 0;
    const orderStatuses: Array<OrderStatus | null> = [null, ...Object.values(OrderStatus)];
    for (const status of Object.values(InvoiceStatus))
      for (const orderStatus of status === InvoiceStatus.DRAFT ? orderStatuses : [null])
        for (const payments of PAYMENT_SETS) {
          if (status === InvoiceStatus.PAID && !fullyPaid(payments)) continue; // consistent data only
          n += 1;
          await seedInvoice(tenantP, p.customerId, {
            number: `P-${n}`,
            status,
            total: 100,
            issueDate: day("2026-09-01"),
            dueDate: day("2026-10-15"),
            writtenOffAt: status === InvoiceStatus.WRITTEN_OFF ? inst("2026-10-20") : null,
            orderStatus,
            payments,
          });
        }
    // W-1552: issued no-order drafts (reopened or unvoided, sentAt kept), so T12 exercises that branch too
    for (const payments of PAYMENT_SETS) {
      n += 1;
      await seedInvoice(tenantP, p.customerId, {
        number: `P-${n}`,
        status: InvoiceStatus.DRAFT,
        total: 100,
        issueDate: day("2026-09-01"),
        dueDate: day("2026-10-15"),
        sentAt: inst("2026-09-01"),
        payments,
      });
    }
  }, 180_000);

  afterAll(async () => {
    const swallow = () => undefined;
    if (prisma && tenantIds.length) {
      // Invoices before orders across every tenant: a tenant-A invoice points at a tenant-B order.
      const where = { where: { tenantId: { in: tenantIds } } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoiceWriteOffEvent.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  const readA = (over: { at?: Date; customerIds?: string[] } = {}) =>
    readReceivables(prisma, {
      tenantId: tenantA,
      now: NOW,
      zone: ZONE,
      tenantContext: null,
      at: AT,
      ...over,
    });
  const num = (invoiceId: string) =>
    [...ids].find(([, id]) => id === invoiceId)?.[0] ?? `?${invoiceId}`;

  it("T4-T7: the invoices open at the end of 10-31, each with its balance then, aged on that day", async () => {
    const { rows, summary } = await readA();
    const got = rows
      .map((r) => [num(r.invoiceId), r.kind, r.balance, r.daysPastDue, r.bucket] as const)
      .sort((x, y) => x[0].localeCompare(y[0]));
    expect(got).toEqual([
      ["INV-1", "OWED", 40, 21, "b1"], // T4: 60 settled 10-22 counts, 40 paid 11-05 does not
      ["INV-2", "OWED", 105, 0, "current"], // T4: 25 credit + 70 bounced 11-02 counted; T6 due 10-31 = 0 late
      ["INV-5", "OWED", 80, 61, "b3"], // T5: written off 11-10, after AT
      ["INV-DEP", "OWED", 70, 0, "current"], // B7: the deposit counts (dated 10-20 < AT)
      ["INV-DRAFT-DEL", "DELIVERED_NOT_INVOICED", 50, 0, null],
      ["INV-DRAFT-REOPENED-NOORDER", "DELIVERED_NOT_INVOICED", 20, 0, null], // W-1552
      ["INV-R1", "OWED", 50, 0, "current"], // red 1: 30 + 20 counted; no-date VOID, PENDING, DRAFT never
      ["INV-T7", "OWED", 100, 0, "current"], // T7: settled 11-02, after AT, not counted
    ]);
    // T5 / red 3: VOID invoice absent; WRITTEN_OFF with no date or before AT absent; later / paid / undelivered /
    // foreign-order drafts absent.
    const absent = [
      "INV-6",
      "INV-WO-NULL",
      "INV-WO-EARLY",
      "INV-LATER",
      "INV-PAID-BEFORE",
      "INV-DRAFT-PEND",
      "INV-DRAFT-FOREIGN",
    ].map((k) => ids.get(k));
    expect(rows.filter((r) => absent.includes(r.invoiceId))).toEqual([]);
    // T6: overdue on the statement day = INV-1 (due 10-10) + INV-5 (due 08-31); INV-2 (due 10-31) has its day of grace.
    expect(summary.overdue).toBe(120);
    expect(summary.owed).toBe(445);
    expect(summary.deliveredNotInvoiced).toBe(70); // 50 delivered + 20 reopened no-order (W-1552)
    expect(summary.openBalance).toBe(515);
  });

  it("T7: one tenant day earlier, the bounced cheque is still counted and the 10-31 payment is not", async () => {
    const at1030 = startOfLocalDay("2026-10-31", ZONE); // end of 10-30
    const { rows } = await readA({ at: at1030 });
    const bal = (k: string) => rows.find((r) => r.invoiceId === ids.get(k))?.balance;
    expect(bal("INV-2")).toBe(105); // bounced 11-02, still counted at the end of 10-30
    expect(bal("INV-R1")).toBe(80); // the 30 paid 10-31 had not been collected yet
    expect(bal("INV-1")).toBe(40);
  });

  it("red 8 / B7: a deposit collected before issue counts from the issue day; the invoice is not read before it", async () => {
    const dep = async (endOf: string) =>
      (await readA({ at: startOfLocalDay(endOf, ZONE) })).rows.find(
        (r) => r.invoiceId === ids.get("INV-DEP"),
      );
    // end of 10-19 (10-20T05:00Z): the 10-20 stamp is before that instant, but the invoice is not issued yet
    expect(await dep("2026-10-20")).toBeUndefined();
    // end of 10-20, the issue day: the deposit collected 10-17 counts, 100 - 30
    expect((await dep("2026-10-21"))?.balance).toBe(70);
    // the payment column alone counts by collection instant (settledAt ?? paidAt); B7 is the row's issue-day cut
    const paidAt = async (at: Date) => {
      const rows = (await prisma.$queryRaw(
        Prisma.sql`SELECT (${confirmedPaidAtSql("i", receivablesAtCut(at, ZONE))})::text AS "paid" FROM "Invoice" "i"
          WHERE "i"."id" = ${ids.get("INV-DEP")} AND "i"."tenantId" = ${tenantA}`,
      )) as { paid: string }[];
      expect(rows).toHaveLength(1);
      return Number(rows[0].paid);
    };
    expect(await paidAt(startOfLocalDay("2026-10-17", ZONE))).toBe(0); // end of 10-16
    expect(await paidAt(startOfLocalDay("2026-10-18", ZONE))).toBe(30); // end of 10-17, collected 15:00 CDT
  });

  it("R-613: the day boundary is exact (instants at the local midnight, the issue day by its stamp)", async () => {
    const readE = (at: Date) =>
      readReceivables(prisma, { tenantId: tenantE, now: NOW, zone: ZONE, tenantContext: null, at });
    const label = (id: string) => [...ids].find(([, v]) => v === id)?.[0];
    const { rows, summary } = await readE(AT);
    const got = rows.map((r) => [label(r.invoiceId) ?? "", r.kind, r.balance] as const);
    expect([...got].sort((x, y) => x[0].localeCompare(y[0]))).toEqual([
      ["E-PAY", "OWED", 51],
      ["E-WO-AT", "OWED", 25],
    ]);
    expect(summary.openBalance).toBe(76);
    // one tenant day later (the end of 11-01 is 06:00Z, CST): the 11-01 invoice is on, the midnight payments counted
    const next = await readE(startOfLocalDay("2026-11-02", ZONE));
    expect(next.rows.map((r) => [label(r.invoiceId), r.balance])).toEqual([
      ["E-PAY", 100 - 10 - 20 - 4], // 30 and 9 reversed at 11-01 00:00 local, 7 and 5 on 10-31
      ["E-ISSUE", 40],
    ]);
  });

  it("ruling (c): a typed 11-01 payment is OUT of the Chicago 10-31 balance; a 23:30 CDT instant on 10-31 is IN", async () => {
    const readC = (at: Date) =>
      readReceivables(prisma, { tenantId: tenantC, now: NOW, zone: ZONE, tenantContext: null, at });
    expect((await readC(AT)).rows.map((r) => r.balance)).toEqual([69]);
    expect((await readC(startOfLocalDay("2026-11-02", ZONE))).rows.map((r) => r.balance)).toEqual([
      100 - 15 - 25 - 6 - 8,
    ]);
  });

  it("W-2099: a PAID invoice is owed at a past date only before its settle day (paidAt or its last confirmed payment)", async () => {
    const readS = async (endOfDay: string) =>
      (
        await readReceivables(prisma, {
          tenantId: tenantS,
          now: new Date("2026-12-20T18:00:00.000Z"),
          zone: ZONE,
          tenantContext: null,
          at: startOfLocalDay(endOfDay, ZONE),
        })
      ).rows
        .map((r) => [num(r.invoiceId), r.balance] as const)
        .sort((x, y) => x[0].localeCompare(y[0]));
    // end of 11-10, before paidAt 11-15: owed as the payments leave it (S-NULL has no day to wait for: out at every date)
    expect(await readS("2026-11-11")).toEqual([
      ["S-IMPORT", 100],
      ["S-MARKED", 100],
      ["S-SHORT", 40],
      ["S-VOID", 40],
    ]);
    // end of 11-30: settled on paidAt 11-15 (the void collected 12-03 never moves it); only the import, whose payment
    // is collected 12-03, still reads owed (its payment does not count yet)
    expect(await readS("2026-12-01")).toEqual([["S-IMPORT", 100]]);
    expect(await readS("2026-12-04")).toEqual([]);
  });

  it("ruling (c): the SQL cut and collectedDayOf agree (typed 11-01, 23:30 CDT on 10-31, the DST day)", async () => {
    // [collected, the statement day, on or before it]
    const cases: Array<[Date, string, boolean]> = [
      [day("2026-11-01"), "2026-10-31", false], // typed 11-01: a stamp, before the instant AT but after the day
      [new Date("2026-11-01T04:30:00.000Z"), "2026-10-31", true], // 23:30 CDT on 10-31, UTC day 11-01
      [new Date("2026-11-02T05:30:00.000Z"), "2026-11-01", true], // 23:30 CST on 11-01, the 25-hour DST day
      [day("2026-11-02"), "2026-11-01", false], // typed 11-02: before the 06:00Z day end, still the next day
    ];
    for (const [collected, statementDay, inside] of cases) {
      const next = addCalendarDays(day(statementDay), 1).toISOString().slice(0, 10);
      const cut = receivablesAtCut(startOfLocalDay(next, ZONE), ZONE);
      const rows = (await prisma.$queryRaw(
        Prisma.sql`SELECT (${collectedBeforeSql("p", cut)}) AS "before"
          FROM (SELECT NULL::timestamp AS "settledAt", ${collected.toISOString()}::timestamp AS "paidAt") "p"`,
      )) as { before: boolean }[];
      const tag = `${collected.toISOString()} on ${statementDay}`;
      expect([tag, rows[0].before]).toEqual([tag, inside]);
      expect([tag, collectedDayOf(collected, ZONE) <= cut.day]).toEqual([tag, inside]);
    }
  });

  it("T12: at `now`, the historical body equals today's body row for row and cent for cent (consistent data)", async () => {
    // the end of the real tenant today: after every fixture date; the exported SQL is called directly
    const tomorrow = addCalendarDays(
      new Date(`${tenantTodayDay(ZONE, new Date())}T00:00:00.000Z`),
      1,
    );
    const at = startOfLocalDay(tomorrow.toISOString().slice(0, 10), ZONE);
    type Raw = {
      id: string;
      status: string;
      orderStatus: string | null;
      orderId: string | null;
      sentAt: Date | null;
      total: string;
      confirmedPaid: string;
    };
    const cents = (v: string) => Math.round(Number(v) * 100);
    const shape = (r: Raw) => ({
      id: r.id,
      status: r.status,
      total: cents(r.total),
      confirmedPaid: cents(r.confirmedPaid),
    });
    const postDelivery: readonly string[] = POST_DELIVERY_ORDER_STATUSES;
    const today = ((await prisma.$queryRaw(receivablesSql(tenantP))) as Raw[])
      // the historical body reads only delivered or issued no-order drafts (OTHER_DRAFT never was a receivable)
      .filter(
        (r) =>
          r.status !== "DRAFT" ||
          (r.orderStatus && postDelivery.includes(r.orderStatus)) ||
          (r.orderId === null && r.sentAt !== null),
      )
      .map(shape)
      .sort((x, y) => x.id.localeCompare(y.id));
    const hist = ((await prisma.$queryRaw(receivablesAtSql(tenantP, at, ZONE))) as Raw[])
      .map(shape)
      .sort((x, y) => x.id.localeCompare(y.id));
    expect(today.length).toBeGreaterThan(10); // the matrix is not vacuous
    expect(hist).toEqual(today);
    const sum = (rs: typeof today) => rs.reduce((s, r) => s + r.total - r.confirmedPaid, 0);
    expect(sum(hist)).toBe(sum(today));
  });

  it("W-3625: written off at a day is read from the ledger's events, not from today's status", async () => {
    const w = await makeTenant("w");
    const row = (number: string, status: InvoiceStatus, writeOffs: [number, Date | null][]) =>
      seedInvoice(w.tenantId, w.customerId, {
        number,
        status,
        total: 25,
        issueDate: day("2026-10-01"),
        dueDate: day("2026-11-30"),
        writtenOffAt: status === InvoiceStatus.WRITTEN_OFF ? inst("2026-11-20") : null,
        writeOffs,
      });
    const { SENT, WRITTEN_OFF } = InvoiceStatus;
    await row("W-BACK", SENT, [[25, inst("2026-10-20")], [-25, inst("2026-11-10")]]); // prettier-ignore
    await row("W-BACK-AT", SENT, [[25, inst("2026-10-20")], [-25, AT]]); // prettier-ignore
    await row("W-BACK-BEFORE", SENT, [[25, inst("2026-10-20")], [-25, JUST_BEFORE]]); // prettier-ignore
    await row("W-UNDATED", SENT, [[25, null], [-25, inst("2026-11-10")]]); // prettier-ignore
    await row("W-AGAIN", WRITTEN_OFF, [[25, inst("2026-10-05")], [-25, inst("2026-10-20")], [25, inst("2026-11-20")]]); // prettier-ignore
    const owedAt = async (at: Date) =>
      (
        await readReceivables(prisma, {
          tenantId: w.tenantId,
          now: new Date("2026-12-20T18:00:00.000Z"),
          zone: ZONE,
          tenantContext: null,
          at,
        })
      ).rows
        .map((r) => [...ids].find(([, id]) => id === r.invoiceId)![0])
        .sort();
    expect(await owedAt(AT)).toEqual(["W-AGAIN", "W-BACK-BEFORE"]);
    expect(await owedAt(startOfLocalDay("2026-11-16", ZONE))).toEqual([
      "W-AGAIN",
      "W-BACK",
      "W-BACK-AT",
      "W-BACK-BEFORE",
      "W-UNDATED",
    ]);
    expect(await owedAt(startOfLocalDay("2026-12-01", ZONE))).not.toContain("W-AGAIN");
  });

  it("T32: tenant B's rows never reach tenant A's historical read; B reads its own", async () => {
    const { rows } = await readA();
    const bIds = (
      await prisma.invoice.findMany({ where: { tenantId: tenantB }, select: { id: true } })
    ).map((r) => r.id);
    expect(bIds.length).toBeGreaterThan(0);
    expect(rows.filter((r) => bIds.includes(r.invoiceId))).toEqual([]);
    expect(rows.every((r) => [...ids.values()].includes(r.invoiceId))).toBe(true);
    // Asking tenant A for tenant B's customer reads nothing.
    expect((await readA({ customerIds: [customerB] })).rows).toEqual([]);
    // The fixture is live: tenant B's own historical read finds its invoice.
    const own = await readReceivables(prisma, {
      tenantId: tenantB,
      now: NOW,
      zone: ZONE,
      tenantContext: null,
      at: AT,
    });
    expect(own.rows.map((r) => [r.invoiceId, r.balance])).toEqual([[ids.get("B-1"), 70]]);
  });

  it("T32: an empty tenant throws before any SQL in historical mode", async () => {
    const spy = jest.spyOn(prisma, "$queryRaw");
    await expect(
      readReceivables(prisma, { tenantId: "", now: NOW, zone: ZONE, tenantContext: null, at: AT }),
    ).rejects.toThrow(/tenant id/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
