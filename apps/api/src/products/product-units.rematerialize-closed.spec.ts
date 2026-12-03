import { PACK_WRITE_PATH_COMPLETE } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { type WorldOptions, cols, priceCols, world } from "../../test/pack-units-world";

/**
 * plan-w1504 R-1315 T8: with the flip CLOSED (production today, no pricing mock in this file), every case is unchanged
 * from today. Either the unit write is accepted and the Product row is not written (a no-op), or a ladder that needs
 * the complete write path is the write path's own 409 (PRICING_RULES_NOT_READY) and nothing is written. A family-linked
 * recipe ("family") never reaches materializePack, so its unit write is accepted even on a unit-anchored ladder.
 * The outcomes are logged, as the ruling asks.
 */
const log = (label: string, value: unknown) =>
  // eslint-disable-next-line no-console
  console.log(`R-1315 T8 ${label}:`, JSON.stringify(value));

type Outcome = "accepted" | "409";

async function outcomeOf(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    await run();
    return "accepted";
  } catch (e: any) {
    expect(e?.response?.code).toBe(API_ERROR_CODES.PRICING_RULES_NOT_READY);
    return "409";
  }
}

const governedRecipe: WorldOptions = {
  kind: "RECIPE",
  mode: "on",
  recipeFamilyId: "fam1",
  anchorLabel: "Case",
};

const CASES: Array<{
  name: string;
  opts: WorldOptions;
  edit: Record<string, unknown>;
  want: Outcome;
}> = [
  {
    name: "T1 governed recipe, factor edit",
    opts: governedRecipe,
    edit: { factorToBase: 8 },
    want: "accepted",
  },
  {
    name: "T2 governed recipe, Case price edit",
    opts: governedRecipe,
    edit: { price: 15 },
    want: "accepted",
  },
  {
    name: "T3 recipe with the override, factor edit",
    opts: { ...governedRecipe, familyPriceOverride: true },
    edit: { factorToBase: 8 },
    want: "409",
  },
  {
    name: "T4 recipe in mode off, factor edit",
    opts: { ...governedRecipe, mode: "off" },
    edit: { factorToBase: 8 },
    want: "409",
  },
  {
    name: "T5 variant, factor edit",
    opts: { kind: "VARIANT", mode: "on", parentProductId: "fam1", anchorLabel: "Case" },
    edit: { factorToBase: 8 },
    want: "409",
  },
  {
    name: "T6 family, factor edit",
    opts: { kind: "FAMILY", mode: "on", anchorLabel: "Case" },
    edit: { factorToBase: 8 },
    want: "409",
  },
];

describe("R-1315 T8: with the flip closed every case is unchanged from today", () => {
  it("the flip is closed in this file", () => {
    expect(PACK_WRITE_PATH_COMPLETE).toBe(false);
  });

  it.each(CASES)(
    "$name: $want, and the Product row, recipes and audit are untouched",
    async (c) => {
      const { service, product, others, audits, db } = world(c.opts);
      const before = { ...cols(product), priceRevision: product.priceRevision };
      const othersBefore = Object.fromEntries(
        Object.entries(others).map(([id, row]) => [id, priceCols(row)]),
      );
      const got = await outcomeOf(() => service.update("p1", "u6", c.edit as any));
      log(c.name, { got, after: { ...cols(product), priceRevision: product.priceRevision } });
      expect(got).toBe(c.want);
      expect({ ...cols(product), priceRevision: product.priceRevision }).toEqual(before);
      expect(db.product.update).not.toHaveBeenCalled();
      expect(db.product.updateMany).not.toHaveBeenCalled();
      expect(audits.filter((a) => a.action === "PRODUCT_FAMILY_PRICE_PROPAGATED")).toHaveLength(0);
      expect(
        Object.fromEntries(Object.entries(others).map(([id, row]) => [id, priceCols(row)])),
      ).toEqual(othersBefore);
    },
  );

  it("a pack-anchored family at 0%: a structural edit is a no-op and propagates nothing", async () => {
    const { service, product, db, audits } = world({ kind: "FAMILY", mode: "on" });
    product.orderUnitRef = null;
    product.packAuto = 30;
    await service.create("p1", { label: "Twelve", factorToBase: 12 } as any);
    await service.update("p1", "new", { factorToBase: 10 } as any);
    expect(db.product.update).not.toHaveBeenCalled();
    expect(db.product.updateMany).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });
});
