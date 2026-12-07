/**
 * W-1479: the cost figures on the stock read, on a real Postgres (the mock spec cannot prove the where / orderBy).
 *
 *  1. Two RECEIVED POs at different prices: the newer PO's line price is `lastPoPrice` ("Last PO price"), the
 *     effective average and the price ride along for a tenant admin.
 *  2. A DRIVER (no cost access) gets an item with none of the three cost keys.
 *  3. Tenant scope BITES: another tenant's newer RECEIVED PO whose line points at THIS tenant's product id is never
 *     read (remove the tenant filter and this goes red).
 *  4. A CLOSED PO that was received counts; a CLOSED PO with nothing received does not.
 *  5. A PARTIAL PO counts for its received lines only.
 *  6. A newer DRAFT or SENT PO is ignored.
 *  7. `excludePoId` leaves the edited PO out. 8. Two lines of one product on one PO: the highest price.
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

  type T = (typeof tenants)[number];
  /** A fresh product per case, so the cases do not share history. */
  async function newProduct(t: T) {
    seq += 1;
    return (
      await prisma.product.create({
        data: {
          tenantId: t.id,
          name: `Item ${seq} ${t.slug}`,
          sku: `${SKU}-${seq}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 0,
          averageCost: 4.25,
          costingMethod: "AVCO",
        },
      })
    ).id;
  }

  /** A PO owned by `owner`; each line names its product (it may belong to another tenant on purpose). */
  async function po(
    owner: T,
    status: "DRAFT" | "SENT" | "PARTIAL" | "RECEIVED" | "CLOSED",
    createdAt: string,
    lines: { productId: string; unitCost: number; qtyReceived: number }[],
  ) {
    seq += 1;
    return prisma.purchaseOrder.create({
      data: {
        tenantId: owner.id,
        poNumber: `PO-W1479-${RUN}-${seq}`,
        supplierId: owner.supplierId,
        status,
        totalAmount: 100,
        createdAt: new Date(createdAt),
        items: {
          create: lines.map((l) => ({
            tenantId: owner.id,
            productId: l.productId,
            qtyOrdered: 10,
            qtyReceived: l.qtyReceived,
            unitCost: l.unitCost,
            totalCost: l.unitCost * 10,
          })),
        },
      },
    });
  }

  const read = (t: T, productId: string, role: "TENANT_ADMIN" | "DRIVER", opts = {}) =>
    ctx.run(t.id, () =>
      inventory.getStockPositions([productId], opts, { id: "u-w1479", role } as any),
    );
  const priceOf = async (t: T, productId: string, opts = {}) =>
    (await read(t, productId, "TENANT_ADMIN", opts)).items[0].lastPoPrice;

  it("1. the newer received PO's price wins; average and price ride along", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 3.9, qtyReceived: 10 },
    ]);
    await po(a, "RECEIVED", "2026-02-01T00:00:00Z", [
      { productId: p, unitCost: 4.1, qtyReceived: 10 },
    ]);
    const res = await read(a, p, "TENANT_ADMIN");
    expect(res.items[0]).toMatchObject({ lastPoPrice: 4.1, averageCost: 4.25, pricePerUnit: 10 });
  }, 60_000);

  it("2. a caller without cost access gets none of the cost keys", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 3.9, qtyReceived: 10 },
    ]);
    const res = await read(a, p, "DRIVER");
    expect(res.items[0]).not.toHaveProperty("averageCost");
    expect(res.items[0]).not.toHaveProperty("lastPoPrice");
    expect(res.items[0]).not.toHaveProperty("pricePerUnit");
  }, 60_000);

  it("3. another tenant's newer received PO that points at this tenant's product is never read", async () => {
    const [a, b] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 4.1, qtyReceived: 10 },
    ]);
    // tenant B's PO is newer and its line carries A's product id at a very different price
    await po(b, "RECEIVED", "2026-03-01T00:00:00Z", [
      { productId: p, unitCost: 99, qtyReceived: 10 },
    ]);
    expect(await priceOf(a, p)).toBe(4.1);
  }, 60_000);

  it("4. a received PO that was then CLOSED counts; a CLOSED PO with nothing received does not", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 3.9, qtyReceived: 10 },
    ]);
    await po(a, "CLOSED", "2026-02-01T00:00:00Z", [
      { productId: p, unitCost: 4.4, qtyReceived: 10 },
    ]);
    expect(await priceOf(a, p)).toBe(4.4);
    await po(a, "CLOSED", "2026-03-01T00:00:00Z", [{ productId: p, unitCost: 7, qtyReceived: 0 }]);
    expect(await priceOf(a, p)).toBe(4.4);
  }, 60_000);

  it("5. a PARTIAL PO counts for its received lines only", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 3.9, qtyReceived: 10 },
    ]);
    await po(a, "PARTIAL", "2026-02-01T00:00:00Z", [
      { productId: p, unitCost: 4.6, qtyReceived: 3 },
    ]);
    expect(await priceOf(a, p)).toBe(4.6);
    await po(a, "PARTIAL", "2026-03-01T00:00:00Z", [{ productId: p, unitCost: 8, qtyReceived: 0 }]);
    expect(await priceOf(a, p)).toBe(4.6);
  }, 60_000);

  it("6. a newer DRAFT or SENT PO is ignored", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 3.9, qtyReceived: 10 },
    ]);
    await po(a, "DRAFT", "2026-02-01T00:00:00Z", [{ productId: p, unitCost: 9, qtyReceived: 0 }]);
    await po(a, "SENT", "2026-03-01T00:00:00Z", [{ productId: p, unitCost: 9.5, qtyReceived: 0 }]);
    expect(await priceOf(a, p)).toBe(3.9);
  }, 60_000);

  it("7. excludePoId leaves the PO being edited out", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 3.9, qtyReceived: 10 },
    ]);
    const edited = await po(a, "RECEIVED", "2026-02-01T00:00:00Z", [
      { productId: p, unitCost: 4.9, qtyReceived: 10 },
    ]);
    expect(await priceOf(a, p)).toBe(4.9);
    expect(await priceOf(a, p, { excludePoId: edited.id })).toBe(3.9);
  }, 60_000);

  it("8. two lines of one product on one PO: the highest price, and a tie on createdAt breaks by id", async () => {
    const [a] = tenants;
    const p = await newProduct(a);
    await po(a, "RECEIVED", "2026-01-01T00:00:00Z", [
      { productId: p, unitCost: 4.2, qtyReceived: 5 },
      { productId: p, unitCost: 4.7, qtyReceived: 5 },
    ]);
    expect(await priceOf(a, p)).toBe(4.7);
    const x = await po(a, "RECEIVED", "2026-02-01T00:00:00Z", [
      { productId: p, unitCost: 5.1, qtyReceived: 1 },
    ]);
    const y = await po(a, "RECEIVED", "2026-02-01T00:00:00Z", [
      { productId: p, unitCost: 5.2, qtyReceived: 1 },
    ]);
    const winner = x.id > y.id ? 5.1 : 5.2;
    expect(await priceOf(a, p)).toBe(winner);
  }, 60_000);
});
