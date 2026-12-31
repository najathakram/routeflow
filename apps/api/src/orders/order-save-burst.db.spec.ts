/**
 * W-3880, the real app on real Postgres over HTTP (AppModule with its own pools; only the Bull queues are stubs): ten
 * Saves at once are all stored without standing still, also when a kept setting runs out in the middle of them.
 * SAFETY: one throwaway `qa-w3880-*` tenant (`assertTestTenant`), wiped in `afterAll`.
 */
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

describeDb("W-3880: ten Saves at once on the real app", () => {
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

    const plan = { name: "Acme plan", isCustom: false, featureFlags: ["flag.sales_agents"] };
    const version = await prisma.planVersion.create({
      data: {
        version: 1_900_000_000 + Math.floor(Math.random() * 99_999_999),
        notes: "order-save-burst.db.spec.ts (spec-owned, deleted at its end)",
        definitions: {
          create: ["STARTER", "GROWTH", "SCALE"].map((planKey) => ({ planKey, ...plan })),
        },
      },
    });
    planVersionId = version.id;
    shops.push(await open("a"));
  }, 180_000);

  const open = async (name: string): Promise<Shop> => {
    const slug = assertTestTenant(
      `qa-w3880-${name}-${RUN}`,
      "order-save-burst.db.spec.ts",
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
    await prisma?.$disconnect();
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
  const save = async (sale: Sale, qty: number) => {
    const from = Date.now();
    const res = await request(app.getHttpServer())
      .patch(`/orders/${sale.id}/items`)
      .set("X-Tenant-Slug", sale.shop.slug)
      .set("Authorization", `Bearer ${sale.shop.token}`)
      .send({
        items: [{ id: sale.line, productId: sale.shop.productId, qty }],
        ackSentRevert: true,
      });
    return { status: res.status, body: res.body, took: Date.now() - from };
  };

  it("ten Saves at once: with every kept setting gone, kept, and running out in the middle", async () => {
    const { EntitlementsModeService } = require("../billing/entitlements-mode.service");
    const mode = app.get<any>(EntitlementsModeService, { strict: false });
    const made = await sales(10);
    /** Every setting any service keeps (5 s, 30 s, 60 s) ends in `left` ms; 0 = it is gone, as right after a start. */
    const endAll = (left: number) => {
      const ended: string[] = [];
      for (const mod of (app as any).container.getModules().values())
        for (const { instance } of [...mod.providers.values(), ...mod.injectables.values()])
          for (const [name, kept] of Object.entries<any>(instance ?? {})) {
            const entries: any[] = kept instanceof Map ? [...kept.values()] : [kept];
            if (!entries.some((e) => typeof e?.expiresAt === "number")) continue;
            ended.push(instance.constructor.name);
            if (left) for (const e of entries) e.expiresAt = Date.now() + left;
            else if (kept instanceof Map) kept.clear();
            else instance[name] = null;
          }
      // the first round comes right after the start, when most are not kept yet
      if (qty > 2)
        expect(ended).toEqual(
          expect.arrayContaining([
            "EntitlementsModeService",
            "EntitlementsService",
            "FeatureConfigStore",
            "FeatureResolverService",
            "PolicyService",
            "TenantStatusGuard",
          ]),
        );
    };
    let qty = 1;
    const rounds: [string, () => unknown][] = [
      ["every kept setting gone", () => endAll(0)],
      ["warm", () => undefined],
      ["every kept setting gone again", () => endAll(0)],
      ["after a pause", () => (mode.cached = null)],
      ...[100, 200, 300, 400, 600, 800, 1_000, 1_300].map((left): [string, () => unknown] => [
        `5 s setting ends after ${left} ms`,
        () => (mode.cached = { value: "shadow", expiresAt: Date.now() + left }),
      ]),
      ...[100, 300, 600, 1_000].map((left): [string, () => unknown] => [
        `every kept setting ends after ${left} ms`,
        () => endAll(left),
      ]),
    ];
    const seen: { round: string; answered: number; stored: number; slowest: number }[] = [];
    for (const [round, before] of rounds) {
      qty++;
      before();
      const saves = await Promise.all(made.map((sale) => save(sale, qty)));
      const orders = await prisma.order.findMany({ where: { id: { in: made.map((m) => m.id) } } });
      const stored = orders.filter((o: any) => Number(o.total) === qty * 10).length;
      const answered = saves.filter((s) => s.status === 200).length;
      seen.push({ round, answered, stored, slowest: Math.max(...saves.map((s) => s.took)) });
    }
    const line = seen
      .map((r) => `${r.round}: ${r.answered} answered, ${r.stored} stored, ${r.slowest} ms`)
      .join(" | ");
    process.stdout.write(`W-3880 ten Saves: ${line}\n`);
    // a stall takes 5 s (the transactions' own limit) or more; the Saves of one customer wait for each other
    expect(seen.filter((r) => r.answered < 10 || r.stored < 10 || r.slowest >= 4_500)).toEqual([]);
  }, 400_000);
});
