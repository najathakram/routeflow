/**
 * W-1504 PR-5a (R9): a family save that changes an EXISTING variant's standardCost writes one `product.cost-changed`
 * row per changed variant (via STAFF), on the save's own transaction, after the variant's row lock. An unchanged cost
 * (equal at 4 dp) and an ADDED variant (a creation) write none.
 */
import { ProductFamiliesService } from "./product-families.service";
import { ACTOR, T, makeTx, product } from "./product-code-release.fake-tx";

function build(seed: Parameters<typeof makeTx>[0]) {
  const tx = makeTx(seed);
  const prisma = {
    getTenantId: () => T,
    tenantTransaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    forTenant: () => tx,
  };
  const service = new ProductFamiliesService(
    prisma as never,
    { emitProductUpdated: jest.fn() } as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never,
    { getEffectiveMode: jest.fn().mockResolvedValue("off") } as never,
  );
  return { service, tx };
}
const fam = () => ({ ...product({ id: "fam", name: "Soda" }), kind: "FAMILY" }) as never;
const kid = (id: string, cost: string) =>
  ({
    ...product({ id, name: `Kid ${id}` }),
    kind: "VARIANT",
    parentProductId: "fam",
    standardCost: cost,
  }) as never;
const costRows = (tx: ReturnType<typeof makeTx>) =>
  tx.audits.map((a) => a.data).filter((d) => d.action === "product.cost-changed");

describe("updateVariants: cost rows (W-1504 R9)", () => {
  it("changing one of two variants' cost writes ONE row for that variant, via STAFF, after its row lock", async () => {
    const { service, tx } = build({ products: [fam(), kid("k1", "2.5000"), kid("k2", "1.0000")] });
    await service.updateVariants(
      "fam",
      {
        update: [
          { id: "k1", standardCost: "2.75" },
          { id: "k2", standardCost: "1" },
        ],
        add: [{ name: "New", pricePerUnit: "2.00", standardCost: "9" }],
      } as never,
      ACTOR,
      { impersonatedBy: "sa-9" },
    );
    expect(costRows(tx)).toEqual([
      {
        tenantId: T,
        userId: ACTOR,
        impersonatedBy: "sa-9",
        action: "product.cost-changed",
        entityType: "Product",
        entityId: "k1",
        meta: {
          v: 1,
          via: "STAFF",
          before: { standardCost: 2.5 },
          after: { standardCost: 2.75 },
          reason: null,
          refs: [],
        },
      },
    ]);
    const lock = tx.calls.indexOf("lock:row:k1");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(tx.calls.indexOf("auditLog.create"));
  });

  it("a save with no cost cell writes no cost row", async () => {
    const { service, tx } = build({ products: [fam(), kid("k1", "2.5000")] });
    await service.updateVariants("fam", { update: [{ id: "k1", sku: "S-1" }] } as never, ACTOR);
    expect(costRows(tx)).toHaveLength(0);
  });
});

describe("updateVariants: a first pack (W-1999)", () => {
  it.each([
    ["no pack yet, 4 typed", null, 4, {}, 1],
    [
      "4 typed with a new price and cost in the same save",
      1,
      4,
      { pricePerUnit: "3.00", standardCost: "2.75" },
      1,
    ],
    ["12 to 24", 12, 24, {}, 0],
    ["12 sent again", 12, 12, {}, 0],
    ["12 emptied", 12, null, {}, 0],
  ])(
    "%s: %s to %s writes the answer row only for a first pack",
    async (_case, from, to, more, rows) => {
      const variant = {
        ...(kid("k1", "2.5000") as object),
        pricePerUnit: "2.00",
        unitsPerBox: from,
      };
      const { service, tx } = build({ products: [fam(), variant as never] });
      Object.assign(tx.auditLog, { createMany: jest.fn().mockResolvedValue({ count: 1 }) });
      await service.updateVariants(
        "fam",
        { update: [{ id: "k1", unitsPerBox: to, ...more }] } as never,
        ACTOR,
      );
      const packs = tx.audits
        .map((a) => a.data)
        .filter((d) => d.action === "product.pack_introduced");
      expect(packs.map((d) => [d.tenantId, d.entityId, d.meta])).toEqual(
        rows ? [[T, "k1", { from, to, reading: "kept" }]] : [],
      );
    },
  );
});

describe("updateVariants: price lines (W-2963)", () => {
  it("two variants re-priced: a History row each and ONE Activity line with the count", async () => {
    const priced = (id: string) =>
      ({ ...(kid(id, "1.0000") as object), pricePerUnit: "2.00" }) as never;
    const { service, tx } = build({ products: [fam(), priced("k1"), priced("k2")] });
    const createMany = jest.fn().mockResolvedValue({ count: 3 });
    Object.assign(tx.auditLog, { createMany });
    // the fake hands out its live rows; Prisma hands out copies, so the old price survives the write
    const live = tx.product.findMany.getMockImplementation()!;
    tx.product.findMany.mockImplementation(async (q: any) =>
      (await live(q)).map((row: any) => ({ ...row })),
    );
    await service.updateVariants(
      "fam",
      {
        update: [
          { id: "k1", pricePerUnit: "3.00" },
          { id: "k2", pricePerUnit: "3.00" },
        ],
      } as never,
      ACTOR,
    );
    const rows = createMany.mock.calls.flatMap((c) => c[0].data);
    expect(rows.map((r) => [r.action, r.entityId])).toEqual([
      ["product.price-changed-part", "k1"],
      ["product.price-changed-part", "k2"],
      ["products.prices-changed", "many"],
    ]);
    expect(rows[2].meta.after).toEqual({ products: 2 });
  });
});
