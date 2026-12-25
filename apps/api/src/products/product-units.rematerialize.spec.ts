import { buildLadderView, materializePack } from "@routeflow/pricing";
import { type Unit, cols, priceCols, world } from "../../test/pack-units-world";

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

  it("W-2963: one price line per save: a unit price, with or without the pack moving, and a removed unit", async () => {
    const { service, db } = world();
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    Object.assign(db.auditLog, { createMany });
    const lines = () =>
      createMany.mock.calls.flatMap((c) =>
        c[0].data.map((d: any) => [d.action, d.meta.before, d.meta.after]),
      );

    await service.update("p1", "u1", { price: 3 } as any); // the base level: the pack stays
    expect(lines()).toEqual([
      ["product.price-changed", { "Piece, standard price": null }, { "Piece, standard price": 3 }],
    ]);

    createMany.mockClear();
    await service.update("p1", "u6", { price: 15 } as any); // the anchor: the pack moves too
    expect(lines()).toEqual([
      [
        "product.price-changed",
        expect.objectContaining({ pricePerUnit: 48, "Six, standard price": 12 }),
        expect.objectContaining({ pricePerUnit: 60, "Six, standard price": 15 }),
      ],
    ]);

    createMany.mockClear();
    await service.remove("p1", "u1");
    expect(lines()).toEqual([
      ["product.price-changed", { "Piece, standard price": 3 }, { "Piece, standard price": null }],
    ]);
  });

  it("an edit that leaves the pack where it is writes nothing (no revision bump)", async () => {
    const { service, product, db } = world();
    await service.update("p1", "u1", { price: 3 } as any); // the base level is not the anchor
    expect(db.product.update).not.toHaveBeenCalled();
    expect(product.priceRevision).toBe(3);
  });
});

/**
 * plan-w1504 R-1315 (SA ruling): `rematerializePack` branches once on `priceAuthority(subject, mode, "base")`, the
 * answer `assertNotGoverned` uses. "family": the unit write is accepted and nothing is re-materialized (row 749);
 * "family-page": re-materialize, then lockFamilyRow + propagateFamilyPrice when a pack column changed; "own":
 * re-materialize. The flip is open in this file (the mock above). The values are logged, as the ruling asks.
 */
describe("R-1315: who re-materializes after a unit edit (priceAuthority, base level)", () => {
  const log = (label: string, value: unknown) =>
    // eslint-disable-next-line no-console
    console.log(`R-1315 ${label}:`, JSON.stringify(value));
  const governedRecipe = {
    kind: "RECIPE" as const,
    mode: "on" as const,
    recipeFamilyId: "fam1",
    anchorLabel: "Case",
  };

  it("T1: a governed recipe anchored on its Case, a factor edit: the pack, packAuto and priceRevision are unchanged", async () => {
    const { service, product, db } = world(governedRecipe);
    const before = { ...cols(product), priceRevision: product.priceRevision };
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    const after = { ...cols(product), priceRevision: product.priceRevision };
    log("T1 before/after", { before, after });
    expect(after).toEqual(before);
    expect(db.product.update).not.toHaveBeenCalled();
  });

  it("T2: the same recipe, a Case-level price edit: accepted, the pack is unchanged", async () => {
    const { service, product, units, db } = world(governedRecipe);
    const before = { ...cols(product), priceRevision: product.priceRevision };
    await service.update("p1", "u6", { price: 15 } as any);
    const after = { ...cols(product), priceRevision: product.priceRevision };
    log("T2 before/after", { before, after, casePrice: units[1].price });
    expect(units[1].price).toBe(15); // the unit write itself is accepted
    expect(after).toEqual(before);
    expect(db.product.update).not.toHaveBeenCalled();
  });

  it("T3: the same recipe with the override on re-materializes", async () => {
    const { service, product, units } = world({ ...governedRecipe, familyPriceOverride: true });
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T3 after", { ...cols(product), priceRevision: product.priceRevision });
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).not.toBe(48);
    expect(product.priceRevision).toBe(4);
  });

  it("T4: the same recipe in mode off re-materializes", async () => {
    const { service, product, units } = world({ ...governedRecipe, mode: "off" });
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T4 after", { ...cols(product), priceRevision: product.priceRevision });
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).not.toBe(48);
    expect(product.priceRevision).toBe(4);
  });

  it("T5: a variant (own in both modes, SA-1082 A-1) re-materializes", async () => {
    const { service, product, units } = world({
      kind: "VARIANT",
      mode: "on",
      parentProductId: "fam1",
      anchorLabel: "Case",
    });
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T5 after", { ...cols(product), priceRevision: product.priceRevision });
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).not.toBe(48);
    expect(product.priceRevision).toBe(4);
  });

  it("T6: a FAMILY, a factor edit: the family pack re-materializes and, in the same tx, every non-override recipe takes it with ONE audit row", async () => {
    const { service, product, units, others, audits, db } = world({
      kind: "FAMILY",
      mode: "on",
      anchorLabel: "Case",
    });
    const overrideBefore = priceCols(others.r2);
    const variantBefore = priceCols(others.v1);
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T6 family", cols(product));
    log("T6 recipe r1 / override r2 / variant v1", {
      r1: priceCols(others.r1),
      r2: priceCols(others.r2),
      v1: priceCols(others.v1),
    });
    log("T6 audits", audits);
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).not.toBe(48);
    expect(priceCols(others.r1)).toEqual(priceCols(product));
    expect(priceCols(others.r2)).toEqual(overrideBefore);
    expect(priceCols(others.v1)).toEqual(variantBefore);
    const propagated = audits.filter((a) => a.action === "PRODUCT_FAMILY_PRICE_PROPAGATED");
    expect(propagated).toHaveLength(1);
    expect(propagated[0]).toMatchObject({ entityId: "p1", meta: { recipes: 1 } });
    // one transaction: every write went through the one tx client
    expect(db.product.update).toHaveBeenCalledTimes(1);
    expect(db.product.updateMany).toHaveBeenCalledTimes(1);
  });

  it("T7: the lock order in the family-page case: pack lock, then the family row, then the recipes", async () => {
    const { service, calls } = world({ kind: "FAMILY", mode: "on", anchorLabel: "Case" });
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T7 calls", calls);
    const order = calls.filter((c) => c === "pack-lock" || c === "family-row" || c === "recipes");
    expect(order).toEqual(["pack-lock", "family-row", "recipes"]);
  });

  it("T6b: a FAMILY edit that leaves the pack where it is propagates nothing", async () => {
    const { service, db, audits } = world({ kind: "FAMILY", mode: "on", anchorLabel: "Case" });
    // On a FAMILY every unit price key is the family page's 409, so its unit writes are structural: a factor edit on a
    // level that does not anchor the pack re-materializes to what is stored.
    await service.create("p1", { label: "Twelve", factorToBase: 12 } as any);
    await service.update("p1", "new", { factorToBase: 10 } as any);
    expect(db.productUnit.update).toHaveBeenCalled();
    expect(db.product.update).not.toHaveBeenCalled();
    expect(db.product.updateMany).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  it("T6-off: a FAMILY in mode off, a factor edit: its own pack re-materializes and no recipe, override or variant moves", async () => {
    const { service, product, units, others, audits, db } = world({
      kind: "FAMILY",
      mode: "off",
      anchorLabel: "Case",
    });
    const before = { r1: priceCols(others.r1), r2: priceCols(others.r2), v1: priceCols(others.v1) };
    await service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T6-off family", cols(product));
    log("T6-off r1 / r2 / v1", {
      r1: priceCols(others.r1),
      r2: priceCols(others.r2),
      v1: priceCols(others.v1),
    });
    expect(cols(product)).toEqual(expected(product, units));
    expect(cols(product).pricePerUnit).not.toBe(48);
    expect({
      r1: priceCols(others.r1),
      r2: priceCols(others.r2),
      v1: priceCols(others.v1),
    }).toEqual(before);
    expect(audits.filter((a) => a.action === "PRODUCT_FAMILY_PRICE_PROPAGATED")).toHaveLength(0);
    expect(db.product.updateMany).not.toHaveBeenCalled();
  });
});
