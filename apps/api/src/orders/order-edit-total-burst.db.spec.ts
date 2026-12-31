/**
 * W-3683, the real app on real Postgres over HTTP (AppModule with its own 8 + 2 connections; only Bull queues are stubs):
 * a burst of asks never holds the pool, so every ask gets a total or the coded 503 and a Save beside them lands.
 * SAFETY: two throwaway `qa-w3683burst-*` tenants (`assertTestTenant`), wiped in `afterAll`.
 */
import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import request from "supertest";
import type { INestApplication } from "@nestjs/common";
import { getQueueToken } from "@nestjs/bull";
import { Test } from "@nestjs/testing";
import { registerGlobalExceptionFilters } from "../common/global-exception-filters";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { deleteTestTenants } from "../invoices/correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const PASSWORD = "Acme-pass-1";
type Shop = Record<"tenantId" | "slug" | "customerId" | "productId" | "token", string>;
type Sale = { id: string; line: string; shop: Shop };

describeDb("W-3683: a burst of asks on the real app", () => {
  const env = process.env;
  let app: INestApplication;
  let prisma: any;
  let planVersionId: string;
  const shops: Shop[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    process.env = {
      ...env,
      JWT_SECRET: randomUUID() + randomUUID(),
      JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
    };
    // Required here so the environment above is read when the module is built.
    const { AppModule } = require("../app.module");
    const { PrismaService } = require("../prisma/prisma.service");
    const { StaffAccountMailProcessor } = require("../auth/staff-account-mail.processor");
    const { BuyerAccountMailProcessor } = require("../buyer/buyer-account-mail.processor");
    const { SignupMailProcessor } = require("../tenants/signup-mail.processor");
    const queue = { add: jest.fn(), process: jest.fn(), on: jest.fn(), close: jest.fn() };
    const names = [
      "product-import",
      "legacy-import-stage",
      ...[StaffAccountMailProcessor, BuyerAccountMailProcessor, SignupMailProcessor].map(
        (p) => Reflect.getMetadata("bull:module_queue", p).name as string,
      ),
    ];
    let builder = Test.createTestingModule({ imports: [AppModule] });
    for (const n of names) builder = builder.overrideProvider(getQueueToken(n)).useValue(queue);
    app = (await builder.compile()).createNestApplication();
    app.useGlobalPipes(buildGlobalValidationPipe());
    registerGlobalExceptionFilters(app);
    await listenOnLoopback(app);
    prisma = app.get(PrismaService);
    expect(prisma.pgPool.options.max).toBe(8);

    const plan = { name: "Acme plan", isCustom: false, featureFlags: ["flag.sales_agents"] };
    const version = await prisma.planVersion.create({
      data: {
        version: 1_900_000_000 + Math.floor(Math.random() * 99_999_999),
        notes: "order-edit-total-burst.db.spec.ts (spec-owned, deleted at its end)",
        definitions: {
          create: ["STARTER", "GROWTH", "SCALE"].map((planKey) => ({ planKey, ...plan })),
        },
      },
    });
    planVersionId = version.id;
    shops.push(await open("a"), await open("b"));
  }, 180_000);

  const open = async (name: string): Promise<Shop> => {
    const slug = assertTestTenant(
      `qa-w3683burst-${name}-${RUN}`,
      "order-edit-total-burst.db.spec.ts",
    ) as string;
    const tenant = await prisma.tenant.create({
      data: { slug, name: "Acme", status: "ACTIVE", planVersionId },
    });
    const tenantId = tenant.id as string;
    await prisma.tenantConfig.create({ data: { tenantId, businessName: "Acme" } });
    const person = (role: string) =>
      prisma.user.create({
        data: {
          tenantId,
          username: `${role}-${RUN}`,
          email: `${role}-${RUN}@example.invalid`,
          role,
          status: "ACTIVE",
          password: bcrypt.hashSync(PASSWORD, 4),
        },
      });
    await person("TENANT_ADMIN");
    const buyer = await person("CUSTOMER");
    const customer = await prisma.customer.create({
      data: { tenantId, userId: buyer.id, businessName: "Acme Retail", contactName: "Pat" },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: "Widget", unit: "ea", pricePerUnit: 10, currentStock: 100_000 },
    });
    const signedIn = await request(app.getHttpServer())
      .post("/auth/login")
      .set("X-Tenant-Slug", slug)
      .send({ username: `TENANT_ADMIN-${RUN}`, password: PASSWORD });
    expect(signedIn.body.accessToken).toEqual(expect.any(String));
    const token = signedIn.body.accessToken;
    return { tenantId, slug, customerId: customer.id, productId: product.id, token };
  };

  afterAll(async () => {
    const all = shops.map((s) => s.tenantId);
    await prisma.tenantConfig.deleteMany({ where: { tenantId: { in: all } } });
    await deleteTestTenants(prisma, all);
    if (planVersionId) {
      await prisma.planDefinition.deleteMany({ where: { planVersionId } });
      await prisma.planVersion.deleteMany({ where: { id: planVersionId } });
    }
    await app?.close();
    process.env = env;
  }, 120_000);

  /** A delivered order of 1 at 10.00 with its sent invoice. */
  const sold = async (shop: Shop): Promise<Sale> => {
    const { tenantId, customerId, productId } = shop;
    const n = ++seq;
    const line = {
      tenantId,
      productId,
      name: "Widget",
      qty: 1,
      deliveredQty: 1,
      unitPrice: 10,
      subtotal: 10,
      status: "DELIVERED",
    };
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId,
        orderNumber: `ORD-${RUN}-${n}`,
        status: "DELIVERED",
        subtotal: 10,
        total: 10,
      },
    });
    const [{ id }] = await prisma.orderItem.createManyAndReturn({
      data: [{ ...line, orderId: order.id }],
    });
    await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: order.id,
        invoiceNumber: `INV-${RUN}-${n}`,
        status: "SENT",
        sentAt: new Date(),
        issueDate: new Date(),
        subtotal: 10,
        total: 10,
        items: {
          create: [
            {
              tenantId,
              orderItemId: id,
              productId,
              description: "Widget",
              qty: 1,
              unitPrice: 10,
              subtotal: 10,
            },
          ],
        },
      },
    });
    return { id: order.id, line: id, shop };
  };
  const sales = async (n: number, shop = shops[0]) => {
    const made: Sale[] = [];
    for (let i = 0; i < n; i++) made.push(await sold(shop));
    return made;
  };
  const send = async (method: "post" | "patch", sale: Sale, tail: string, qty: number) => {
    const from = Date.now();
    const res = await request(app.getHttpServer())
      [method](`/orders/${sale.id}/items${tail}`)
      .set("X-Tenant-Slug", sale.shop.slug)
      .set("Authorization", `Bearer ${sale.shop.token}`)
      .send({
        items: [{ id: sale.line, productId: sale.shop.productId, qty }],
        ...(tail ? {} : { ackSentRevert: true }),
      });
    return { status: res.status, body: res.body, took: Date.now() - from };
  };
  const ask = (sale: Sale, qty = 7) => send("post", sale, "/total", qty);
  const save = (sale: Sale, qty = 3) => send("patch", sale, "", qty);
  /** What the app keeps: `start` = right after a start, nothing; `pause` = its 5 s settings ran out. */
  const forget = (since: "start" | "pause") => {
    for (const mod of (app as any).container.getModules().values())
      for (const { instance } of mod.providers.values()) {
        if (instance?.cached?.expiresAt) instance.cached = null;
        if (since === "start" && instance?.cache instanceof Map) instance.cache.clear();
      }
  };
  const burst = async (label: string, asked: Sale[], others: Sale[]) => {
    const going = [others.map((o) => save(o)), asked.map((o) => ask(o))].map((g) => Promise.all(g));
    const [saves, asks] = await Promise.all(going);
    const note = (all: typeof asks) => all.map((a) => `${a.status}:${a.took}`).join(" ");
    process.stdout.write(`W-3683 burst ${label}: Saves ${note(saves)} | asks ${note(asks)}\n`);
    return { saves, asks };
  };
  type Round = Awaited<ReturnType<typeof burst>>;
  const allAnswered = (rounds: Round[], within = 3_000) => {
    for (const { saves, asks } of rounds) {
      expect(asks.map((a) => a.body.total ?? a.body.code)).toEqual(asks.map(() => 70));
      expect(saves.map((s) => s.status)).toEqual(saves.map(() => 200));
      expect(Math.max(...saves.map((s) => s.took))).toBeLessThan(within);
    }
  };

  it("ten asks and a Save, cold, then warm three times: every one is answered", async () => {
    const [other, ...asked] = await sales(11);
    const rounds: Round[] = [];
    for (const label of ["cold", "warm", "after a pause", "warm"]) {
      if (label === "cold") forget("start");
      if (label === "after a pause") forget("pause");
      rounds.push(await burst(label, asked, [other]));
    }
    allAnswered(rounds);
  }, 120_000);

  // The last rounds: the kept 5 s setting ends inside the burst, so it is read beside the open transactions (W-3880).
  it("ten asks and nine Saves, cold, warm, and a setting that ends in the middle: every one is answered", async () => {
    const made = await sales(19);
    const rounds: Round[] = [];
    for (const label of ["cold", "warm", "warm"]) {
      forget(label === "cold" ? "start" : "pause");
      rounds.push(await burst(`nine Saves ${label}`, made.slice(9), made.slice(0, 9)));
    }
    const { EntitlementsModeService } = require("../billing/entitlements-mode.service");
    const mode = app.get<any>(EntitlementsModeService, { strict: false });
    for (const left of [300, 600, 1_000]) {
      mode.cached = { value: "shadow", expiresAt: Date.now() + left };
      rounds.push(await burst(`nine Saves, ends at ${left}`, made.slice(9), made.slice(0, 9)));
    }
    allAnswered(rounds, 4_500); // nine Saves on one customer wait for each other; a stall takes over 5 s
  }, 120_000);

  it("a second burst more than 5 s after the first: every one is answered", async () => {
    const [other, ...asked] = await sales(11);
    const rounds = [await burst("first", asked, [other])];
    await new Promise((go) => setTimeout(go, 6_000)); // the real clock: the app's 5 s settings run out
    rounds.push(await burst("6 s later", asked, [other]));
    allAnswered(rounds);
  }, 120_000);

  it("thirty asks and a Save: a total or the coded 503 for each, the Save in under 3 s", async () => {
    const [other, ...asked] = await sales(31);
    forget("start");
    const { saves, asks } = await burst("thirty", asked, [other]);
    for (const a of asks) {
      if (a.status === 200) expect(a.body.total).toBe(70);
      else expect([a.status, a.body.code]).toEqual([503, "LOCK_UNAVAILABLE"]);
      expect(a.took).toBeLessThan(10_000);
    }
    expect(asks.filter((a) => a.status === 200).length).toBeGreaterThanOrEqual(10);
    expect(saves[0].status).toBe(200);
    expect(saves[0].took).toBeLessThan(3_000);
    expect((await ask(asked[0])).body.total).toBe(70); // every place was given back
  }, 120_000);

  it("one ask with every kept setting forgotten makes no read on a second connection inside its transaction", async () => {
    const [sale] = await sales(1);
    const { OrdersService } = require("./orders.service");
    const orders: any = app.get(OrdersService, { strict: false });
    const inEdit = new AsyncLocalStorage<{ tx: boolean }>();
    const second: string[] = [];
    let opened = 0;
    const edit = orders.updateOrderItems.bind(orders);
    const transaction = prisma.$transaction.bind(prisma);
    const query = prisma.pgPool.query.bind(prisma.pgPool);
    const spies = [
      jest
        .spyOn(orders, "updateOrderItems")
        .mockImplementation((...args) => inEdit.run({ tx: false }, () => edit(...args))),
      jest.spyOn(prisma, "$transaction").mockImplementation((fn: any, opts) => {
        if (typeof fn !== "function" || !inEdit.getStore()) return transaction(fn, opts);
        opened++;
        return transaction((tx: any) => inEdit.run({ tx: true }, () => fn(tx)), opts);
      }),
      jest.spyOn(prisma.pgPool, "query").mockImplementation((...args: any[]) => {
        if (inEdit.getStore()?.tx) second.push(String(args[0]?.text ?? args[0]));
        return query(...args);
      }),
    ];
    try {
      forget("start");
      expect((await ask(sale)).body.total).toBe(70);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(opened).toBeGreaterThan(0);
    expect(second).toEqual([]);
  }, 60_000);

  it("asks of two businesses in one burst: each gets its own order's total", async () => {
    const [a, b] = [await sales(6), await sales(6, shops[1])];
    const mixed = a.flatMap((sale, i) => [sale, b[i]]);
    const asks = await Promise.all(mixed.map((sale, i) => ask(sale, i + 1)));
    expect(asks.map((r) => [r.body.total, r.body.lines?.[0].id])).toEqual(
      mixed.map((sale, i) => [(i + 1) * 10, sale.line]),
    );
  }, 60_000);
});
