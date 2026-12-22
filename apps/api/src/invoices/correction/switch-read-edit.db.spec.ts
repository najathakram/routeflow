/**
 * W-2574, real Postgres: the order line save of a DELIVERED invoice-led sale while the cached switch read answers "off"
 * (what it answers after a failed read). The database decides: a failed read saves nothing, a stored "on" restates the
 * invoice, no row behaves as before.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2574-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../../orders/office-evidence-completion";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoice-led";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-2574: the line save and an unreadable invoice switch, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      const p = h.prisma;
      for (const model of [
        p.auditLog,
        p.stockMovement,
        p.deliveryMutation,
        p.invoiceItem,
        p.invoice,
        p.orderRevision,
        p.orderItem,
        p.order,
        p.customer,
        p.product,
        p.tenantFeatureConfig,
        p.systemConfig,
        p.user,
      ])
        // eslint-disable-next-line no-await-in-loop
        await (model as any).deleteMany(w).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A DELIVERED office sale of 10 x $5 with its SENT invoice and create stock rows. */
  async function seed() {
    const { prisma } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w2574-${RUN}-${seq}`, "switch-read-edit.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2574 ${slug}` } })).id;
    tenants.push(tenantId);
    const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    // the sale's admin may correct an issued invoice (IF-2a), so an invoice-led edit of a delivered line is allowed
    await prisma.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 100, tenantId },
    });
    const order = await prisma.order.create({
      data: { customerId: customer.id, status: "DELIVERED", subtotal: 50, total: 50, tenantId },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        status: "DELIVERED",
        qty: 10,
        deliveredQty: 10,
        invoicedQty: 10,
        unitPrice: 5,
        subtotal: 50,
      },
    });
    await prisma.deliveryMutation.create({
      data: {
        tenantId,
        orderId: order.id,
        orderItemId: line.id,
        productId: product.id,
        type: "DELIVERED",
        quantityDelivered: 10,
        note: OFFICE_MARKED_NOTE,
      },
    });
    await h.bookSale(tenantId, order.id, [{ productId: product.id, qty: 10 }]);
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W2574-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 50,
        total: 50,
        items: {
          create: [
            {
              tenantId,
              orderItemId: line.id,
              productId: product.id,
              description: product.name,
              qty: 10,
              unitPrice: 5,
              subtotal: 50,
            },
          ],
        },
      },
    });
    const state = async () => ({
      qty: Number((await prisma.orderItem.findUnique({ where: { id: line.id } }))!.qty),
      order: Number((await prisma.order.findUnique({ where: { id: order.id } }))!.total),
      invoice: Number((await prisma.invoice.findUnique({ where: { id: invoice.id } }))!.total),
      stockRows: await prisma.stockMovement.count({ where: { tenantId } }),
      stock: Number((await prisma.product.findUnique({ where: { id: product.id } }))!.currentStock),
      revisions: await prisma.orderRevision.count({ where: { tenantId } }),
    });
    /** The order page's save: raise the delivered line from 10 to 12 (`confirmed` = the admin's correction confirm). */
    const raise = (confirmed = false) =>
      h.tenantCtx.run(tenantId, () =>
        h.orders.updateOrderItems(
          order.id,
          {
            replaceAll: false,
            items: [{ id: line.id, qty: 12, ...(confirmed ? { correctDelivered: true } : {}) }],
          },
          { sub: admin, role: "TENANT_ADMIN", tenantId } as JwtPayload,
        ),
      );
    return { tenantId, state, raise };
  }

  const storeSwitch = (tenantId: string, mode: string) =>
    h.prisma.tenantFeatureConfig.create({
      data: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY, mode, reason: "test" },
    });

  it("a failed switch read refuses the save and nothing is written", async () => {
    const s = await seed();
    await storeSwitch(s.tenantId, "on");
    const before = await s.state();
    const read = jest
      .spyOn(h.prisma.tenantFeatureConfig, "findUnique")
      .mockRejectedValue(new Error("db down") as never);
    await expect(s.raise()).rejects.toMatchObject({
      status: 503,
      response: { code: "INVOICE_SWITCH_UNREADABLE" },
    });
    expect(read).toHaveBeenCalled();
    expect(await s.state()).toEqual(before);
  });

  it("stored on while the cached read said off: the invoice-led rules apply and the invoice follows", async () => {
    const s = await seed();
    await storeSwitch(s.tenantId, "on");
    const before = await s.state();
    await expect(s.raise()).rejects.toMatchObject({
      response: { code: "LINE_ALREADY_DELIVERED" }, // a delivered line needs the correction confirm
    });
    expect(await s.state()).toEqual(before);
    await s.raise(true);
    expect(await s.state()).toMatchObject({ qty: 12, order: 60, invoice: 60, stock: 88 });
  });

  it("no switch row: the save is taken as before", async () => {
    const s = await seed();
    await s.raise();
    expect(await s.state()).toMatchObject({ qty: 12, order: 60, invoice: 60 });
  });
});
