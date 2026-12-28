/**
 * W-3428, real Postgres, throwaway `qa-*` tenants, made-up data. A typed count that fits what RouteFlow has leaves one
 * `stock.counted` row, in the stock transaction, and nothing else: no stock row, stock, average cost, answer, lists as
 * before. DB lane.
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { AnalyticsService } from "../analytics/analytics.service";
import * as auditEvent from "../audit/audit-event";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InventoryMovementsExportService } from "./inventory-movements-export.service";
import { InventoryService } from "./inventory.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-3428 a count that fits leaves a record: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inventory: InventoryService;
  let analytics: AnalyticsService;
  let csv: InventoryMovementsExportService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module = await Test.createTestingModule({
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
    analytics = new AnalyticsService(
      prisma,
      { hasAddon: async () => false } as never,
      {} as never,
      {} as never,
    );
    csv = new InventoryMovementsExportService(prisma, { log: jest.fn() } as never);
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    await prisma.auditLog.deleteMany({ where });
    await prisma.stockCountLine.deleteMany({ where });
    await prisma.stockCountSession.deleteMany({ where });
    await prisma.stockLot.deleteMany({ where });
    await prisma.stockMovement.deleteMany({ where });
    await prisma.product.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  }, 120_000);

  /** One product with 93 pieces at 2.00 that no stock row explains (a gap in its ledger). */
  async function world() {
    seq += 1;
    const slug = assertTestTenant(`qa-w3428-${RUN}-${seq}`, "stock-counted.db.spec.ts");
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(tenantId);
    const { id: userId } = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
    });
    const { id: productId } = await prisma.product.create({
      data: {
        tenantId,
        name: "Acme Widget",
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 93,
        averageCost: 2,
        costingMethod: "AVCO",
      } as never,
    });
    const run = <T>(fn: () => Promise<T>) =>
      tenantCtx.run(tenantId, () => runWithImpersonation(null, fn, userId, "OPERATOR"));
    const count = (dto: Record<string, unknown>) =>
      run(() =>
        inventory.countProduct(
          productId,
          { mode: "SET", reason: "COUNT_CORRECTION", ...dto } as never,
          userId,
        ),
      );
    return {
      tenantId,
      userId,
      productId,
      run,
      set: (quantity: number, extra: Record<string, unknown> = {}) =>
        count({ parts: [{ unit: "ea", quantity }], ...extra }),
      adjust: (quantity: number) => count({ mode: "ADJUST", parts: [{ unit: "ea", quantity }] }),
      rows: (action: string) => prisma.auditLog.findMany({ where: { tenantId, action } }),
      moves: () => prisma.stockMovement.count({ where: { tenantId } }),
      /** A stock row from before the count. */
      oldRow: (at: string) =>
        prisma.stockMovement.create({
          data: {
            tenantId,
            productId,
            type: "ADJUSTMENT",
            quantity: 5,
            stockAfter: 93,
            effectiveAt: new Date(at),
          } as never,
        }),
      product: async () => {
        const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
        return [Number(p.currentStock), Number(p.averageCost)];
      },
    };
  }

  it("Set 93 at 93: one stock.counted, no stock row, stock, average and answer as before", async () => {
    const w = await world();
    expect(await w.set(93, { reasonNote: " back shelf " })).toEqual({
      productId: w.productId,
      mode: "SET",
      deltaPieces: 0,
      stockBefore: 93,
      stockAfter: 93,
      movementId: null,
    });
    const rows = await w.rows("stock.counted");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: w.userId,
      entityType: "Product",
      entityId: w.productId,
      meta: {
        via: "STAFF",
        before: { stock: 93 },
        after: { stock: 93 },
        reason: "COUNT_CORRECTION: back shelf",
        refs: [],
      },
    });
    expect(await w.moves()).toBe(0);
    expect(await w.rows("stock.adjusted")).toHaveLength(0);
    expect(await w.product()).toEqual([93, 2]);
  });

  it("Set 90 at 93: the stock row and stock.adjusted as before, no stock.counted", async () => {
    const w = await world();
    expect(await w.set(90)).toMatchObject({ deltaPieces: -3, stockAfter: 90 });
    expect(await w.moves()).toBe(1);
    expect(await w.rows("stock.adjusted")).toHaveLength(1);
    expect(await w.rows("stock.counted")).toHaveLength(0);
  });

  it("an adjustment, one of 0 (refused as before) and an Add of 0 in a one-shot count: none", async () => {
    const w = await world();
    await w.adjust(5);
    await expect(w.adjust(0)).rejects.toThrow("must move at least some stock");
    await w.run(() =>
      inventory.commitStockCount(
        {
          sessionId: `s-${randomUUID()}`,
          items: [{ productId: w.productId, quantity: 0, mode: "ADD" }],
        } as never,
        w.userId,
      ),
    );
    expect(await w.rows("stock.counted")).toHaveLength(0);
  });

  it("a one-shot count that fits: one, and its answer as before", async () => {
    const w = await world();
    const sessionId = `s-${randomUUID()}`;
    const answer = await w.run(() =>
      inventory.commitStockCount(
        { sessionId, items: [{ productId: w.productId, quantity: 93, mode: "REPLACE" }] } as never,
        w.userId,
      ),
    );
    expect(answer).toMatchObject({ applied: 0, skipped: 1, movementIds: [] });
    expect(await w.rows("stock.counted")).toHaveLength(1);
    expect(await w.moves()).toBe(0);
  });

  it("the record can't be written: the count fails and leaves nothing", async () => {
    const w = await world();
    const real = auditEvent.writeAuditEvent;
    jest.spyOn(auditEvent, "writeAuditEvent").mockImplementation(async (tx, ev) => {
      await real(tx, ev);
      throw new Error("audit down");
    });
    await expect(w.set(93)).rejects.toThrow("audit down");
    expect(await w.rows("stock.counted")).toHaveLength(0);
    expect(await w.product()).toEqual([93, 2]);
  });

  it("dated Dec 1 with a later stock row and a gap in the ledger: saves as before", async () => {
    const w = await world();
    await w.oldRow("2026-12-10T12:00:00Z");
    expect(await w.set(93, { effectiveDate: "2026-12-01" })).toMatchObject({ movementId: null });
    expect(await w.moves()).toBe(1);
    expect(await w.rows("stock.counted")).toHaveLength(1);
  });

  it("the dead stock list, the stock history and its CSV don't see it", async () => {
    const w = await world();
    await w.oldRow("2026-01-10T12:00:00Z");
    const read = () =>
      w.run(async () => {
        const { csv: lines } = await csv.prepare({} as never, { userId: w.userId });
        let text = "";
        for await (const part of lines) text += part;
        return [await analytics.getDeadStock(30), await inventory.listMovements({} as never), text];
      });
    const before = await read();
    expect(before[0]).toHaveLength(1);
    await w.set(93);
    expect(await read()).toEqual(before);
  });

  it("a count session's line that fits writes none", async () => {
    const w = await world();
    const { id } = await prisma.stockCountSession.create({
      data: { tenantId: w.tenantId, startedById: w.userId, name: "acme count" },
    });
    const user = { sub: w.userId };
    await w.run(() =>
      inventory.upsertStockCountLine(id, { productId: w.productId, countedQty: 93 } as never, user),
    );
    await w.run(() => inventory.commitStockCountSession(id, {} as never, user));
    expect(await w.rows("stock.counted")).toHaveLength(0);
    expect(await w.moves()).toBe(0);
  });

  it("a cost typed an hour after the figure is saved and the figure keeps its time; another figure and a scan move it", async () => {
    const w = await world();
    const { id } = await prisma.stockCountSession.create({
      data: { tenantId: w.tenantId, startedById: w.userId, name: "acme count" },
    });
    const typedAt = new Date("2026-12-01T10:00:00Z");
    const line = { sessionId_productId: { sessionId: id, productId: w.productId } };
    const save = async (dto: Record<string, unknown>) => {
      await prisma.stockCountLine.updateMany({
        where: { sessionId: id },
        data: { updatedAt: typedAt },
      });
      await w.run(() =>
        inventory.upsertStockCountLine(id, { productId: w.productId, ...dto } as never, {
          sub: w.userId,
        }),
      );
      const l = await prisma.stockCountLine.findUniqueOrThrow({ where: line });
      return { cost: Number(l.unitCostOverride), stayed: +l.updatedAt === +typedAt };
    };
    await save({ countedQty: 93 });
    expect(await save({ countedQty: 93, unitCostOverride: 2.5 })).toEqual({
      cost: 2.5,
      stayed: true,
    });
    expect((await save({ countedQty: 90 })).stayed).toBe(false);
    expect((await save({ countedQty: 1, increment: true })).stayed).toBe(false);
  });
});
