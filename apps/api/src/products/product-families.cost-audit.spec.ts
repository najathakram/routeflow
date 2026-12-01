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
