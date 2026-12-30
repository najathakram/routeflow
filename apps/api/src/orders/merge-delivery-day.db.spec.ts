/**
 * W-3576 (owner Q57): RouteFlow itself joins a customer's waiting orders only when they can go out now (no day, today, a
 * day gone by) or wait for the same later day. Real Postgres, the real standing-order run, the real hourly look and the
 * real merge on its lock. The clock stands at Friday, Jan 1, 2027, 12 AM in Los Angeles.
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
import { PrismaClient, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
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
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w3576-${run}`, "merge-delivery-day.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let productId = "";
  let operator: any;

  const at = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
    });
  const as = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const price = (pricePerUnit: number) =>
    raw.product.update({ where: { id: productId }, data: { pricePerUnit } });
  /** The customer's own waiting order, placed a minute before the clock, at 10.00 a piece. */
  async function waiting(day: string | null, qty = CART): Promise<string> {
    const now = new Date();
    await price(10);
    const dto = {
      customerId,
      items: [{ productId, qty }],
      requestedDeliveryDate: day ?? undefined,
    };
    const { id } = await as<any>(() => orders.create(dto, operator, { skipAutoMerge: true }));
    const updatedAt = new Date(now.getTime() - 60_000);
    await raw.order.update({ where: { id }, data: { skipAutoMerge: false, updatedAt } });
    await price(12);
    return id;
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

  async function wipe() {
    const where = { where: { tenantId } };
    await raw.orderRevision.deleteMany(where);
    await raw.auditLog.deleteMany(where);
    await raw.stockMovement.deleteMany({ where: { productId } });
    await raw.orderItem.deleteMany(where);
    await raw.order.deleteMany(where);
    await raw.idempotencyKey.deleteMany({ where: { response: { contains: tenantId } } }); // the run's own keys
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
    const customer = { userId, businessName: "acme", contactName: "acme", tenantId };
    customerId = (await raw.customer.create({ data: customer })).id;
    const product = { tenantId, name: `p ${run}`, unit: "each", pricePerUnit: 12 };
    productId = (await raw.product.create({ data: product })).id;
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
    await raw.product.update({ where: { id: productId }, data: { currentStock: 100 } });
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

  it("Monday, 12 AM, both still waiting: two looks at once join them into one, stock taken once (guard)", async () => {
    await waiting(MONDAY);
    await standingRun();
    at(MONDAY_12AM);
    await Promise.all([hourlyLook(), hourlyLook()]);
    // the join master makes on Friday already: the newest order's day, and its price for all (8 x 12.00)
    expect(await book()).toEqual([[FRIDAY, AUTO + CART, 96]]);
    expect(await stock()).toBe(100 - CART - AUTO);
  });

  it("staff's consolidate of Friday and Monday still makes one order (guard)", async () => {
    await waiting(MONDAY);
    await standingRun();
    // on master the run has joined them already
    await as(() => orders.forceConsolidateCustomer(customerId));
    expect((await book()).map(([, qty]) => qty)).toEqual([AUTO + CART]);
  });
});
