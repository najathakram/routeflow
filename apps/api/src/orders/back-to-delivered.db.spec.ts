/**
 * W-3761: a Delivered order that was reopened goes back to Delivered as it was: one press, the old day, no customer message,
 * no credit check. The shelf and the invoice move only when the order itself was changed, as "Mark delivered" moves them.
 * Real OrdersService and InvoicesService over Postgres, pressed through the controller's own status route.
 *
 * Test tenants only (qa-w3761-*); acme placeholders. Run via `npm run local:test:db`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { ConflictException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const run = randomUUID().slice(0, 8);
const DAY = new Date("2026-12-03T18:30:00.000Z");
const REOPENED = "order.delivery-reopened";
const today = () => new Date().toISOString().slice(0, 10);

describeDb("W-3761: a reopened order goes back to Delivered as it was", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let prisma: any;
  let orders: any;
  let door: any;
  const tenantIds: string[] = [];
  const statusChanged = jest.fn();

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    prisma = h.prisma;
    orders = h.orders;
    const wired = orders.gateway;
    orders.gateway = new Proxy(wired, {
      get: (t, k) => (k === "emitOrderStatusChanged" ? statusChanged : t[k]),
    });
    door = Object.assign(Object.create(OrdersController.prototype), { ordersService: orders });
  }, 120_000);
  afterEach(() => {
    delete orders.creditGate; // back to the prototype's own
  });
  afterAll(async () => {
    await deleteTestTenants(prisma, tenantIds);
    await prisma?.$disconnect();
  }, 120_000);

  /** 10 of A at 50.00, 1000 on the shelf before it: handed over on DAY, or only confirmed. */
  async function sell(o: { delivered?: boolean; orderDate?: string | null } = {}) {
    const { delivered = true, orderDate = "2026-12-01" } = o;
    const slug = assertTestTenant(
      `qa-w3761-${run}-${tenantIds.length + 1}`,
      "back-to-delivered.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `Acme ${slug}` } })).id;
    tenantIds.push(tenantId);
    const person = async (role: string) => {
      const name = `${role.toLowerCase()}-${slug}`;
      const u = await prisma.user.create({
        data: { email: `${name}@example.invalid`, username: name, role, tenantId },
      });
      return { sub: u.id, username: name, role, status: "ACTIVE", tenantId, tenantSlug: slug };
    };
    const admin = await person("TENANT_ADMIN");
    const buyer = await person("CUSTOMER");
    const customer = await prisma.customer.create({
      data: { userId: buyer.sub, businessName: "Acme Shop", contactName: "Tester", tenantId },
    });
    const a = (
      await prisma.product.create({
        data: {
          ...{ name: "Acme Soda", sku: randomUUID().slice(0, 8), unit: "Each", tenantId },
          ...{ pricePerUnit: 50, currentStock: 1000 },
        },
      })
    ).id as string;
    const inRun = <T>(fn: () => Promise<T>): Promise<T> => h.tenantCtx.run(tenantId, fn);
    const invoice: any = await inRun(() =>
      orders.createSale(
        {
          ...{ customerId: customer.id, items: [{ productId: a, qty: 10 }] },
          ...{ deliveredNow: delivered, ...(orderDate ? { orderDate } : {}) },
        },
        admin,
      ),
    );
    const orderId = invoice.orderId as string;
    const press = (body: object, user: any = admin) =>
      inRun<any>(() => door.changeStatus(orderId, body, user));
    if (delivered)
      await prisma.order.update({ where: { id: orderId }, data: { deliveredAt: DAY } });
    else await press({ status: "CONFIRMED" });
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });
    const s = {
      ...{ tenantId, orderId, a, admin, buyer, inRun, press, lineId: line.id as string },
      reopen: () => press({ status: "CONFIRMED", reason: "check a line" }),
      back: (more: object = {}, user: any = admin) =>
        press({ status: "DELIVERED", backToDelivered: true, ...more }, user),
      markDelivered: () => press({ status: "DELIVERED" }),
      /** As an order reopened before the reopen wrote the day down. */
      forget: () => prisma.auditLog.deleteMany({ where: { entityId: orderId, action: REOPENED } }),
      offer: async () =>
        (await inRun<any>(() => orders.findOne(orderId, admin))).backToDelivered as unknown,
      change: (u: object) =>
        inRun(() =>
          orders.updateOrderItems(
            orderId,
            { items: [{ id: line.id, action: "UPDATE", ...u }], replaceAll: false },
            admin,
          ),
        ),
    };
    return s;
  }
  type Sale = Awaited<ReturnType<typeof sell>>;

  /** Everything a customer or the books could see move. */
  async function books(s: Sale) {
    const where = { tenantId: s.tenantId };
    const invoices = await prisma.invoice.findMany({ where, include: { items: true } });
    const product = await prisma.product.findUniqueOrThrow({ where: { id: s.a } });
    return {
      shelf: Number(product.currentStock),
      moves: await prisma.stockMovement.count({ where }),
      invoices: invoices.map((i: any) => ({
        ...{ no: i.invoiceNumber, status: i.status, total: Number(i.total) },
        lines: i.items.map((l: any) => [Number(l.qty), Number(l.unitPrice), Number(l.subtotal)]),
      })),
    };
  }
  const order = (s: Sale) => prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
  const day = async (s: Sale) => (await order(s)).deliveredAt?.toISOString() ?? null;
  const messages = () =>
    orders.notifications.sendToCustomer.mock.calls.length +
    orders.messaging.notifyEvent.mock.calls.length;
  const quiet = () => {
    orders.notifications.sendToCustomer.mockClear();
    orders.messaging.notifyEvent.mockClear();
    statusChanged.mockClear();
  };

  it("nothing changed: the old day to the second, no message, shelf and invoice the same", async () => {
    const s = await sell();
    const before = await books(s);
    expect(before).toMatchObject({ shelf: 990, invoices: [{ total: 500 }] });
    await s.reopen();
    expect(await s.offer()).toMatchObject({ day: "2026-12-03", basis: "recorded" });
    quiet();
    await s.back();
    await new Promise((r) => setTimeout(r, 50)); // the messages are fire-and-forget
    expect({ status: (await order(s)).status, day: await day(s), messages: messages() }).toEqual({
      ...{ status: "DELIVERED", day: DAY.toISOString(), messages: 0 },
    });
    expect(await books(s)).toEqual(before);
  }, 60_000);

  it.each([
    ["sent", "SENT"],
    ["part paid", "PARTIAL"],
    ["voided", "VOID"],
  ])(
    "an invoice that is %s is neither raised, re-sent nor made a second time",
    async (_name, status) => {
      const s = await sell();
      const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId } });
      if (status === "VOID")
        await s.inRun(() => h.invoicesService.voidInvoice(invoice.id, s.admin as any));
      else await prisma.invoice.update({ where: { id: invoice.id }, data: { status } });
      const before = await books(s);
      await s.reopen();
      await s.back();
      expect(await day(s)).toBe(DAY.toISOString());
      expect(await books(s)).toEqual(before);
    },
    60_000,
  );

  it.each([
    ["7 instead of 10", { qty: 7, correctDelivered: true }, 993, 350],
    ["12 instead of 10", { qty: 12, correctDelivered: true }, 988, 600],
    ["a price of 45.00", { qty: 10, unitPrice: 45 }, 990, 450],
  ])(
    "changed since (%s): shelf and invoice end as after an ordinary Mark delivered, still no message",
    async (_name, change, shelf, total) => {
      const [s, twin] = [await sell(), await sell()];
      for (const x of [s, twin]) {
        await x.reopen();
        await x.change(change);
      }
      await twin.markDelivered();
      quiet();
      await s.back();
      await new Promise((r) => setTimeout(r, 50));
      expect({ day: await day(s), messages: messages() }).toEqual({
        ...{ day: DAY.toISOString(), messages: 0 },
      });
      const after = await books(s);
      expect(after).toEqual(await books(twin));
      expect(after.shelf).toBe(shelf);
      expect(after.invoices.reduce((t: number, i: any) => t + i.total, 0)).toBe(total);
    },
    90_000,
  );

  it("over the credit limit: it still goes back", async () => {
    const s = await sell();
    await s.reopen();
    orders.creditGate = async () => {
      throw new ConflictException({ code: "CREDIT_LIMIT_EXCEEDED" });
    };
    await s.back();
    expect(await day(s)).toBe(DAY.toISOString());
  }, 60_000);

  it("pressed twice, and by two people at once: one change, no error, nothing booked twice", async () => {
    const s = await sell();
    const before = await books(s);
    await s.reopen();
    quiet();
    const both = await Promise.all([s.back(), s.back()]);
    const again = await s.back();
    expect([...both, again].map((o: any) => o.status)).toEqual(Array(3).fill("DELIVERED"));
    expect(statusChanged).toHaveBeenCalledTimes(1);
    expect(await day(s)).toBe(DAY.toISOString());
    expect(await books(s)).toEqual(before);
  }, 60_000);

  it("pressed by mistake: Reopen undoes it, and the day is still there for the next press", async () => {
    const s = await sell();
    for (let i = 0; i < 2; i++) {
      await s.reopen();
      expect(await day(s)).toBeNull();
      await s.back();
      expect(await day(s)).toBe(DAY.toISOString());
    }
  }, 60_000);

  it("reopened before the day was written down: the order date, which the person can change", async () => {
    const s = await sell();
    await s.reopen();
    await s.forget();
    expect(await s.offer()).toEqual({
      ...{ day: "2026-12-01", basis: "orderDate", min: "2026-12-01", max: today() },
    });
    await s.back({ deliveredOn: "2026-12-02" });
    expect(await day(s)).toBe("2026-12-02T00:00:00.000Z");
  }, 60_000);

  it.each([
    ["before the order was made", "2026-11-20", () => "2026-12-01"],
    ["in the future", "2099-01-01", today],
    ["not sent", undefined, () => "2026-12-01"],
  ])(
    "a day %s is kept inside the order's own days, never refused",
    async (_name, deliveredOn, kept) => {
      const s = await sell();
      await s.reopen();
      await s.forget();
      await s.back({ deliveredOn });
      expect((await day(s))?.slice(0, 10)).toBe(kept());
    },
    60_000,
  );

  it("a recorded day is the day: another one sent with the press is not used", async () => {
    const s = await sell();
    await s.reopen();
    await s.back({ deliveredOn: "2026-12-05" });
    expect(await day(s)).toBe(DAY.toISOString());
  }, 60_000);

  it("no recorded day and no order date: the day the order was made, named as not recorded", async () => {
    const s = await sell({ orderDate: null });
    await s.reopen();
    await s.forget();
    expect(await s.offer()).toMatchObject({ day: today(), basis: "none" });
  }, 60_000);

  it("only confirmed, never delivered: not offered, not taken, and Mark delivered still tells the customer", async () => {
    const s = await sell({ delivered: false });
    expect(await s.offer()).toBeNull();
    await expect(s.back()).rejects.toMatchObject({
      response: { code: "ORDER_CHANGED_DURING_EDIT" },
    });
    expect((await order(s)).status).toBe("CONFIRMED");
    quiet();
    await s.markDelivered();
    await new Promise((r) => setTimeout(r, 50));
    expect(messages()).toBe(2);
  }, 60_000);

  it("a sale cancelled after its delivery starts afresh: not offered", async () => {
    const s = await sell();
    await s.reopen();
    await prisma.auditLog.create({
      data: {
        ...{ tenantId: s.tenantId, action: "order.cancelled" },
        ...{ entityType: "Order", entityId: s.orderId, createdAt: new Date(Date.now() + 1000) },
      },
    });
    expect(await s.offer()).toBeNull();
  }, 60_000);

  it.each(["CONFIRMED", "PARTIALLY_DELIVERED"])(
    "stepping down to %s writes the old day down, in the same transaction",
    async (toStatus) => {
      const s = await sell();
      await s.press({ status: toStatus, reason: "check a line" });
      const rows = await prisma.auditLog.findMany({
        where: { entityId: s.orderId, action: REOPENED },
      });
      expect(rows.map((r: any) => r.meta)).toEqual([{ deliveredAt: DAY.toISOString(), toStatus }]);
    },
    60_000,
  );

  it("a buyer gets the refusal they always got", async () => {
    const s = await sell();
    await s.reopen();
    await expect(s.back({}, s.buyer)).rejects.toMatchObject({ status: 403 });
    expect((await order(s)).status).toBe("CONFIRMED");
  }, 60_000);
});
