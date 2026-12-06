import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACK_WRITE_PATH_COMPLETE } from "@routeflow/pricing";
import { type WorldOptions, cols, priceCols, world } from "../../test/pack-units-world";

/**
 * plan-w1504 R-1315 T8, ruling (a): while the flip is CLOSED (production today; the real pricing package, no mock in
 * this file), `rematerializePack` returns false as its FIRST statement. A unit edit is accepted and the Product row is
 * never read for the pack, never written, never 409'd and never propagated: the five columns, packAuto and
 * priceRevision stay byte-equal, whatever the ladder's anchor.
 */
const log = (label: string, value: unknown) =>
  // eslint-disable-next-line no-console
  console.log(`R-1315 T8 ${label}:`, JSON.stringify(value));

const snapshot = (product: Record<string, any>) => ({
  ...cols(product),
  packAuto: product.packAuto,
  priceRevision: product.priceRevision,
});
const othersOf = (others: Record<string, Record<string, any>>) =>
  Object.fromEntries(Object.entries(others).map(([id, row]) => [id, priceCols(row)]));

async function expectUntouched(opts: WorldOptions, edit: Record<string, unknown>, label: string) {
  const w = world(opts);
  const before = snapshot(w.product);
  const othersBefore = othersOf(w.others);
  await expect(w.service.update("p1", "u6", edit as any)).resolves.toBeDefined();
  log(label, snapshot(w.product));
  expect(snapshot(w.product)).toEqual(before);
  expect(w.db.product.update).not.toHaveBeenCalled();
  expect(w.db.product.updateMany).not.toHaveBeenCalled();
  expect(w.audits.filter((a) => a.action === "PRODUCT_FAMILY_PRICE_PROPAGATED")).toHaveLength(0);
  expect(othersOf(w.others)).toEqual(othersBefore);
  return w;
}

const governedRecipe: WorldOptions = {
  kind: "RECIPE",
  mode: "on",
  recipeFamilyId: "fam1",
  anchorLabel: "Case",
};

describe("R-1315 T8 (ruling a): with the flip closed a unit edit never touches the pack", () => {
  it("the flip is closed in this file (real pricing package)", () => {
    expect(PACK_WRITE_PATH_COMPLETE).toBe(false);
  });

  it("T8a: a unit-anchored ladder, a factor edit: accepted, pack, packAuto and priceRevision byte-equal, no Product write", async () => {
    await expectUntouched({ anchorLabel: "Case" }, { factorToBase: 8 }, "T8a");
  });

  it("T8b: a pack-anchored ladder at 0% with its tiers stored as 0: nothing is normalised", async () => {
    const w = world({ anchorLabel: "Case" });
    w.product.orderUnitRef = "pack";
    const before = snapshot(w.product);
    await w.service.update("p1", "u6", { factorToBase: 8 } as any);
    log("T8b", snapshot(w.product));
    expect(snapshot(w.product)).toEqual(before);
    expect(w.db.product.update).not.toHaveBeenCalled();
  });

  it("T8c: a FAMILY in mode on, a factor edit: no pack write, no propagation, no audit row", async () => {
    await expectUntouched(
      { kind: "FAMILY", mode: "on", anchorLabel: "Case" },
      { factorToBase: 8 },
      "T8c",
    );
  });

  it.each([
    { name: "T1 governed recipe, factor edit", opts: governedRecipe, edit: { factorToBase: 8 } },
    { name: "T2 governed recipe, Case price edit", opts: governedRecipe, edit: { price: 15 } },
    {
      name: "T3 recipe with the override",
      opts: { ...governedRecipe, familyPriceOverride: true },
      edit: { factorToBase: 8 },
    },
    {
      name: "T4 recipe in mode off",
      opts: { ...governedRecipe, mode: "off" as const },
      edit: { factorToBase: 8 },
    },
    {
      name: "T5 variant",
      opts: {
        kind: "VARIANT" as const,
        mode: "on" as const,
        parentProductId: "fam1",
        anchorLabel: "Case",
      },
      edit: { factorToBase: 8 },
    },
    {
      name: "T6 family in mode off",
      opts: { kind: "FAMILY" as const, mode: "off" as const, anchorLabel: "Case" },
      edit: { factorToBase: 8 },
    },
  ])("$name: accepted and untouched", async (c) => {
    await expectUntouched(c.opts, c.edit, c.name);
  });

  it("T8d: the flag check is rematerializePack's first statement", () => {
    const src = readFileSync(join(__dirname, "pack-rematerialize.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function rematerializePack("));
    const firstStatement = body
      .slice(body.indexOf("{", body.indexOf("): Promise<boolean>")) + 1)
      .trim()
      .split("\n")[0];
    expect(firstStatement).toBe("if (!PACK_WRITE_PATH_COMPLETE) return false;");
  });
});
