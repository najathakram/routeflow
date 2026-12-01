/**
 * IF-2a (PR 12) guards on the ORDER door, which PR 12 does not touch. Both cases must be green on master and stay
 * green after the build; a red on master is a HIGH bug (stop and report, decision record section 6).
 *  - "PAID order-linked invoice, order line cut 10 to 8": 409 ORDER_EDIT_WOULD_OVERPAY; the invoice, the order, its
 *    lines and the stock unchanged.
 *  - "PAID order-linked invoice, order line 10 to 13": restated in place (same invoice id and number), the payment
 *    row kept, status PARTIAL (today's ruled R1 behaviour).
 *
 * Both run the REAL invoice re-sync: the InvoicesService comes from the shared issued-edit harness (the module that
 * issued-edit.gate.db.spec.ts and the SA-681 spec build), and a REAL OrdersService is built over it via
 * `Object.create`, as w871-paid-sale-edits.db.spec.ts builds it (there with the re-sync stubbed).
 *
 * World: a named customer, a DELIVERED order of 10 x 10.00 = 100.00, billed by a PAID invoice with one CASH payment of
 * 100.00. The cut case is a route SHORT DROP of 8 of 10 (w871's `shortRouteDrop` shape), so the cut to 8 passes the
 * delivered floor and the overpay judge is the refuser. Tenants are throwaway `qa-if2a-door-<run>-<n>` slugs via
 * `assertTestTenant`; `afterAll` deletes exactly this run's tenants.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { describeDb } from "../common/testing/db-spec";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OrdersService } from "./orders.service";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
} from "../invoices/testing/issued-edit-db-harness";

describeDb("IF-2a guard: the order door on a PAID order-linked invoice - real Postgres", () => {
  const h = issuedEditDbHarness("if2a-door", "order-edit-door.guard.db.spec.ts", {
    extraCleanup: async (p, tenantId) => {
      const orderIds = (await p.order.findMany({ where: { tenantId }, select: { id: true } })).map(
        (x) => x.id,
      );
      await p.deliveryMutation.deleteMany({ where: { tenantId } });
      await p.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } });
      // the order points at its run stop: unlink before the route rows go
      await p.order.updateMany({
        where: { tenantId },
        data: { routeRunId: null, routeRunStopId: null },
      });
      await p.routeRunStop.deleteMany({ where: { tenantId } });
      await p.routeRun.deleteMany({ where: { tenantId } });
      await p.routeStop.deleteMany({ where: { tenantId } });
      await p.route.deleteMany({ where: { tenantId } });
      await p.driver.deleteMany({ where: { tenantId } });
      await p.stockMovement.deleteMany({ where: { tenantId } });
    },
  });
  let prisma: IssuedEditDbContext["prisma"];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a real OrdersService built without Nest DI
  let orders: any;

  beforeAll(() => {
    prisma = h.ctx.prisma;
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig: new SystemConfigService(
        prisma,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- no key material in a test
        new EncryptionService({ get: () => undefined } as any),
      ),
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx: h.ctx.tenantCtx,
      invoicesService: h.ctx.invoicesService, // the REAL re-sync
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
    });
  });

  /** A DELIVERED sale of 10 x 10.00 billed by a PAID invoice paid 100.00 in CASH; `shortDrop`: 8 of 10 delivered. */
  async function paidSale(label: string, opts: { shortDrop?: number } = {}) {
    const tenantId = await h.newTenant(label);
    const tag = `${h.runSuffix}-${label}`;
    const mk = (role: UserRole) =>
      prisma.user.create({
        data: {
          email: `${role}-${tag}@example.invalid`,
          username: `${role}-${tag}`,
          role,
          tenantId,
        },
      });
    const operatorUser = await mk(UserRole.OPERATOR);
    const customerUser = await mk(UserRole.CUSTOMER);
    const customer = await prisma.customer.create({
      data: {
        userId: customerUser.id,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const product = await prisma.product.create({
      data: {
        name: `cola ${tag}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
        tenantId,
      },
    });
    const o = await prisma.order.create({
      data: {
        customerId: customer.id,
        tenantId,
        status: "DELIVERED",
        subtotal: "100.00",
        total: "100.00",
        lineItems: {
          create: [
            {
              tenantId,
              productId: product.id,
              qty: 10,
              deliveredQty: opts.shortDrop ?? 10,
              invoicedQty: 10,
              unitPrice: "10.00",
              subtotal: "100.00",
            },
          ],
        },
      },
      include: { lineItems: true },
    });
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: o.id,
        invoiceNumber: `INV-IF2A-DOOR-${tag}`,
        status: "PAID",
        subtotal: "100.00",
        total: "100.00",
        items: {
          create: [
            {
              tenantId,
              orderItemId: o.lineItems[0].id,
              productId: product.id,
              description: "cola",
              qty: 10,
              unitPrice: "10.00",
              subtotal: "100.00",
              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- nested create shape
            } as any,
          ],
        },
      },
    });
    const pay = await prisma.invoicePayment.create({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- payment seed
      data: {
        tenantId,
        invoiceId: inv.id,
        amount: "100.00",
        method: "CASH",
        status: "PAID",
      } as any,
    });
    if (opts.shortDrop !== undefined)
      await shortRouteDrop(
        tenantId,
        tag,
        o.id,
        o.lineItems[0].id,
        product.id,
        customer.id,
        opts.shortDrop,
      );
    const operator = (): JwtPayload =>
      ({
        sub: operatorUser.id,
        username: operatorUser.username,
        role: "OPERATOR",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: label,
      }) as JwtPayload;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the order-edit DTO
    const edit = (dto: any) =>
      h.run(tenantId, () => orders.updateOrderItems(o.id, dto, operator()));
    return { tenantId, o, inv, pay, productId: product.id, edit };
  }

  /** w871's SHORT DROP shape: a COMPLETED run stop and one PARTIAL DeliveryMutation with quantityDelivered = d. */
  async function shortRouteDrop(
    tenantId: string,
    tag: string,
    orderId: string,
    lineId: string,
    productId: string,
    customerId: string,
    delivered: number,
  ) {
    const driverUser = await prisma.user.create({
      data: {
        email: `drv-${tag}@example.invalid`,
        username: `drv-${tag}`,
        role: "DRIVER",
        tenantId,
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- seed shapes as in w871
    const driver = await prisma.driver.create({ data: { userId: driverUser.id, tenantId } as any });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const route = await prisma.route.create({ data: { name: `door ${tag}`, tenantId } as any });
    const routeStop = await prisma.routeStop.create({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data: { tenantId, routeId: route.id, stopNumber: 1, customerId } as any,
    });
    const rr = await prisma.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-11-15T00:00:00.000Z"),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        status: "COMPLETED" as any,
        driverId: driver.id,
      },
    });
    const stop = await prisma.routeRunStop.create({
      data: {
        tenantId,
        routeRunId: rr.id,
        routeStopId: routeStop.id,
        stopNumber: 1,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        status: "COMPLETED" as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { routeRunId: rr.id, routeRunStopId: stop.id },
    });
    await prisma.deliveryMutation.create({
      data: {
        tenantId,
        orderId,
        orderItemId: lineId,
        productId,
        routeRunStopId: stop.id,
        driverId: driver.id,
        type: "PARTIAL",
        qty: String(delivered),
        quantityDelivered: String(delivered),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    });
  }

  const orderSnapshot = async (orderId: string) => ({
    header: await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true, status: true, deliveredAt: true },
    }),
    lines: await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } }),
  });
  const invoiceRow = (id: string) =>
    prisma.invoice.findUniqueOrThrow({
      where: { id },
      select: { total: true, updatedAt: true, status: true, paidAt: true, invoiceNumber: true },
    });
  const stockOf = async (id: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);

  it("PAID order-linked invoice, order line cut 10 to 8 (guard): 409 ORDER_EDIT_WOULD_OVERPAY, nothing written", async () => {
    const { o, inv, productId, edit } = await paidSale("cut", { shortDrop: 8 });
    const before = await orderSnapshot(o.id);
    const invBefore = await invoiceRow(inv.id);
    const stockBefore = await stockOf(productId);
    await expect(
      edit({ items: [{ id: o.lineItems[0].id, productId, qty: 8 }], replaceAll: false }),
    ).rejects.toMatchObject({ status: 409, response: { code: "ORDER_EDIT_WOULD_OVERPAY" } });
    expect(await orderSnapshot(o.id)).toEqual(before);
    expect(await invoiceRow(inv.id)).toEqual(invBefore);
    expect(await stockOf(productId)).toBe(stockBefore);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: inv.id } })).toBe(1);
  });

  it("PAID order-linked invoice, order line 10 to 13 (guard): restated in place, payment kept, PARTIAL", async () => {
    const { o, inv, pay, productId, edit } = await paidSale("raise");
    await edit({ items: [{ id: o.lineItems[0].id, productId, qty: 13 }], replaceAll: false });
    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: inv.id },
      include: { payments: true },
    });
    expect(after.invoiceNumber).toBe(inv.invoiceNumber); // in place: same id, same number
    expect(await prisma.invoice.count({ where: { orderId: o.id, status: { not: "VOID" } } })).toBe(
      1,
    );
    expect(Number(after.total)).toBe(130);
    expect(after.payments.map((p) => [p.id, Number(p.amount), p.status])).toEqual([
      [pay.id, 100, "PAID"],
    ]);
    expect(after.status).toBe("PARTIAL");
  });
});
