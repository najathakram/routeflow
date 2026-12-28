/**
 * W-3356 G2 (real Postgres, throwaway `qa-*` tenant, dummy data): a first box size of 12 saved in the family grid and in
 * Finish setup by somebody who answered nothing. The save goes through, no figure moves and no answer is recorded; the
 * same save once more changes nothing either. Collected only by `jest.db.config.js`.
 */
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { VariantResolutionService } from "../import/variant-resolution.service";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { ProductFamiliesService } from "./product-families.service";

describeDb("W-3356 G2: a first box size without an answer", () => {
  let w: OrderStockWorld;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    w = await buildOrderStockWorld("firstsize", "first-size-doors.db.spec.ts");
  }, 120_000);
  afterAll(async () => {
    await w?.prisma.product.updateMany({
      where: { tenantId: w.tenantId },
      data: { parentProductId: null },
    });
    await w?.cleanup();
  });

  const grid = async (id: string) => {
    const { parentProductId } = await w.prisma.product.findUniqueOrThrow({ where: { id } });
    const service = new ProductFamiliesService(
      w.prisma,
      { emitProductUpdated: jest.fn() } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      { getEffectiveMode: jest.fn().mockResolvedValue("off") } as any,
    );
    return w.inTenant(() =>
      service.updateVariants(parentProductId!, { update: [{ id, unitsPerBox: 12 }] } as any, null),
    );
  };
  const finishSetup = (id: string) =>
    w.inTenant(() =>
      new VariantResolutionService(w.prisma, {} as any, {} as any).completeSetup(id, {
        unitsPerBox: 12,
      }),
    );

  async function held(tag: string): Promise<string> {
    const family = await w.product(`fam-${tag}`, 0);
    const id = await w.product(tag, 5);
    await w.prisma.product.update({ where: { id: family }, data: { kind: "FAMILY" } });
    await w.prisma.product.update({
      where: { id },
      data: { kind: "VARIANT", parentProductId: family, averageCost: "15", standardCost: "15" },
    });
    return id;
  }
  async function figures(id: string) {
    const p = await w.prisma.product.findUniqueOrThrow({ where: { id } });
    return {
      size: p.unitsPerBox,
      stock: Number(p.currentStock),
      cost: [Number(p.averageCost), Number(p.standardCost)],
      price: Number(p.pricePerUnit),
      rows: await w.prisma.stockMovement.count({ where: { productId: id } }),
      answers: await w.prisma.auditLog.count({
        where: { entityId: id, action: "product.pack_introduced" },
      }),
    };
  }

  it.each([
    ["the family grid", "grid", grid],
    ["Finish setup", "setup", finishSetup],
  ])("%s: a size without an answer records none, and 5 stays 5", async (_, tag, save) => {
    const id = await held(tag);
    const before = await figures(id);
    const after = { size: 12, stock: 5, cost: [15, 15], price: 5, rows: before.rows, answers: 0 };

    // Only the save that set the first size says so, with the stock it found under the product's lock.
    const first: any = await save(id);
    expect(first.firstSizes).toHaveLength(1);
    const { pricePerUnit } = await w.prisma.product.findUniqueOrThrow({ where: { id } });
    expect(first.firstSizes[0]).toMatchObject({ id, unitsPerBox: 12, pricePerUnit });
    expect(Number(first.firstSizes[0].currentStock)).toBe(5);
    expect(await figures(id)).toEqual(after);
    expect(await save(id)).not.toHaveProperty("firstSizes");
    expect(await figures(id)).toEqual(after);
  });
});
