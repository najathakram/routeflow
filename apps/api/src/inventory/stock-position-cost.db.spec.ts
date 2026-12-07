/**
 * W-1479: the cost figures on the stock read, on a real Postgres (the mock spec cannot prove the where / orderBy).
 *
 *  1. Two RECEIVED POs at different costs: the newer PO's line cost is `lastPoCost`, the effective average and
 *     the price ride along for a tenant admin.
 *  2. A DRIVER (no cost access) gets an item with none of the three cost keys.
 *  3. Another tenant's RECEIVED PO for a same-SKU product is never read: tenant A's cost is its own.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). Two throwaway `qa-w1479a-<run>` / `qa-w1479b-<run>`
 * tenants (assertTestTenant); `afterAll` deletes what the run created, in FK order.
 */
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: jest.fn(),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const SKU = `W1479-${RUN}`;

describeDb("W-1479 stock position cost fields (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let inventory: InventoryService;
  const tenants: { id: string; supplierId: string; productId: string; slug: string }[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
    for (const side of ["a", "b"]) {
      const slug = assertTestTenant(`qa-w1479${side}-${RUN}`, "stock-position-cost.db.spec.ts");
      const id = (await prisma.tenant.create({ data: { slug, name: `W1479 ${slug}` } })).id;
      const supplierId = (
        await prisma.supplier.create({ data: { name: `Sup ${slug}`, tenantId: id } })
      ).id;
      const productId = (
        await prisma.product.create({
          data: {
            tenantId: id,
            name: `Item ${slug}`,
            sku: SKU,
            unit: "ea",
            pricePerUnit: 10,
            currentStock: 0,
            averageCost: 4.25,
            costingMethod: "AVCO",
          },
        })
      ).id;
      tenants.push({ id, supplierId, productId, slug });
    }
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const t of tenants) {
      const w = { where: { tenantId: t.id } };
      const poIds = (
        await prisma.purchaseOrder.findMany({ ...w, select: { id: true } }).catch(() => [])
      ).map((x) => x.id);
      await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: poIds } } }).catch(swallow);
      await prisma.purchaseOrder.deleteMany(w).catch(swallow);
      await prisma.product.deleteMany(w).catch(swallow);
      await prisma.supplier.deleteMany(w).catch(swallow);
      await prisma.tenant.delete({ where: { id: t.id } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  async function receivedPo(t: (typeof tenants)[number], unitCost: number, createdAt: string) {
    seq += 1;
    await prisma.purchaseOrder.create({
      data: {
        tenantId: t.id,
        poNumber: `PO-W1479-${RUN}-${seq}`,
        supplierId: t.supplierId,
        status: "RECEIVED",
        totalAmount: unitCost * 10,
        createdAt: new Date(createdAt),
        items: {
          create: [
            {
              tenantId: t.id,
              productId: t.productId,
              qtyOrdered: 10,
              qtyReceived: 10,
              unitCost,
              totalCost: unitCost * 10,
            },
          ],
        },
      },
    });
  }

  const read = (t: (typeof tenants)[number], role: "TENANT_ADMIN" | "DRIVER") =>
    ctx.run(t.id, () =>
      inventory.getStockPositions([t.productId], {}, { id: "u-w1479", role } as any),
    );

  it("1. the newer received PO's cost wins; average and price ride along", async () => {
    const [a, b] = tenants;
    await receivedPo(a, 3.9, "2026-01-01T00:00:00Z");
    await receivedPo(a, 4.1, "2026-02-01T00:00:00Z");
    // tenant B holds a NEWER received PO for the same SKU at a very different cost
    await receivedPo(b, 99, "2026-03-01T00:00:00Z");
    const res = await read(a, "TENANT_ADMIN");
    expect(res.items[0]).toMatchObject({ lastPoCost: 4.1, averageCost: 4.25, pricePerUnit: 10 });
  }, 60_000);

  it("2. a caller without cost access gets none of the cost keys", async () => {
    const res = await read(tenants[0], "DRIVER");
    expect(res.items[0]).not.toHaveProperty("averageCost");
    expect(res.items[0]).not.toHaveProperty("lastPoCost");
    expect(res.items[0]).not.toHaveProperty("pricePerUnit");
  }, 60_000);

  it("3. another tenant's received PO for a same-SKU product is never read", async () => {
    const [, b] = tenants;
    const res = await read(b, "TENANT_ADMIN");
    expect(res.items[0].lastPoCost).toBe(99);
    const a = await read(tenants[0], "TENANT_ADMIN");
    expect(a.items[0].lastPoCost).not.toBe(99);
  }, 60_000);
});
