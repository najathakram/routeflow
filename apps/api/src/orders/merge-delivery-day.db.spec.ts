/**
 * W-3576 / W-3578 (owner Q57): one day rule at every door that makes one order of two. RouteFlow joins a customer's waiting
 * orders only when they are for the same day (no day goes with today's); a person's Merge joins any day and sets the typed
 * one. Real Postgres, the real standing-order run, hourly look, buyer's cart and staff's window, each on the real lock. The clock stands at Friday, Jan 1, 2027, 12 AM in Los Angeles.
 *
 * Runs only under `npm run local:test:db`, on one throwaway `qa-w3576-<run>` tenant (assertTestTenant); afterAll deletes
 * exactly the rows this run created.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { ConflictException, Logger } from "@nestjs/common";
import { PrismaClient, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { BUYER_LINE_QTY_MAX } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
import { BuyerController } from "../buyer/buyer.controller";
import { PolicyService } from "../policy/policy.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { AuthorizationOverridesService } from "../authorizations/authorization-overrides.service";
import { OrdersController } from "./orders.controller";
import { OrderTemplatesService } from "../order-templates/order-templates.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FRIDAY = "2027-01-01";
const MONDAY = "2027-01-04";
const FRIDAY_12AM = "2027-01-01T08:00:00.000Z";
const MONDAY_12AM = "2027-01-04T08:00:00.000Z";
const CART = 3; // pieces in the customer's own order, sold at 10.00
const AUTO = 5; // pieces in the standing order, sold at 12.00

describeDb("W-3576: waiting orders are joined by delivery day, real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let templates: OrderTemplatesService;
  let buyerDoor: any;
  let staffDoor: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w3576-${run}`, "merge-delivery-day.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let productId = "";
  let otherId = ""; // a second product, 10.00 a piece
  let operator: any;
  let buyerId = "";

  const at = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
    });
  const as = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const price = (pricePerUnit: number) =>
    raw.product.update({ where: { id: productId }, data: { pricePerUnit } });
  /** The customer's own waiting order, placed a minute before the clock, at 10.00 a piece. */
  async function waiting(day: string | null, qty = CART, each = 10, of = productId) {
    const now = new Date();
    await price(each);
    const dto = {
      customerId,
      items: [{ productId: of, qty }],
      requestedDeliveryDate: day ?? undefined,
    };
    const { id } = await as<any>(() => orders.create(dto, operator, { skipAutoMerge: true }));
    const updatedAt = new Date(now.getTime() - 60_000);
    await raw.order.update({ where: { id }, data: { skipAutoMerge: false, updatedAt } });
    await price(12);
    return id as string;
  }
  const standingRun = () => templates.generateDailyOrders();
  const hourlyLook = () => orders.sweepAllPendingOrders();
  /** Every order of the customer by day: [day, pieces, total]. */
  const book = async () =>
    (
      await raw.order.findMany({
        where: { tenantId },
        include: { lineItems: true },
        orderBy: { requestedDeliveryDate: "asc" },
      })
    ).map((o) => [
      o.requestedDeliveryDate?.toISOString().slice(0, 10) ?? null,
      o.lineItems.reduce((s, l) => s + Number(l.qty), 0),
      Number(o.total),
    ]);
  const stock = async () =>
    Number((await raw.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const APART = [
    [FRIDAY, AUTO, 60],
    [MONDAY, CART, 30],
  ];

  /** Friday's order as the doors meet it: 5 pieces, 60.00; the next one is sold at 10.00 a piece. */
  async function fridayWaits(day: string | null = FRIDAY) {
    const id = await waiting(day, AUTO, 12);
    await price(10);
    return id;
  }
  const items = () => [{ productId, qty: CART }];
  /** The buyer's cart: 3 pieces for `day`. */
  const cart = (day?: string, key?: string, more = {}) =>
    as<any>(() =>
      buyerDoor.createOrder(
        { items: items(), requestedDeliveryDate: day, ...more },
        { customerId, tenantId, tenantSlug: slug, userId: buyerId, customer: { id: customerId } },
        key,
      ),
    );
  /** Staff's new order: 3 pieces for `day`; without a choice the server asks (409). */
  const staff = (day?: string, mergeChoice?: "merge" | "separate", key?: string, more = {}) =>
    as<any>(() =>
      staffDoor.create(
        { customerId, items: items(), requestedDeliveryDate: day, mergeChoice, ...more },
        operator,
        key,
      ),
    );
  const refusal = (p: Promise<any>) => p.then(() => null).catch((e) => e?.response ?? e);
  async function onRoute(id: string, day: string) {
    const route = await raw.route.create({ data: { tenantId, name: `r ${randomUUID()}` } });
    const data = { tenantId, routeId: route.id, scheduledDate: new Date(day) };
    const { id: routeRunId } = await raw.routeRun.create({ data });
    await raw.order.update({ where: { id }, data: { routeRunId } });
  }

  async function wipe() {
    const where = { where: { tenantId } };
    await raw.regulatedSalesLedger.deleteMany(where);
    await raw.regulatedFiling.deleteMany(where);
    await raw.orderRevision.deleteMany(where);
    await raw.auditLog.deleteMany(where);
    await raw.stockMovement.deleteMany({ where: { productId: { in: [productId, otherId] } } });
    await raw.orderItem.deleteMany(where);
    await raw.order.deleteMany(where);
    await raw.idempotencyKey.deleteMany({ where: { response: { contains: tenantId } } }); // the run's own keys
    await raw.routeRun.deleteMany(where);
    await raw.route.deleteMany(where);
    await raw.authorizationOverride.deleteMany(where);
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await raw.tenant.create({ data: { slug, name: slug, status: "ACTIVE" } })).id;
    await raw.tenantConfig.create({ data: { tenantId, timezone: "America/Los_Angeles" } });
    // The run and the hourly look list tenants / orders of the whole database: narrow both to this tenant.
    const only = new Proxy(prisma, {
      get(target, key) {
        if (key === "tenant") return { findMany: async () => [{ id: tenantId, status: "ACTIVE" }] };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PrismaService;
    orders = buildDbOrdersService(only, tenantCtx);
    templates = new OrderTemplatesService(
      only,
      tenantCtx,
      orders,
      { checkAuthorized: async () => ({ blocked: [] }) } as any,
      { sendToCustomer: async () => undefined } as any,
      { get: async () => "0" } as any, // settings.taxRate: 0% keeps the sums plain
      {
        assertLinesSellable: async () => undefined,
        checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
      } as any,
      { read: async () => "off" } as any,
      new RegulatedVisibilityService(prisma),
    );
    const user = (role: UserRole) =>
      raw.user.create({
        data: { email: `${role}-${run}@example.test`, username: `${role}-${run}`, role, tenantId },
      });
    const op = await user("OPERATOR");
    operator = { sub: op.id, username: op.username, role: "OPERATOR", status: "ACTIVE", tenantId };
    const userId = (await user("CUSTOMER")).id;
    buyerId = userId;
    const logger = new Logger("doors");
    const door = (proto: object) =>
      Object.assign(Object.create(proto), { prisma: only, ordersService: orders, logger });
    buyerDoor = door(BuyerController.prototype);
    staffDoor = door(OrdersController.prototype);
    const customer = { userId, businessName: "acme", contactName: "acme", tenantId };
    customerId = (await raw.customer.create({ data: customer })).id;
    const product = { tenantId, name: `p ${run}`, unit: "each", pricePerUnit: 12 };
    productId = (await raw.product.create({ data: product })).id;
    const other = { ...product, name: `o ${run}`, pricePerUnit: 10, currentStock: 100 };
    otherId = (await raw.product.create({ data: other })).id;
    await raw.orderTemplate.create({
      data: {
        tenantId,
        customerId,
        name: "Fridays",
        daysOfWeek: [5],
        createdByRole: "OPERATOR",
        itemsEditedByRole: "OPERATOR",
        items: { create: [{ tenantId, productId, qty: AUTO }] },
      },
    });
  });

  beforeEach(async () => {
    await wipe();
    const usual = {
      portalVisible: true,
      isActive: true,
      trackedCategoryId: null,
      kind: "STANDARD" as const,
    };
    await raw.product.updateMany({ where: { tenantId }, data: { ...usual, currentStock: 100 } });
    at(FRIDAY_12AM);
  });

  afterAll(async () => {
    jest.useRealTimers();
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    const where = { where: { tenantId } };
    await wipe().catch(swallow);
    await raw.orderTemplateItem.deleteMany(where).catch(swallow);
    await raw.orderTemplate.deleteMany(where).catch(swallow);
    await raw.product.deleteMany(where).catch(swallow);
    await raw.trackedCategory.deleteMany(where).catch(swallow);
    await raw.customer.deleteMany(where).catch(swallow);
    await raw.user.deleteMany(where).catch(swallow);
    await raw.tenantConfig.deleteMany(where).catch(swallow);
    await raw.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    await _resetLockPoolForTests();
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  });

  it("a cart for Monday waits, then the standing-order run: two orders, also after the run and the hourly look repeat", async () => {
    await waiting(MONDAY);
    await standingRun();
    expect(await book()).toEqual(APART);
    await standingRun();
    await Promise.all([hourlyLook(), hourlyLook()]);
    expect(await book()).toEqual(APART);
    expect(await stock()).toBe(100 - CART - AUTO);
  });

  it("a buyer's new order for Monday beside one without a day: it comes back as itself", async () => {
    await waiting(null);
    at("2027-01-01T08:05:00.000Z");
    const monday = await waiting(MONDAY, 2);
    const back: any = await as(() =>
      orders.mergeAllPendingForCustomer(
        customerId,
        { buyerInitiated: true, focusOrderId: monday },
        { lockMode: "try" },
      ),
    );
    expect(back.id).toBe(monday);
    expect((await book()).map(([, qty]) => qty).sort()).toEqual([2, CART]);
  });

  it("no day, Friday and Monday: the hourly look joins the first two and leaves Monday's", async () => {
    await waiting(MONDAY);
    await waiting(null, 2);
    await standingRun();
    await hourlyLook();
    expect(await book()).toEqual([
      [FRIDAY, AUTO + 2, 84],
      [MONDAY, CART, 30],
    ]);
  });

  it("a day moved to Friday and back stays apart; left on Friday it is joined at the next look", async () => {
    const id = await waiting(MONDAY);
    await standingRun();
    expect(await book()).toEqual(APART);
    const move = (day: string) =>
      raw.order.update({ where: { id }, data: { requestedDeliveryDate: new Date(day) } });
    await move(FRIDAY);
    await move(MONDAY);
    await hourlyLook();
    expect(await book()).toEqual(APART);
    await move(FRIDAY);
    await hourlyLook();
    expect((await book()).map(([day, qty]) => [day, qty])).toEqual([[FRIDAY, AUTO + CART]]);
  });

  it("Monday, 12 AM, Friday's still waits: two looks at once leave two orders, each at its price", async () => {
    await waiting(MONDAY);
    await standingRun();
    at(MONDAY_12AM);
    await Promise.all([hourlyLook(), hourlyLook()]);
    expect(await book()).toEqual(APART);
    expect(await stock()).toBe(100 - CART - AUTO);
  });

  it("Monday, an order without a day takes in Monday's: two looks at once make one for Monday, stock taken once", async () => {
    await waiting(MONDAY);
    at(MONDAY_12AM);
    const newest = await waiting(null, AUTO, 12);
    await Promise.all([hourlyLook(), hourlyLook()]);
    expect(await book()).toEqual([[MONDAY, AUTO + CART, 96]]);
    expect((await raw.order.findFirstOrThrow({ where: { tenantId } })).id).toBe(newest);
    expect(await stock()).toBe(100 - CART - AUTO);
  });

  it("staff's consolidate of Friday and Monday still makes one order (guard)", async () => {
    await waiting(MONDAY);
    await standingRun();
    // on master the run has joined them already
    await as(() => orders.forceConsolidateCustomer(customerId));
    expect((await book()).map(([, qty]) => qty)).toEqual([AUTO + CART]);
  });

  describe("the buyer's cart", () => {
    it("for Monday, Friday's order waits: two orders, each with its day, pieces and price", async () => {
      await fridayWaits();
      await cart(MONDAY);
      expect(await book()).toEqual(APART);
      await cart(MONDAY); // a second plain save goes to Monday's
      expect((await book()).map(([day, qty]) => [day, qty])).toEqual([
        [FRIDAY, AUTO],
        [MONDAY, 2 * CART],
      ]);
      expect(await stock()).toBe(100 - AUTO - 2 * CART);
    });

    it.each([
      ["for Friday, Friday's order waits", FRIDAY, FRIDAY, FRIDAY],
      ["without a day, Friday's order waits", undefined, FRIDAY, FRIDAY],
      ["for today, an order without a day waits", FRIDAY, null, FRIDAY],
    ])("%s: joins (guard)", async (_name, day, waits, stays) => {
      await fridayWaits(waits);
      await cart(day);
      expect((await book()).map(([d, qty]) => [d, qty])).toEqual([[stays, AUTO + CART]]);
    });

    it("for Monday, an order without a day waits: two orders", async () => {
      await fridayWaits(null);
      await cart(MONDAY);
      expect(await book()).toEqual([
        [MONDAY, CART, 30],
        [null, AUTO, 60],
      ]);
    });

    it("Thursday, 5 PM (Friday in UTC): no day is Thursday's, a cart for Friday is its own order", async () => {
      at("2027-01-01T01:00:00.000Z");
      await fridayWaits(null);
      await cart(FRIDAY);
      expect(await book()).toEqual([
        [FRIDAY, CART, 30],
        [null, AUTO, 60],
      ]);
    });

    it("for Monday, Friday's (newest) and Monday's wait: joins Monday's, Friday's is untouched", async () => {
      await waiting(MONDAY, 2);
      at("2027-01-01T08:05:00.000Z");
      await fridayWaits();
      await cart(MONDAY);
      expect((await book()).map(([day, qty]) => [day, qty])).toEqual([
        [FRIDAY, AUTO],
        [MONDAY, CART + 2],
      ]);
    });

    it("wanted Monday but on Friday's route: a cart for Monday is its own order", async () => {
      await onRoute(await fridayWaits(MONDAY), FRIDAY);
      await cart(MONDAY);
      expect((await book()).map(([, qty]) => qty).sort()).toEqual([CART, AUTO]);
    });

    it("the answer is lost and Monday is picked instead: the same key adds nothing (guard)", async () => {
      const id = await fridayWaits();
      await cart(FRIDAY, `k-${run}-1`);
      expect(await cart(MONDAY, `k-${run}-1`)).toMatchObject({ id, replayed: true });
      expect((await book()).map(([day, qty]) => [day, qty])).toEqual([[FRIDAY, AUTO + CART]]);
    });

    it("credit limit on block, the cart just fits: saved (guard)", async () => {
      const policies = new PolicyService(prisma);
      const resolve = async (t: string, key: any) =>
        key === "credit.limitMode" ? "block" : policies.resolve(t, key);
      await raw.customer.update({ where: { id: customerId }, data: { creditLimit: "90.00" } });
      try {
        await fridayWaits();
        orders.policies = { resolve };
        await cart(MONDAY);
        expect((await book()).reduce((sum, [, qty]) => sum + Number(qty), 0)).toBe(AUTO + CART);
      } finally {
        delete orders.policies;
        await raw.customer.update({ where: { id: customerId }, data: { creditLimit: null } });
      }
    });
  });

  describe("the buyer's cart, a draft for Friday waits", () => {
    const TUESDAY = "2027-01-05";
    let friday = "";
    /** The credit limit (null: none), the stored setting (undefined: nothing stored) and the stock from here on. */
    async function rules(creditLimit: number | null, mode?: string, currentStock = 100) {
      await raw.customer.update({ where: { id: customerId }, data: { creditLimit } });
      await raw.product.update({ where: { id: productId }, data: { currentStock } });
      const policies = new PolicyService(prisma);
      const resolve = async (t: string, key: any) =>
        key === "credit.limitMode" ? mode : policies.resolve(t, key);
      orders.policies = mode && { resolve };
    }
    const kinds = async () =>
      (
        await raw.order.findMany({
          where: { tenantId, id: { not: friday } },
          include: { lineItems: { where: { status: { not: "CANCELLED" } } } },
          orderBy: [{ requestedDeliveryDate: "asc" }, { status: "desc" }],
        })
      ).map((o) => [
        o.requestedDeliveryDate?.toISOString().slice(0, 10) ?? null,
        o.status,
        o.lineItems.reduce((n, l) => n + Number(l.qty), 0),
        Number(o.total),
      ]);
    const confirm = (id: string) =>
      as<any>(() => orders.changeStatus(id, { status: "PENDING" }, operator));

    beforeEach(async () => {
      friday = await fridayWaits();
      await raw.order.update({ where: { id: friday }, data: { status: "DRAFT" } });
      await rules(null);
    });
    afterEach(() => rules(null));

    let stub: unknown;
    /** The product needs a license the customer doesn't have; the real check runs until the test ends. */
    async function licensed(id: string) {
      const data = { tenantId, name: `c ${randomUUID()}`, requiresLicense: true };
      const { id: trackedCategoryId } = await raw.trackedCategory.create({ data });
      await raw.product.update({ where: { id }, data: { trackedCategoryId } });
      const overrides = new AuthorizationOverridesService(prisma, {} as any);
      orders.authGuard = new AuthorizationGuardService(prisma, overrides);
    }
    beforeEach(() => void (stub = orders.authGuard));
    afterEach(() => void (orders.authGuard = stub));

    it.each([
      ["over the credit limit", 20, "block", 100],
      ["out of stock", null, undefined, 0],
    ])("%s: the cart for Monday is saved as a draft", async (_name, limit, mode, left) => {
      await rules(limit, mode, left);
      expect((await cart(MONDAY)).status).toBe("DRAFT");
      expect(await book()).toEqual(APART);
      expect(await stock()).toBe(left);
    });

    const fridayIs = (data: object) => raw.order.update({ where: { id: friday }, data });
    /** Monday's own live order, placed `minutes` after Friday's. */
    async function mondayWaits(minutes: number, of = productId) {
      const id = await waiting(MONDAY, CART, 10, of);
      const createdAt = new Date(Date.now() + minutes * 60_000);
      await raw.order.update({ where: { id }, data: { createdAt } });
      await price(10);
    }
    const LIVE = [MONDAY, "PENDING", CART, 30];
    const DRAFTED = [MONDAY, "DRAFT", CART, 30];

    it("a second cart for Monday goes over (nothing stored): a draft beside the live order", async () => {
      await rules(50);
      await cart(MONDAY);
      await cart(MONDAY);
      expect(await kinds()).toEqual([LIVE, DRAFTED]);
      expect(await stock()).toBe(100 - CART);
    });

    it.each([
      ["a cart for Monday", MONDAY],
      ["a cart without a day", undefined],
    ])(
      "an older draft waits, Monday's live order is the newest, the join is refused (nothing stored, 50.00): %s",
      async (_name, day) => {
        await mondayWaits(5);
        await rules(50);
        await cart(day);
        expect(await kinds()).toEqual([LIVE, [day ?? null, "DRAFT", CART, 30]]);
      },
    );

    it("Friday's live order waits, a cart for Monday goes over (nothing stored, 80.00): refused, as on master", async () => {
      await fridayIs({ status: "PENDING" });
      await rules(80);
      expect((await refusal(cart(MONDAY)))?.code).toBe("CREDIT_LIMIT_REFUSED");
      expect(await book()).toEqual([[FRIDAY, AUTO, 60]]);
    });

    it("a draft for Friday waits, over the limit by itself (nothing stored, 20.00): a draft", async () => {
      await rules(20);
      expect((await cart(MONDAY)).status).toBe("DRAFT");
      expect(await book()).toEqual(APART);
      expect(await stock()).toBe(100);
    });

    it("Friday's live order waits, the cart just fits (nothing stored, 90.00): live (guard)", async () => {
      await fridayIs({ status: "PENDING" });
      await rules(90);
      await cart(MONDAY);
      expect(await kinds()).toEqual([LIVE]);
    });

    it.each([
      ["nothing waits", { status: "CANCELLED" }, {}],
      ["a new order is asked for", { status: "PENDING" }, { forceNew: true }],
    ])("%s, over the limit (nothing stored, 20.00): live (guard)", async (_name, data, more) => {
      await fridayIs(data);
      await rules(20);
      await cart(MONDAY, undefined, more);
      expect(await kinds()).toEqual([LIVE]);
    });

    const HIDDEN = { portalVisible: false };
    const ARCHIVED = { isActive: false };
    const since = (id: string, data: object) => raw.product.update({ where: { id }, data });
    const cartOf = (id: string, more = {}) =>
      cart(MONDAY, undefined, { items: [{ productId: id, qty: CART }], ...more });

    it.each(["PENDING", "DRAFT"])(
      "hidden from the portal since, Friday's %s holds it: a live order for Monday",
      async (status) => {
        await fridayIs({ status });
        await since(productId, HIDDEN);
        await cart(MONDAY);
        expect(await kinds()).toEqual([LIVE]);
        expect(await book()).toEqual(APART);
      },
    );

    it.each([
      ["PENDING", "holds it", () => productId],
      ["PENDING", "doesn't hold it", () => otherId],
      ["DRAFT", "holds it", () => productId],
      ["DRAFT", "doesn't hold it", () => otherId],
    ])("archived since, Friday's %s waits and %s: a live order for Monday", async (...row) => {
      const [status, , of] = row;
      await fridayIs({ status });
      await since(of(), ARCHIVED);
      await cartOf(of());
      expect(await kinds()).toEqual([LIVE]);
    });

    it.each(["PENDING", "DRAFT"])(
      "hidden, Friday's %s doesn't hold it: refused, as on master (guard)",
      async (status) => {
        await fridayIs({ status });
        await since(otherId, HIDDEN);
        expect((await refusal(cartOf(otherId)))?.code).toBe("SELLING_RESTRICTED");
        expect(await kinds()).toEqual([]);
      },
    );

    it.each([
      ["nothing waits", { status: "CANCELLED" }, {}],
      ["Friday's has a discount", { discountAmount: 5 }, {}],
      ["a new order is asked for", {}, { forceNew: true }],
    ])("%s, a hidden or an archived item: refused, as on master (guard)", async (...row) => {
      const [, data, more] = row;
      await fridayIs(data);
      await since(productId, HIDDEN);
      expect((await refusal(cartOf(productId, more)))?.code).toBe("SELLING_RESTRICTED");
      await since(productId, { portalVisible: true, ...ARCHIVED });
      expect((await refusal(cartOf(productId, more)))?.message).toContain("is archived");
      expect(await kinds()).toEqual([]);
    });

    it("hidden, held by Friday's newest order, not by Monday's: joins Monday's", async () => {
      await fridayIs({ status: "PENDING" });
      await mondayWaits(-5, otherId);
      await since(productId, HIDDEN);
      await cart(MONDAY);
      expect(await kinds()).toEqual([[MONDAY, "PENDING", 2 * CART, 60]]);
      expect(await book()).toContainEqual([FRIDAY, AUTO, 60]);
    });

    describe("the item needs a license the customer doesn't have, Friday's order is live", () => {
      beforeEach(async () => {
        await fridayIs({ status: "PENDING" });
        await licensed(productId);
      });
      async function exceptionForFriday() {
        const { trackedCategoryId } = await raw.product.findUniqueOrThrow({
          where: { id: productId },
        });
        const scope = `ORDER:${friday}`;
        await raw.authorizationOverride.create({
          data: { tenantId, customerId, trackedCategoryId: trackedCategoryId!, scope, reason: "x" },
        });
      }

      it("staff's license exception is for Friday's live order: the cart for Monday is a draft", async () => {
        await exceptionForFriday();
        const { id } = await cart(MONDAY);
        expect(await kinds()).toEqual([DRAFTED]);
        expect(await stock()).toBe(100);
        expect((await refusal(confirm(id)))?.code).toBe("REGULATED_AUTH_REQUIRED");
      });

      it("the same, the key pressed twice at once: one draft", async () => {
        await exceptionForFriday();
        const [a, b] = await twice(`l-${run}`);
        expect(b.id).toBe(a.id);
        expect(await kinds()).toEqual([DRAFTED]);
      });

      it("no exception: refused, as on master (guard)", async () => {
        expect((await refusal(cart(MONDAY)))?.code).toBe("REGULATED_AUTH_REQUIRED");
        expect(await kinds()).toEqual([]);
      });
    });

    describe("Friday's live order is the newest, Monday's older one holds another item", () => {
      const JOINED = [MONDAY, "PENDING", 2 * CART, 60];
      const FRIDAYS = [FRIDAY, AUTO, 60];
      const lapsed = () => licensed(otherId);
      beforeEach(async () => {
        await fridayIs({ status: "PENDING" });
        await mondayWaits(-5, otherId);
      });

      it.each([
        ["needs a license that lapsed", lapsed],
        ["is a product family since", () => since(otherId, { kind: "FAMILY" })],
      ])("its item %s: a plain cart for Monday is live", async (_name, change) => {
        await change();
        await cart(MONDAY);
        expect(await kinds()).toEqual([JOINED]);
        expect(await book()).toContainEqual(FRIDAYS);
      });

      it("the license lapsed, an older draft for Tuesday waits: live, not a draft", async () => {
        const id = await waiting(TUESDAY, 2);
        const createdAt = new Date(Date.now() - 10 * 60_000);
        await raw.order.update({ where: { id }, data: { status: "DRAFT", createdAt } });
        await price(10);
        await lapsed();
        await cart(MONDAY);
        expect(await kinds()).toEqual([JOINED, [TUESDAY, "DRAFT", 2, 20]]);
        expect(await book()).toContainEqual(FRIDAYS);
      });

      const mondays = () =>
        raw.order.findFirstOrThrow({
          where: { tenantId, id: { not: friday } },
          include: { lineItems: true },
        });
      it("the seller removed the cart's item from it: live", async () => {
        const { id: orderId } = await mondays();
        const line = { tenantId, orderId, productId, qty: 1, unitPrice: 10, subtotal: 10 };
        await raw.orderItem.create({ data: { ...line, status: "CANCELLED" } });
        await cart(MONDAY);
        expect(await kinds()).toEqual([JOINED]);
        expect(await book()).toContainEqual(FRIDAYS);
      });

      it("the joined line would pass the buyer's piece limit: its own live order", async () => {
        const { id } = (await mondays()).lineItems[0];
        const qty = BUYER_LINE_QTY_MAX;
        await raw.orderItem.update({ where: { id }, data: { productId, qty } });
        const { id: placed } = await cart(MONDAY);
        const orderOf = { where: { id: placed }, include: { lineItems: true } };
        const own = await raw.order.findUniqueOrThrow(orderOf);
        expect([own.status, Number(own.total), Number(own.lineItems[0].qty)]).toEqual([
          "PENDING",
          30,
          CART,
        ]);
        expect((await kinds()).map(([day, , n]) => [day, n]).sort()).toEqual(
          [
            [MONDAY, qty],
            [MONDAY, CART],
          ].sort(),
        );
        expect(await book()).toContainEqual(FRIDAYS);
      });

      it.each([
        ["", 0],
        [", Friday's has a discount", 5],
      ])("staff's Merge for Monday, the license lapsed%s: its own order", async (_n, off) => {
        await fridayIs({ discountAmount: off });
        await lapsed();
        await staff(MONDAY, "merge");
        expect(await kinds()).toEqual([LIVE, LIVE]);
        expect(await book()).toContainEqual(FRIDAYS);
        at("2027-01-01T10:00:00.000Z");
        await hourlyLook();
        expect(await kinds()).toEqual([JOINED]);
      });

      it("staff's Merge, the license lapsed, the same key twice at once: one order", async () => {
        await lapsed();
        const press = () => staff(MONDAY, "merge", `s-${run}`);
        const [a, b] = await Promise.all([press(), press()]);
        expect(b.id).toBe(a.id);
        expect(await kinds()).toEqual([LIVE, LIVE]);
      });

      const restricted = async () => {
        const refuse = async () => {
          throw new ConflictException({ code: "SELLING_RESTRICTED" });
        };
        const getPolicy = async () => ({ enabled: true });
        orders.sellingRestrictions = {
          getPolicy,
          assertLinesSellable: refuse,
          checkLinesSellable: refuse,
        };
      };
      let restrictions: unknown;
      beforeEach(() => void (restrictions = orders.sellingRestrictions));
      afterEach(() => void (orders.sellingRestrictions = restrictions));

      it.each<[string, object, () => Promise<unknown>, unknown[]]>([
        ["live with a discount, 85.00", { discountAmount: 5 }, () => rules(85), LIVE],
        [
          "a draft with a discount, 40.00",
          { status: "DRAFT", discountAmount: 5 },
          () => rules(40),
          LIVE,
        ],
        ["a draft, 40.00", { status: "DRAFT" }, () => rules(40), DRAFTED],
        ["a draft, no license", { status: "DRAFT" }, () => licensed(productId), DRAFTED],
        ["a draft, can't be sold to them", { status: "DRAFT" }, restricted, DRAFTED],
        [
          "a draft, Monday's holds a family",
          { status: "DRAFT" },
          () => since(otherId, { kind: "FAMILY" }),
          DRAFTED,
        ],
        ["live, Monday's holds a family", {}, () => since(otherId, { kind: "FAMILY" }), LIVE],
      ])("staff's Merge, Friday's is %s: saved on its own", async (_name, is, change, own) => {
        await fridayIs(is);
        await change();
        await staff(MONDAY, "merge");
        expect(await kinds()).toEqual([LIVE, own]);
        expect((await book()).filter(([day]) => day === FRIDAY)).toEqual([FRIDAYS]);
      });

      it("staff's Merge becomes a draft, the same key twice at once and once more: one draft", async () => {
        await fridayIs({ status: "DRAFT" });
        await rules(40);
        const press = () => staff(MONDAY, "merge", `d-${run}`, { immediateDelivery: true });
        const both = [press(), press()];
        await Promise.allSettled(both); // a refused press must not leave the other running into the next test
        const [a, b] = await Promise.all(both);
        expect([b.id, (await press()).id]).toEqual([a.id, a.id]);
        expect(await kinds()).toEqual([LIVE, DRAFTED]);
      });

      it.each<[string, () => Promise<unknown>]>([
        ["credit on block for one", () => rules(125, "block")],
        ["stock for one (staff may oversell)", () => rules(null, undefined, CART)],
        ["Friday's has a discount, nothing stored", () => fridayIs({ discountAmount: 5 })],
      ])(
        "staff's Merge, the license lapsed, %s: the same key twice at once is one order",
        async (...row) => {
          const [name, change] = row;
          await lapsed();
          await change();
          const left = await stock();
          const press = () => staff(MONDAY, "merge", `o-${run}-${name.length}`);
          const both = [press(), press()];
          await Promise.allSettled(both);
          const [a, b] = await Promise.all(both);
          expect(b.id).toBe(a.id);
          expect(await kinds()).toEqual([LIVE, LIVE]);
          expect(await stock()).toBe(left - CART);
        },
      );

      it("staff saved a draft, then Merge with the same key: refused, as on master (guard)", async () => {
        await fridayIs({ status: "CANCELLED" });
        const key = `g-${run}`;
        const { id } = await staff(MONDAY, "separate", key, { status: "DRAFT" });
        await raw.order.update({ where: { id }, data: { skipAutoMerge: false } });
        const { code } = await refusal(staff(MONDAY, "merge", key));
        expect(code).toBe("IDEMPOTENCY_KEY_DRAFT_MISMATCH");
      });

      it("staff's Merge, Friday's is live, over the limit: refused, as on master (guard)", async () => {
        await rules(85);
        expect((await refusal(staff(MONDAY, "merge")))?.code).toBe("CREDIT_LIMIT_EXCEEDED");
        expect(await kinds()).toEqual([LIVE]);
      });

      it("Tuesday, it still waits, the license lapsed: staff's Merge with Monday typed is saved without a day", async () => {
        await lapsed();
        at("2027-01-05T18:00:00.000Z");
        await staff(MONDAY, "merge");
        expect(await kinds()).toEqual([LIVE, [null, "PENDING", CART, 30]]);
        expect(await book()).toContainEqual(FRIDAYS);
      });

      const doors: Array<[string, () => Promise<any>]> = [
        ["the buyer's cart", () => cart(MONDAY)],
        ["staff's Merge", () => staff(MONDAY, "merge")],
      ];
      it.each(doors)("its sale is booked in a filed month: %s is saved", async (_name, press) => {
        const { id: orderId } = await mondays();
        const category = { tenantId, name: `f ${randomUUID()}` };
        const { id: trackedCategoryId } = await raw.trackedCategory.create({ data: category });
        const booked = { tenantId, trackedCategoryId, orderId, qty: CART };
        const soldAt = new Date("2026-11-10");
        await raw.regulatedSalesLedger.create({
          data: { ...booked, soldAt, periodBucket: "2026-11" },
        });
        const period = { periodStart: new Date("2026-11-01"), periodEnd: new Date("2026-12-01") };
        const filing = { tenantId, trackedCategoryId, reportTemplate: "GENERIC", ...period };
        await raw.regulatedFiling.create({
          data: { ...filing, periodKey: "2026-11", status: "LOCKED", rows: [] },
        });
        await press();
        const monday = (await kinds()).filter(([day]) => day === MONDAY);
        expect(monday.reduce((n, [, , qty]) => n + Number(qty), 0)).toBe(2 * CART);
        expect(await book()).toContainEqual(FRIDAYS);
      });

      it.each(doors)(
        "over the limit too (nothing stored): %s is refused (guard)",
        async (...row) => {
          await rules(100);
          await lapsed();
          expect((await refusal(row[1]()))?.code).toMatch(/^(CREDIT_LIMIT|REGULATED_AUTH)/);
          expect(await kinds()).toEqual([LIVE]);
          expect(await book()).toContainEqual(FRIDAYS);
        },
      );

      it.each(doors)("Monday's is the newest: %s is refused (guard)", async (_name, press) => {
        await fridayIs({ createdAt: new Date(Date.now() - 10 * 60_000) });
        await lapsed();
        expect((await refusal(press()))?.code).toBe("REGULATED_AUTH_REQUIRED");
        expect(await kinds()).toEqual([LIVE]);
      });

      it.each(doors)("the item itself needs the license: %s is refused (guard)", async (...row) => {
        await licensed(productId);
        expect((await refusal(row[1]()))?.code).toBe("REGULATED_AUTH_REQUIRED");
        expect(await kinds()).toEqual([LIVE]);
      });

      it("a newer draft for Monday waits, the cart fits: it goes into the draft (guard)", async () => {
        const id = await waiting(MONDAY, 2);
        const createdAt = new Date(Date.now() + 5 * 60_000);
        await raw.order.update({ where: { id }, data: { status: "DRAFT", createdAt } });
        await price(10);
        await cart(MONDAY);
        expect(await kinds()).toEqual([LIVE, [MONDAY, "DRAFT", 2 + CART, 50]]);
      });
    });

    it.each<[string, number | null, string | undefined, number]>([
      ["over the limit on block", 100, "block", 100],
      ["there is stock for one", null, undefined, CART],
      ["over the limit, nothing stored (guard)", 100, undefined, 100],
    ])(
      "Friday's live order waits, the same key twice at once: %s",
      async (name, limit, mode, left) => {
        await fridayIs({ status: "PENDING" });
        await rules(limit, mode, left);
        const [a, b] = await twice(`f-${run}-${name.length}`);
        expect(b.id).toBe(a.id);
        expect([a, b].filter((r) => r.replayed)).toHaveLength(1);
        expect(await kinds()).toEqual([LIVE]);
        expect(await stock()).toBe(left - CART);
      },
    );

    it.each([
      ["the join is refused", 50, 5],
      ["over the limit by itself", 20, 0],
    ])("%s (nothing stored), the same key twice at once: one draft", async (...row) => {
      const [, limit, monday] = row;
      if (monday) await mondayWaits(monday);
      await rules(limit);
      const [a, b] = await twice(`n-${run}-${limit}`);
      expect(b.id).toBe(a.id);
      expect(await cart(MONDAY, `n-${run}-${limit}`)).toMatchObject({ id: a.id, replayed: true });
      expect(await kinds()).toEqual(monday ? [LIVE, DRAFTED] : [DRAFTED]);
    });

    it("a second cart for Monday is short: a draft beside the live order", async () => {
      await rules(null, undefined, 4);
      await cart(MONDAY);
      await cart(MONDAY);
      expect(await kinds()).toEqual([
        [MONDAY, "PENDING", CART, 30],
        [MONDAY, "DRAFT", CART, 30],
      ]);
      expect(await stock()).toBe(4 - CART);
    });

    it("Monday's cart is live, a cart for Tuesday is refused: saved as a draft for Tuesday", async () => {
      await rules(50, "block");
      await cart(MONDAY);
      await cart(TUESDAY);
      expect(await kinds()).toEqual([
        [MONDAY, "PENDING", CART, 30],
        [TUESDAY, "DRAFT", CART, 30],
      ]);
    });

    const twice = (key: string) => Promise.all([cart(MONDAY, key), cart(MONDAY, key)]);
    it.each([
      ["again", async (key: string) => [await cart(MONDAY, key), await cart(MONDAY, key)]],
      ["twice at once", twice],
    ])("refused, the same key %s: one draft, the later answer is a replay", async (name, press) => {
      await rules(20, "block");
      const key = `d-${run}-${name.length}`;
      const [a, b] = await press(key);
      expect(b.id).toBe(a.id);
      expect([a, b].filter((r) => r.replayed)).toHaveLength(1);
      expect(await cart(MONDAY, key)).toMatchObject({ id: a.id, replayed: true });
      expect(await kinds()).toEqual([[MONDAY, "DRAFT", CART, 30]]);
    });

    it.each([
      ["there is stock for more", 100],
      ["there is stock for one", CART],
    ])("%s, the same key twice at once: one live order, both are answered", async (_n, left) => {
      await rules(null, undefined, left);
      const [a, b] = await twice(`d-${run}-${left}`);
      expect(b.id).toBe(a.id);
      expect(await kinds()).toEqual([[MONDAY, "PENDING", CART, 30]]);
      expect(await stock()).toBe(left - CART);
    });

    it("refused twice for Monday: one draft for Monday", async () => {
      await rules(20, "block");
      await cart(MONDAY);
      await cart(MONDAY);
      expect(await kinds()).toEqual([[MONDAY, "DRAFT", 2 * CART, 60]]);
    });

    it("nothing in its way: a live order (guard)", async () => {
      expect((await cart(MONDAY)).status).toBe("PENDING");
      expect(await stock()).toBe(100 - CART);
    });

    it.each([
      ["no draft waits, over the limit", { status: "PENDING" }, {}, 20, 100],
      ["no draft waits, out of stock", { status: "PENDING" }, {}, null, 0],
      ["the draft has an order discount", { discountAmount: 5 }, {}, 20, 100],
      ["a new order is asked for", {}, { forceNew: true }, 20, 100],
    ])("%s: refused, as on master (guard)", async (_name, data, more, limit, left) => {
      await raw.order.update({ where: { id: friday }, data: data as any });
      await rules(limit, limit ? "block" : undefined, left);
      const { code } = await refusal(cart(MONDAY, undefined, more));
      expect(code).toBe(limit ? "CREDIT_LIMIT_REFUSED" : "INSUFFICIENT_STOCK");
      expect(await kinds()).toEqual([]);
    });

    it("staff confirm the draft: refused while over the limit, then live with the stock taken once", async () => {
      await rules(20, "block");
      const { id } = await cart(MONDAY);
      expect((await refusal(confirm(id))).code).toBe("CREDIT_LIMIT_EXCEEDED");
      await rules(100, "block");
      await confirm(id);
      expect(await kinds()).toEqual([[MONDAY, "PENDING", CART, 30]]);
      expect(await stock()).toBe(100 - CART);
    });
  });

  it.each([
    ["the buyer's cart", () => cart(MONDAY)],
    ["staff's Merge", () => staff(MONDAY, "merge")],
  ])(
    "Tuesday, Monday's order rides on today's route: %s still for Monday joins it",
    async (_name, press) => {
      await onRoute(await fridayWaits(MONDAY), "2027-01-05");
      at("2027-01-05T18:00:00.000Z");
      await press();
      expect((await book()).map(([day, qty]) => [day, qty])).toEqual([[MONDAY, AUTO + CART]]);
    },
  );

  describe("staff's new order", () => {
    const joined = (day: string) => [[day, AUTO + CART]];
    const days = async () => (await book()).map(([day, qty]) => [day, qty]);

    it("Merge with Monday typed: the order is for Monday", async () => {
      await fridayWaits();
      await staff(MONDAY, "merge");
      expect(await days()).toEqual(joined(MONDAY));
    });

    it.each([
      ["with a retry key", `k-${run}-2`],
      ["without a key", undefined],
    ])(
      "the day can't be written, pressed again %s: the goods are there once",
      async (_name, key) => {
        await fridayWaits();
        const table = `ALTER TABLE "Order"`;
        const refuses = `CHECK ("tenantId" <> '${tenantId}' OR "requestedDeliveryDate" <> '${MONDAY}')`;
        await raw.$executeRawUnsafe(`${table} ADD CONSTRAINT w3578_day ${refuses} NOT VALID`);
        try {
          expect(await refusal(staff(MONDAY, "merge", key))).not.toBeNull();
          expect(await book()).toEqual([[FRIDAY, AUTO, 60]]); // nothing was added
        } finally {
          await raw.$executeRawUnsafe(`${table} DROP CONSTRAINT w3578_day`);
        }
        await staff(MONDAY, "merge", key);
        expect(await days()).toEqual(joined(MONDAY));
        expect(await stock()).toBe(100 - AUTO - CART);
      },
    );

    it.each([
      ["a day gone by", "2026-12-31"],
      ["a day the calendar can't read", "20270104"],
    ])("%s typed on a Merge is left out, not refused (guard)", async (_name, day) => {
      await fridayWaits();
      await staff(day, "merge");
      expect(await days()).toEqual(joined(FRIDAY));
    });

    it("Monday typed: the question offers Monday's order before a newer one, else the newest, with its day", async () => {
      const monday = await waiting(MONDAY, 2);
      at("2027-01-01T08:05:00.000Z");
      const friday = await fridayWaits();
      const asked = async (day?: string) => (await refusal(staff(day))).activeOrder;
      const preview = (day?: string) =>
        as<any>(() => staffDoor.getActiveOrderForCustomer(customerId, undefined, operator, day));
      const at_ = (id: string, day: string) => ({ id, requestedDeliveryDate: new Date(day) });
      expect(await asked(MONDAY)).toMatchObject(at_(monday, MONDAY));
      expect(await preview(MONDAY)).toMatchObject(at_(monday, MONDAY));
      for (const day of [undefined, "2027-01-06"]) {
        expect(await asked(day)).toMatchObject(at_(friday, FRIDAY));
        expect(await preview(day)).toMatchObject(at_(friday, FRIDAY));
      }
    });

    it("the order is on Friday's route: Friday typed joins it; Monday typed is its own order, no question", async () => {
      await onRoute(await fridayWaits(), FRIDAY);
      await staff(FRIDAY, "merge");
      expect(await days()).toEqual(joined(FRIDAY));
      await staff(MONDAY);
      expect(await days()).toEqual([
        [FRIDAY, AUTO + CART],
        [MONDAY, CART],
      ]);
    });

    it.each([
      ["plain", {}, 0, 30],
      ["with a discount", { discountAmount: 5 }, 0, 25],
      ["the waiting order has a discount", {}, 5, 30],
    ])("on Friday's route, a backdated order for Monday, %s: saved apart", async (...row) => {
      const [, more, discountAmount, total] = row;
      const id = await fridayWaits();
      await raw.order.update({ where: { id }, data: { discountAmount } });
      await onRoute(id, FRIDAY);
      await staff(MONDAY, undefined, undefined, { orderDate: "2026-12-31", ...more });
      expect(await book()).toEqual([
        [FRIDAY, AUTO, 60],
        [MONDAY, CART, total],
      ]);
    });

    it("not on a route, a backdated order for Monday: asked first, then saved apart (guard)", async () => {
      await fridayWaits();
      const more = { orderDate: "2026-12-31" };
      const asked = await refusal(staff(MONDAY, undefined, undefined, more));
      expect(asked.code).toBe("MERGE_CHOICE_REQUIRED");
      await staff(MONDAY, "separate", undefined, more);
      expect(await book()).toEqual(APART);
    });
  });
});
