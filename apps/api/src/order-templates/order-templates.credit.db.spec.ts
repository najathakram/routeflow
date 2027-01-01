/**
 * W-1963 C4 (X1-O2): a standing order is judged once, inside createOrderFromTemplate, so the 06:00 cron, staff "Generate now"
 * and a buyer's Reorder all meet the credit limit. Real Postgres. `block` cannot be stored through the API yet, so the spec
 * stores it the way orders.credit-race.db.spec.ts does (a policy row), and switches the same row to `watch` for the Watch test.
 * One throwaway `qa-w1963c4-st-<run>` tenant (assertTestTenant); the customer's limit is 100.00 and the template is 500.00.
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
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersService } from "../orders/orders.service";
import { findAllOrdersImpl } from "../orders/order-list";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
import { OrderTemplatesService } from "./order-templates.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { INVOICE_EDIT_STUBS } from "../orders/testing/invoice-edit-stubs";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const START_STOCK = 1000;
const QTY = 50; // 50 x 10.00 = 500.00 against a limit of 100.00
const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];

describeDb("W-1963 C4: standing orders meet the credit limit, real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let policies: PolicyService;
  let templates: OrderTemplatesService;
  let ordersSvc: OrdersService;
  let cronTemplates: OrderTemplatesService;
  const sendToUser = jest.fn().mockResolvedValue(1);
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w1963c4-st-${run}`, "order-templates.credit.db.spec.ts");
  let tenantId = "";
  let operator: JwtPayload;
  let buyer: JwtPayload;
  let customerId = "";
  const productIds: string[] = [];
  const templateIds: string[] = [];

  const jwt = (id: string, role: UserRole, name: string) =>
    ({
      sub: id,
      username: name,
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;
  const as = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const generateAs = (user: JwtPayload, id = templateIds[0]) =>
    as(() => templates.generateOrderForUser(id, user)) as Promise<any>;
  const outcome = async (p: Promise<unknown>) => {
    try {
      return { ok: true as const, value: (await p) as any };
    } catch (e: any) {
      if (typeof e?.getStatus !== "function") throw e;
      return { ok: false as const, status: e.getStatus() as number, body: e.getResponse() as any };
    }
  };
  const setMode = async (value: "block" | "watch") => {
    await raw.policyValue.deleteMany({ where: { tenantId, key: "credit.limitMode" } });
    await raw.policyValue.create({
      data: {
        tenantId,
        key: "credit.limitMode",
        scopeType: "TENANT",
        value,
        reason: "order-templates.credit.db.spec",
      },
    });
    policies.invalidate(tenantId);
  };
  const orders = () => raw.order.findMany({ where: { tenantId }, include: { reviewFlags: true } });

  async function reset() {
    sendToUser.mockClear();
    await raw.orderReviewFlag.deleteMany({ where: { tenantId } });
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.stockMovement.deleteMany({ where: { product: { tenantId } } });
    await raw.orderItem.deleteMany({ where: { tenantId } });
    await raw.order.deleteMany({ where: { tenantId } });
    await raw.idempotencyKey.deleteMany({ where: { response: { contains: tenantId } } }); // the run's own keys
    await raw.product.updateMany({ where: { tenantId }, data: { currentStock: START_STOCK } });
  }

  function buildTemplatesService(p: PrismaService, ordersService: OrdersService) {
    return new OrderTemplatesService(
      p,
      tenantCtx,
      ordersService,
      { checkAuthorized: async () => ({ blocked: [] }) } as any,
      { sendToCustomer: jest.fn().mockResolvedValue(undefined), sendToUser } as any,
      { get: jest.fn().mockResolvedValue("0") } as any, // settings.taxRate: 0%
      {
        assertLinesSellable: jest.fn().mockResolvedValue(undefined),
        checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
      } as any,
      { read: async () => "off" } as any,
      new RegulatedVisibilityService(p),
    );
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    policies = new PolicyService(prisma);
    const ordersService = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      tenantCtx,
      policies,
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
      systemConfig: { get: async () => "0", getAll: async () => ({}) },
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
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        previewOrderCreditRelease: async () => [],
        releaseOrderCreditsInTx: async () => [],
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      oversellReader: { read: async () => "off" },
    }) as OrdersService;
    ordersSvc = ordersService;
    templates = buildTemplatesService(prisma, ordersService);
    tenantId = (await raw.tenant.create({ data: { slug, name: `C4 standing ${slug}` } })).id;
    const scoped = new Proxy(prisma, {
      get(target, key) {
        if (key === "tenant") return { findMany: async () => [{ id: tenantId }] }; // the cron sees only our tenant
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    cronTemplates = buildTemplatesService(scoped as unknown as PrismaService, ordersService);
    const op = await raw.user.create({
      data: { email: `op-${run}@example.test`, username: `op-${run}`, role: "OPERATOR", tenantId },
    });
    operator = jwt(op.id, UserRole.OPERATOR, op.username);
    const b = await raw.user.create({
      data: {
        email: `buyer-${run}@example.test`,
        username: `buyer-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    buyer = jwt(b.id, UserRole.CUSTOMER, b.username);
    customerId = (
      await raw.customer.create({
        data: {
          userId: b.id,
          businessName: `C4 cust ${run}`,
          contactName: "C4",
          tenantId,
          creditLimit: "100.00",
        },
      })
    ).id;
    for (let i = 0; i < 2; i += 1) {
      const p = await raw.product.create({
        data: {
          tenantId,
          name: `c4 p${i} ${run}`,
          unit: "each",
          pricePerUnit: 10,
          currentStock: START_STOCK,
        },
      });
      productIds.push(p.id);
      const t = await raw.orderTemplate.create({
        data: {
          tenantId,
          customerId,
          name: `C4 T${i} ${run}`,
          daysOfWeek: ALL_WEEKDAYS,
          isActive: i === 0, // only T0 runs unless a test switches T1 on
          createdByRole: UserRole.OPERATOR,
          itemsEditedByRole: UserRole.OPERATOR,
          items: { create: [{ tenantId, productId: p.id, qty: QTY }] },
        },
      });
      templateIds.push(t.id);
    }
    await setMode("block");
  }, 120_000);

  beforeEach(reset);

  afterAll(async () => {
    const swallow = () => undefined;
    const where = { where: { tenantId } };
    await reset().catch(swallow);
    await raw.orderTemplateItem.deleteMany(where).catch(swallow);
    await raw.orderTemplate.deleteMany(where).catch(swallow);
    await raw.policyValue.deleteMany(where).catch(swallow);
    await raw.product.deleteMany(where).catch(swallow);
    await raw.customer.deleteMany(where).catch(swallow);
    await raw.user.deleteMany(where).catch(swallow);
    await raw.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    await _resetLockPoolForTests();
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("block: the cron saves an over-limit standing order (500.00, limit 100.00) as a DRAFT with an open CREDIT_BLOCKED flag", async () => {
    await cronTemplates.generateDailyOrders();
    const [held, ...rest] = await orders();
    expect(rest).toHaveLength(0);
    expect(held.status).toBe("DRAFT");
    expect(held.reviewFlags.map((f) => [f.kind, f.resolvedAt])).toEqual([["CREDIT_BLOCKED", null]]);
    expect(held.reviewFlags[0].detail).toMatchObject({ limit: 100 });
    // a held draft took no stock
    expect(
      Number((await raw.product.findUniqueOrThrow({ where: { id: productIds[0] } })).currentStock),
    ).toBe(START_STOCK);
  });

  const held = (id: string, data: object) => raw.order.update({ where: { id }, data });
  it.each<[string, number, (id: string) => Promise<unknown>]>([
    ["cancelled", 1, (id) => held(id, { status: "CANCELLED" })],
    [
      "moved to another day",
      1,
      (id) => held(id, { requestedDeliveryDate: new Date("2030-01-07") }),
    ],
    ["deleted", 0, (id) => tenantCtx.run(tenantId, () => ordersSvc.deleteOrder(id, operator))],
  ])(
    "W-3672: a held draft saved with its answer lost, then %s: no second order",
    async (_what, left, change) => {
      const real = prisma.tenantTransaction.bind(prisma);
      let dropped = false;
      const lost = jest.spyOn(prisma, "tenantTransaction").mockImplementation((async (
        ...args: Parameters<typeof real>
      ) => {
        const out = await real(...args);
        if ((args[1] as { isolationLevel?: unknown } | undefined)?.isolationLevel || dropped)
          return out; // W-3898: the run's snapshot read is not the save
        dropped = true;
        throw new Error("connection lost");
      }) as never);
      const mine = () => raw.order.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } });
      const pause = jest.spyOn(cronTemplates as any, "pause").mockImplementation(async () => {
        const [draft] = await mine();
        expect(draft.status).toBe("DRAFT");
        await change(draft.id);
      });
      try {
        await cronTemplates.generateDailyOrders();
        expect(pause).toHaveBeenCalledTimes(1);
      } finally {
        lost.mockRestore();
        pause.mockRestore();
      }
      expect(await mine()).toHaveLength(left);
    },
  );

  it("block: buyer Reorder over the limit", async () => {
    const r = await outcome(generateAs(buyer));
    expect(r).toMatchObject({ ok: false, status: 409, body: { code: "CREDIT_LIMIT_REFUSED" } });
    expect(JSON.stringify(r.ok ? {} : r.body)).not.toMatch(/\d{3}/); // the generic sentence: no figures
    expect(await orders()).toHaveLength(0);
  });

  it("block: staff generate over the limit", async () => {
    const r = await outcome(generateAs(operator));
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      body: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect(await orders()).toHaveLength(0);
  });

  it("block: a standing order inside the limit is placed as before", async () => {
    await raw.customer.update({ where: { id: customerId }, data: { creditLimit: "1000.00" } });
    try {
      const r = await generateAs(operator);
      expect(r.status).toBe("PENDING");
    } finally {
      await raw.customer.update({ where: { id: customerId }, data: { creditLimit: "100.00" } });
    }
  });

  it("watch: the standing order is created and one row is written", async () => {
    await setMode("watch");
    try {
      const o = await generateAs(operator);
      expect(o.status).toBe("PENDING");
      const rows = await raw.auditLog.findMany({
        where: { tenantId, action: "credit-limit.watch", entityType: "Order", entityId: o.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].meta).toMatchObject({ site: "standing.create" });
    } finally {
      await setMode("block");
    }
  });

  it("held standing orders are counted on the review list and one notice is written per run", async () => {
    await raw.orderTemplate.update({ where: { id: templateIds[1] }, data: { isActive: true } });
    try {
      await cronTemplates.generateDailyOrders(); // T0 and T1 are both over the limit
      const list = await as(() =>
        findAllOrdersImpl(prisma, { needsReview: true } as any, operator),
      );
      expect(list.meta).toMatchObject({ total: 2, heldForCredit: 2 });
      expect(sendToUser).toHaveBeenCalledTimes(1); // one operator, one notice for the run (not one per order)
      expect(sendToUser.mock.calls[0][1].body).toMatch(/held for credit/);
    } finally {
      await raw.orderTemplate.update({ where: { id: templateIds[1] }, data: { isActive: false } });
    }
  });

  /** A 60.00 standing order (6 x 10.00) on its own product: two of them fit a limit of 100.00 only one at a time. */
  async function sixtyTemplate(tag: string) {
    const p = await raw.product.create({
      data: {
        tenantId,
        name: `w2191 ${tag} ${run}`,
        unit: "each",
        pricePerUnit: 10,
        currentStock: START_STOCK,
      },
    });
    const t = await raw.orderTemplate.create({
      data: {
        tenantId,
        customerId,
        name: `W2191 ${tag} ${run}`,
        daysOfWeek: ALL_WEEKDAYS,
        isActive: true,
        createdByRole: UserRole.OPERATOR,
        itemsEditedByRole: UserRole.OPERATOR,
        items: { create: [{ tenantId, productId: p.id, qty: 6 }] },
      },
    });
    return { templateId: t.id, productId: p.id };
  }
  const dropSixty = async (made: { templateId: string; productId: string }[]) => {
    await raw.orderTemplateItem.deleteMany({
      where: { templateId: { in: made.map((m) => m.templateId) } },
    });
    await raw.orderTemplate.deleteMany({ where: { id: { in: made.map((m) => m.templateId) } } });
    await raw.stockMovement.deleteMany({
      where: { productId: { in: made.map((m) => m.productId) } },
    });
    await raw.product.deleteMany({ where: { id: { in: made.map((m) => m.productId) } } });
  };

  it("W-2191: of two standing orders that pass the early check, only one lands under the limit", async () => {
    const made = [await sixtyTemplate("a"), await sixtyTemplate("b")];
    const gate = ordersSvc.creditGate.bind(ordersSvc);
    let arrived = 0;
    let open: () => void = () => undefined;
    const both = new Promise<void>((r) => (open = r));
    ordersSvc.creditGate = async (...a: Parameters<typeof gate>) => {
      await gate(...a);
      arrived += 1;
      if (arrived >= 2) open();
      await both;
    };
    try {
      const outcomes = await Promise.all(
        made.map((m) => outcome(generateAs(operator, m.templateId))),
      );
      expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
      expect(outcomes.find((o) => !o.ok)).toMatchObject({
        status: 409,
        body: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
      });
      expect(await orders()).toHaveLength(1);
    } finally {
      ordersSvc.creditGate = gate;
      await reset();
      await dropSixty(made);
    }
  });

  it("W-2191: the cron holds an order refused only in the transaction as a DRAFT with the CREDIT_BLOCKED flag", async () => {
    const made = [await sixtyTemplate("held")];
    await raw.orderTemplate.update({ where: { id: templateIds[0] }, data: { isActive: false } });
    const gate = ordersSvc.creditGate.bind(ordersSvc);
    ordersSvc.creditGate = async (...a: Parameters<typeof gate>) => {
      await gate(...a); // passed: now another writer's 60.00 order lands before this one's transaction
      await raw.order.create({
        data: { customerId, status: "PENDING", subtotal: "60.00", total: "60.00", tenantId },
      });
    };
    try {
      await cronTemplates.generateDailyOrders();
      const mine = (await orders()).filter((o) => o.templateId === made[0].templateId);
      expect(mine).toHaveLength(1);
      expect(mine[0].status).toBe("DRAFT");
      expect(mine[0].reviewFlags.map((f) => f.kind)).toEqual(["CREDIT_BLOCKED"]);
      expect(mine[0].reviewFlags[0].detail).toMatchObject({ limit: 100 });
    } finally {
      ordersSvc.creditGate = gate;
      await raw.orderTemplate.update({ where: { id: templateIds[0] }, data: { isActive: true } });
      await reset();
      await dropSixty(made);
    }
  });
});
