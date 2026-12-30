/**
 * B1054 review — real-Postgres proof that the 06:00 cron and a manual "Generate now" of the SAME
 * standing order, running at the same time, place exactly ONE order. Before the fix the cron looked
 * for today's order without the template lock and passed no `replaySince`, so both runs could pass
 * their checks, each place an order, and the real pending-order merge then folded the pair into one
 * order carrying the quantity twice.
 *
 * Deterministic barrier (no sleeps standing in for ordering): a raw pg client holds the template row
 * lock (`FOR NO KEY UPDATE`, the lock the generating transaction takes first), BOTH runs are started,
 * the spec waits until Postgres reports two backends blocked on that lock, and only then releases it.
 * Both runs therefore passed every unlocked check before either could write.
 *
 * Real: PrismaService, OrderTemplatesService (incl. the cron method), the real merge on its real
 * advisory lock, decrementStockForSale. Stubbed: notifications, license guard, selling restrictions,
 * tax config. The cron's tenant list is narrowed to the throwaway tenant (a Proxy over PrismaService)
 * so the spec never generates orders for any other tenant in the local database.
 *
 * Runs only under `npm run local:test:db` (jest.db.config.js). One throwaway `qa-b1054-race-<run>`
 * tenant approved by `assertTestTenant`; afterAll deletes exactly the rows this run created.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersService } from "../orders/orders.service";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
import { OrderTemplatesService } from "./order-templates.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { INVOICE_EDIT_STUBS } from "../orders/testing/invoice-edit-stubs";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const START_STOCK = 100;
const TEMPLATE_QTY = 5;
const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7]; // the cron selects by today's weekday: due every day

describeDb("cron vs manual generate of one template places ONE order (B1054)", () => {
  let pool: Pool;
  let raw: PrismaClient; // superuser fixture client, deliberately unscoped
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let templates: OrderTemplatesService; // the manual path
  let cronTemplates: OrderTemplatesService; // same service over a prisma whose tenant list is just ours
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1054-race-${run}`, "order-templates.generate-race.db.spec.ts");
  let tenantId = "";
  let operator: JwtPayload;
  let customerId = "";
  let productId = "";
  let otherProductId = "";
  let templateId = "";

  const generate = (id = templateId) =>
    tenantCtx.run(tenantId, () => templates.generateOrderForUser(id, operator)) as Promise<any>;

  const stock = async (id = productId) =>
    Number((await raw.product.findUniqueOrThrow({ where: { id } })).currentStock);
  const orders = () =>
    raw.order.findMany({
      where: { tenantId },
      include: { lineItems: true },
      orderBy: { createdAt: "asc" },
    });
  const qtyOf = (
    order: { lineItems: Array<{ productId: string | null; qty: unknown }> },
    p = productId,
  ) => order.lineItems.filter((l) => l.productId === p).reduce((s, l) => s + Number(l.qty), 0);

  async function reset() {
    await raw.stockMovement.deleteMany({ where: { product: { tenantId } } });
    await raw.orderItem.deleteMany({ where: { tenantId } });
    await raw.order.deleteMany({ where: { tenantId } });
    await raw.idempotencyKey.deleteMany({ where: { response: { contains: tenantId } } }); // the run's own keys
    await raw.product.update({ where: { id: productId }, data: { currentStock: START_STOCK } });
    await raw.product.update({
      where: { id: otherProductId },
      data: { currentStock: START_STOCK },
    });
  }

  /** Block until Postgres shows `n` backends waiting on a template row lock. */
  async function waitForBlockedOnTemplateLock(n: number) {
    // 20 s, counted in polls: some tests here stop the clock
    for (let poll = 0; ; poll++) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query ILIKE '%FOR NO KEY UPDATE%' AND query LIKE '%"OrderTemplate"%'`,
      );
      if (Number(rows[0].n) >= n) return;
      if (poll >= 400) {
        throw new Error(`only ${rows[0].n} of ${n} runs reached the template lock within 20 s`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  function buildTemplatesService(prismaForService: PrismaService, ordersService: OrdersService) {
    return new OrderTemplatesService(
      prismaForService,
      tenantCtx,
      ordersService,
      { checkAuthorized: async () => ({ blocked: [] }) } as any,
      { sendToCustomer: jest.fn().mockResolvedValue(undefined) } as any,
      { get: jest.fn().mockResolvedValue("0") } as any, // settings.taxRate: 0% keeps the sums plain
      {
        assertLinesSellable: jest.fn().mockResolvedValue(undefined),
        checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
      } as any,
      { read: async () => "off" } as any,
      new RegulatedVisibilityService(prismaForService),
    );
  }

  // Only T1 exists while the cron test runs: the cron generates EVERY due template of the tenant.
  const makeTemplate = (name: string, pid: string) =>
    raw.orderTemplate.create({
      data: {
        tenantId,
        customerId,
        name,
        createdAt: new Date("2026-01-01T00:00:00Z"), // a catch-up run skips a template newer than the missed run
        daysOfWeek: ALL_WEEKDAYS,
        createdByRole: UserRole.OPERATOR,
        itemsEditedByRole: UserRole.OPERATOR,
        items: { create: [{ tenantId, productId: pid, qty: TEMPLATE_QTY }] },
      },
    });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();

    const ordersService = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      tenantCtx,
      gateway: {
        emitOrderCreated: jest.fn(),
        emitUrgentOrder: jest.fn(),
        emitOrderStatusChanged: jest.fn(),
        emitLowStock: jest.fn(),
      },
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      entitlements: { hasFlag: async () => true },
      systemConfig: { get: async () => "0", getAll: async () => ({}) }, // settings.taxRate: 0% keeps the sums plain
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
        checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      invoicesService: {
        findOpenOrderDraft: async () => null,
        revertLinkedInvoicesForOrderEdit: async () => undefined,
        resyncOrderInvoicesForEdit: async () => [],
        ...INVOICE_EDIT_STUBS,
        reconcileOrderDraftInvoice: async () => undefined,
      },
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      oversellReader: { read: async () => "off" },
    }) as OrdersService;
    templates = buildTemplatesService(prisma, ordersService);

    tenantId = (
      await raw.tenant.create({ data: { slug, name: `B1054 race ${slug}`, status: "ACTIVE" } })
    ).id;
    // The cron lists ACTIVE tenants from the whole database; narrow that one read to ours. Every
    // other member is forwarded to the real PrismaService, bound to it (its internals are private).
    const scoped = new Proxy(prisma, {
      get(target, key) {
        if (key === "tenant")
          return {
            findMany: (args: any) =>
              raw.tenant.findMany({ ...args, where: { ...args.where, id: tenantId } }),
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    cronTemplates = buildTemplatesService(scoped as unknown as PrismaService, ordersService);

    const opUser = await raw.user.create({
      data: { email: `op-${run}@example.test`, username: `op-${run}`, role: "OPERATOR", tenantId },
    });
    operator = {
      sub: opUser.id,
      username: opUser.username,
      role: UserRole.OPERATOR,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const buyer = await raw.user.create({
      data: {
        email: `buyer-${run}@example.test`,
        username: `buyer-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    customerId = (
      await raw.customer.create({
        data: { userId: buyer.id, businessName: `Cust ${run}`, contactName: "B1054", tenantId },
      })
    ).id;
    const product = (name: string) =>
      raw.product.create({
        data: {
          tenantId,
          name: `${name} ${run}`,
          unit: "each",
          pricePerUnit: 10,
          currentStock: START_STOCK,
        },
      });
    productId = (await product("p1")).id;
    otherProductId = (await product("p2")).id;
    templateId = (await makeTemplate(`T1 ${run}`, productId)).id;
  });

  beforeEach(reset);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    const where = { where: { tenantId } };
    await raw.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
    await raw.orderItem.deleteMany(where).catch(swallow);
    await reset().catch(swallow);
    await raw.orderTemplateItem.deleteMany(where).catch(swallow);
    await raw.orderTemplate.deleteMany(where).catch(swallow);
    await raw.product.deleteMany(where).catch(swallow);
    await raw.customer.deleteMany(where).catch(swallow);
    await raw.auditLog.deleteMany(where).catch(swallow);
    await raw.user.deleteMany(where).catch(swallow);
    await raw.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    await _resetLockPoolForTests();
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  });

  it("REG-B1054: the cron and a manual run started together on one template place ONE order of 5", async () => {
    const holder = new Client({ connectionString: requireLocalDatabaseUrl() });
    await holder.connect();
    let cron: Promise<void> | undefined;
    let manual: Promise<any> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM "OrderTemplate" WHERE id = $1 FOR NO KEY UPDATE`, [
        templateId,
      ]);
      cron = cronTemplates.generateDailyOrders();
      manual = generate();
      // Both runs have passed their unlocked checks (no order exists) and now wait for the lock.
      await waitForBlockedOnTemplateLock(2);
    } finally {
      await holder.query("COMMIT").catch(() => undefined);
      await holder.end().catch(() => undefined);
      // Never leave a run in flight past a barrier timeout: its writes would overlap reset()/afterAll.
      await Promise.allSettled([cron, manual].filter(Boolean));
    }
    const [cronResult, manualResult] = await Promise.allSettled([cron!, manual!]);
    expect(cronResult.status).toBe("fulfilled");
    expect(manualResult.status).toBe("fulfilled");

    // The persisted numbers are asserted before the manual caller's answer. With the template lock
    // reverted, the red run is usually the barrier above timing out (nothing blocks on the lock), not
    // a wrong value here; without the replay re-read two orders are placed and the merge folds them
    // into one carrying qty 10 and stock 90.
    const all = await orders();
    expect(all.filter((o) => o.templateId === templateId).map((o) => qtyOf(o))).toEqual([
      TEMPLATE_QTY,
    ]);
    expect(await stock()).toBe(START_STOCK - TEMPLATE_QTY);
    // whichever run won the lock, the manual caller is answered with the one order that exists
    expect((manualResult as PromiseFulfilledResult<any>).value.id).toBe(all[0].id);
  });

  describe("W-3534: the 08:00 UTC run of a Los Angeles business, Friday Jan 1", () => {
    const RUN = new Date("2027-01-01T08:00:00Z");
    const JAN_1 = new Date("2027-01-01T00:00:00Z");
    const clockAt = (now: string) =>
      jest.useFakeTimers({
        now: new Date(now),
        doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
      });
    const made = async () => (await orders()).map((o) => [o.createdAt, o.requestedDeliveryDate]);

    beforeAll(() =>
      raw.tenantConfig.create({ data: { tenantId, timezone: "America/Los_Angeles" } }),
    );
    afterEach(() => jest.useRealTimers());
    afterAll(() => raw.tenantConfig.delete({ where: { tenantId } }));

    it.each([
      ["pressed at 5 PM the evening before", "2027-01-01T01:00:00Z", "2026-12-31"],
      ["pressed at 11 PM the evening before", "2027-01-01T07:00:00Z", "2026-12-31"],
      ["pressed at 10:30 PM and moved to Monday", "2027-01-01T06:30:00Z", "2027-01-04"],
    ])("%s: Friday's order is still made", async (_what, at, dated) => {
      clockAt(at);
      const { id } = await generate();
      // CONFIRMED, so the customer's waiting orders are not joined and both rows stay readable
      await raw.order.update({
        where: { id },
        data: { status: "CONFIRMED", requestedDeliveryDate: new Date(dated) },
      });
      jest.setSystemTime(RUN);
      await cronTemplates.runDailyOrders();
      expect(await made()).toEqual([
        [new Date(at), new Date(dated)],
        [RUN, JAN_1],
      ]);
      expect(await stock()).toBe(START_STOCK - 2 * TEMPLATE_QTY);
    });

    it.each<[string, (id: string, otherTemplateId: string) => Promise<unknown>]>([
      [
        "joined to another order",
        async (_id, otherTemplateId) => {
          jest.setSystemTime(new Date("2027-01-01T08:11:00Z"));
          await generate(otherTemplateId); // the customer's waiting orders become one
          expect(await orders()).toHaveLength(1);
        },
      ],
      [
        "moved to Monday",
        (id) =>
          raw.order.update({
            where: { id },
            data: { status: "CONFIRMED", requestedDeliveryDate: new Date("2027-01-04") },
          }),
      ],
      [
        "deleted",
        async (id) => {
          await raw.orderItem.deleteMany({ where: { orderId: id } });
          await raw.order.delete({ where: { id } });
        },
      ],
    ])("pressed after midnight and %s: no run of the day makes it again", async (_what, change) => {
      const total = async () => (await orders()).reduce((sum, o) => sum + qtyOf(o), 0);
      const otherTemplateId = (await makeTemplate(`T2 ${run}`, otherProductId)).id;
      try {
        // not due on any day, so only the press uses it
        await raw.orderTemplate.update({
          where: { id: otherTemplateId },
          data: { daysOfWeek: [] },
        });
        clockAt("2027-01-01T08:10:00Z"); // 00:10 on Friday in Los Angeles
        const { id } = await generate();
        await change(id, otherTemplateId);
        const before = await total();
        for (const hour of ["10", "12"]) {
          jest.setSystemTime(new Date(`2027-01-01T${hour}:00:00Z`));
          await cronTemplates.generateDailyOrders(new Date(`2027-01-01T${hour}:00:00Z`));
        }
        expect(await total()).toBe(before);
      } finally {
        await reset();
        await raw.orderTemplateItem.deleteMany({ where: { templateId: otherTemplateId } });
        await raw.orderTemplate.delete({ where: { id: otherTemplateId } });
      }
    });

    it("pressed twice on purpose: two orders, and the runs add none", async () => {
      clockAt("2027-01-01T08:10:00Z");
      const { id } = await generate();
      await raw.order.update({ where: { id }, data: { status: "CONFIRMED" } });
      jest.setSystemTime(new Date("2027-01-01T08:20:00Z"));
      await generate();
      await cronTemplates.generateDailyOrders(new Date("2027-01-01T10:00:00Z"));
      expect(await orders()).toHaveLength(2);
    });

    it("two copies of the run at once, then the run again: one order", async () => {
      clockAt(RUN.toISOString());
      await Promise.all([1, 2].map(() => cronTemplates.generateDailyOrders(RUN)));
      await cronTemplates.runDailyOrders();
      expect(await made()).toEqual([[RUN, JAN_1]]);
      expect(await stock()).toBe(START_STOCK - TEMPLATE_QTY);
    });
  });

  describe("W-3673: the 08:00 UTC run of a Los Angeles business never came, 10:00 catches it up", () => {
    const LATE = new Date("2027-01-01T10:00:00Z");
    beforeAll(async () => {
      await raw.tenantConfig.create({ data: { tenantId, timezone: "America/Los_Angeles" } });
      // older than the missed run, whatever the machine's own date is
      await raw.orderTemplate.update({
        where: { id: templateId },
        data: { createdAt: new Date("2026-01-01T00:00:00Z") },
      });
    });
    beforeEach(() =>
      jest.useFakeTimers({
        now: LATE,
        doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
      }),
    );
    afterEach(() => jest.useRealTimers());
    afterAll(() => raw.tenantConfig.delete({ where: { tenantId } }));

    it.each<[string, () => Promise<unknown>]>([
      ["two catch-ups at once", () => cronTemplates.generateDailyOrders(LATE)],
      ["a catch-up beside a person's Generate now", () => generate()],
    ])("%s: one order", async (_what, twin) => {
      const holder = new Client({ connectionString: requireLocalDatabaseUrl() });
      await holder.connect();
      const runs: Array<Promise<unknown>> = [];
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM "OrderTemplate" WHERE id = $1 FOR NO KEY UPDATE`, [
          templateId,
        ]);
        runs.push(cronTemplates.generateDailyOrders(LATE), twin());
        await waitForBlockedOnTemplateLock(2);
      } finally {
        await holder.query("COMMIT").catch(() => undefined);
        await holder.end().catch(() => undefined);
        await Promise.allSettled(runs);
      }
      await Promise.all(runs);
      await cronTemplates.generateDailyOrders(new Date("2027-01-01T12:00:00Z"));
      expect((await orders()).map((o) => qtyOf(o))).toEqual([TEMPLATE_QTY]);
      expect(await stock()).toBe(START_STOCK - TEMPLATE_QTY);
    });
  });

  it("pin (accepted limit): an order that lost a merge is no longer a replay target, so a retry places a new one", async () => {
    const other = await makeTemplate(`T2 ${run}`, otherProductId);
    try {
      const first = await generate(templateId);
      await generate(other.id); // the pending-order merge folds T1's order into T2's newer one
      expect(await raw.order.findUnique({ where: { id: first.id } })).toBeNull();

      const retry = await generate(templateId); // inside the 30 s window, but the marker is gone

      expect(retry.id).not.toBe(first.id);
      expect(await stock(productId)).toBe(START_STOCK - 2 * TEMPLATE_QTY); // taken twice
    } finally {
      await reset(); // orders first: they reference the template
      await raw.orderTemplateItem.deleteMany({ where: { templateId: other.id } });
      await raw.orderTemplate.delete({ where: { id: other.id } });
    }
  });
});
