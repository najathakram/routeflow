/**
 * W-3902 (real Postgres, throwaway `qa-*` tenants, dummy data). Collected only by `jest.db.config.js`;
 * `requireLocalDatabaseUrl()` refuses any non-local host.
 *
 * Put back on a product's cost History, through the real pack save, the real Set cost and the real History read: the old
 * cost comes back in today's pieces, and the line the pack save wrote itself is never offered. The factor table is in
 * `cost-put-back.spec.ts`; these rows prove the times, the order and the locks it stands on.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { readAuditHistory } from "../audit/audit-history-query";
import { AuditService } from "../audit/audit.service";
import { AddonService } from "../billing/addon.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { InventoryService } from "../inventory/inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { ProductsService } from "./products.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "cost-put-back.db.spec.ts";
const run = randomUUID().slice(0, 8);
let seq = 0;

type Method = "AVCO" | "STANDARD";
type Side = "box" | "piece";
interface World {
  tenantId: string;
  userId: string;
  id: string;
  method: Method;
}

describeDb("W-3902: Put back gives the old cost in today's pieces", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let inventory: InventoryService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        { provide: StorageService, useValue: { presignedUrls: jest.fn().mockResolvedValue([]) } },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(false) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn(async () => true) } },
        entitlementAuthorityFromEntitlements,
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn(async () => "off") },
        },
      ],
    }).compile();
    products = module.get(ProductsService);
    inventory = module.get(InventoryService);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.stockLot.deleteMany({ where: { product: { tenantId } } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`${FILE} cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma?.$disconnect();
  }, 120_000);

  const newProduct = (tenantId: string, method: Method, cost: number) =>
    prisma.product.create({
      data: {
        tenantId,
        name: `Acme ${randomUUID().slice(0, 6)}`,
        sku: `PB-${randomUUID().slice(0, 8)}`,
        unit: "Box",
        pricePerUnit: "40.00",
        currentStock: 50,
        costingMethod: method,
        averageCost: cost,
        standardCost: method === "STANDARD" ? cost : null,
      } as never,
    });

  async function world(method: Method, cost = 20): Promise<World> {
    seq += 1;
    const slug = assertTestTenant(`qa-w3902-${run}-${seq}`, FILE);
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "TENANT_ADMIN",
        tenantId: tenant.id,
      },
    });
    const p = await newProduct(tenant.id, method, cost);
    return { tenantId: tenant.id, userId: user.id, id: p.id, method };
  }

  const admin = (w: World) =>
    ({ sub: w.userId, tenantId: w.tenantId, role: "TENANT_ADMIN" }) as never;
  const setCost = (w: World, unitCost: number) =>
    tenantCtx.run(w.tenantId, () => inventory.setCostBasis(w.id, { unitCost }, w.userId));
  const putBack = (w: World, putBackOf: string, viewer: unknown = admin(w)) =>
    tenantCtx.run(w.tenantId, () =>
      // 20 is the figure a page opened before the pack still shows
      inventory.setCostBasis(
        w.id,
        { unitCost: 20, putBackOf } as never,
        w.userId,
        null,
        viewer as never,
      ),
    );
  /** A first pack through the product editor; an earlier pack is cleared first, as a person would. */
  const pack = async (w: World, unitsPerBox: number, packReading: Side, costAnswer?: Side) => {
    await prisma.product.update({ where: { id: w.id }, data: { unitsPerBox: null } });
    await tenantCtx.run(w.tenantId, () =>
      products.update(
        w.id,
        {
          expectedUnitsPerBox: null,
          unitsPerBox,
          packReading,
          ...(costAnswer && { costAnswer }),
        } as never,
        {
          packPrecondition: "client",
          actorId: w.userId,
          costVia: "STAFF",
          viewer: admin(w),
        } as never,
      ),
    );
  };
  /** The cost lines of the product's History, oldest first, as the page gets them. */
  const lines = async (w: World) => {
    const page = await readAuditHistory(prisma, {
      tenantId: w.tenantId,
      tenantContext: null,
      entity: { type: "Product", id: w.id },
      costVisible: true,
    });
    return page.entries.filter((e) => e.action === "product.cost-changed").reverse();
  };
  const costNow = async (w: World) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: w.id } });
    return Number(w.method === "STANDARD" ? p.standardCost : p.averageCost);
  };
  const stored = (w: World) =>
    prisma.auditLog.findMany({
      where: {
        entityId: w.id,
        action: { in: ["product.cost-changed", "product.pack_introduced"] },
      },
      orderBy: { createdAt: "asc" },
    });
  /** The rows as the API wrote them before W-3902: no mark on the line, none on the answer. */
  const unmark = async (w: World) => {
    for (const r of await stored(w)) {
      const { marksCost: _m, extra: _e, ...meta } = r.meta as Record<string, unknown>;
      // eslint-disable-next-line no-await-in-loop
      await prisma.auditLog.update({ where: { id: r.id }, data: { meta: meta as never } });
    }
  };

  it("the times: each row gets the API's clock when it is written, so a pack save's rows follow its own order", async () => {
    const timesOf = async (reading: Side, costAnswer?: Side) => {
      const w = await world("STANDARD", 3);
      const from = Date.now();
      await pack(w, 10, reading, costAnswer);
      const to = Date.now();
      const at = new Map((await stored(w)).map((r) => [r.action, r.createdAt.getTime()]));
      const line = at.get("product.cost-changed")!;
      const answer = at.get("product.pack_introduced")!;
      expect(Math.min(line, answer)).toBeGreaterThanOrEqual(from);
      expect(Math.max(line, answer)).toBeLessThanOrEqual(to);
      return line - answer;
    };
    const after = [await timesOf("box"), await timesOf("box"), await timesOf("box")];
    expect(Math.min(...after)).toBeGreaterThanOrEqual(0);
    // the database's now() is the transaction's one start time: every gap would be 0
    expect(Math.max(...after)).toBeGreaterThan(0);
    expect(await timesOf("piece", "box")).toBeLessThanOrEqual(0);
  });

  it.each([
    ["Boxes", "box", undefined, 3, 0.3],
    ["Pieces with a cost per box", "piece", "box", 3, 0.3],
  ] as const)(
    "row 1: STANDARD, %s: the line the save wrote has no Put back, and the API refuses it, marked or older",
    async (_n, reading, costAnswer, was, now) => {
      const w = await world("STANDARD", was);
      await pack(w, 10, reading, costAnswer);
      for (const older of [false, true]) {
        // eslint-disable-next-line no-await-in-loop
        if (older) await unmark(w);
        // eslint-disable-next-line no-await-in-loop
        const [own, ...more] = await lines(w);
        expect(more).toHaveLength(0);
        expect([own.before, own.after]).toEqual([{ standardCost: was }, { standardCost: now }]);
        expect(own.cost).toEqual({ perPiece: false, putBack: null });
        // eslint-disable-next-line no-await-in-loop
        await expect(putBack(w, own.id)).rejects.toMatchObject({
          status: 409,
          response: { code: "PRODUCT_CHANGED_CONCURRENTLY" },
        });
        // eslint-disable-next-line no-await-in-loop
        expect(await costNow(w)).toBe(now);
      }
      expect((await stored(w)).filter((r) => r.action === "product.cost-changed")).toHaveLength(1);
    },
  );

  // Rows 2, 3 and 5: the cost of a line from before the pack, by what the COST was entered for.
  const MIXES = (["AVCO", "STANDARD"] as const).flatMap((method) =>
    (
      [
        ["box", undefined, 2],
        ["box", "box", 2],
        ["box", "piece", 20],
        ["piece", undefined, 20],
        ["piece", "piece", 20],
        ["piece", "box", 2],
      ] as const
    ).map(([reading, costAnswer, cost]) => ({ method, reading, costAnswer, cost })),
  );
  it.each(MIXES)(
    "$method, stock $reading, cost $costAnswer: 20 then 24 then a pack of 10: Put back gives $cost",
    async ({ method, reading, costAnswer, cost }) => {
      const w = await world(method);
      await setCost(w, 24);
      await pack(w, 10, reading, costAnswer);
      const [old] = await lines(w);
      expect(old.cost).toEqual({ perPiece: cost === 20, putBack: cost });
      const rows = await prisma.stockMovement.count({ where: { productId: w.id } });

      const saved = await putBack(w, old.id);

      expect(Number(saved.unitCost)).toBe(cost);
      expect(await costNow(w)).toBe(cost);
      expect(await prisma.stockMovement.count({ where: { productId: w.id } })).toBe(rows + 1);
      const last = (await lines(w)).at(-1)!;
      expect(Object.values(last.after!)).toEqual([cost]);
      expect(last.cost!.perPiece).toBe(true);
    },
  );

  it.each(["AVCO", "STANDARD"] as const)(
    "row 4 (%s): two packs, a line before both, one between them, one after both",
    async (method) => {
      const w = await world(method);
      await setCost(w, 24);
      await pack(w, 10, "box");
      await setCost(w, 3); // from 2.40
      await pack(w, 4, "box");
      await setCost(w, 1); // from 0.75
      const byHand = (await lines(w)).filter((l) => l.cost!.putBack !== null);
      expect(byHand.map((l) => l.cost)).toEqual([
        { perPiece: false, putBack: 0.5 },
        { perPiece: false, putBack: 0.6 },
        { perPiece: true, putBack: 0.75 },
      ]);
      for (const l of byHand) {
        // eslint-disable-next-line no-await-in-loop
        await putBack(w, l.id);
        // eslint-disable-next-line no-await-in-loop
        expect(await costNow(w)).toBe(l.cost!.putBack);
      }
    },
  );

  it.each([
    ["AVCO", "box"],
    ["STANDARD", "box"],
    ["AVCO", "piece"],
    ["STANDARD", "piece"],
  ] as const)(
    "row 6 (%s, %s): a hand-made change right after the pack save keeps its Put back",
    async (method, reading) => {
      const w = await world(method);
      await pack(w, 10, reading);
      await setCost(w, 7);
      const was = reading === "box" ? 2 : 20;
      const last = (await lines(w)).at(-1)!;
      expect(last.cost).toEqual({ perPiece: true, putBack: was });
      await putBack(w, last.id);
      expect(await costNow(w)).toBe(was);
    },
  );

  it.each([
    ["box", 2.4],
    ["piece", 24],
  ] as const)(
    "W-3902: Set cost from a page that saw no pack, stock %s since: asked, nothing saved; either answer saves",
    async (reading, held) => {
      const w = await world("AVCO");
      await setCost(w, 24);
      await pack(w, 10, reading);
      // 3.00 is below the price of one piece (40 / 10), so no other rule asks about it
      const send = (fields: object) =>
        tenantCtx.run(w.tenantId, () =>
          inventory.setCostBasis(w.id, { unitCost: 3, ...fields } as never, w.userId),
        );
      await expect(send({ per: "pack", expectedFactor: 1 })).rejects.toMatchObject({
        status: 409,
        response: { code: "COST_UNIT_CHECK", asTyped: 30, alt: 3, factor: 10 },
      });
      expect(await costNow(w)).toBe(held);
      await send({ per: "pack", expectedFactor: 10, unitConfirmed: true });
      expect(await costNow(w)).toBe(0.3);
      await send({ per: "pack", expectedFactor: 1, unitConfirmed: true });
      expect(await costNow(w)).toBe(3);
    },
  );

  it.each(["box", "piece"] as const)(
    "W-3902: Set cost from a page that shows the pack (stock %s): per piece or per box, never asked",
    async (reading) => {
      const w = await world("AVCO");
      await pack(w, 10, reading);
      for (const [fields, cost] of [
        [{ unitCost: 3, per: "base", expectedFactor: 1 }, 3],
        [{ unitCost: 35, per: "pack", expectedFactor: 10 }, 3.5],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop
        await tenantCtx.run(w.tenantId, () =>
          inventory.setCostBasis(w.id, fields as never, w.userId),
        );
        // eslint-disable-next-line no-await-in-loop
        expect(await costNow(w)).toBe(cost);
      }
    },
  );

  it("W-3902: bulk Set cost from a page that saw no pack: that row is asked and not saved, the other is saved", async () => {
    const w = await world("AVCO");
    await pack(w, 10, "box");
    const single = (await newProduct(w.tenantId, "AVCO", 20)).id;
    const sent = { unitCost: 3, per: "pack", expectedFactor: 1 };
    const answer = await tenantCtx.run(w.tenantId, () =>
      inventory.bulkSetCostBasis(
        { items: [w.id, single].map((productId) => ({ productId, ...sent })) } as never,
        w.userId,
      ),
    );
    expect(answer).toMatchObject({
      updated: 1,
      rows: [{ productId: w.id, code: "COST_UNIT_CHECK", asTyped: 30, alt: 3, factor: 10 }],
    });
    expect(await Promise.all([w, { ...w, id: single }].map(costNow))).toEqual([2, 3]);
  });

  it("W-3902: Set cost on a product that still has no pack: one press, no question", async () => {
    const w = await world("AVCO");
    await tenantCtx.run(w.tenantId, () =>
      inventory.setCostBasis(
        w.id,
        { unitCost: 99, per: "pack", expectedFactor: 1 } as never,
        w.userId,
      ),
    );
    expect(await costNow(w)).toBe(99);
  });

  it("locks: Put back and a pack save at once end at the same cost, whoever is first", async () => {
    for (let i = 0; i < 5; i++) {
      // eslint-disable-next-line no-await-in-loop
      const w = await world("AVCO");
      // eslint-disable-next-line no-await-in-loop
      await setCost(w, 24);
      // eslint-disable-next-line no-await-in-loop
      const [old] = await lines(w);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(
        i % 2 ? [putBack(w, old.id), pack(w, 10, "box")] : [pack(w, 10, "box"), putBack(w, old.id)],
      );
      // eslint-disable-next-line no-await-in-loop
      expect(await costNow(w)).toBe(2);
    }
  });

  it("row 7: another product's line, another business's line, no old cost, no right: refused, nothing written", async () => {
    const w = await world("AVCO");
    await setCost(w, 24);
    const [mine] = await lines(w);
    const sibling = { ...w, id: (await newProduct(w.tenantId, "AVCO", 20)).id };
    const stranger = await world("AVCO");
    const blank = { ...w, id: (await newProduct(w.tenantId, "AVCO", 20)).id };
    await prisma.product.update({ where: { id: blank.id }, data: { averageCost: null } });
    await setCost(blank, 5);
    const [none] = await lines(blank);
    expect(none.cost).toEqual({ perPiece: true, putBack: null });
    const operator = { sub: randomUUID(), tenantId: w.tenantId, role: "OPERATOR" };

    await expect(putBack(sibling, mine.id)).rejects.toMatchObject({ status: 409 });
    await expect(putBack(stranger, mine.id)).rejects.toMatchObject({ status: 409 });
    await expect(putBack(blank, none.id)).rejects.toMatchObject({ status: 409 });
    await expect(putBack(w, mine.id, operator)).rejects.toMatchObject({ status: 403 });
    expect(await Promise.all([w, sibling, stranger, blank].map(costNow))).toEqual([24, 20, 20, 5]);
    expect(await lines(w)).toHaveLength(1);
    expect(await lines(sibling)).toHaveLength(0);
  });
});
