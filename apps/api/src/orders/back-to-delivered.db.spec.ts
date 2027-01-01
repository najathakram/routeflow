/**
 * W-3761: a Delivered order that was reopened goes back to Delivered as it was: one press, the old day, no customer message,
 * no credit check. The shelf and the invoice end as after an ordinary "Mark delivered".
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
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { InvoiceCustomerMove } from "../invoices/invoice-customer-move";
import { PickupCompleteService } from "./counter-sale/pickup-complete.service";
import { RoutesService } from "../routes/routes.service";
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
  /** What the real gateway sends, room by room. */
  const emits: Array<{ room: string; payload: any }> = [];
  const real = Object.assign(Object.create(RouteFlowGateway.prototype), {
    server: {
      to: (room: string) => ({
        emit: (_event: string, payload: any) => emits.push({ room, payload }),
      }),
    },
  });
  const statusChanged = jest.fn((...a: unknown[]) => real.emitOrderStatusChanged(...a));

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
  async function sell(
    o: { delivered?: boolean; orderDate?: string | null; pickup?: boolean } = {},
  ) {
    const { delivered = true, orderDate = "2026-12-01", pickup = false } = o;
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
        pickup ? { fulfillPath: "PICKUP" } : {},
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
    const invoices = await prisma.invoice.findMany({
      where,
      include: { items: true, customer: true },
      orderBy: { invoiceNumber: "asc" },
    });
    const product = await prisma.product.findUniqueOrThrow({ where: { id: s.a } });
    return {
      shelf: Number(product.currentStock),
      moves: await prisma.stockMovement.count({ where }),
      invoices: invoices.map((i: any) => ({
        ...{ no: i.invoiceNumber, status: i.status, total: Number(i.total) },
        customer: i.customer.businessName,
        lines: i.items.map((l: any) => [Number(l.qty), Number(l.unitPrice), Number(l.subtotal)]),
      })),
    };
  }
  const order = (s: Sale) => prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
  const day = async (s: Sale) => (await order(s)).deliveredAt?.toISOString() ?? null;
  const toCustomer = () => emits.filter((e) => e.room.includes(":customer:"));
  /** Push, mail or text, and an entry in the portal's bell (every event there that isn't marked silent). */
  const messages = () =>
    toCustomer().filter((e) => !e.payload.silent).length +
    orders.notifications.sendToCustomer.mock.calls.length +
    orders.messaging.notifyEvent.mock.calls.length;
  const quiet = () => {
    orders.notifications.sendToCustomer.mockClear();
    orders.messaging.notifyEvent.mockClear();
    statusChanged.mockClear();
    emits.length = 0;
  };
  const voidIt = async (s: Sale) => {
    const invoice = await prisma.invoice.findFirstOrThrow({
      where: { orderId: s.orderId, status: { not: "VOID" } },
    });
    await s.inRun(() => h.invoicesService.voidInvoice(invoice.id, s.admin as any));
  };

  /** Bills `qty` of the order's one line by hand. */
  const handBill = (s: Sale, qty: number) =>
    s.inRun(() =>
      h.invoicesService.createPartialFromOrder(s.orderId, {
        items: [{ orderItemId: s.lineId, qty }],
      } as any),
    );
  /** The order's void invoice, and so the order, goes to another shop. */
  const moveToSecondShop = async (s: Sale) => {
    const name = `second-${randomUUID()}`;
    const { tenantId } = s;
    const user = await prisma.user.create({
      data: { email: `${name}@example.invalid`, username: name, role: "CUSTOMER", tenantId },
    });
    const to = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Second Shop", contactName: "T", tenantId },
    });
    const bill = await prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId } });
    const mover = new InvoiceCustomerMove(
      prisma,
      { syncInvoiceCommissionSafe: async () => undefined } as never,
      { assertLinesSellable: async () => undefined } as never,
      { can: async () => false } as never,
      { assertAuthorizedOrThrow: async () => undefined } as never,
    );
    const expectedUpdatedAt = bill.updatedAt.toISOString();
    const dto = { customerId: to.id, expectedUpdatedAt, reason: "wrong shop" };
    await s.inRun(() => mover.move(bill.id, dto as never, s.admin as never));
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
    // The open portal page still hears of it and reads the order again.
    expect(toCustomer().map((e) => e.payload)).toMatchObject([
      { orderId: s.orderId, silent: true },
    ]);
  }, 60_000);

  it.each([
    ["sent", "SENT"],
    ["part paid", "PARTIAL"],
  ])(
    "an invoice that is %s is neither raised, re-sent nor made a second time",
    async (_name, status) => {
      const s = await sell();
      await prisma.invoice.updateMany({ where: { orderId: s.orderId }, data: { status } });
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

  it("two live invoices beside a void one: all three stay as they are", async () => {
    const s = await sell();
    await voidIt(s);
    for (const qty of [4, 6]) await handBill(s, qty);
    const before = await books(s);
    expect(before.invoices.map((i: any) => i.total).sort()).toEqual([200, 300, 500]);
    await s.reopen();
    await s.back();
    expect(await books(s)).toEqual(before);
  }, 60_000);

  const SEVEN = { qty: 7, correctDelivered: true };
  type Since = object | ((s: Sale) => Promise<unknown>) | null;
  it.each<[string, string, Since, number[], string?]>([
    ["void, then reopened, nothing changed", "before", null, [500]],
    ["void, then reopened, only a note", "before", { qty: 10, notes: "Back door" }, [500]],
    ["void, then reopened, new customer", "before", moveToSecondShop, [500], "Acme Second Shop"],
    [
      "void, then reopened, billed by hand and voided again",
      "before",
      async (s) => {
        await handBill(s, 10);
        await voidIt(s);
      },
      [500],
    ],
    ["void, then reopened, 4 billed by hand", "before", (s) => handBill(s, 4), [200, 300]],
    ["void, then reopened, 7 instead of 10", "before", SEVEN, [350]],
    ["void, then reopened, 12 instead of 10", "before", { qty: 12, correctDelivered: true }, [600]],
    ["void, then reopened, a price of 45.00", "before", { qty: 10, unitPrice: 45 }, [450]],
    ["reopened, 7 instead of 10, then void", "after", SEVEN, [350]],
    ["reopened, then void, nothing changed", "after", null, [500]],
    ["void, nobody wrote down when", "unknown", null, [500]],
  ])(
    "the goods are billed once, as after an ordinary Mark delivered (%s)",
    async (_name, when, change, totals, customer = "Acme Shop") => {
      const [s, twin] = [await sell(), await sell()];
      for (const x of [s, twin]) {
        if (when !== "after") await voidIt(x);
        await x.reopen();
        if (when === "unknown") await x.forget();
        if (typeof change === "function") await change(x);
        else if (change) await x.change(change);
        if (when === "after") await voidIt(x);
      }
      await twin.markDelivered();
      quiet();
      await s.back();
      await new Promise((r) => setTimeout(r, 50));
      const after = await books(s);
      const live = after.invoices.filter((i: any) => i.status !== "VOID");
      expect(live.map((i: any) => [i.total, i.customer])).toEqual(totals.map((t) => [t, customer]));
      expect(after).toEqual(await books(twin));
      expect(messages()).toBe(0);
    },
    90_000,
  );

  it("every invoice void, pressed by three people at once: one new draft, no error", async () => {
    const s = await sell();
    await voidIt(s);
    await s.reopen();
    await Promise.all([s.back(), s.back(), s.back()]);
    const { invoices } = await books(s);
    expect(invoices.map((i: any) => [i.status, i.total])).toEqual([
      ["VOID", 500],
      ["DRAFT", 500],
    ]);
  }, 60_000);

  // The page's EXEMPT row in restriction-warning-wiring.pins.test.ts rests on this.
  it("a selling rule that warns on every line is not asked on this press", async () => {
    const s = await sell();
    await voidIt(s);
    await s.reopen();
    const assertLinesSellable = jest.fn(async () => {
      throw new ConflictException({ code: "RESTRICTION_WARNING" });
    });
    const getPolicy = async () => ({ enabled: true, addressPrecedence: "BILLING_FIRST" });
    const services = [orders, h.invoicesService as any];
    const own = services.map((x) => x.sellingRestrictions);
    for (const x of services) x.sellingRestrictions = { getPolicy, assertLinesSellable };
    try {
      await s.back();
    } finally {
      services.forEach((x, i) => (x.sellingRestrictions = own[i]));
    }
    expect((await order(s)).status).toBe("DELIVERED");
    expect(assertLinesSellable).toHaveBeenCalledTimes(0);
  }, 60_000);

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
    expect(messages()).toBe(3); // push, mail and the portal's bell
  }, 60_000);

  it("refused at the door after the reopen, then Deliver again: the old day is over, not offered", async () => {
    const s = await sell();
    await s.reopen();
    await prisma.deliveryMutation.create({
      data: { tenantId: s.tenantId, orderId: s.orderId, orderItemId: s.lineId, type: "REFUSED" },
    });
    expect(await s.offer()).toBeNull();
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

  /** W-3828: 10 with the carrier since DAY; `bill` is the status of the invoice made before it left, or null for none. */
  const parcel = async (bill: string | null) => {
    const s = await sell({ delivered: false });
    if (bill)
      await prisma.invoice.updateMany({ where: { orderId: s.orderId }, data: { status: bill } });
    else {
      await prisma.invoice.deleteMany({ where: { orderId: s.orderId } });
      await prisma.orderItem.update({ where: { id: s.lineId }, data: { invoicedQty: 0 } });
    }
    await prisma.order.update({
      where: { id: s.orderId },
      data: { status: "OUT_FOR_DELIVERY", fulfillPath: "SHIP", shippedAt: DAY },
    });
    return s;
  };
  const dates = (s: Sale) =>
    prisma.invoice.findMany({
      where: { orderId: s.orderId },
      select: { issueDate: true, dueDate: true, sentAt: true, paidAt: true },
    });

  it.each([["SENT"], ["PAID"], [null]])(
    "W-3828: a parcel delivered on an earlier day, invoice %s: that day, no message, the books of Mark delivered",
    async (bill) => {
      const [s, twin] = [await parcel(bill), await parcel(bill)];
      const [before, datesBefore] = [await books(s), await dates(s)];
      await twin.markDelivered();
      quiet();
      const pressed = await Promise.all([1, 2].map(() => s.back({ deliveredOn: "2026-12-10" })));
      await new Promise((r) => setTimeout(r, 50));
      expect(pressed.map((o: any) => o.status)).toEqual(["DELIVERED", "DELIVERED"]);
      expect({ day: await day(s), messages: messages() }).toEqual({
        ...{ day: "2026-12-10T00:00:00.000Z", messages: 0 },
      });
      const after = await books(s);
      expect(after).toEqual(await books(twin));
      expect({ shelf: after.shelf, moves: after.moves }).toEqual({
        ...{ shelf: before.shelf, moves: before.moves },
      });
      expect(after.invoices).toHaveLength(1);
      if (bill) expect([after.invoices, await dates(s)]).toEqual([before.invoices, datesBefore]);
    },
    90_000,
  );

  /** W-3828: a pickup (or route) sale of 10 and 4 made on 2026-12-01 with no order date; nothing handed over yet. */
  const pickup = async (byRoute = false) => {
    const s = await sell({ delivered: false, orderDate: null, pickup: !byRoute });
    const make = (name: string) =>
      prisma.product.create({
        data: {
          ...{ name, sku: randomUUID().slice(0, 8), unit: "Each", tenantId: s.tenantId },
          ...{ pricePerUnit: 50, currentStock: 1000 },
        },
      });
    const [b, c] = [await make("Acme Tea"), await make("Acme Water")];
    const edit = (...items: object[]) =>
      s.inRun(() => orders.updateOrderItems(s.orderId, { items, replaceAll: false }, s.admin));
    const lines = (): Promise<any[]> =>
      prisma.orderItem.findMany({ where: { orderId: s.orderId }, orderBy: { position: "asc" } });
    await edit({ productId: b.id, qty: 4 });
    if ((await order(s)).status !== "CONFIRMED") await s.press({ status: "CONFIRMED" });
    // The one thing the door can't do: the order is weeks old.
    const createdAt = new Date("2026-12-01T15:00:00.000Z");
    await prisma.order.update({ where: { id: s.orderId }, data: { createdAt } });
    /** The hand-over at the counter. */
    const handOver = () =>
      s.inRun(() =>
        new PickupCompleteService(
          orders,
          h.invoicesService as any,
          prisma,
          { get: async () => ({ methods: ["PICKUP"], counter: "off" }) } as never,
          { emitRouteProgress: jest.fn() } as never,
        ).complete(s.orderId, {} as never, s.admin as never, `key-${s.orderId}`),
      );
    /** Reopened as before the reopen wrote the day down: a reopen today writes that record, so only that row is removed. */
    const reopenOld = async () => {
      await s.reopen();
      await s.forget();
    };
    const takeOff = async () =>
      (await lines()).map((l) => ({ id: l.id, action: "CANCEL", deliveredTo: 0 }));
    return { ...s, b, c, edit, lines, handOver, reopenOld, takeOff };
  };
  const counts = (lines: any[]) =>
    lines.map((l) => [l.status === "CANCELLED", Number(l.qty), Number(l.deliveredQty)]);
  const offered = { day: "2026-12-01", basis: "none", min: "2026-12-01" };

  /** Pressed on 2026-12-05: that day, no message, no goods moved, the books of an ordinary Mark delivered. */
  const pressQuietly = async (s: Sale, twin: Sale) => {
    const before = await books(s);
    await twin.markDelivered();
    quiet();
    await s.back({ deliveredOn: "2026-12-05" });
    await s.back({ deliveredOn: "2026-12-06" }); // a second press changes nothing
    await new Promise((r) => setTimeout(r, 50));
    expect({ day: await day(s), messages: messages() }).toEqual({
      ...{ day: "2026-12-05T00:00:00.000Z", messages: 0 },
    });
    const after = await books(s);
    expect(after).toEqual(await books(twin));
    expect([after.shelf, after.moves]).toEqual([before.shelf, before.moves]);
    return after;
  };

  it("W-3828: a pickup handed over, reopened, every line taken off and a new one added: offered, back quietly", async () => {
    const made = async () => {
      const s = await pickup();
      await s.handOver();
      await s.reopenOld();
      await s.edit(...(await s.takeOff()), { productId: s.c.id, qty: 6 });
      return s;
    };
    const [s, twin] = [await made(), await made()];
    expect(counts(await s.lines())).toEqual([
      [true, 0, 0],
      [true, 0, 0],
      [false, 6, 0],
    ]);
    expect(await s.offer()).toEqual({ ...offered, max: today() });
    const { invoices } = await pressQuietly(s, twin);
    expect(invoices.map((i: any) => i.total)).toEqual([300]);
  }, 120_000);

  it("W-3828: a counted part delivery, marked Delivered, reopened and replaced: not offered, not taken", async () => {
    const s = await pickup();
    const [a, b] = await s.lines();
    const deliveries = [
      { orderItemId: a.id, quantityDelivered: 4 },
      { orderItemId: b.id, quantityDelivered: 4 },
    ];
    await s.press({ status: "OUT_FOR_DELIVERY" });
    await s.press({ status: "PARTIALLY_DELIVERED", deliveries });
    await s.press({ status: "DELIVERED" });
    await s.reopenOld();
    await s.edit(...(await s.takeOff()), { productId: s.c.id, qty: 6 });
    expect(await s.offer()).toBeNull();
    await expect(s.back({ deliveredOn: "2026-12-05" })).rejects.toMatchObject({
      response: { code: "ORDER_CHANGED_DURING_EDIT" },
    });
  }, 90_000);

  /** Planned on a run, started, and every line refused at the door; then "Deliver again". */
  const refuseAtTheDoor = async (s: Awaited<ReturnType<typeof pickup>>) => {
    const { tenantId } = s;
    const none = new Proxy({}, { get: () => async () => undefined }) as never;
    const mode = { getEffectiveMode: async () => "unset" } as never;
    const routes = new RoutesService(
      ...([prisma, orders.gateway, none, none, h.invoicesService, none, none, mode] as const),
    );
    const { customerId } = await order(s);
    const route = await prisma.route.create({
      data: {
        name: "Acme route",
        tenantId,
        stops: { create: { customerId, stopNumber: 1, tenantId } },
      },
    });
    const scheduledDate = new Date().toISOString();
    const trip: any = await s.inRun(() =>
      routes.createRun({ routeId: route.id, scheduledDate } as never, s.admin as never),
    );
    const { routeRunStopId } = await order(s);
    expect(routeRunStopId).not.toBeNull();
    // The van leaves and arrives.
    const status = "IN_PROGRESS";
    await prisma.routeRun.update({
      where: { id: trip.id },
      data: { status, startedAt: new Date() },
    });
    await prisma.routeRunStop.update({ where: { id: routeRunStopId }, data: { status } });
    await prisma.order.update({ where: { id: s.orderId }, data: { status: "OUT_FOR_DELIVERY" } });
    const left = (await s.lines()).filter((l) => l.status !== "CANCELLED");
    const deliveries = left.map((l) => ({
      ...{ orderItemId: l.id, type: "REFUSED", quantityDelivered: 0 },
    }));
    await s.inRun(() =>
      routes.completeStop(trip.id, routeRunStopId, { deliveries } as never, s.admin as never),
    );
    expect((await order(s)).status).toBe("REFUSED");
    await s.press({ status: "CONFIRMED" });
    expect(await order(s)).toMatchObject({ status: "CONFIRMED", routeRunStopId: null });
  };

  it("W-3828: replaced, then refused at the door and Deliver again: the goods came back, not offered, not taken", async () => {
    const s = await pickup(true);
    await s.markDelivered();
    await s.reopenOld();
    await s.edit(...(await s.takeOff()), { productId: s.c.id, qty: 6 });
    expect(await s.offer()).toMatchObject(offered); // no refusal yet
    await refuseAtTheDoor(s);
    expect(counts(await s.lines())).toEqual([
      [true, 0, 0],
      [true, 0, 0],
      [false, 6, 0],
    ]);
    expect(await s.offer()).toBeNull();
    await expect(s.back({ deliveredOn: "2026-12-05" })).rejects.toMatchObject({
      response: { code: "ORDER_CHANGED_DURING_EDIT" },
    });
    expect((await order(s)).status).toBe("CONFIRMED");
  }, 90_000);

  it("W-3828: a refusal from before the lines were replaced takes nothing away: offered", async () => {
    const s = await pickup(true);
    await s.markDelivered();
    await s.reopenOld();
    await s.edit(...(await s.takeOff()), { productId: s.c.id, qty: 6 });
    // Written by hand: an order that was on a run takes no correction, so the doors can't make this order of events.
    const [{ id: orderItemId }] = await s.lines();
    await prisma.deliveryMutation.create({
      data: {
        ...{ tenantId: s.tenantId, orderId: s.orderId, orderItemId, type: "REFUSED" },
        ...{ quantityDelivered: 0, createdAt: new Date("2026-12-02T15:00:00.000Z") },
      },
    });
    expect(await s.offer()).toMatchObject(offered);
  }, 90_000);

  it("W-3828: the lines swapped on the invoice while still Delivered: the new line carries the count, so it is offered", async () => {
    const s = await pickup();
    await s.markDelivered();
    const bill = await prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId } });
    const swap = [
      { productId: s.c.id, description: "Acme Water", qty: 6, unitPrice: 50, discount: 0 },
    ];
    await s.inRun(() => h.invoicesService.update(bill.id, { items: swap } as any, s.admin as any));
    await s.reopenOld();
    // The one writer that leaves a count on a taken-off line; it stamps the line that took its place too.
    expect(counts(await s.lines())).toEqual([
      [true, 0, 10],
      [true, 0, 4],
      [false, 6, 6],
    ]);
    expect(await s.offer()).toEqual({ ...offered, max: today() });
  }, 90_000);

  it("a buyer gets the refusal they always got", async () => {
    const s = await sell();
    await s.reopen();
    await expect(s.back({}, s.buyer)).rejects.toMatchObject({ status: 403 });
    expect((await order(s)).status).toBe("CONFIRMED");
  }, 60_000);
});
