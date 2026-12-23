import * as fs from "fs";
import * as path from "path";

// The `.tsx` block never runs under this jest (no tsx transform), so its two rules are pinned on the source.
const source = fs.readFileSync(path.join(__dirname, "pdf-product-totals.tsx"), "utf8");

describe("PdfProductTotals: a long list of units (W-2719)", () => {
  it("keeps the units to 65% of the row, wrapped that way, so the name keeps its width", () => {
    expect(source).toMatch(/count: \{[^}]*maxWidth: "65%"/);
    expect(source).toContain("wrapBetween(row.headline)");
    expect(source).toContain("wrapBetween(row.detail)");
  });
});
