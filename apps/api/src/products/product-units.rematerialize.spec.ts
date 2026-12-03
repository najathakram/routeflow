import { buildLadderView, materializePack, roundMoney } from "@routeflow/pricing";
import { ProductUnitsService } from "./product-units.service";

/**
 * W-930 slice 6 (plan-w1504 Lens (b), SA-795 h): a ProductUnit edit is a PACK write when the pack is anchored on a unit
 * row (materializePack derives the pack's Retail from that row, price-anchor.ts). So units.create / update / remove end,
 * in the same transaction and under the lock they hold, by re-materializing the pack: after the edit, the Product's five
 * price columns and packAuto equal materializePack(view) of the ladder as it now stands.
 *
 * The write path is injected complete (the flag every unit-anchored ladder needs); production keeps it false.
 */
jest.mock("@routeflow/pricing", () => {
  const real = jest.requireActual("@routeflow/pricing");
  return {
    ...real,
    PACK_WRITE_PATH_COMPLETE: true,
    buildLadderView: (p: any, u: any, o: any = {}) =>
      real.buildLadderView(p, u, { writePathComplete: true, ...o }),
    materializePack: (v: any, r: any, o: any = {}) =>
      real.materializePack(v, r, { writePathComplete: true, ...o }),
  };
});

type Unit = {
  id: string;
  label: string;
  factorToBase: number;
  price: string | null;
  priceTier2: string | null;
  priceTier3: string | null;
  priceTier4: string | null;
  priceTier5: string | null;
  parentUnitId: string | null;
  perParent: number | null;
  isDefaultSelling: boolean;
  sortOrder: number;
  sku: string | null;
};
const unit = (id: string, label: string, factorToBase: number, price: string | null): Unit => ({
  id,
  label,
  factorToBase,
  price,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  parentUnitId: null,
  perParent: null,
  isDefaultSelling: false,
  sortOrder: 0,
  sku: null,
});

/** A stateful tenant client: the product row and the unit rows change as the service writes them. */
function world() {
  // A 24-piece box whose order unit is the 6-pack: the box Retail and tiers are Auto (packAuto 31), $12 x 24 / 6 = $48.
  const product: Record<string, any> = {
    id: "p1",
    unit: "Box",
    baseUnitLabel: null,
    packLabel: null,
    unitsPerBox: 24,
    pricePerUnit: "48",
    priceTier2: "0",
    priceTier3: "0",
    priceTier4: "0",
    priceTier5: "0",
    packAuto: 31, // Retail and every tier Auto: the box follows the six-pack at 0%
    priceRevision: 3,
    orderUnitRef: "u6",
    trackedCategoryId: null,
    parentProductId: null,
    kind: "STANDARD",
    familyPriceOverride: false,
    sku: null,
    barcode: null,
    unitSku: null,
  };
  const units: Unit[] = [unit("u1", "Piece", 1, null), unit("u6", "Six", 6, "12")];
  const db: any = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]),
    tenantUnit: {
      findFirst: jest.fn().mockResolvedValue({ id: "tu-1" }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(3),
    },
    productTierUnit: { findMany: jest.fn().mockResolvedValue([]) },
    product: {
      findFirst: jest.fn(async () => ({ ...product })),
      update: jest.fn(async ({ data }: any) => {
        for (const [k, v] of Object.entries(data)) {
          if (k === "priceRevision") product.priceRevision += (v as any).increment ?? 0;
          else product[k] = v;
        }
        return { ...product };
      }),
    },
    productUnit: {
      findMany: jest.fn(async () => units.map((u) => ({ ...u }))),
      findFirst: jest.fn(async ({ where }: any) => {
        const u = units.find((x) => x.id === where.id);
        return u ? { ...u } : null; // a copy, as Prisma returns
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn(async ({ data }: any) => {
        const u = { ...unit("new", data.label, data.factorToBase, null), ...data, id: "new" };
        units.push(u);
        return u;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const u = units.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return { ...u };
      }),
      delete: jest.fn(async ({ where }: any) => {
        units.splice(
          units.findIndex((x) => x.id === where.id),
          1,
        );
        return {};
      }),
    },
  };
  const prisma = {
    getTenantId: () => "t1",
    forTenant: () => db,
    tenantTransaction: jest.fn(async (fn: any) => fn(db)),
  };
  const featureConfig = { getEffectiveMode: jest.fn().mockResolvedValue("off") };
  const service = new ProductUnitsService(prisma as never, featureConfig as never);
  return { service, product, units, db };
}

const cols = (p: Record<string, any>) => ({
  pricePerUnit: roundMoney(Number(p.pricePerUnit)),
  priceTier2: roundMoney(Number(p.priceTier2)),
  priceTier3: roundMoney(Number(p.priceTier3)),
  priceTier4: roundMoney(Number(p.priceTier4)),
  priceTier5: roundMoney(Number(p.priceTier5)),
  packAuto: p.packAuto,
});

/** What the write path would store for the ladder as it now stands. */
const expected = (product: Record<string, any>, units: Unit[]) => {
  const view = buildLadderView(product as any, units as any, {
    orderUnit: product.orderUnitRef,
    packAuto: product.packAuto,
    writePathComplete: true,
  });
  return cols(materializePack(view, undefined, { writePathComplete: true }));
};

describe("ProductUnitsService re-materializes the pack after a unit edit (W-930 slice 6)", () => {
  it("the starting box is consistent: $48 from the six-pack's $12", () => {
    const { product, units } = world();
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).toBe(48);
  });

  it("units.update of the anchor level's price, then of its factor: the Product columns follow", async () => {
    const { service, product, units } = world();
    await service.update("p1", "u6", { price: 15 } as any);
    const afterPrice = cols(product);
    // eslint-disable-next-line no-console
    console.log(
      "after price 12->15:",
      JSON.stringify(afterPrice),
      "expected",
      JSON.stringify(expected(product, units)),
    );
    expect(afterPrice).toEqual(expected(product, units));

    await service.update("p1", "u6", { factorToBase: 8 } as any);
    const afterFactor = cols(product);
    // eslint-disable-next-line no-console
    console.log(
      "after factor 6->8:",
      JSON.stringify(afterFactor),
      "expected",
      JSON.stringify(expected(product, units)),
    );
    expect(afterFactor).toEqual(expected(product, units));
  });

  it("removing the anchor level re-materializes the pack from what is left", async () => {
    const { service, product, units } = world();
    await service.remove("p1", "u6");
    // eslint-disable-next-line no-console
    console.log("after remove of the six-pack:", JSON.stringify(cols(product)));
    expect(cols(product)).toEqual(expected(product, units));
  });

  it("creating a priced level re-materializes; the pack follows only if the ladder moves", async () => {
    const { service, product, units } = world();
    await service.create("p1", { label: "Twelve", factorToBase: 12, price: 20 } as any);
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).toBe(48); // the six-pack still anchors
  });

  it("a label-only edit and an unpriced create never touch the Product row", async () => {
    const { service, db } = world();
    await service.update("p1", "u6", { label: "Six-pack" } as any);
    await service.create("p1", { label: "Twelve", factorToBase: 12 } as any);
    expect(db.product.update).not.toHaveBeenCalled();
  });

  it("an edit that leaves the pack where it is writes nothing (no revision bump)", async () => {
    const { service, product, db } = world();
    await service.update("p1", "u1", { price: 3 } as any); // the base level is not the anchor
    expect(db.product.update).not.toHaveBeenCalled();
    expect(product.priceRevision).toBe(3);
  });
});
