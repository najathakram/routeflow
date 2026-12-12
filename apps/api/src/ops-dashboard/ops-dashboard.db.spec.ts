import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InventoryService } from "../inventory/inventory.service";
import { readDueToday } from "../orders/due-today";
import { readRouteFillRate } from "../orders/route-fill-rate";
import { OpsDashboardController } from "./ops-dashboard.controller";
// eslint-disable-next-line
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");
const LA = "America/Los_Angeles";
const NOW = new Date("2026-03-08T07:30:00Z"); // LA 2026-03-07 23:30
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describeDb("ops dashboard figures (W-1980)", () => {
  let prisma: PrismaService;
  const ctx = new TenantContextService();
  const R = randomUUID().slice(0, 8);
  type T = { id: string; cust: string; route: string; p12: string; p1: string; sup: string };
  let A: T, B: T, E: T, D: T;
  let seq = 0;
  const as = <X>(t: T, fn: () => Promise<X>): Promise<X> =>
    (ctx as any).run(t.id, fn, "REQUEST", "ops-dashboard.db.spec");
  async function mk(k: string): Promise<T> {
    const slug = assertTestTenant(`qa-opsdash${k}-${R}`, "ops-dashboard.db.spec");
    const id = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    await prisma.tenantConfig.create({ data: { tenantId: id, timezone: LA } as any });
    const u = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: id,
      } as any,
    });
    const cust = (
      await prisma.customer.create({
        data: { userId: u.id, businessName: "acme", contactName: "acme", tenantId: id } as any,
      })
    ).id;
    const route = (await prisma.route.create({ data: { name: "r", tenantId: id } })).id;
    const prod = async (n: string, upb: number | null) =>
      (
        await prisma.product.create({
          data: {
            tenantId: id,
            name: n,
            unit: "each",
            pricePerUnit: 1,
            unitsPerBox: upb,
            currentStock: 10,
            standardCost: 2.5,
            averageCost: 2.5,
          } as any,
        })
      ).id;
    const sup = (await prisma.supplier.create({ data: { name: "acme sup", tenantId: id } as any }))
      .id;
    return { id, cust, route, p12: await prod("p12", 12), p1: await prod("p1", 1), sup };
  }
  const run = async (t: T, day: string | Date, status = "COMPLETED") =>
    (
      await prisma.routeRun.create({
        data: {
          tenantId: t.id,
          routeId: t.route,
          scheduledDate: typeof day === "string" ? d(day) : day,
          status,
        } as any,
      })
    ).id;
  const order = (t: T, o: any, lines: any[] = []) =>
    prisma.order.create({
      data: {
        tenantId: t.id,
        customerId: t.cust,
        orderNumber: `P-${R}-${++seq}`,
        ...o,
        lineItems: {
          create: lines.map((l) => ({ tenantId: t.id, productId: t.p1, unitPrice: 1, ...l })),
        },
      } as any,
    });
  const fill = (t: T) => as(t, () => readRouteFillRate(prisma.forTenant(), LA, NOW));
  const due = (t: T) => as(t, () => readDueToday(prisma.forTenant(), LA, NOW));

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    A = await mk("a");
    B = await mk("b");
    E = await mk("e");
    D = await mk("d");
  });
  afterAll(async () => {
    // Children first; no swallow, so a failed delete fails the run. Then prove nothing of ours is left.
    const where = { tenantId: { in: [A, B, E, D].map((t) => t.id) } };
    await prisma.orderItem.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.routeRun.deleteMany({ where });
    await prisma.route.deleteMany({ where });
    await prisma.product.deleteMany({ where });
    await prisma.supplier.deleteMany({ where });
    await prisma.customer.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenantConfig.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: where.tenantId } });
    expect(await prisma.tenant.count({ where: { slug: { endsWith: R } } })).toBe(0);
    expect(await prisma.order.count({ where })).toBe(0);
    expect(await prisma.user.count({ where })).toBe(0);
    await prisma.$disconnect();
  });

  it("empty tenant: counts are zero and the fill rate is null, never 0 or 100", async () => {
    expect(await fill(E)).toEqual({
      ordersInFull: 0,
      ordersCounted: 0,
      ordersShort: 0,
      refused: 0,
      itemsPercent: null,
    });
    expect(await due(E)).toEqual({ due: 0, done: 0, refused: 0, toGo: 0 });
  });

  it("fill rate: in and out rows", async () => {
    const first = await run(A, "2026-02-06"),
      before = await run(A, "2026-02-05");
    const last = await run(A, "2026-03-07"),
      after = await run(A, "2026-03-08");
    const D = { status: "DELIVERED", fulfillPath: "ROUTE" };
    const full = [{ qty: 10, deliveredQty: 10 }],
      none = [{ qty: 1000, deliveredQty: 0 }];
    // IN
    await order(A, { ...D, routeRunId: first }, full);
    await order(A, { ...D, routeRunId: last }, [{ qty: 10, deliveredQty: 12 }]); // above ordered: capped
    await order(A, { ...D, routeRunId: last }, [{ productId: A.p12, qty: 2, deliveredQty: 1 }]); // old boxed: 12 of 24
    await order(A, { ...D, routeRunId: last }, [
      { productId: A.p12, qty: 24, deliveredQty: 24, boxes: 2, pieces: 0, unitsPerBox: 12 },
    ]); // split
    await order(A, { ...D, routeRunId: last }, [
      { productId: A.p12, qty: 2, deliveredQty: 2, unitsPerBox: 6 },
    ]); // snapshot pack 6 -> 12
    await order(A, { ...D, routeRunId: last }, [
      { productId: null, name: "adhoc", qty: 3, deliveredQty: 3 },
    ]);
    await order(A, { ...D, routeRunId: last }, [
      ...full,
      { qty: 1000, deliveredQty: 0, status: "CANCELLED" },
    ]);
    await order(A, { ...D, routeRunId: last }, []); // no lines: not counted
    await order(A, { ...D, routeRunId: last }, [{ qty: 5, deliveredQty: 0, status: "CANCELLED" }]); // all cancelled
    await order(A, { status: "REFUSED", routeRunId: last }, none);
    // OUT
    for (const r of [before, after]) {
      await order(A, { ...D, routeRunId: r }, none);
      await order(A, { status: "REFUSED", routeRunId: r }, none);
    }
    await order(A, { ...D }, none);
    await order(A, { ...D, fulfillPath: "SHIP", routeRunId: last }, none);
    await order(A, { ...D, fulfillPath: "PICKUP", routeRunId: last }, none);
    await order(A, { ...D, counterSale: true, routeRunId: last }, none);
    for (const status of [
      "DRAFT",
      "PENDING",
      "CONFIRMED",
      "OUT_FOR_DELIVERY",
      "PARTIALLY_DELIVERED",
      "CANCELLED",
    ])
      await order(A, { status, routeRunId: last }, none);
    const bl = await run(B, "2026-03-07");
    await order(B, { ...D, routeRunId: bl }, none);
    await order(B, { status: "REFUSED", routeRunId: bl }, none);
    // ordered 10+10+24+24+12+3+10=93, delivered 10+10+12+24+12+3+10=81
    expect(await fill(A)).toEqual({
      ordersInFull: 6,
      ordersCounted: 7,
      ordersShort: 1,
      refused: 1,
      itemsPercent: 87.1,
    });
    expect(await fill(B)).toEqual({
      ordersInFull: 0,
      ordersCounted: 1,
      ordersShort: 1,
      refused: 1,
      itemsPercent: 0,
    });
  });

  it("due today: in and out rows", async () => {
    const T = D;
    const today = await run(T, "2026-03-07", "IN_PROGRESS"),
      tom = await run(T, "2026-03-08", "SCHEDULED"),
      y = await run(T, "2026-03-06");
    const q = (o: any) => order(T, o);
    // IN
    await q({ status: "CONFIRMED", routeRunId: today, requestedDeliveryDate: d("2026-03-08") });
    await q({ status: "DELIVERED", routeRunId: today });
    await q({ status: "REFUSED", routeRunId: today });
    await q({ status: "PENDING", requestedDeliveryDate: d("2026-03-07") });
    await q({
      status: "OUT_FOR_DELIVERY",
      fulfillPath: "SHIP",
      shippedAt: new Date(),
      requestedDeliveryDate: d("2026-03-07"),
    });
    await q({
      status: "CONFIRMED",
      fulfillPath: "SHIP",
      shippedAt: new Date(),
      requestedDeliveryDate: d("2026-03-07"),
    }); // unmarked: back to CONFIRMED, shippedAt kept
    await q({
      status: "REFUSED",
      fulfillPath: "SHIP",
      shippedAt: new Date(),
      requestedDeliveryDate: d("2026-03-07"),
    });
    // OUT
    await q({ status: "CONFIRMED", routeRunId: tom, requestedDeliveryDate: d("2026-03-07") });
    await q({ status: "CONFIRMED", routeRunId: y, requestedDeliveryDate: d("2026-03-07") });
    await q({ status: "CONFIRMED" });
    await q({ status: "CONFIRMED", requestedDeliveryDate: d("2026-03-08") });
    await q({ status: "CONFIRMED", requestedDeliveryDate: d("2026-03-06") });
    await q({ status: "DRAFT", requestedDeliveryDate: d("2026-03-07") });
    await q({ status: "CANCELLED", requestedDeliveryDate: d("2026-03-07") });
    await q({ status: "CONFIRMED", fulfillPath: "PICKUP", requestedDeliveryDate: d("2026-03-07") });
    await q({ status: "DELIVERED", counterSale: true, requestedDeliveryDate: d("2026-03-07") });
    expect(await due(T)).toEqual({ due: 7, done: 2, refused: 2, toGo: 3 });
  });

  it("stock value: who sees it, real permission rows", async () => {
    const inv = Object.assign(Object.create(InventoryService.prototype), {
      prisma,
    }) as InventoryService;
    const c = new OpsDashboardController(prisma, inv);
    const u = async (role: string, denied: string[] = [], t = A) =>
      ({
        role,
        tenantId: t.id,
        sub: (
          await prisma.user.create({
            data: {
              email: `u${++seq}-${R}@example.invalid`,
              username: `u${seq}-${R}`,
              role,
              tenantId: t.id,
              deniedPermissionGroups: denied,
            } as any,
          })
        ).id,
      }) as any;
    const call = (p: any) =>
      as(A, () => c.stockValue(p)).then(
        (v) => v,
        (e) => e.getStatus?.() ?? e.message,
      );
    const direct = await as(A, () => inv.getValuation());
    const want = {
      totalValue: direct.totalValue,
      missingCostCount: direct.missingCostCount,
      productCount: direct.productCount,
    };
    expect(want.totalValue).toBe(50);
    expect(await call(await u("TENANT_ADMIN"))).toEqual(want);
    expect(await call(await u("OPERATOR", ["REPORTS"]))).toEqual(want);
    expect(await call(await u("OPERATOR", ["PRICING"]))).toBe(403);
    expect(await call({ role: "OPERATOR", tenantId: A.id, sub: randomUUID() })).toBe(403); // no row
    expect(await call(await u("OPERATOR", [], B).then((x) => ({ ...x, tenantId: A.id })))).toBe(
      403,
    ); // other tenant's user
    for (const r of ["DRIVER", "CUSTOMER"]) expect(await call(await u(r))).toBe(403);
  });
});
