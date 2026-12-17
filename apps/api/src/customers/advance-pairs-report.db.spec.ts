/**
 * W-2158 PR B2 — the advance and post-delivery invoice dry run against real Postgres, on a throwaway qa-* tenant.
 *
 * World: one customer per case, each holding a $100 advance received on day 0 and one invoice on an order. Post-delivery is the
 * app's own set (POST_DELIVERY_ORDER_STATUSES: DELIVERED and REFUSED) asked of the order's status, never of a date.
 * Listed: a post-delivery SENT, PARTIAL (150 less 50 paid), OVERDUE, VIEWED and DRAFT invoice (HIGH: $100 due, close in
 * date); the pending-mirror DRAFT made at placement (day 0) and rebuilt at delivery (day 1); an invoice on a REFUSED order;
 * an invoice on a DELIVERED order with no deliveredAt (the app's rule is the status); an equal amount far apart (MEDIUM);
 * an unrelated larger amount far apart (LOW).
 * Not listed: a PAID, VOID or WRITTEN_OFF invoice, a DRAFT mirror on a PENDING order (not delivered yet), an advance whose
 * source payment is still a DRAFT (`filterAvailableAdvances`), an emptied advance.
 *
 * Collected only by `jest.db.config.js`. `requireLocalDatabaseUrl()` refuses any non-local host.
 */
import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { readOnlyGuard } from "../common/testing/read-only-guard";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { findAdvanceInvoicePairs } from "./advance-pairs-report";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const D0 = Date.now() - 200 * DAY; // the advance, and the delivery
const at = (days: number) => new Date(D0 + days * DAY);

describeDb("W-2158 B2: advance pairs dry run, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let tenantId = "";
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w2158-${RUN}`, "advance-pairs-report.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W2158 ${slug}` } })).id;
  });

  afterAll(async () => {
    const where = { where: { tenantId } };
    for (const m of [
      prisma.invoicePayment,
      prisma.advancePayment,
      prisma.invoiceItem,
      prisma.invoice,
      prisma.order,
      prisma.customer,
      prisma.user,
    ] as Array<{ deleteMany: (a: unknown) => Promise<unknown> }>) {
      // eslint-disable-next-line no-await-in-loop
      await m.deleteMany(where).catch(() => undefined);
    }
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    await prisma?.$disconnect();
  });

  interface Case {
    status: "DRAFT" | "SENT" | "VIEWED" | "PARTIAL" | "OVERDUE" | "PAID" | "VOID" | "WRITTEN_OFF";
    orderStatus?: "DELIVERED" | "REFUSED" | "PENDING";
    noDeliveredAt?: boolean;
    total?: number;
    paid?: number;
    invoiceDay?: number; // days after the advance
    advanceBalance?: number;
    pendingSource?: boolean;
  }
  /** One customer with an advance and one invoice on an order (DELIVERED on day 1 unless the case says otherwise). */
  async function seed(c: Case) {
    seq += 1;
    const user = await prisma.user.create({
      data: {
        email: `c${seq}-${RUN}@example.invalid`,
        username: `c${seq}-${RUN}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `Acme ${seq}`,
        contactName: "B2",
        email: `ap${seq}-${RUN}@example.invalid`,
        tenantId,
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `W2158-${RUN}-${seq}`,
        status: c.orderStatus ?? "DELIVERED",
        deliveredAt: c.noDeliveredAt || c.orderStatus === "PENDING" ? null : at(1),
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-${RUN}-${seq}`,
        status: c.status,
        subtotal: c.total ?? 100,
        total: c.total ?? 100,
        createdAt: at(c.invoiceDay ?? 2),
      },
    });
    if (c.paid) {
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: invoice.id, amount: c.paid, method: "CASH", status: "PAID" },
      });
    }
    let sourcePaymentId: string | undefined;
    if (c.pendingSource) {
      const host = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceNumber: `HOST-${RUN}-${seq}`,
          status: "PAID",
          subtotal: 100,
          total: 100,
        },
      });
      sourcePaymentId = (
        await prisma.invoicePayment.create({
          data: { tenantId, invoiceId: host.id, amount: 100, method: "CASH", status: "DRAFT" },
        })
      ).id;
    }
    await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId: customer.id,
        amount: 100,
        balance: c.advanceBalance ?? 100,
        method: "CASH",
        receivedAt: at(0),
        sourcePaymentId,
      },
    });
    return { customerId: customer.id, invoiceNumber: invoice.invoiceNumber };
  }

  it("pairs by customer, amount and date with a confidence, and skips every near-miss", async () => {
    const high = [
      await seed({ status: "SENT" }),
      await seed({ status: "PARTIAL", total: 150, paid: 50 }),
      await seed({ status: "OVERDUE" }),
      await seed({ status: "VIEWED" }),
      await seed({ status: "DRAFT" }),
      await seed({ status: "DRAFT", invoiceDay: 0 }), // made at placement, rebuilt at delivery (day 1)
      await seed({ status: "SENT", orderStatus: "REFUSED" }),
      await seed({ status: "SENT", noDeliveredAt: true }), // the status decides, not the date
    ];
    const medium = await seed({ status: "SENT", invoiceDay: 120 });
    const low = await seed({ status: "SENT", total: 400, invoiceDay: 120 });
    const missed = [
      await seed({ status: "PAID" }),
      await seed({ status: "VOID" }),
      await seed({ status: "WRITTEN_OFF" }),
      await seed({ status: "DRAFT", orderStatus: "PENDING" }), // a pending mirror: not delivered yet
      await seed({ status: "SENT", pendingSource: true }),
      await seed({ status: "SENT", advanceBalance: 0 }),
    ];

    const { pairs, reads } = await tenantCtx.run(tenantId, async () => {
      const guard = readOnlyGuard(prisma.forTenant());
      return { pairs: await findAdvanceInvoicePairs(guard.db as never), reads: guard.reads() };
    });

    expect(reads).toBeGreaterThan(0); // the report performs no write: any write verb threw, and it did read
    const by = (n: string) => pairs.find((p) => p.invoiceNumber === n);
    for (const h of high)
      expect(by(h.invoiceNumber)).toMatchObject({
        customerId: h.customerId,
        amountDue: 100,
        confidence: "HIGH",
      });
    expect(by(medium.invoiceNumber)?.confidence).toBe("MEDIUM");
    expect(by(low.invoiceNumber)?.confidence).toBe("LOW");
    expect(pairs).toHaveLength(10);
    for (const m of missed) expect(by(m.invoiceNumber)).toBeUndefined();
  });
});
