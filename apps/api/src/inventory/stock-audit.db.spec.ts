/**
 * W-1504 PR2 (SA-1504 cosign), real Postgres, throwaway `qa-*` tenants, dummy data. Stock adjust and count-accept write
 * a `stock.adjusted` row in the SAME transaction as the movement: one row per applied movement, via STAFF, the
 * impersonator named; a replay (keyed adjustment, re-posted count session) and a zero delta write none; a refused
 * audit write rolls the stock change back. DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { IdempotencyService } from "../common/idempotency.service";
import * as auditEvent from "../audit/audit-event";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-1504 PR2 stock.adjusted: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inventory: InventoryService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.stockLot.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`W-1504 PR2 spec cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma?.$disconnect();
  }, 120_000);

  interface World {
    tenantId: string;
    userId: string;
    productId: string;
  }

  async function world(label: string): Promise<World> {
    seq += 1;
    const slug = assertTestTenant(`qa-w1504p2-${RUN}-${seq}-${label}`, "stock-audit.db.spec.ts");
    const t = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(t.id);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId: t.id },
    });
    const p = await prisma.product.create({
      data: {
        tenantId: t.id,
        name: "Acme Widget",
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 100,
        averageCost: 2,
        costingMethod: "AVCO",
      } as never,
    });
    return { tenantId: t.id, userId: user.id, productId: p.id };
  }

  const inTenant = <T>(w: World, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);
  const rows = (w: World) =>
    prisma.auditLog.findMany({
      where: { tenantId: w.tenantId, action: "stock.adjusted" },
      orderBy: { createdAt: "asc" },
    });
  const stockOf = async (w: World) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: w.productId } })).currentStock);
  const adjust = (w: World, extra: Record<string, unknown> = {}, key?: string, by?: string) =>
    inTenant(w, () =>
      inventory.recordAdjustment(
        { productId: w.productId, quantity: 5, reason: "COUNT_CORRECTION", ...extra } as never,
        w.userId,
        key,
        by,
      ),
    );

  it("SA-1 an adjustment writes ONE row: stock before and after, the movement as a ref, via STAFF", async () => {
    const w = await world("adjust");
    const m = await adjust(w, { reason: "DAMAGED", reasonNote: "two broken" });
    const r = await rows(w);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      userId: w.userId,
      impersonatedBy: null,
      entityType: "Product",
      entityId: w.productId,
    });
    expect(r[0].meta).toMatchObject({
      via: "STAFF",
      before: { stock: 100 },
      after: { stock: 105 },
      reason: "DAMAGED: two broken",
      refs: [{ type: "StockMovement", id: (m as { id: string }).id }],
    });
  });

  it("SA-2 a keyed replay writes no second row", async () => {
    const w = await world("replay");
    const key = `k-${randomUUID()}`;
    await adjust(w, {}, key);
    await adjust(w, {}, key);
    expect(await rows(w)).toHaveLength(1);
    expect(await stockOf(w)).toBe(105);
  });

  it("SA-3 a support session's adjustment names the impersonator", async () => {
    const w = await world("support");
    await adjust(w, {}, undefined, "sa-operator-1");
    expect((await rows(w))[0].impersonatedBy).toBe("sa-operator-1");
  });

  it("SA-4 a refused audit write rolls the adjustment back", async () => {
    const w = await world("rollback");
    jest.spyOn(auditEvent, "writeAuditEvent").mockRejectedValue(new Error("audit down"));
    await expect(adjust(w)).rejects.toThrow("audit down");
    expect(await stockOf(w)).toBe(100);
    expect(await prisma.stockMovement.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });

  it("SA-5 a count commit writes one row per moved product, none for a zero delta, none on a re-post", async () => {
    const w = await world("count");
    const same = await prisma.product.create({
      data: {
        tenantId: w.tenantId,
        name: "Acme Gadget",
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 7,
        averageCost: 1,
        costingMethod: "AVCO",
      } as never,
    });
    const dto = {
      sessionId: `s-${randomUUID()}`,
      items: [
        { productId: w.productId, quantity: 90, mode: "REPLACE" },
        { productId: same.id, quantity: 7, mode: "REPLACE" },
      ],
    } as never;
    await inTenant(w, () => inventory.commitStockCount(dto, w.userId, "sa-operator-1"));
    await inTenant(w, () => inventory.commitStockCount(dto, w.userId, "sa-operator-1"));
    const r = await rows(w);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ entityId: w.productId, impersonatedBy: "sa-operator-1" });
    expect(r[0].meta).toMatchObject({
      before: { stock: 100 },
      after: { stock: 90 },
      reason: "COUNT_CORRECTION",
    });
  });

  it("SA-6 a product count (SET) writes one row", async () => {
    const w = await world("product-count");
    await inTenant(w, () =>
      inventory.countProduct(
        w.productId,
        { mode: "SET", parts: [{ unit: "ea", quantity: 40 }], reason: "COUNT_CORRECTION" } as never,
        w.userId,
      ),
    );
    const r = await rows(w);
    expect(r).toHaveLength(1);
    expect(r[0].meta).toMatchObject({ before: { stock: 100 }, after: { stock: 40 } });
  });
});
