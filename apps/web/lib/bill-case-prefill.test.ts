import { readFileSync } from "fs";
import {
  caseCostPrefill,
  chargeLineCut,
  linePrefillFor,
  pickLineUpdate,
  scannedCosts,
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
  type Row = Parameters<typeof tappedPackLeaves>[0] &
    Omit<Parameters<typeof scannedCosts>[0][number], "packSize"> & { packSize?: number };
  const patched = (r: Row, patch: Partial<Row>): Row => ({
    ...r,
    ...tappedPackLeaves(r, patch, undefined),
    ...patch,
  });
  const piece = (p: P): Row => ({ productId: p.id, ...scanned(p, "UNIT") });
  /** A line as the pages show and send it. */
  const seen = (row: Row, ...more: [Parameters<typeof scannedCosts>[1]?, P[]?, boolean?]) =>
    scannedCosts([row], more[0], more[1] as never, more[2])[0];

  it("a scanned piece costs its share of a box cost", () => {
    expect(seen(piece(boxCost))).toMatchObject({ unitCost: "3.9167", suspectCost: true });
    const avg = { ...noPrice, pricePerUnit: "40" };
    expect(seen(piece(avg))).toMatchObject({ unitCost: "7.5000", suspectCost: true });
  });
  it.each([
    ["a box cost", boxCost, 12, "47.0000"],
    ["a right cost", good, 12, "0.8333"],
    [
      "no pack size",
      { ...box12, averageCost: "30", unitsPerBox: null, pricePerUnit: "36" },
      12,
      "30.0000",
    ],
    ["a box of 2, where RouteFlow can't tell", pair, 2, "47.0000"],
    ["no price", noPrice, 5, "37.5000"],
  ])("Pcs/case put on a scanned piece: %s", (_name, p, packSize, cost) => {
    expect(seen(patched(piece(p), { packSize })).unitCost).toBe(cost);
    expect(seen(patched(piece(p), { packSize, packTapped: true })).unitCost).toBe(cost);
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
  it("a right cost: pick, 1 piece, pick again keeps the piece cost", () => {
    const pick = (r: Row) => patched(r, pickLineUpdate(good, {}) as Partial<Row>);
    const start = pick({ productId: "", qty: "1", unitCost: "" });
    const again = pick(patched(start, toPieces(start, good) as Partial<Row>));
    expect(seen(patched(again, { packSize: undefined })).unitCost).toBe("0.8333");
    expect(seen(patched(again, { packSize: 24 })).unitCost).toBe("19.9992");
  });

  const order = (unitCost: number, times = 1) =>
    Array.from({ length: times }, () => ({ productId: "p12", unitCost }));
  it.each([
    ["at 3.90", order(3.9), ["3.9000", "46.8000", "93.6000"]],
    ["at 47.00 a piece", order(47), ["3.9167", "47.0000", "94.0000"]],
    ["that can't be read", null, ["3.9167", "47.0000", "47.0000"]],
    ["that lists the product twice", order(3.9, 2), ["3.9167", "47.0000", "47.0000"]],
    ["at 0", order(0), ["3.9167", "47.0000", "47.0000"]],
  ])("an order %s: 1, 12 and 24 pieces", (_name, o, costs) => {
    const line = piece(boxCost);
    const at = [undefined, 12, 24].map((n) => seen(patched(line, { packSize: n }), o).unitCost);
    expect(at).toEqual(costs);
  });
  it("a bill the share would take below zero keeps the stored cost, with the note", () => {
    const less = { productId: "", qty: "1", unitCost: "-10.00" };
    const more = { ...less, unitCost: "20.00" };
    const [line, other] = scannedCosts([piece(boxCost), less], undefined);
    expect(line).toMatchObject({ unitCost: "47.0000", suspectCost: true });
    expect(other).toBe(less);
    expect(scannedCosts([piece(boxCost), less, more], undefined)[0].unitCost).toBe("3.9167");
  });

  const saved = (cost: number, pack: number): Row => ({
    productId: "p12",
    qty: "1",
    unitCost: String(cost),
    ...(pack > 1 ? { packSize: pack } : {}),
    scanned: { saved: cost, pack },
  });
  it.each([
    ["one piece at the share", 3.9167, 1, 12, undefined, 47],
    ["24 at the share", 94, 24, 12, undefined, 47],
    ["a whole box", 47, 12, 24, undefined, 47],
    ["a typed cost", 3.5, 1, 12, undefined, 3.5],
    ["an order's 3.90", 3.9, 1, 12, order(3.9), 46.8],
    ["an order's 3.90 for 24", 93.6, 24, 20, order(3.9), 78],
    ["24 on an order that can't be read", 93.6, 24, 20, null, 78],
    ["the same, Pcs/case as saved", 93.6, 24, 24, null, 93.6],
    ["the same, more pieces", 93.6, 24, 36, null, 140.4],
    ["a dearer cost, order can't be read", 100, 24, 20, null, 100],
    ["untouched, its order is cheaper now", 3.9167, 1, 1, order(3.9), 3.9167],
  ])("a saved line, %s", (_name, cost, pack, packSize, o, now) => {
    const line = seen(patched(saved(cost, pack), { packSize }), o, [boxCost]);
    expect(Number(line.unitCost)).toBe(now);
  });

  it("a freight line taken out or lowered keeps the stored cost (its charge needs the amount)", () => {
    const [fee, cola] = [
      { qty: 1, unitCost: 40 },
      { productId: "p12", qty: 1, unitCost: 9 },
    ];
    const row = { description: "Freight", qty: "1", unitCost: "40" };
    expect(chargeLineCut([fee, cola], [row])).toBe(false);
    expect(chargeLineCut([fee], [])).toBe(true);
    expect(chargeLineCut([fee], [{ ...row, unitCost: "10" }])).toBe(true);
    expect(chargeLineCut([fee], [{ ...row, description: " " }])).toBe(true);
    const less = { description: "Discount", qty: "1", unitCost: "-10" };
    expect(chargeLineCut([fee], [row, less])).toBe(true);
    expect(chargeLineCut([{ ...fee, unitCost: -10 }], [])).toBe(false);
    const line = seen(piece(boxCost), undefined, [], true);
    expect(line).toMatchObject({ unitCost: "47.0000", suspectCost: true });
  });
});
