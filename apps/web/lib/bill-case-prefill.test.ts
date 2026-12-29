import { readFileSync } from "fs";
import {
  boxCostOnPieces,
  caseCostPrefill,
  linePrefillFor,
  pickLineUpdate,
  scanTarget,
  swapPrefill,
  toPieces,
} from "./bill-case-prefill";

const cola = { id: "p5", name: "Acme Cola", averageCost: "8.25", unitsPerBox: 5 };
const bag = { id: "p1", name: "Acme Bag", averageCost: "2.5", unitsPerBox: 1 };
const crate = { id: "p6", name: "Acme Crate", unitsPerBox: 5 };

describe("linePrefillFor (W-2135 PR-A)", () => {
  it("an untouched row takes pack and case cost together", () => {
    expect(linePrefillFor(cola, {})).toMatchObject({ packSize: "5", unitCost: "41.2500" });
  });
  it("an untouched row on a 1-per-box product gets a blank pack and the piece cost", () => {
    expect(linePrefillFor(bag, {})).toMatchObject({ packSize: "", unitCost: "2.5000" });
  });
  it("an untouched row on a costless 5-pack gets the pack and no cost, then none on a bag", () => {
    expect(linePrefillFor(crate, {})).toMatchObject({ packSize: "5", unitCost: "" });
    expect(linePrefillFor(bag, {})).toMatchObject({ packSize: "", unitCost: "2.5000" });
  });
  it("a touched row (typed, or loaded from a saved bill) changes only the product", () => {
    expect(linePrefillFor(bag, { touched: true })).toEqual({
      productId: "p1",
      description: "Acme Bag",
    });
    expect(linePrefillFor({ ...cola, unitsPerBox: 12 }, { touched: true })).toEqual({
      productId: "p5",
      description: "Acme Cola",
    });
  });
  it("a new edit-screen row: pick Cola, type 37.50, pick Bag keeps 37.50 and pack 5", () => {
    let row = { unitCost: "", packSize: "", touched: false as boolean | undefined };
    row = { ...row, ...linePrefillFor(cola, row) };
    expect(row).toMatchObject({ packSize: "5", unitCost: "41.2500" });
    row = { ...row, unitCost: "37.50", touched: true };
    row = { ...row, ...linePrefillFor(bag, row) };
    expect(row).toMatchObject({ packSize: "5", unitCost: "37.50" });
  });
});

describe("pickLineUpdate / scanTarget", () => {
  it("a touched New-bill row leaves cost and pack out of the update", () => {
    const u = pickLineUpdate(bag as never, { touched: true });
    expect("unitCost" in u || "packSize" in u).toBe(false);
  });
  it("a PO lot starts over even when touched", () => {
    const u = pickLineUpdate({ ...cola, unit: "piece" }, { touched: true, unitLabel: "Lot" });
    expect(u).toMatchObject({ packSize: 5, unitCost: "41.2500" });
  });
  it("a scanned piece falls back to the standard cost", () => {
    const { fresh } = scanTarget(
      { id: "p9", unit: "piece", standardCost: "3", scanMatch: { levels: ["UNIT"] } } as never,
      [],
    );
    expect(fresh.unitCost).toBe("3.0000");
  });
  it.each([
    ["a case line of a saved bill", { packSize: "24" }, ["BOX"], 0],
    ["a line by the piece", { packSize: "" }, ["UNIT"], 0],
    ["a case line for a piece code", { packSize: "24" }, ["UNIT"], -1],
    ["a locked line", { packSize: "24", locked: true }, ["BOX"], -1],
    ["a lot", { packSize: "24", unitLabel: "24 Pieces" }, ["BOX"], -1],
    ["a saved line with no label", { packSize: "24", unitLabel: null }, ["BOX"], 0],
  ])("a scan and %s", (_name, row, levels, expected) => {
    const crate = { id: "p7", unit: "piece", unitsPerBox: 24, scanMatch: { levels } };
    expect(scanTarget(crate as never, [{ productId: "p7", ...row }]).existing).toBe(expected);
  });
});

describe("W-2135 PR-A2 box-cost guard", () => {
  it("blanks the case cost above 2x the box selling price", () => {
    expect(
      caseCostPrefill({ averageCost: "37.50", unitsPerBox: 5, pricePerUnit: "37.50" }),
    ).toEqual({
      packSize: 5,
      unitCost: "",
    });
  });
  it("scan of a suspect boxed product leaves the case cost blank", () => {
    const { fresh } = scanTarget(
      { id: "p7", unit: "box", averageCost: "37.50", unitsPerBox: 5, pricePerUnit: "37.50" },
      [],
    );
    expect(fresh).toMatchObject({ unitCost: "", packSize: 5 });
  });
  it("keeps today's prefill when the case cost is sane, a loss-leader, or the price is unknown", () => {
    const base = { averageCost: "7.50", unitsPerBox: 5, pricePerUnit: "37.50" };
    expect(caseCostPrefill(base)?.unitCost).toBe("37.5000");
    expect(caseCostPrefill({ ...base, averageCost: "9.00" })?.unitCost).toBe("45.0000");
    expect(caseCostPrefill({ ...base, averageCost: "37.50", pricePerUnit: null })?.unitCost).toBe(
      "187.5000",
    );
    expect(caseCostPrefill({ ...base, averageCost: "37.50", pricePerUnit: "0" })?.unitCost).toBe(
      "187.5000",
    );
  });
  it("re-picking the same product on a PO line keeps the PO case cost (W-2140)", () => {
    const u = pickLineUpdate(
      { ...cola, unit: "piece" },
      {
        unitLabel: "Lot",
        unit: "2 Boxes + 2 Pieces",
        productId: "p5",
        unitCost: "39.00",
        packSize: 5,
      },
    );
    expect(u).toMatchObject({
      productId: "p5",
      unitCost: "39.00",
      packSize: 5,
      unit: "2 Boxes + 2 Pieces",
    });
    const other = pickLineUpdate(
      { ...cola, unit: "piece" },
      { unitLabel: "Lot", productId: "p1", unitCost: "39.00", packSize: 5 },
    );
    expect(other).toMatchObject({ unitCost: "41.2500" });
  });
});

describe("W-2135 PR-A2 one home for box-to-piece cost", () => {
  it("both cost modals divide through @routeflow/pricing (W-3298: by the one shared cost entry)", () => {
    const entry = readFileSync(`${__dirname}/cost-entry.ts`, "utf8");
    expect(entry).toMatch(/costFromLevel[\s\S]*?from "@routeflow\/pricing"/);
    for (const f of ["SetCostModal.tsx", "BulkSetCostModal.tsx"]) {
      const src = readFileSync(`${__dirname}/../components/${f}`, "utf8");
      expect(src).toMatch(/costFields[\s\S]*?from "@\/lib\/cost-entry"/);
      expect(src).not.toMatch(/function pieceCostFromEntered/);
    }
  });
});

describe("swapPrefill (W-3265: an exact code takes over from the name pick)", () => {
  const first = { filled: true, unitCost: "41.2500", packSize: "5" };
  it("an untouched line takes the second product's cost and pack", () => {
    expect(swapPrefill(bag, cola, first)).toMatchObject({
      productId: "p1",
      unitCost: "2.5000",
      packSize: "",
    });
  });
  it("a cost typed in between stays; the pack still follows the second product", () => {
    expect(swapPrefill(bag, cola, { ...first, unitCost: "9.00" })).toMatchObject({
      unitCost: "9.00",
      packSize: "",
    });
  });
  it("a saved line with its own cost changes only the product", () => {
    expect(swapPrefill(bag, cola, { unitCost: "7.00", packSize: "" })).toEqual({
      productId: "p1",
      description: "Acme Bag",
    });
  });
});

describe("boxCostOnPieces (W-3581)", () => {
  // 12 a box at 48.00; the saved cost, 47.00, is a whole box's.
  const p = { averageCost: "47", unitsPerBox: 12, pricePerUnit: "48" };
  const row = (packSize?: number | string) => ({ productId: "p12", unitCost: "47.0000", packSize });
  const order = (...costs: Array<number | string | undefined>) =>
    costs.map((unitCost) => ({ productId: "p12", unitCost }));

  it.each([
    ["one piece", undefined, undefined, 3.9167],
    ["24", 24, undefined, 94],
    ["an order at 3.90", 1, order("3.9"), 3.9],
    ["an order at 3.90, 24", 24, order(3.9), 93.6],
    ["an order at 3.91, under the share", 1, order(3.91), 3.91],
    ["an order at 3.92, within its cent", 1, order(3.92), 3.9167],
    ["an order at 3.9167, 24", 24, order(3.9167), 94],
    ["an order that lists it twice", 1, order(3.9, 3.9), undefined],
    ["an order without it", 1, [], undefined],
    ["an order without its cost", 1, order(undefined), undefined],
    ["an order at 0", 1, order(0), undefined],
    ["an order at the box cost", 24, order(47), undefined],
    ["an order that can't be read", 1, null, undefined],
  ])("%s", (_name, pack, linked, use) => {
    const note = boxCostOnPieces(row(pack), p, linked);
    expect(note).toMatchObject({ box: 12, pieces: pack ?? 1 });
    expect(note?.use && Number(note.use.toFixed(4))).toBe(use);
  });

  it.each([
    ["the box itself", row("12"), undefined],
    ["an order that took 47.00 for 24", row(24), order(1.9583)],
    ["a typed cost", { ...row(), costTyped: true }, undefined],
    ["an order's line", { ...row(), orderCost: true }, undefined],
    ["a line with its own unit", { ...row(), unitLabel: "lot" }, undefined],
    ["another figure", { ...row(), unitCost: "40.0000" }, undefined],
    ["a cost the button set", { ...row(), boxCost: 4.7 }, undefined],
  ])("nothing for %s", (_name, line, linked) => {
    expect(boxCostOnPieces(line, p, linked)).toBeNull();
  });

  it.each([
    ["12.53 beside a 48.00 box", "12.53", "48", null],
    ["just under half the box price", "23.99", "48", null],
    ["half the box price", "24", "48", 2],
    ["a price entered per piece", "3.9", "5", 0.325],
  ])("%s", (_name, averageCost, pricePerUnit, use) => {
    const line = { ...row(), unitCost: Number(averageCost).toFixed(4) };
    const note = boxCostOnPieces(line, { averageCost, unitsPerBox: 12, pricePerUnit }, undefined);
    expect(note?.use ?? null).toEqual(use === null ? null : expect.closeTo(use, 6));
  });
});

it.each([null, "0", "-1"])("1 piece on a case line, saved cost now %s: empty (W-3581)", (cost) => {
  const row = { unitCost: "12.0000", packSize: 6 };
  expect(toPieces(row, { standardCost: cost, unitsPerBox: 6 }).unitCost).toBe("");
});
