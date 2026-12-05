/**
 * Row 562 S2a round 2 (R2): ONE answer to "what does one piece of this product cost". The inventory valuation and the
 * stock reset preview both read it, so a reset's value never drifts from the inventory screen's.
 */
import { CostingMethod } from "@prisma/client";
import * as fs from "fs";
import * as path from "path";
import { buildCostIndex, knownPieceCostAt, resolveUnitCost } from "../common/invoiced-sales";
import { effectiveUnitCost, standardUnitCost } from "./effective-unit-cost";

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

/**
 * B1610 (r2-b R-1267 on #4913): the cost readers in invoiced-sales and the customer price history kept their own copy of
 * "STANDARD costing uses the standard cost". The STANDARD half of the rule now lives here as `standardUnitCost`, and
 * `effectiveUnitCost` is that half with the average behind it. The readers that must not fall back to today's average
 * (W-1498: a margin on today's average is a guess) read the STANDARD half only; the COGS estimate reads the whole rule.
 */
describe("standardUnitCost (B1610)", () => {
  it.each([
    [
      "STANDARD with a standard cost",
      { costingMethod: "STANDARD", averageCost: 2, standardCost: 3 },
      3,
    ],
    [
      "STANDARD with none is null (no average here)",
      { costingMethod: "STANDARD", averageCost: 2, standardCost: null },
      null,
    ],
    [
      "not STANDARD is null even with a standard cost",
      { costingMethod: "AVCO", averageCost: 2, standardCost: 3 },
      null,
    ],
    [
      "a Decimal-like string is read as a number",
      { costingMethod: "STANDARD", averageCost: null, standardCost: "0.9" },
      0.9,
    ],
    [
      "a zero standard cost is returned as set (callers judge it)",
      { costingMethod: "STANDARD", averageCost: 2, standardCost: 0 },
      0,
    ],
  ])("%s", (_label, p, expected) => {
    expect(standardUnitCost(p as any)).toBe(expected);
  });

  // Every combination the readers can meet: the swap may not move one figure.
  const methods: string[] = Object.values(CostingMethod); // every method the schema has
  const costs = [null, 0, 0.9, "2.5"];
  const grid = methods.flatMap((costingMethod) =>
    costs.flatMap((standardCost) =>
      costs.map((averageCost) => ({ costingMethod, standardCost, averageCost })),
    ),
  );
  const at = new Date("2026-06-05");
  const none = buildCostIndex([]);

  it("the whole rule is the STANDARD half with the average behind it", () => {
    for (const p of grid) {
      const avg = p.averageCost != null ? Number(p.averageCost) : null;
      expect(effectiveUnitCost(p)).toBe(standardUnitCost(p) ?? avg);
    }
  });

  it("the COGS estimate's fallback (no snapshot) is the whole rule, else 0", () => {
    for (const p of grid) {
      expect(resolveUnitCost(none, "p1", at, p as any)).toBe(effectiveUnitCost(p) ?? 0);
    }
  });

  it("the known piece cost (no snapshot) is the STANDARD half only, positive or unknown", () => {
    for (const p of grid) {
      const s = standardUnitCost(p);
      expect(knownPieceCostAt(none, "p1", at, p as any)).toBe(s != null && s > 0 ? s : null);
    }
  });

  it("the B1610 readers call the shared rule and keep no STANDARD choice of their own", () => {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    const standardCheck = /costingMethod\s*===\s*(CostingMethod\.)?["']?STANDARD/;
    const sales = read("common/invoiced-sales.ts");
    expect(sales).not.toMatch(standardCheck);
    expect(sales).toMatch(/\beffectiveUnitCost\(/); // resolveUnitCost
    expect(sales).toMatch(/\bstandardUnitCost\(/); // knownPieceCostAt
    const history = read("customers/customer-price-history.service.ts");
    expect(history).not.toMatch(standardCheck);
    expect(history).toMatch(/\bknownPieceCostAt\(/);
  });
});
