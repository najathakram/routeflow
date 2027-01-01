/**
 * W-3672, real Postgres: a standing order was saved, the connection dropped before the answer came back, and somebody
 * touched the order before the run's second try. The run's key commits with the order and outlives it, so the order is
 * made once. The real run, the real merge on its lock, the real delete; only the lost answer and the pause are staged.
 *
 * Runs only under `npm run local:test:db`, on one throwaway `qa-w3672-<run>` tenant (assertTestTenant); afterAll deletes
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
import { IdempotencyService } from "../common/idempotency.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
import { OrderTemplatesService } from "./order-templates.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const AUTO = 10; // cases in the standing order
const CART = 3; // cases in the customer's own cart

describeDb("W-3672: a standing order saved with its answer lost is made once", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let templates: OrderTemplatesService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w3672-${run}`, "order-templates.run-key.db.spec.ts");
  let tenantId = "";
  let other: { tenantId: string; customerId: string; productId: string }; // W-2959: a second business
  let customerId = "";
  let productId = "";
  let operator: any;
  const sendToUser = jest.fn().mockResolvedValue(1);

  const as = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const all = () =>
    raw.order.findMany({
      where: { tenantId },
      include: { lineItems: true },
      orderBy: { createdAt: "asc" },
    });
  const cases = async () =>
    (await all()).map((o) => o.lineItems.reduce((sum, line) => sum + Number(line.qty), 0));
  const stock = async () =>
    Number((await raw.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const makeTemplate = (name: string, buyerId = customerId) =>
    raw.orderTemplate.create({
      data: {
        tenantId,
        customerId: buyerId,
        name,
        createdAt: new Date("2026-01-01T00:00:00Z"), // older than any run hour the spec stages
        daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
        createdByRole: "OPERATOR",
        itemsEditedByRole: "OPERATOR",
        items: { create: [{ tenantId, productId, qty: AUTO }] },
      },
    });

  /** `runs` runs at once; the first order saved loses its answer; `between` happens before the second try. */
  async function runWith(between: (savedId: string) => Promise<unknown>, runs = 1) {
    const real = prisma.tenantTransaction.bind(prisma);
    let dropped = false;
    const once = jest.spyOn(prisma, "tenantTransaction").mockImplementation((async (
      ...args: Parameters<typeof real>
    ) => {
      const out = await real(...args);
      if ((args[1] as { isolationLevel?: unknown } | undefined)?.isolationLevel || dropped)
        return out; // W-3898: the run's snapshot read is not the save
      dropped = true;
      throw new Error("connection lost");
    }) as never);
    const pause = jest.spyOn(templates as any, "pause").mockImplementation(async () => {
      const [saved] = await all();
      if (saved) await between(saved.id);
    });
    try {
      await Promise.all(Array.from({ length: runs }, () => templates.generateDailyOrders()));
      expect(pause).toHaveBeenCalledTimes(1);
    } finally {
      once.mockRestore();
      pause.mockRestore();
    }
  }

  const both = () => ({ where: { tenantId: { in: [tenantId, other.tenantId] } } });
  async function wipe() {
    const where = both();
    await raw.orderRevision.deleteMany(where);
    await raw.auditLog.deleteMany(where);
    await raw.stockMovement.deleteMany({
      where: { productId: { in: [productId, other.productId] } },
    });
    await raw.orderItem.deleteMany(where);
    await raw.order.deleteMany(where);
    await raw.idempotencyKey.deleteMany({ where: { response: { contains: tenantId } } });
    await raw.orderTemplateItem.deleteMany(where);
    await raw.orderTemplate.deleteMany(where);
    await raw.numberingSequence.deleteMany(where);
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await raw.tenant.create({ data: { slug, name: slug, status: "ACTIVE" } })).id;
    // The run lists the tenants of the whole database: narrow it to this one.
    const only = new Proxy(prisma, {
      get(target, key) {
        if (key === "tenant")
          return {
            findMany: (args: any) =>
              raw.tenant.findMany({ ...args, where: { ...args.where, id: tenantId } }),
          };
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
      { sendToCustomer: async () => undefined, sendToUser } as any,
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
    const twin = `${slug}-b`;
    const second = { tenantId: (await raw.tenant.create({ data: { slug: twin, name: twin } })).id };
    const buyer = { email: `${twin}@example.test`, username: twin, role: UserRole.CUSTOMER };
    const buyerId = (await raw.user.create({ data: { ...buyer, ...second } })).id;
    other = {
      ...second,
      customerId: (await raw.customer.create({ data: { ...customer, ...second, userId: buyerId } }))
        .id,
      productId: (await raw.product.create({ data: { ...product, ...second } })).id,
    };
  });

  beforeEach(async () => {
    await wipe();
    sendToUser.mockClear();
    await raw.product.update({ where: { id: productId }, data: { currentStock: 100 } });
    await makeTemplate("T1");
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    const where = both();
    await wipe().catch(swallow);
    await raw.product.deleteMany(where).catch(swallow);
    await raw.customer.deleteMany(where).catch(swallow);
    await raw.user.deleteMany(where).catch(swallow);
    await raw.tenant
      .deleteMany({ where: { id: { in: [tenantId, other.tenantId] } } })
      .catch(swallow);
    await _resetLockPoolForTests();
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  });

  it("the customer's cart joins it: one order of 10 + 3 cases, not 20 + 3", async () => {
    await runWith((savedId) =>
      as(async () => {
        const items = [{ productId, qty: CART }];
        const { id } = await orders.create({ customerId, items }, operator, {
          skipAutoMerge: true,
        });
        await raw.order.update({ where: { id }, data: { skipAutoMerge: false } });
        await orders.mergeAllPendingForCustomer(customerId);
        expect((await all()).map((o) => o.id)).toEqual([id]); // the standing order's own row is gone
        expect(id).not.toBe(savedId);
      }),
    );
    expect(await cases()).toEqual([AUTO + CART]);
    expect(await stock()).toBe(100 - AUTO - CART);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it("a person deletes it: it stays deleted, and the stock is back", async () => {
    await runWith((id) => as(() => orders.deleteOrder(id, operator)));
    expect(await cases()).toEqual([]);
    expect(await stock()).toBe(100);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it("a person cancels it: no second order", async () => {
    await runWith((id) => raw.order.update({ where: { id }, data: { status: "CANCELLED" } }));
    expect((await all()).map((o) => o.status)).toEqual(["CANCELLED"]);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it("a person moves it to another day: no second order", async () => {
    const requestedDeliveryDate = new Date("2030-01-07");
    await runWith((id) => raw.order.update({ where: { id }, data: { requestedDeliveryDate } }));
    expect(await cases()).toEqual([AUTO]);
  });

  it("the customer's second standing order folds it away in the same run: 20 cases for two, not 30", async () => {
    await makeTemplate("T2");
    await runWith(async () => undefined);
    expect(await cases()).toEqual([2 * AUTO]);
    expect(await stock()).toBe(100 - 2 * AUTO);
    await templates.generateDailyOrders(); // the whole run again, the same day
    expect(await cases()).toEqual([2 * AUTO]);
  });

  it("two runs at once, one loses its answer: each standing order once", async () => {
    await makeTemplate("T2");
    await runWith(async () => undefined, 2);
    expect((await cases()).reduce((sum, qty) => sum + qty, 0)).toBe(2 * AUTO);
    expect(await stock()).toBe(100 - 2 * AUTO);
  });

  it("W-3673: a restart after the first of two, a cart takes that order in, the next run makes the second only", async () => {
    await makeTemplate("T2");
    const tick = (hour: number) => new Date(new Date().setUTCHours(hour, 0, 0, 0));
    const real = (templates as any).createOrderFromTemplate.bind(templates);
    const create = jest.spyOn(templates as any, "createOrderFromTemplate");
    // the second template's work never starts: the run hangs there, as after a stop
    await new Promise<void>((resolve, reject) => {
      create.mockImplementationOnce(real).mockImplementationOnce(() => {
        resolve();
        return new Promise(() => {});
      });
      templates.generateDailyOrders(tick(6)).catch(reject);
    });
    create.mockRestore();
    expect(await cases()).toEqual([AUTO]);
    await as(async () => {
      const items = [{ productId, qty: CART }];
      const { id } = await orders.create({ customerId, items }, operator, { skipAutoMerge: true });
      await raw.order.update({ where: { id }, data: { skipAutoMerge: false } });
      await orders.mergeAllPendingForCustomer(customerId);
      expect((await all()).map((o) => o.id)).toEqual([id]); // the first order's own row is gone
    });
    for (const hour of [8, 10, 12]) await templates.generateDailyOrders(tick(hour));
    expect((await cases()).reduce((sum, qty) => sum + qty, 0)).toBe(2 * AUTO + CART);
    expect(await stock()).toBe(100 - 2 * AUTO - CART);
    expect(sendToUser.mock.calls.map(([, note]) => note.body)).toEqual([
      expect.stringContaining("made later than usual"), // from the run that made it, once
    ]);
  });

  it("W-3673: on trial at its own hour, active before the next run: nothing for today", async () => {
    const tick = (hour: number) => new Date(new Date().setUTCHours(hour, 0, 0, 0));
    const status = (to: "TRIAL" | "ACTIVE") =>
      raw.tenant.update({ where: { id: tenantId }, data: { status: to } });
    await status("TRIAL");
    try {
      await templates.generateDailyOrders(tick(6)); // no zone on record: 06:00 is its own hour
    } finally {
      await status("ACTIVE");
    }
    for (const hour of [8, 10, 12]) await templates.generateDailyOrders(tick(hour));
    expect(await all()).toEqual([]);
    expect(await stock()).toBe(100);
  });

  it("the key speaks for the run only: after a delete a person's press makes the order", async () => {
    await templates.generateDailyOrders();
    const [{ id, templateId }] = await all();
    await as(() => orders.deleteOrder(id, operator));
    await as(() => templates.generateOrderForUser(templateId as string, operator));
    expect(await cases()).toEqual([AUTO]);
  });

  // W-3962's rows, now in the one series typed orders use. The clock stands still: no number may come from it.
  describe("W-2959: every order of a business takes its own next number", () => {
    const MS = Date.now();
    const ORD = (from: number, count: number) =>
      Array.from({ length: count }, (_row, i) => `ORD-${String(from + i).padStart(5, "0")}`);
    const press = async () =>
      Promise.allSettled(
        (await raw.orderTemplate.findMany({ where: { tenantId } })).map((t) =>
          as(() => templates.generateOrderForUser(t.id, operator)),
        ),
      );
    const scheduled = () => templates.generateDailyOrders();
    const typed = (count: number) => () =>
      Promise.allSettled(
        Array.from({ length: count }, () =>
          as(() =>
            orders.create({ customerId, items: [{ productId, qty: 1 }] }, operator, {
              skipAutoMerge: true,
            }),
          ),
        ),
      );
    const have = (orderNumber: string) => () =>
      raw.order.create({ data: { tenantId, customerId, orderNumber, status: "DELIVERED" } });
    const inTurn =
      (...steps: Array<() => Promise<unknown>>) =>
      async () => {
        for (const step of steps) await step();
      };

    beforeEach(() => {
      jest.spyOn(Date, "now").mockReturnValue(MS);
      jest.spyOn(templates as any, "pause").mockResolvedValue(undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    // each standing order is another customer's, so nothing is folded together
    it.each<[string, () => Promise<unknown>, number, number, string[]]>([
      // what happens, the standing orders and the typed orders it makes, every number there afterwards
      ["Generate now, one alone", press, 1, 0, ORD(1, 1)],
      ["Generate now, two at once", press, 2, 0, ORD(1, 2)],
      ["Generate now, four at once", press, 4, 0, ORD(1, 4)],
      ["the scheduled run, one alone", scheduled, 1, 0, ORD(1, 1)],
      ["the scheduled run, two due", scheduled, 2, 0, ORD(1, 2)],
      ["the scheduled run, three due", scheduled, 3, 0, ORD(1, 3)],
      ["typed, the first order of a business", typed(1), 0, 1, ORD(1, 1)],
      ["typed, 4 at once", typed(4), 0, 4, ORD(1, 4)],
      ["typed, 8 at once", typed(8), 0, 8, ORD(1, 8)],
      ["typed, 12 at once", typed(12), 0, 12, ORD(1, 12)],
      ["typed, 20 at once", typed(20), 0, 20, ORD(1, 20)],
      ["typed, after an import", inTurn(have("ORD-00500"), typed(1)), 0, 1, ORD(500, 2)],
      [
        "typed, an import between two orders",
        inTurn(typed(1), have("ORD-00500"), typed(1)),
        0,
        2,
        [...ORD(1, 1), ...ORD(500, 2)],
      ],
      [
        "typed, a 13-digit number present",
        inTurn(have(`ORD-${MS}`), typed(1)),
        0,
        1,
        [...ORD(1, 1), `ORD-${MS}`],
      ],
      ["Generate now, after a typed order", inTurn(typed(1), press), 1, 1, ORD(1, 2)],
      [
        "the scheduled run, while 8 are typed",
        () => Promise.all([scheduled(), typed(8)()]),
        3,
        8,
        ORD(1, 11),
      ],
    ])(
      "%s: all made, no number twice, stock down once",
      async (_, make, count, typedCount, numbers) => {
        for (let i = 1; i < count; i++) {
          const name = `acme-${randomUUID()}`;
          const user = await raw.user.create({
            data: { email: `${name}@example.test`, username: name, role: "CUSTOMER", tenantId },
          });
          const data = { userId: user.id, businessName: name, contactName: name, tenantId };
          await makeTemplate(name, (await raw.customer.create({ data })).id);
        }

        await make(); // a refused press shows in the figures below

        const made = await all();
        expect({
          orders: made.map((o) => o.orderNumber).sort(),
          templates: new Set(made.flatMap((o) => o.templateId ?? [])).size,
          stock: await stock(),
          notices: sendToUser.mock.calls.map(([, note]) => note.body),
        }).toEqual({
          orders: numbers,
          templates: count,
          stock: 100 - count * AUTO - typedCount,
          notices: [],
        });
      },
    );

    it("two businesses save at the same moment: each goes on in its own series", async () => {
      await have("ORD-00041")();
      const { productId: theirs, ...b } = other;
      await raw.order.create({ data: { ...b, orderNumber: "ORD-00900", status: "DELIVERED" } });
      const save = () =>
        tenantCtx.run(b.tenantId, () =>
          orders.create(
            { customerId: b.customerId, items: [{ productId: theirs, qty: 1 }] },
            { ...operator, tenantId: b.tenantId },
            { skipAutoMerge: true },
          ),
        );
      await Promise.all([typed(5)(), ...Array.from({ length: 5 }, save)]);
      const theirOrders = await raw.order.findMany({ where: { tenantId: b.tenantId } });
      expect({
        ours: (await all()).map((o) => o.orderNumber).sort(),
        theirs: theirOrders.map((o) => o.orderNumber).sort(),
      }).toEqual({ ours: ORD(41, 6), theirs: ORD(900, 6) });
    });

    describe.each<[string, () => Promise<unknown>]>([
      ["typed", typed(1)],
      ["standing", press],
    ])("the series is used up, %s", (_kind, make) => {
      const LATER = MS + 600_000;
      const again = async () => {
        // ten minutes on: the first order is delivered, and a second press is no double click
        const data = { status: "DELIVERED", createdAt: new Date(MS - 600_000) } as const;
        await raw.order.updateMany({ where: { tenantId }, data });
        jest.spyOn(Date, "now").mockReturnValue(LATER);
        await make();
      };
      const numbers = async () => (await all()).map((o) => o.orderNumber).sort();
      const counter = async () =>
        (await raw.numberingSequence.findFirst({ where: { tenantId } }))?.nextNumber;

      it.each([
        ["with a counter row", 42],
        ["without one", undefined],
      ])("%s: the clock's number, and the series goes on after a delete", async (_, next) => {
        await have("ORD-00041")();
        if (next)
          await raw.numberingSequence.create({
            data: { tenantId, docType: "ORDER", prefix: "ORD-", padding: 5, nextNumber: next },
          });
        await have("ORD-999999999")();
        await make();
        expect(await numbers()).toEqual(["ORD-00041", `ORD-${MS}`, "ORD-999999999"]);
        expect(await counter()).toBe(next);
        await raw.order.deleteMany({ where: { tenantId, orderNumber: "ORD-999999999" } });
        await again();
        expect(await numbers()).toEqual(["ORD-00041", "ORD-00042", `ORD-${MS}`]);
      });

      it("the last number is given out, then the clock's", async () => {
        await have("ORD-999999998")();
        await make();
        expect(await numbers()).toEqual(["ORD-999999998", "ORD-999999999"]);
        await again();
        expect(await numbers()).toEqual([`ORD-${LATER}`, "ORD-999999998", "ORD-999999999"]);
      });
    });

    it.each([
      [2, "made on the third try", "fulfilled", ORD(1, 3), 90],
      [3, "refused after three tries", "rejected", ORD(1, 3), 100],
    ])(
      "a standing order whose number is taken meanwhile %i times: %s",
      async (times, _, status, numbers, left) => {
        const real = prisma.tenantTransaction.bind(prisma);
        let taken = 0;
        jest.spyOn(prisma, "tenantTransaction").mockImplementation((async (
          ...args: Parameters<typeof real>
        ) => {
          const counter = await raw.numberingSequence.findFirst({ where: { tenantId } });
          if (counter && taken < times) {
            taken++;
            await have(ORD(counter.nextNumber - 1, 1)[0])();
          }
          return real(...args);
        }) as never);
        expect(await press()).toMatchObject([{ status }]);
        expect(taken).toBe(times);
        expect((await all()).map((o) => o.orderNumber).sort()).toEqual(numbers);
        expect(await stock()).toBe(left);
      },
    );

    it("another unique key that collides keeps its own answer: one try, nothing saved", async () => {
      const save = jest
        .spyOn(IdempotencyService.prototype, "saveOrThrow")
        .mockImplementation((_key, _tenant, _scope, _made, db) =>
          db.customer.create({
            data: {
              id: customerId,
              userId: operator.sub,
              businessName: "acme",
              contactName: "acme",
            },
          }),
        );
      expect(await press()).toMatchObject([{ reason: { code: "P2002" } }]);
      expect(save).toHaveBeenCalledTimes(1);
      expect(await all()).toEqual([]);
      expect(await stock()).toBe(100);
    });
  });
});
