/**
 * Row 562 S2a round 2 (R2): ONE answer to "what does one piece of this product cost". The inventory valuation and the
 * stock reset preview both read it, so a reset's value never drifts from the inventory screen's.
 */
import * as fs from "fs";
import * as path from "path";
import { effectiveUnitCost } from "./effective-unit-cost";

describe("effectiveUnitCost", () => {
  it.each([
    ["AVCO uses the average", { costingMethod: "AVCO", averageCost: 2, standardCost: 9 }, 2],
    [
      "STANDARD uses the standard cost",
      { costingMethod: "STANDARD", averageCost: 2, standardCost: 3 },
      3,
    ],
    [
      "STANDARD with none falls back to average",
      { costingMethod: "STANDARD", averageCost: 2, standardCost: null },
      2,
    ],
    [
      "no average and not STANDARD is null",
      { costingMethod: "AVCO", averageCost: null, standardCost: 3 },
      null,
    ],
    [
      "nothing at all is null",
      { costingMethod: "STANDARD", averageCost: null, standardCost: null },
      null,
    ],
    [
      "a Decimal-like string is read as a number",
      { costingMethod: "AVCO", averageCost: "2.5", standardCost: null },
      2.5,
    ],
  ])("%s", (_label, p, expected) => {
    expect(effectiveUnitCost(p as any)).toBe(expected);
  });

  it("both readers call it and neither keeps its own cost choice", () => {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");
    const standardCheck = /costingMethod\s*===\s*(CostingMethod\.)?["']?STANDARD/;
    // The inventory valuation: effectiveValue's body only (the file has other, unrelated STANDARD rules).
    const inv = read("inventory.service.ts").match(
      /private effectiveValue\([\s\S]*?\n {2}\}\n/,
    )?.[0];
    expect(inv).toBeDefined();
    expect(inv).toMatch(/\beffectiveUnitCost\(/);
    expect(inv).not.toMatch(standardCheck);
    // The reset preview: the whole file.
    const reset = read("stock-reset.service.ts");
    expect(reset).toMatch(/\beffectiveUnitCost\(/);
    expect(reset).not.toMatch(standardCheck);
  });
});
