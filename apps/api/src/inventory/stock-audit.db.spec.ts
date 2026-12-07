/**
 * W-1504 PR2 (SA-1504 cosign), real Postgres, throwaway `qa-*` tenants, dummy data. Stock adjust and count-accept write
 * a `stock.adjusted` row in the SAME transaction as the movement: one row per applied movement, via STAFF, the
 * support operator of the request named (R-597); a replay (keyed adjustment, re-posted count session) and a zero delta write none; a refused
 * audit write rolls the stock change back. DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { COUNT_COMMIT_BATCH } from "./stock-count-commit";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { IdempotencyService } from "../common/idempotency.service";
import * as auditEvent from "../audit/audit-event";
import { readAuditHistory } from "../audit/audit-history-query";
import { runWithImpersonation } from "../tenant/impersonation-context";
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

  const inTenant = <T>(w: World, fn: () => Promise<T>, by: string | null = null) =>
    tenantCtx.run(w.tenantId, () => runWithImpersonation(by, fn, w.userId, "OPERATOR"));
  const rows = (w: World, entityId?: string) =>
    prisma.auditLog.findMany({
      where: { tenantId: w.tenantId, action: "stock.adjusted", ...(entityId ? { entityId } : {}) },
      orderBy: { createdAt: "asc" },
    });
  const stockOf = async (w: World, id = w.productId) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);
  const adjust = (w: World, extra: Record<string, unknown> = {}, key?: string, by?: string) =>
    inTenant(
      w,
      () =>
        inventory.recordAdjustment(
          { productId: w.productId, quantity: 5, reason: "COUNT_CORRECTION", ...extra } as never,
          w.userId,
          key,
        ),
      by,
    );
  const seedProduct = (
    w: World,
    name: string,
    stock: number,
    extra: Record<string, unknown> = {},
  ) =>
    prisma.product.create({
      data: {
        tenantId: w.tenantId,
        name,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: stock,
        averageCost: 1,
        costingMethod: "AVCO",
        ...extra,
      } as never,
    });

  it("SA-1 an adjustment writes ONE row: stock before and after, the movement as a ref, via STAFF", async () => {
    const w = await world("adjust");
    const m = await adjust(w, { reason: "DAMAGED", reasonNote: " two broken " });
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

  it("SA-3 a support session's adjustment names the operator, and the product History shows Support, not the tenant user", async () => {
    const w = await world("support");
    await adjust(w, {}, undefined, "sa-operator-1");
    expect((await rows(w))[0]).toMatchObject({ userId: w.userId, impersonatedBy: "sa-operator-1" });
    const page = await tenantCtx.run(w.tenantId, () =>
      readAuditHistory(prisma as never, {
        tenantId: w.tenantId,
        tenantContext: tenantCtx,
        entity: { type: "Product", id: w.productId },
        costVisible: true,
      }),
    );
    const line = page.entries.find((e) => e.source === "STOCK_LEDGER");
    expect(line?.bySupport).toBe(true);
    expect(line?.actor?.id).toBeNull();
    expect(page.entries.filter((e) => e.action === "stock.adjusted")).toHaveLength(0);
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
    const same = await seedProduct(w, "Acme Gadget", 7);
    const dto = {
      sessionId: `s-${randomUUID()}`,
      items: [
        { productId: w.productId, quantity: 90, mode: "REPLACE" },
        { productId: same.id, quantity: 7, mode: "REPLACE" },
      ],
    } as never;
    await inTenant(w, () => inventory.commitStockCount(dto, w.userId), "sa-operator-1");
    await inTenant(w, () => inventory.commitStockCount(dto, w.userId), "sa-operator-1");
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

  it("SA-7 a variant assign writes a row for the parent leg and one per variant, each with its stock", async () => {
    const w = await world("variants");
    await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: 12 } });
    await inTenant(w, () =>
      inventory.assignToVariants(
        {
          parentProductId: w.productId,
          assignments: [{ newVariant: { name: "Grape" }, qty: 30 }],
        } as never,
        w.userId,
      ),
    );
    const parent = await rows(w, w.productId);
    expect(parent).toHaveLength(1);
    expect(parent[0].meta).toMatchObject({ before: { stock: 100 }, after: { stock: 70 } });
    const all = await rows(w);
    expect(all).toHaveLength(2);
    expect(all.find((x) => x.entityId !== w.productId)?.meta).toMatchObject({
      before: { stock: 0 },
      after: { stock: 30 },
    });
  });

  it("SA-8 a durable count session: batch 2 fails, the resume writes the rest, one row per moved product", async () => {
    const w = await world("durable");
    const session = await prisma.stockCountSession.create({
      data: { tenantId: w.tenantId, startedById: w.userId, name: "acme count" },
    });
    // COUNT_COMMIT_BATCH + 1 products: batch 1 is full, batch 2 is one product
    const ids: string[] = [w.productId];
    for (let i = 1; i <= COUNT_COMMIT_BATCH; i++)
      ids.push((await seedProduct(w, `Acme P${i}`, 10)).id);
    await prisma.stockCountLine.createMany({
      data: ids.map((productId) => ({
        tenantId: w.tenantId,
        sessionId: session.id,
        productId,
        mode: "REPLACE",
        countedQty: 3,
        expectedQty: productId === w.productId ? 100 : 10,
        countedById: w.userId,
      })),
    });
    const real = auditEvent.writeAuditEvent;
    let calls = 0;
    jest.spyOn(auditEvent, "writeAuditEvent").mockImplementation(async (tx, ev) => {
      calls += 1;
      if (calls > COUNT_COMMIT_BATCH) throw new Error("audit down in batch 2");
      return real(tx, ev);
    });
    await expect(
      inTenant(w, () =>
        inventory.commitStockCountSession(session.id, {} as never, { sub: w.userId }),
      ),
    ).rejects.toThrow();
    expect(await rows(w)).toHaveLength(COUNT_COMMIT_BATCH);

    jest.restoreAllMocks();
    await inTenant(w, () =>
      inventory.commitStockCountSession(session.id, {} as never, { sub: w.userId }),
    );
    const r = await rows(w);
    expect(r).toHaveLength(COUNT_COMMIT_BATCH + 1);
    expect(new Set(r.map((x) => x.entityId)).size).toBe(COUNT_COMMIT_BATCH + 1);
    const moves = await prisma.stockMovement.count({
      where: { tenantId: w.tenantId, type: "ADJUSTMENT" },
    });
    expect(moves).toBe(COUNT_COMMIT_BATCH + 1);
  }, 120_000);
});
