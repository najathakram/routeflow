/**
 * W-2168 PR A3 — the remainder-invoice dry run against real Postgres, on a throwaway qa-* tenant.
 *
 * World (every row carries a stop-less driver as the route evidence): a 10-piece line the route delivered 6 of, billed
 * 6 on the mirror and 4 on a remainder invoice. Listed: that remainder (4, $40.00); the same on an order on the PICKUP path and
 * one Complete at counter took off the run (both flagged); a boxed line (24 pieces, $60 billed, 12 delivered: $30.00, never qty x price);
 * a DRAFT remainder (a draft is live); a CANCELLED line (qty 0) a live invoice still bills, listed with its line status.
 * Not listed: billed = min(qty, delivered); a VOID remainder; delivered above qty billed at qty; an office-origin delivery;
 * an order that is not DELIVERED.
 *
 * Collected only by `jest.db.config.js`. `requireLocalDatabaseUrl()` refuses any non-local host.
 */
import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { findRemainderOverbills } from "./remainder-overbill-report";
import { readOnlyGuard } from "../common/testing/read-only-guard";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const T0 = Date.now() - 30 * DAY;

describeDb("W-2168 A3: remainder invoices dry run, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let tenantId = "";
  let customerId = "";
  let driverId = "";
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w2168-${RUN}`, "remainder-overbill-report.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W2168 ${slug}` } })).id;
    const mkUser = (role: "CUSTOMER" | "DRIVER") =>
      prisma.user.create({
        data: {
          email: `${role}-${RUN}@example.invalid`,
          username: `${role}-${RUN}`,
          role,
          tenantId,
        },
      });
    customerId = (
      await prisma.customer.create({
        data: {
          userId: (await mkUser("CUSTOMER")).id,
          businessName: "Acme A3",
          contactName: "A3",
          email: `ap-${RUN}@example.invalid`,
          tenantId,
        },
      })
    ).id;
    driverId = (
      await prisma.driver.create({ data: { userId: (await mkUser("DRIVER")).id, tenantId } })
    ).id;
  });

  afterAll(async () => {
    const where = { where: { tenantId } };
    for (const m of [
      prisma.auditLog,
      prisma.deliveryMutation,
      prisma.invoiceItem,
      prisma.invoice,
      prisma.orderItem,
      prisma.order,
      prisma.driver,
      prisma.customer,
      prisma.user,
    ] as Array<{ deleteMany: (a: unknown) => Promise<unknown> }>) {
      // eslint-disable-next-line no-await-in-loop
      await m.deleteMany(where).catch(() => undefined);
    }
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    await prisma?.$disconnect();
  });

  interface Inv {
    status?: "SENT" | "DRAFT" | "VOID";
    qty: number;
    subtotal: number;
  }
  interface World {
    status?: "DELIVERED" | "PENDING";
    fulfillPath?: "ROUTE" | "PICKUP";
    qty: number;
    lineStatus?: "CANCELLED";
    unitsPerBox?: number;
    delivered: number;
    office?: boolean;
    invoices: Inv[];
    claim?: boolean;
  }
  /** One order, one line, its delivery evidence and its invoices (oldest first). Returns the invoice numbers. */
  async function seed(w: World): Promise<{ orderId: string; numbers: string[] }> {
    seq += 1;
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId,
        orderNumber: `W2168-${RUN}-O${seq}`,
        status: w.status ?? "DELIVERED",
        fulfillPath: w.fulfillPath ?? "ROUTE",
      },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        name: "Acme widget",
        qty: w.qty,
        ...(w.lineStatus ? { status: w.lineStatus } : {}),
        unitPrice: 10,
        subtotal: w.qty * 10,
        unitsPerBox: w.unitsPerBox,
      },
    });
    await prisma.deliveryMutation.create({
      data: {
        tenantId,
        orderId: order.id,
        orderItemId: line.id,
        type: "DELIVERED",
        quantityDelivered: w.delivered,
        ...(w.office ? {} : { driverId }),
      },
    });
    if (w.claim) {
      await prisma.auditLog.create({
        data: {
          tenantId,
          action: AUDIT_ACTIONS.COUNTER_COMPLETE_TAKEN_OFF_RUN,
          entityType: "Order",
          entityId: order.id,
        },
      });
    }
    const numbers: string[] = [];
    for (const [i, inv] of w.invoices.entries()) {
      const invoiceNumber = `INV-${RUN}-${seq}-${i}`;
      numbers.push(invoiceNumber);
      // eslint-disable-next-line no-await-in-loop
      await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: order.id,
          invoiceNumber,
          status: inv.status ?? "SENT",
          subtotal: inv.subtotal,
          total: inv.subtotal,
          createdAt: new Date(T0 + seq * DAY + i * 1000),
          items: {
            create: {
              tenantId,
              orderItemId: line.id,
              description: "Acme widget",
              qty: inv.qty,
              unitPrice: 10,
              subtotal: inv.subtotal,
            } as Prisma.InvoiceItemUncheckedCreateWithoutInvoiceInput,
          },
        },
      });
    }
    return { orderId: order.id, numbers };
  }

  it("lists the remainder above what the route delivered, flags a pickup hand-over, prices a boxed line by its own subtotal, and skips every near-miss", async () => {
    const listed = await seed({
      qty: 10,
      delivered: 6,
      invoices: [
        { qty: 6, subtotal: 60 },
        { qty: 4, subtotal: 40 },
      ],
    });
    const pickupPath = await seed({
      qty: 10,
      delivered: 6,
      fulfillPath: "PICKUP",
      invoices: [
        { qty: 6, subtotal: 60 },
        { qty: 4, subtotal: 40 },
      ],
    });
    const handed = await seed({
      qty: 10,
      delivered: 6,
      claim: true, // Complete at counter took it off the run, whatever its path reads now
      invoices: [
        { qty: 6, subtotal: 60 },
        { qty: 4, subtotal: 40 },
      ],
    });
    const boxed = await seed({
      qty: 24,
      unitsPerBox: 12,
      delivered: 12,
      invoices: [{ qty: 24, subtotal: 60 }],
    });
    const draftRemainder = await seed({
      qty: 10,
      delivered: 6,
      invoices: [
        { qty: 6, subtotal: 60 },
        { qty: 4, subtotal: 40, status: "DRAFT" },
      ],
    });
    const cancelled = await seed({
      qty: 0,
      delivered: 0,
      lineStatus: "CANCELLED",
      invoices: [{ qty: 4, subtotal: 40 }],
    });
    const missed = [
      await seed({ qty: 10, delivered: 6, invoices: [{ qty: 6, subtotal: 60 }] }), // billed = min(qty, delivered)
      await seed({
        qty: 10,
        delivered: 6,
        invoices: [
          { qty: 6, subtotal: 60 },
          { qty: 4, subtotal: 40, status: "VOID" },
        ],
      }),
      await seed({ qty: 10, delivered: 12, invoices: [{ qty: 10, subtotal: 100 }] }), // min(qty, delivered) = qty
      await seed({ qty: 10, delivered: 6, office: true, invoices: [{ qty: 10, subtotal: 100 }] }), // not route-origin
      await seed({
        qty: 10,
        delivered: 6,
        status: "PENDING",
        invoices: [{ qty: 10, subtotal: 100 }],
      }),
    ];

    const { rows, reads } = await tenantCtx.run(tenantId, async () => {
      const guard = readOnlyGuard(prisma.forTenant());
      return { rows: await findRemainderOverbills(guard.db as never), reads: guard.reads() };
    });

    expect(reads).toBeGreaterThan(0); // the report performs no write: any write verb threw, and it did read
    expect(
      rows
        .map((r) => [
          r.invoiceNumber,
          r.extraQty,
          r.extraAmountBeforeTax,
          r.pickupHandOver,
          r.lineStatus,
        ])
        .sort(),
    ).toEqual(
      [
        [listed.numbers[1], 4, 40, false, "PENDING"],
        [pickupPath.numbers[1], 4, 40, true, "PENDING"],
        [handed.numbers[1], 4, 40, true, "PENDING"],
        [boxed.numbers[0], 12, 30, false, "PENDING"],
        [draftRemainder.numbers[1], 4, 40, false, "PENDING"],
        [cancelled.numbers[0], 4, 40, false, "CANCELLED"],
      ].sort(),
    );
    expect(rows).toHaveLength(6);
    for (const m of missed) expect(rows.some((r) => r.orderId === m.orderId)).toBe(false);
  });
});
