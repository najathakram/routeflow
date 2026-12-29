import { readFileSync } from "fs";
import {
  caseCostPrefill,
  linePrefillFor,
  pickLineUpdate,
  scanTarget,
  swapPrefill,
  toPieces,
} from "./bill-case-prefill";
import { tappedPackLeaves } from "@/app/(dashboard)/vendor-bills/_components/CasePackHint";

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

describe("a stored cost that is a whole box's (W-3581)", () => {
  const box12 = { id: "p12", name: "Acme Soda", unit: "piece", unitsPerBox: 12 };
  const boxCost = { ...box12, standardCost: "47", pricePerUnit: "48" };
  const good = { ...box12, averageCost: "0.8333", pricePerUnit: "15" };
  const loss = { ...box12, averageCost: "9", unitsPerBox: 5, pricePerUnit: "37.50" };
  const pair = { ...box12, standardCost: "47", unitsPerBox: 2, pricePerUnit: "48" };
  const noPrice = { ...box12, averageCost: "37.50", unitsPerBox: 5 };
  type P = Parameters<typeof scanTarget>[0];
  const scanned = (p: P, level: "UNIT" | "BOX") =>
    scanTarget({ ...p, scanMatch: { levels: [level] } } as P, []).fresh;
  type Row = Parameters<typeof tappedPackLeaves>[0] & { unitCost: string; packSize?: number };
  const patched = (r: Row, patch: Partial<Row>): Row => ({
    ...r,
    ...tappedPackLeaves(r, patch, undefined),
    ...patch,
  });
  const piece = (p: P): Row => ({ productId: p.id, ...scanned(p, "UNIT") });

  it("a scanned piece costs its share of a box cost", () => {
    expect(scanned(boxCost, "UNIT")).toMatchObject({ unitCost: "3.9167", suspectCost: true });
    const avg = { ...noPrice, pricePerUnit: "40" };
    expect(scanned(avg, "UNIT")).toMatchObject({ unitCost: "7.5000", suspectCost: true });
  });
  it.each([
    ["a box cost", boxCost, 12, "47.0000"],
    ["a right cost", good, 12, "9.9996"],
    ["a box of 2, where RouteFlow can't tell", pair, 2, "47.0000"],
    ["no price", noPrice, 5, "37.5000"],
  ])("Pcs/case put on a scanned piece: %s", (_name, p, packSize, cost) => {
    expect(patched(piece(p), { packSize }).unitCost).toBe(cost);
    expect(patched(piece(p), { packSize, packTapped: true }).unitCost).toBe(cost);
  });
  it("the same product then picked by hand forgets the scanned piece", () => {
    const row = patched(piece(good), pickLineUpdate(good, {}));
    expect(row).toMatchObject({ unitCost: "9.9996", packSize: 12 });
    expect(patched(row, { packSize: 24 }).unitCost).toBe("9.9996");
  });
  it("a cost above the price, under 2x, is filled as before and marked", () => {
    expect(scanned(loss, "BOX")).toMatchObject({ unitCost: "45.0000", suspectCost: true });
    expect(scanned(loss, "UNIT")).toMatchObject({ unitCost: "9.0000", suspectCost: true });
    expect(linePrefillFor(loss, {})).toMatchObject({ unitCost: "45.0000", suspectCost: true });
    expect(linePrefillFor(pair, {})).toMatchObject({ unitCost: "94.0000", suspectCost: true });
  });
  it.each([
    ["the price itself", { ...box12, averageCost: "3.9167", pricePerUnit: "47" }],
    ["no price", noPrice],
    ["no cost", { ...box12, pricePerUnit: "48" }],
    ["a right cost", good],
  ])("no mark: %s", (_name, p) => {
    expect(linePrefillFor(p, {}).suspectCost).toBe(false);
    expect(scanned(p, "BOX").suspectCost).toBeUndefined();
    expect(scanned(p, "UNIT").suspectCost).toBeUndefined();
  });
  it('"n pieces" and back keeps the mark', () => {
    const pieces = toPieces({ ...linePrefillFor(loss, {}), packSize: 5 }, loss);
    expect(pieces).toMatchObject({ unitCost: "9.0000", suspectCost: true });
    expect(pieces.casesWas.suspectCost).toBe(true);
  });
});
