/**
 * W-1989 (W-1475 PR-A2): the activity statement on a real Postgres, through the real reader.
 *
 * The closing balance is the reader's own figure for the period's end (the one the as-of statement prints); the ledger's
 * events come from the invoices and their payments. The proof is that the two independent reads meet to the cent in every
 * window of fixture F1 (spec section 6, a Chicago tenant): opening + activity = closing = the as-of Balance due at the
 * window's end. A voided invoice and a payment with an undated void never appear. Nothing is written by the statement.
 *
 * Every tenant is a throwaway `qa-w1989-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy `acme` data.
 */
import { randomUUID } from "crypto";
import { InvoiceStatus, OrderStatus, type PaymentMethod, type PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildStatementView, type StatementView } from "./statement-view";
import { loadActivityInvoices } from "./customer-statement";
import { openBalancesByCustomer } from "./open-balances";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { createAdvanceInTx } from "./advance-balance-write";
import { StandalonePaymentWriter } from "../invoices/standalone-payment-writer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "statement-activity.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const ZONE = "America/Chicago";
/** Pinned (L-353): the tenant's day is 2026-12-01 in Chicago. */
const NOW = new Date("2026-12-01T18:00:00.000Z");
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
/** mid-afternoon Chicago on day `d` */
const inst = (d: string) => new Date(`${d}T20:00:00.000Z`);
const cents = (n: number) => Math.round(n * 100);

interface Pay {
  amount: number;
  status?: PaymentStatus;
  method?: PaymentMethod;
  paidAt: Date;
  settledAt?: Date;
  bouncedAt?: Date;
}
interface Who {
  tenantId: string;
  customerId: string;
}
interface Seed {
  n: string;
  total: number;
  issue: string;
  status?: InvoiceStatus;
  due?: string;
  writtenOffAt?: Date;
  paidAt?: Date;
  order?: OrderStatus;
  pays?: Pay[];
}

describeDb("activity statement (W-1989), real Postgres", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let tenantId = "";
  let customerId = "";
  const num = (n: string) => `${n}-${RUN}`;
  const allTenants = () => [tenantId, t2.tenantId, ...extraTenants].filter(Boolean);
  const extraTenants: string[] = [];

  /** a second throwaway tenant for the cases that would move F1's figures */
  let t2: Who = { tenantId: "", customerId: "" };
  const t1 = (): Who => ({ tenantId, customerId });

  async function newTenant(label: string): Promise<Who> {
    const slug = assertTestTenant(`qa-w1989-${label}-${RUN}`, FILE) as string;
    const tid = (await prisma.tenant.create({ data: { slug, name: `W1989 ${slug}` } })).id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId: tid },
    });
    const c = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Foods", contactName: "acme", tenantId: tid },
    });
    return { tenantId: tid, customerId: c.id };
  }

  async function seed(s: Seed, who: Who = t1()) {
    const { tenantId, customerId } = who;
    const orderId = s.order
      ? (
          await prisma.order.create({
            data: {
              tenantId,
              customerId,
              status: s.order,
              total: 0,
              orderNumber: `ORD-${num(s.n)}`,
            },
          })
        ).id
      : undefined;
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId,
        invoiceNumber: num(s.n),
        status: s.status ?? InvoiceStatus.SENT,
        subtotal: s.total,
        total: s.total,
        issueDate: day(s.issue),
        dueDate: day(s.due ?? "2026-12-31"),
        writtenOffAt: s.writtenOffAt ?? null,
        paidAt: s.paidAt ?? null,
      },
    });
    for (const p of s.pays ?? [])
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          amount: p.amount,
          method: p.method ?? "CHECK",
          status: p.status ?? "PAID",
          paidAt: p.paidAt,
          settledAt: p.settledAt ?? null,
          bouncedAt: p.bouncedAt ?? null,
        },
      });
  }

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w1989-${RUN}`, FILE) as string;
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W1989 ${slug}` } })).id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    customerId = (
      await prisma.customer.create({
        data: { userId: user.id, businessName: "Acme Foods", contactName: "acme", tenantId },
      })
    ).id;
    t2 = await newTenant("b");
    await seed({
      n: "INV-1",
      total: 100,
      issue: "2026-09-10",
      status: InvoiceStatus.PAID,
      pays: [
        { amount: 60, paidAt: inst("2026-10-20"), settledAt: inst("2026-10-22") },
        { amount: 40, paidAt: inst("2026-11-05") },
      ],
    });
    await seed({
      n: "INV-2",
      total: 200,
      issue: "2026-10-01",
      pays: [
        { amount: 25, method: "CREDIT_NOTE", paidAt: inst("2026-10-15") },
        { amount: 70, status: "VOID", paidAt: inst("2026-10-28"), bouncedAt: inst("2026-11-02") },
        // a void nobody dated: it never counted
        { amount: 33, status: "VOID", paidAt: inst("2026-10-29") },
      ],
    });
    await seed({ n: "INV-3", total: 0.1, issue: "2026-10-25" });
    await seed({ n: "INV-4", total: 0.2, issue: "2026-10-26" });
    await seed({
      n: "INV-5",
      total: 80,
      issue: "2026-08-01",
      status: InvoiceStatus.WRITTEN_OFF,
      writtenOffAt: inst("2026-11-10"),
    });
    await seed({ n: "INV-6", total: 50, issue: "2026-10-05", status: InvoiceStatus.VOID });
    await seed({
      n: "INV-7",
      total: 50,
      issue: "2026-11-20",
      status: InvoiceStatus.DRAFT,
      order: OrderStatus.DELIVERED,
    });
    await seed({
      n: "INV-8",
      total: 30,
      issue: "2026-10-03",
      status: InvoiceStatus.PAID,
      pays: [{ amount: 45, paidAt: inst("2026-10-04") }],
    });
  });

  afterAll(async () => {
    for (const tenantId of allTenants()) {
      await prisma.invoicePayment.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.advancePayment.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.order.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  const view = (
    opts: Record<string, string>,
    grouping: "status" | "aging" = "status",
    who: Who = t1(),
    zone = ZONE,
  ) =>
    ctx.run(who.tenantId, () =>
      buildStatementView(
        {
          db: prisma,
          tenantContext: { getOrNull: () => who.tenantId },
          activityInvoices: (id, toDay, current) =>
            loadActivityInvoices(prisma, id, toDay, current),
        },
        { ...who, zone, opts, grouping, now: NOW },
      ),
    ) as Promise<StatementView & { kind: "ACTIVITY"; ledger: any }>;
  const asOf = (d: string, who: Who = t1(), zone = ZONE) =>
    view({ asOf: d }, "status", who, zone) as unknown as Promise<{ totalDue: number }>;

  const foots = (l: any) =>
    cents(l.opening) +
      cents(l.charges) -
      cents(l.payments) -
      cents(l.credits) +
      cents(l.adjustments.returnedPayments) -
      cents(l.adjustments.writtenOff) +
      cents(l.adjustments.writeOffsTakenBack) +
      cents(l.adjustments.overpaid) ===
    cents(l.closing);

  it("October: opening + activity = closing = the as-of Balance due on 10-31, to the cent", async () => {
    const v = await view({ kind: "ACTIVITY", from: "2026-10-01", to: "2026-10-31" });
    expect(foots(v.ledger)).toBe(true);
    expect(v.ledger.closing).toBe(225.3);
    expect(v.ledger.closing).toBe((await asOf("2026-10-31")).totalDue);
    expect(v.totalDue).toBe(225.3);
    // 45.00 paid on a 30.00 invoice: the 15.00 excess is its own line, so the clamped invoice reconciles
    expect(v.ledger.adjustments.overpaid).toBe(15);
    // the bounce is in November, the 70.00 still counts on 10-31
    expect(v.ledger.adjustments.returnedPayments).toBe(0);
    expect(v.ledger.credits).toBe(25);
  });

  it("November: the returned payment and the write-off are named lines, and the window ties out", async () => {
    const v = await view({ kind: "ACTIVITY", from: "2026-11-01", to: "2026-11-30" });
    expect(foots(v.ledger)).toBe(true);
    expect(v.ledger.opening).toBe(225.3);
    expect(v.ledger).toMatchObject({ payments: 40, closing: 225.3 });
    expect(v.ledger.adjustments).toMatchObject({ returnedPayments: 70, writtenOff: 80 });
    expect(v.ledger.closing).toBe((await asOf("2026-11-30")).totalDue);
  });

  it("a voided invoice and an undated void payment appear on no line", async () => {
    const v = await view({ kind: "ACTIVITY", from: "2026-08-01", to: "2026-11-30" });
    expect(v.ledger.lines.some((l: any) => l.invoiceNumber === num("INV-6"))).toBe(false);
    expect(foots(v.ledger)).toBe(true);
    // 33.00 was never counted: no 33.00 payment line
    expect(v.ledger.lines.some((l: any) => l.kind === "payment" && l.amount === 33)).toBe(false);
  });

  it("a window spanning the whole history ties out, and settled invoices of the period form the Paid section", async () => {
    const v = await view({ kind: "ACTIVITY", from: "2026-09-01", to: "2026-11-30" });
    expect(foots(v.ledger)).toBe(true);
    expect(v.ledger.closing).toBe(v.totalDue);
    const paid = v.sections.find((s) => s.key === "paid");
    expect(paid?.rows.map((r) => r.invoiceNumber)).toEqual(
      expect.arrayContaining([num("INV-1"), num("INV-8")]),
    );
    expect(paid?.totals.remaining).toBe(0);
  });

  it("an empty window (no activity) keeps the opening as the closing", async () => {
    const v = await view({ kind: "ACTIVITY", from: "2026-11-30", to: "2026-11-30" });
    expect(v.ledger.lines).toEqual([]);
    expect(v.ledger.opening).toBe(v.ledger.closing);
    expect(v.ledger.closing).toBe(225.3);
  });

  it("every window of F1 foots and meets the as-of statement at its end (status and aging groupings)", async () => {
    const days = [
      "2026-08-15",
      "2026-10-03",
      "2026-10-22",
      "2026-11-02",
      "2026-11-10",
      "2026-11-30",
    ];
    for (const from of days)
      for (const to of days.filter((d) => d >= from)) {
        const v = await view(
          { kind: "ACTIVITY", from, to },
          from < "2026-10-22" ? "status" : "aging",
        );
        expect(foots(v.ledger)).toBe(true);
        expect(v.ledger.closing).toBe((await asOf(to)).totalDue);
      }
  });

  it("a window that ends today reads today's body and still ties out", async () => {
    const v = await view({ kind: "ACTIVITY", from: "2026-11-01" });
    expect(v.to).toBe("2026-12-01");
    expect(foots(v.ledger)).toBe(true);
    expect(v.ledger.closing).toBe((await asOf("2026-12-01")).totalDue);
  });

  // ---- fix round 1 (R-3291, R-3290): cases that would move F1's figures run on the second tenant ----
  describe("on a fresh customer", () => {
    // the statement is a read: each case clears its own invoices first
    const clear = async () => {
      await prisma.invoicePayment.deleteMany({ where: { tenantId: t2.tenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId: t2.tenantId } });
    };
    const lineOf = (v: { ledger: any }, n: string) =>
      v.ledger.lines.filter((l: any) => l.invoiceNumber === num(n));

    it("an open invoice dated after today is placed on the last day of a period that ends today (R-3291)", async () => {
      await clear();
      await seed({ n: "A", total: 100, issue: "2026-11-10" }, t2);
      await seed({ n: "FUT", total: 40, issue: "2026-12-05" }, t2);
      const v = await view({ kind: "ACTIVITY", from: "2026-11-01" }, "status", t2);
      expect(v.to).toBe("2026-12-01");
      expect(foots(v.ledger)).toBe(true);
      expect(v.ledger.closing).toBe(140);
      expect(v.ledger.closing).toBe((await asOf("2026-12-01", t2)).totalDue);
      expect(lineOf(v, "FUT")).toEqual([
        expect.objectContaining({ kind: "invoice", amount: 40, day: "2026-12-01" }),
      ]);
      // a period that ended earlier never sees it
      const past = await view(
        { kind: "ACTIVITY", from: "2026-11-01", to: "2026-11-30" },
        "status",
        t2,
      );
      expect(lineOf(past, "FUT")).toEqual([]);
      expect(past.ledger.closing).toBe((await asOf("2026-11-30", t2)).totalDue);
    });

    it("a deposit collected and voided before the invoice's issue date lands its three lines on the issue day (R-614)", async () => {
      await clear();
      await seed(
        {
          n: "V",
          total: 100,
          issue: "2026-11-05",
          pays: [
            {
              amount: 50,
              status: "VOID",
              paidAt: inst("2026-10-20"),
              bouncedAt: inst("2026-10-25"),
            },
          ],
        },
        t2,
      );
      const v = await view(
        { kind: "ACTIVITY", from: "2026-11-01", to: "2026-11-30" },
        "status",
        t2,
      );
      expect(foots(v.ledger)).toBe(true);
      expect(v.ledger.opening).toBe(0);
      expect(v.ledger.opening).toBe((await asOf("2026-10-31", t2)).totalDue);
      expect(
        lineOf(v, "V")
          .map((l: any) => [l.kind, l.amount, l.day])
          .sort(),
      ).toEqual([
        ["invoice", 100, "2026-11-05"],
        ["payment", 50, "2026-11-05"],
        ["returned_payment", 50, "2026-11-05"],
      ]);
      expect(v.ledger.closing).toBe(100);
      expect(v.ledger.closing).toBe((await asOf("2026-11-30", t2)).totalDue);
    });

    it("a payment voided exactly at the local midnight that starts the period is returned on that first day (S1b)", async () => {
      await clear();
      await seed(
        {
          n: "M",
          total: 100,
          issue: "2026-10-10",
          pays: [
            {
              amount: 100,
              status: "VOID",
              paidAt: inst("2026-10-20"),
              bouncedAt: new Date("2026-11-01T05:00:00.000Z"), // Chicago midnight: DST ends at 02:00 local that day, so UTC-5
            },
          ],
        },
        t2,
      );
      const v = await view(
        { kind: "ACTIVITY", from: "2026-11-01", to: "2026-11-30" },
        "status",
        t2,
      );
      expect(foots(v.ledger)).toBe(true);
      expect(v.ledger.opening).toBe((await asOf("2026-10-31", t2)).totalDue);
      expect(v.ledger.opening).toBe(0);
      expect(lineOf(v, "M")).toEqual([
        expect.objectContaining({ kind: "returned_payment", amount: 100, day: "2026-11-01" }),
      ]);
      expect(v.ledger.closing).toBe(100);
    });

    it("an invoice marked PAID whose confirmed payments fall short: a period ending today answers, as the reader does", async () => {
      await clear();
      await seed(
        {
          n: "P",
          total: 100,
          issue: "2026-10-10",
          status: InvoiceStatus.PAID,
          pays: [{ amount: 60, paidAt: inst("2026-10-20") }],
        },
        t2,
      );
      for (const from of ["2026-10-01", "2026-11-01", "2026-12-01"]) {
        const v = await view({ kind: "ACTIVITY", from }, "status", t2);
        expect(foots(v.ledger)).toBe(true);
        expect(v.ledger.closing).toBe((await asOf("2026-12-01", t2)).totalDue);
      }
    });

    it("W-2099: the statement walk and the reader settle a PAID invoice on the same day (post-dated, stale, no paidAt, import), in both zones", async () => {
      const shapes: Seed[] = [
        // a payment settled after paidAt (post-dated settledAt)
        {
          n: "POST",
          total: 100,
          issue: "2026-10-10",
          paidAt: day("2026-11-15"),
          pays: [{ amount: 60, paidAt: inst("2026-10-20"), settledAt: day("2026-11-20") }],
        },
        // a stale paidAt, re-paid later
        {
          n: "STALE",
          total: 100,
          issue: "2026-10-10",
          paidAt: day("2026-10-12"),
          pays: [{ amount: 100, paidAt: inst("2026-11-18") }],
        },
        // no paidAt: the last payment's day
        {
          n: "NOPAIDAT",
          total: 100,
          issue: "2026-10-10",
          pays: [{ amount: 60, paidAt: inst("2026-11-08") }],
        },
        // import: the payment is collected after paidAt; a marked-paid invoice with no payment at all
        {
          n: "IMPORT",
          total: 100,
          issue: "2026-10-10",
          paidAt: day("2026-11-15"),
          pays: [{ amount: 100, paidAt: inst("2026-11-28") }],
        },
        { n: "MARKED", total: 25, issue: "2026-10-10", paidAt: day("2026-11-12") },
      ];
      for (const zone of ["America/New_York", ZONE]) {
        await clear();
        for (const s of shapes) await seed({ ...s, status: InvoiceStatus.PAID }, t2);
        const days = ["2026-11-01", "2026-11-12", "2026-11-15", "2026-11-18", "2026-11-30"];
        for (const from of days)
          for (const to of days.filter((d) => d >= from)) {
            const v = await view({ kind: "ACTIVITY", from, to }, "status", t2, zone);
            expect(foots(v.ledger)).toBe(true);
            expect(v.ledger.closing).toBe((await asOf(to, t2, zone)).totalDue);
          }
        const today = await view({ kind: "ACTIVITY", from: "2026-11-01" }, "status", t2, zone);
        expect(today.ledger.closing).toBe(0);
        expect(today.ledger.lines.some((l: any) => l.day === "2026-12-01")).toBe(false);
      }
    });

    it("the rebuilt opening must equal the reader's own balance at the period's start, else a coded 500", async () => {
      await clear();
      await seed({ n: "O", total: 100, issue: "2026-10-10" }, t2);
      const v = await view(
        { kind: "ACTIVITY", from: "2026-11-01", to: "2026-11-30" },
        "status",
        t2,
      );
      expect(v.ledger.opening).toBe((await asOf("2026-10-31", t2)).totalDue);
    });
  });

  describe("W-3876: a customer in credit still gets a period statement", () => {
    const period = async (who: Who, from: string, to?: string) => {
      const v = await view({ kind: "ACTIVITY", from, ...(to ? { to } : {}) }, "status", who);
      expect(foots(v.ledger)).toBe(true);
      return v.ledger;
    };
    const fresh = async (label: string) => {
      const who = await newTenant(label);
      extraTenants.push(who.tenantId);
      return who;
    };
    const owedOnCustomerPage = (who: Who) =>
      ctx.run(
        who.tenantId,
        async () =>
          (await openBalancesByCustomer(prisma, [who.customerId], NOW)).get(who.customerId) ?? 0,
      );

    it("overpaid through the real payment writer, plus an advance and a legacy overpaid invoice", async () => {
      const who = await fresh("credit");
      await seed({ n: "A", total: 100, issue: "2026-10-10" }, who);
      await seed({ n: "OVER", total: 50, issue: "2026-10-12" }, who);
      const idOf = async (n: string) =>
        (await prisma.invoice.findFirstOrThrow({ where: { invoiceNumber: num(n) } })).id;
      const writer = new StandalonePaymentWriter(
        prisma,
        new Proxy({}, { get: () => async () => undefined }) as never,
        async () => ({ tenantShort: RUN, start: next++ }),
      );
      let next = 1;
      const pay = async (n: string, total: number, allocated: number, seenBalance: number) =>
        writer.writeStandalonePayment(
          {
            customerId: who.customerId,
            totalAmount: total,
            method: "CASH",
            paidAt: "2026-10-20",
            allocations: [{ invoiceId: await idOf(n), amount: allocated, seenBalance }],
          } as never,
          { by: TEST_RECORDER, source: "STAFF_ALLOCATION", allocationCheck: "SEEN_MATCHES" },
        );
      await ctx.run(who.tenantId, async () => {
        await pay("A", 150, 100, 100); // 50.00 above the invoice becomes the customer's credit
        await pay("OVER", 80, 80, 50); // 80.00 put on a 50.00 invoice on purpose
        // a plain advance, never applied
        await prisma.tenantTransaction((tx) =>
          createAdvanceInTx(
            tx,
            {
              tenantId: who.tenantId,
              customerId: who.customerId,
              amount: 40,
              balance: 40,
              method: "CASH",
              receivedAt: inst("2026-10-25"),
            } as never,
            TEST_RECORDER,
            { refs: [] },
          ),
        );
      });
      const held = await prisma.advancePayment.findMany({ where: { tenantId: who.tenantId } });
      expect(held.map((h) => Number(h.balance)).sort()).toEqual([40, 50]);
      await seed({ n: "B", total: 30, issue: "2026-11-10" }, who);
      await seed(
        {
          n: "C",
          total: 20,
          issue: "2026-11-12",
          pays: [{ amount: 20, method: "ADVANCE", paidAt: inst("2026-11-12") }],
        },
        who,
      );

      const after = await period(who, "2026-11-01");
      expect([after.opening, after.closing]).toEqual([0, 30]);
      const including = await period(who, "2026-10-01");
      expect([including.opening, including.closing]).toEqual([0, 30]);
      expect(including.adjustments.overpaid).toBe(30);
      expect(await owedOnCustomerPage(who)).toBe(30);
    });

    it("a credit-only invoice (total below zero) is left out, as the reader and the balance leave it", async () => {
      const who = await fresh("neg");
      await seed({ n: "CREDIT", total: -10.85, issue: "2026-10-10" }, who);
      await seed({ n: "OWE", total: 30, issue: "2026-11-10" }, who);
      for (const from of ["2026-10-01", "2026-11-01"]) {
        const l = await period(who, from);
        expect([l.opening, l.closing, l.lines.length]).toEqual([0, 30, 1]);
      }
      expect(await owedOnCustomerPage(who)).toBe(30);
    });
  });
});
