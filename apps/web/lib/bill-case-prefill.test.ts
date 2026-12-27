import { readFileSync } from "fs";
import {
  caseCostPrefill,
  fillLastPrices,
  linePrefillFor,
  pickLineUpdate,
  scanTarget,
  swapPrefill,
  toPieces,
} from "./bill-case-prefill";
import { patchLine } from "@/app/(dashboard)/vendor-bills/_components/bill-line";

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

/** W-3287: what the person typed stays; what RouteFlow filled follows the product, for the pack on the line. */
describe("a typed pack and another product picked by hand", () => {
  const row = {
    touched: true,
    costTyped: false,
    productId: "p5",
    unitCost: "41.2500",
    packSize: "6",
  };
  it("pack 6 typed, other product by hand: its cost for 6", () => {
    expect(linePrefillFor(bag, row)).toEqual({
      productId: "p1",
      description: "Acme Bag",
      unitCost: "15.0000",
    });
    expect(pickLineUpdate({ ...bag, unit: "piece" }, { ...row, packSize: 6 }).unitCost).toBe(
      "15.0000",
    );
  });
  it.each([
    ["no cost on the new product", crate, {}],
    [
      "an average that is really a case cost",
      { ...bag, averageCost: "40", unitsPerBox: 24, pricePerUnit: "20" },
      {},
    ],
    ["cost typed", bag, { costTyped: true }],
    ["an order's cost", bag, { orderCost: true }],
    ["the same product again", cola, {}],
    ["no cost on the line", bag, { unitCost: "" }],
    ["nobody says whose cost it is", bag, { costTyped: undefined }],
  ])("%s: the line keeps its price", (_name, product, over) => {
    expect("unitCost" in linePrefillFor(product, { ...row, ...over })).toBe(false);
  });
  it("an exact code after that pick: the last product's cost for 6", () => {
    const picked = { ...row, ...linePrefillFor(bag, row), costTyped: false, filled: false };
    expect(swapPrefill({ ...cola, id: "p9" }, bag, picked).unitCost).toBe("49.5000");
  });
});

/** W-3053: what this supplier last charged, laid over the fill. */
describe("fillLastPrices", () => {
  const twelve = { id: "p12", unitsPerBox: 12, pricePerUnit: "15", averageCost: "0.8333" };
  const base: Row = { productId: "p12", qty: "1", unitCost: "9.9996", packSize: 12 };
  type Row = Parameters<typeof fillLastPrices>[0][number];
  const price = (packSize: number | null, unitCost: number, billedOn = "2026-12-03") => ({
    productId: "p12",
    packSize,
    unitCost,
    billedOn,
  });
  const run = (row: Row, prices: ReturnType<typeof price>[], product: object = twelve) =>
    fillLastPrices([row], { supplierId: "s1", prices: new Map([["p12", prices]]) }, [
      { ...twelve, ...product },
    ])[0];

  it("lays the bill's own price over the fill and gives the same rows back after that", () => {
    const rows = [run(base, [price(24, 19), price(12, 10)])];
    expect(rows[0]).toMatchObject({
      unitCost: "10.0000",
      lastCost: { was: "9.9996", on: "2026-12-03", by: "s1" },
    });
    const last = { supplierId: "s1", prices: new Map([["p12", [price(12, 10)]]]) };
    expect(fillLastPrices(rows, last, [twelve])).toBe(rows);
  });
  it.each([
    ["touched", { touched: true }],
    ["costTyped", { costTyped: true }],
    ["orderCost", { orderCost: true }],
    ["locked", { locked: true }],
    ["a unit of its own", { unitLabel: "7 pieces" }],
  ])("never a line that is %s", (_name, over) => {
    const row = { ...base, ...over };
    expect(run(row, [price(12, 10)])).toBe(row);
  });
  it("a bill that said no pack counts as pieces, except on a product sold in cases", () => {
    const piece = { ...base, packSize: undefined };
    expect(run(piece, [price(null, 0.9)])).toBe(piece);
    expect(run(piece, [price(null, 0.9)], { unitsPerBox: null }).unitCost).toBe("0.9000");
    expect(run(piece, [price(1, 0.85)]).unitCost).toBe("0.8500");
    const both = [price(1, 0.85, "2026-11-01"), price(null, 0.9)];
    expect(run(piece, both, { unitsPerBox: null }).unitCost).toBe("0.9000");
  });
  it("above 2x the box price it is not used, a blank stays blank", () => {
    const blank = { ...base, unitCost: "" };
    expect(run(blank, [price(12, 30.01)])).toBe(blank);
    expect(run(blank, [price(12, 30)]).unitCost).toBe("30.0000");
  });
  it("an order, or another supplier, puts the fill back at once, also under a typed pack", () => {
    const laid = { ...run(base, [price(12, 10)]), touched: true, packSize: 24 };
    const other = { supplierId: "s2", prices: new Map() };
    for (const last of [{ ...other, supplierId: "" }, other])
      expect(fillLastPrices([laid], last, [twelve])[0]).toMatchObject({
        unitCost: "9.9996",
        lastCost: undefined,
      });
  });
  it("while the read is out, a price already laid stays", () => {
    const rows = [run(base, [price(12, 10)])];
    expect(fillLastPrices(rows, { supplierId: "s1", prices: new Map() }, [twelve])).toBe(rows);
  });
  it("the pieces tap and a tap back work from the fill, never from the laid price", () => {
    // The average is really a case cost: master leaves the line blank through both taps.
    const suspect = { ...twelve, averageCost: "10" };
    const laid = run({ ...base, unitCost: "" }, [price(12, 10)], suspect);
    expect(laid.unitCost).toBe("10.0000");
    expect(toPieces(laid, suspect).unitCost).toBe("");
    const piece = run({ ...base, unitCost: "", packSize: 1 }, [price(1, 0.85)], suspect);
    const line = { ...piece, packSize: 1, unitLabel: undefined, description: "", unit: "piece" };
    expect(patchLine(line, { packSize: 12 })).toMatchObject({
      unitCost: "",
      lastCost: undefined,
    });
  });
});
