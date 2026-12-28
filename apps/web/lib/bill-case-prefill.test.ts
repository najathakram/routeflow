import { readFileSync } from "fs";
import {
  caseCostPrefill,
  linePrefillFor,
  pickLineUpdate,
  pickedLastCost,
  scanTarget,
  swapPrefill,
  withLastCost,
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
  it("both cost modals import pieceCostFromSellingUnit from @routeflow/pricing", () => {
    for (const f of ["SetCostModal.tsx", "BulkSetCostModal.tsx"]) {
      const src = readFileSync(`${__dirname}/../components/${f}`, "utf8");
      expect(src).toMatch(/pieceCostFromSellingUnit[\s\S]*?from "@routeflow\/pricing"/);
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

describe("pickedLastCost and withLastCost (W-3053)", () => {
  const cased = { id: "p1", averageCost: "0.8333", unitsPerBox: 12, pricePerUnit: "15" };
  const single = { ...cased, unitsPerBox: 1 };
  const bill = (unitCost: number, packSize: number | null, day = "03", productId = "p1") => ({
    productId,
    packSize,
    unitCost,
    billedOn: `2026-12-${day}T00:00:00.000Z`,
  });
  const laid = (p: typeof cased, packSize: number, ...prices: ReturnType<typeof bill>[]) =>
    pickedLastCost(
      p,
      { unitCost: "1", packSize },
      { supplierId: "s1", sent: { current: undefined }, prices },
    ).lastCost?.unitCost;

  it.each([
    ["the same case size", cased, 12, [bill(10, 12)], "10.0000"],
    ["another case size", cased, 12, [bill(20, 24)], undefined],
    ["another product", cased, 12, [bill(10, 12, "03", "p2")], undefined],
    ["exactly 2x the box price", cased, 12, [bill(30, 12)], "30.0000"],
    ["over 2x the box price", cased, 12, [bill(30.01, 12)], undefined],
    ["no pack said, sold in cases", cased, 1, [bill(2, null)], undefined],
    ["no pack said, sold singly", single, 1, [bill(2, null)], "2.0000"],
    [
      "said by the piece, then not said later",
      single,
      1,
      [bill(2, 1), bill(3, null, "09")],
      "3.0000",
    ],
  ])("%s", (_name, p, pack, prices, cost) => {
    expect(laid(p, pack, ...prices)).toBe(cost);
  });

  it("a pick that keeps the typed cost lays nothing", () => {
    expect(
      pickedLastCost(
        cased,
        {},
        { supplierId: "s1", sent: { current: undefined }, prices: [bill(10, 12)] },
      ),
    ).toEqual({});
  });

  it.each([
    ["shown", {}, "s1", "10.0000"],
    ["other supplier, or an order", {}, "", "9.9996"],
    ["other product", { productId: "p2" }, "s1", "9.9996"],
    ["other case size", { packSize: 24 }, "s1", "9.9996"],
    ["cost typed", { costTyped: true }, "s1", "9.9996"],
    ["the order's cost", { orderCost: true }, "s1", "9.9996"],
    ["a lot", { unitLabel: "7 pieces" }, "s1", "9.9996"],
  ])("%s", (_name, over, supplierId, cost) => {
    const lastCost = { unitCost: "10.0000", on: "", supplierId: "s1", productId: "p1", pack: 12 };
    const row = { productId: "p1", qty: "1", packSize: 12, unitCost: "9.9996", lastCost, ...over };
    expect(withLastCost(row as never, supplierId)).toMatchObject({ unitCost: cost });
  });
});
