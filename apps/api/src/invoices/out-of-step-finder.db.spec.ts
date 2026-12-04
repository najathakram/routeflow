/**
 * B1659 PR-D (decision D-3), real Postgres: two throwaway `qa-*` tenants with the same stale shape (a DRAFT that bills
 * one line, and a delivered line on no invoice) and NO `line-left-off` audit row. Today's flag path cannot see it
 * (`invoicesNeedReview` is false and the audit-gated check needs the row); the finder reports it, in its own tenant
 * only, with ids, statuses and reasons and no name. Runs only under `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { invoicesNeedReview } from "./invoice-partition";
import { findOutOfStepOrders } from "./out-of-step-finder";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;
const NAME = "Out Of Step Shop";

describeDb("B1659 D-3: the out-of-step finder", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const tenants: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await (async () => {
        await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
        await prisma.invoice.deleteMany({ where: { tenantId } });
        await prisma.orderItem.deleteMany({ where: { order: { tenantId } } });
        await prisma.order.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
      })().catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  /** An order in `status` with one billed line and one delivered line on no invoice, in an existing tenant. */
  async function seedOrder(
    t: { tenantId: string; customerId: string; productId: string },
    status: string,
    tag: string,
  ) {
    const { tenantId } = t;
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: t.customerId,
        orderNumber: `ORD-${tag}`,
        status,
        subtotal: 40,
        total: 40,
      } as any,
    });
    const line = (qty: number, invoicedQty: number) =>
      prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: t.productId,
          qty,
          deliveredQty: qty,
          invoicedQty,
          unitPrice: 10,
          subtotal: qty * 10,
          status: "CONFIRMED",
          tenantId,
        } as any,
      });
    const billedLine = await line(2, 2);
    await line(2, 0); // delivered, on no invoice, and no stop audit row says so
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: t.customerId,
        orderId: order.id,
        invoiceNumber: `INV-${tag}`,
        status: "DRAFT",
        subtotal: 20,
        total: 20,
        dueDate: new Date(),
        items: {
          create: [
            {
              description: `${NAME} item`,
              productId: t.productId,
              orderItemId: billedLine.id,
              qty: 2,
              unitPrice: 10,
              subtotal: 20,
              tenantId,
            },
          ],
        },
      } as any,
    });
    return { orderId: order.id, invoiceId: invoice.id };
  }

  /** A fresh test tenant with a customer and a product, and one DELIVERED stale order (the billing moment). */
  async function seedStale() {
    seq += 1;
    const slug = assertTestTenant(`qa-b1659d-${RUN}-${seq}`, "out-of-step-finder.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: NAME } });
    tenants.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: NAME, contactName: NAME, tenantId } as any,
    });
    const product = await prisma.product.create({
      data: { name: `${NAME} item`, unit: "ea", pricePerUnit: 10, tenantId } as any,
    });
    const t = { tenantId, customerId: customer.id, productId: product.id };
    return { ...t, ...(await seedOrder(t, "DELIVERED", slug)), slug };
  }

  it("finds the order with no stop audit row, in its own tenant only", async () => {
    const a = await seedStale();
    const b = await seedStale();
    // Same lines, same tenant, but still OUT_FOR_DELIVERY: the remainder is a pending partial, not out of step (D-41d).
    const pending = await seedOrder(a, "OUT_FOR_DELIVERY", `${a.slug}-pending`);
    // Today's flag path is blind to it.
    expect(
      await tenantCtx.run(a.tenantId, () => invoicesNeedReview(prisma.forTenant(), a.orderId)),
    ).toBe(false);

    const out = await tenantCtx.run(a.tenantId, () =>
      findOutOfStepOrders(prisma.forTenant(), a.tenantId),
    );
    expect(out.found).toEqual([
      {
        orderId: a.orderId,
        orderStatus: "DELIVERED",
        high: true,
        reasons: ["DELIVERED_UNBILLED"],
        invoices: [{ id: a.invoiceId, status: "DRAFT" }],
      },
    ]);
    expect(JSON.stringify(out)).not.toContain(b.orderId);
    expect(JSON.stringify(out)).not.toContain(pending.orderId);
    expect(JSON.stringify(out)).not.toContain(NAME);
    // Read-only: nothing on either tenant changed.
    expect(
      await prisma.auditLog.count({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } }),
    ).toBe(0);
  });
});
