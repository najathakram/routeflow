/**
 * B149 / B186 (SA-1418, PR-1) — real-Postgres pins for stopRegulatedRequirements.
 *
 * The answer is derived through the TENANT-SCOPED client (the one every run read and the completion
 * transaction use), so this proves the Prisma `where` / `select` shape (the relation filter on
 * `order.routeRunStopId`, the `order` select, the `in` lists) against the real schema, and that
 * another tenant's orders and categories never leak in. R1 a late-linked order, R2 a flag switched on
 * and off mid-run, R3 the product category when the line snapshot is empty, R4 tenant isolation,
 * R5 the delivered-items bypass, R6 the no-gated-category fast path.
 *
 * Collected only by `jest.db.config.js`; run via `npm run local:test:db`. SAFETY: throwaway
 * `qa-b149-<run>-<n>-<label>` tenants approved by `assertTestTenant`; `afterAll` deletes exactly the
 * tenants THIS run created, best-effort. Nothing touches a live tenant.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";
import { stopRegulatedRequirements, type RegulatedDeliveryDb } from "./regulated-delivery";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
function freshTenantSlug(label: string): string {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-b149-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "regulated-live-stop.db.spec.ts",
  );
}

describeDb("B149 / B186 stopRegulatedRequirements — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own pass/fail result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.orderItem.deleteMany({ where: { tenantId } });
    await prisma.order.deleteMany({ where: { tenantId } });
    await prisma.routeRunStop.deleteMany({ where: { tenantId } });
    await prisma.routeRun.deleteMany({ where: { tenantId } });
    await prisma.routeStop.deleteMany({ where: { tenantId } });
    await prisma.route.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.trackedCategory.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string) {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `B149 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: {
        email: `${tenantId}-${label}@example.invalid`,
        username: `${tenantId}-${label}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `B149 ${label}`,
        contactName: `B149 ${label}`,
        tenantId,
      },
    });
    const route = await prisma.route.create({ data: { name: `B149 route ${label}`, tenantId } });
    const run = await prisma.routeRun.create({
      data: { routeId: route.id, status: "IN_PROGRESS", scheduledDate: new Date(), tenantId },
    });
    let n = 0;
    const addStop = async () => {
      n += 1;
      const routeStop = await prisma.routeStop.create({
        data: { routeId: route.id, customerId: customer.id, stopNumber: n, tenantId },
      });
      return prisma.routeRunStop.create({
        data: {
          routeRunId: run.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: n,
          status: "PENDING",
          tenantId,
        },
      });
    };
    const category = (data: { requiresAgeCheck?: boolean; requiresIdCheck?: boolean }) =>
      prisma.trackedCategory.create({
        data: { tenantId, name: `cat-${randomUUID().slice(0, 6)}`, ...data },
      });
    const product = (trackedCategoryId: string | null) =>
      prisma.product.create({
        data: {
          name: `P ${randomUUID().slice(0, 6)}`,
          unit: "each",
          pricePerUnit: 10,
          trackedCategoryId,
          tenantId,
        },
      });
    /** An order, optionally linked to a stop, with one line (snapshot category and/or product). */
    const addOrder = async (opts: {
      stopId: string | null;
      lineCategoryId?: string | null;
      productId: string;
    }) => {
      const order = await prisma.order.create({
        data: {
          customerId: customer.id,
          status: "OUT_FOR_DELIVERY",
          orderNumber: `B149-${RUN_SUFFIX}-${randomUUID().slice(0, 6)}`,
          routeRunId: opts.stopId ? run.id : null,
          routeRunStopId: opts.stopId,
          subtotal: 10,
          tax: 0,
          total: 10,
          tenantId,
        },
      });
      const line = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: opts.productId,
          trackedCategoryId: opts.lineCategoryId ?? null,
          qty: 1,
          unitPrice: 10,
          subtotal: 10,
          tenantId,
        },
      });
      return { order, line };
    };
    const live = (stopIds: string[], orderItemIds?: string[]) =>
      tenantCtx.run(tenantId, async () =>
        stopRegulatedRequirements(prisma.forTenant() as unknown as RegulatedDeliveryDb, {
          stopIds,
          orderItemIds,
        }),
      );
    return { tenantId, addStop, category, product, addOrder, live };
  }

  const NONE = { requiresAge: false, requiresId: false };

  it("REG-B186 R1: an order linked to the stop AFTER dispatch makes it regulated on the next read", async () => {
    const t = await seedTenant("late");
    const stop = await t.addStop();
    const age = await t.category({ requiresAgeCheck: true });
    const gated = await t.product(age.id);
    expect((await t.live([stop.id])).get(stop.id)).toEqual(NONE);
    await t.addOrder({ stopId: stop.id, productId: gated.id });
    expect((await t.live([stop.id])).get(stop.id)).toEqual({
      requiresAge: true,
      requiresId: false,
    });
  });

  it("REG-B186 R2: a category flag switched on, then off, mid-run follows immediately", async () => {
    const t = await seedTenant("flip");
    const stop = await t.addStop();
    const cat = await t.category({});
    const gated = await t.product(cat.id);
    await t.addOrder({ stopId: stop.id, productId: gated.id });
    expect((await t.live([stop.id])).get(stop.id)).toEqual(NONE);
    await prisma.trackedCategory.update({
      where: { id: cat.id },
      data: { requiresAgeCheck: true, requiresIdCheck: true },
    });
    expect((await t.live([stop.id])).get(stop.id)).toEqual({ requiresAge: true, requiresId: true });
    await prisma.trackedCategory.update({
      where: { id: cat.id },
      data: { requiresAgeCheck: false, requiresIdCheck: false },
    });
    expect((await t.live([stop.id])).get(stop.id)).toEqual(NONE);
  });

  it("R3: the line snapshot category wins, else the product's current category", async () => {
    const t = await seedTenant("snap");
    const [s1, s2] = [await t.addStop(), await t.addStop()];
    const age = await t.category({ requiresAgeCheck: true });
    const id = await t.category({ requiresIdCheck: true });
    const plain = await t.product(null);
    const viaProduct = await t.product(age.id);
    await t.addOrder({ stopId: s1.id, productId: plain.id, lineCategoryId: id.id });
    await t.addOrder({ stopId: s2.id, productId: viaProduct.id });
    const out = await t.live([s1.id, s2.id]);
    expect(out.get(s1.id)).toEqual({ requiresAge: false, requiresId: true });
    expect(out.get(s2.id)).toEqual({ requiresAge: true, requiresId: false });
  });

  it("R4: another tenant's gated orders and categories never reach this tenant's stop", async () => {
    const a = await seedTenant("iso-a");
    const b = await seedTenant("iso-b");
    const stopA = await a.addStop();
    const stopB = await b.addStop();
    const catB = await b.category({ requiresAgeCheck: true, requiresIdCheck: true });
    const gatedB = await b.product(catB.id);
    await b.addOrder({ stopId: stopB.id, productId: gatedB.id });
    expect((await a.live([stopA.id])).get(stopA.id)).toEqual(NONE);
    expect((await b.live([stopB.id])).get(stopB.id)).toEqual({
      requiresAge: true,
      requiresId: true,
    });
    // asking tenant A for tenant B's stop id yields nothing for it either
    expect((await a.live([stopB.id])).get(stopB.id)).toEqual(NONE);
  });

  it("R5: delivered items on an unlinked order count for the completing stop only", async () => {
    const t = await seedTenant("bypass");
    const stop = await t.addStop();
    const other = await t.addStop();
    const age = await t.category({ requiresAgeCheck: true });
    const gated = await t.product(age.id);
    const { line } = await t.addOrder({ stopId: null, productId: gated.id });
    expect((await t.live([stop.id])).get(stop.id)).toEqual(NONE);
    expect((await t.live([stop.id], [line.id])).get(stop.id)).toEqual({
      requiresAge: true,
      requiresId: false,
    });
    expect((await t.live([other.id])).get(other.id)).toEqual(NONE);
  });

  it("R6: a tenant that gates nothing answers none for every stop", async () => {
    const t = await seedTenant("nogate");
    const [s1, s2] = [await t.addStop(), await t.addStop()];
    const cat = await t.category({});
    const p = await t.product(cat.id);
    await t.addOrder({ stopId: s1.id, productId: p.id });
    const out = await t.live([s1.id, s2.id]);
    expect([...out.values()]).toEqual([NONE, NONE]);
  });
});
