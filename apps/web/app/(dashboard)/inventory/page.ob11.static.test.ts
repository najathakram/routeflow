import * as fs from "fs";
import * as path from "path";

/** OB-11: the page-level pieces, pinned in the source (the page is too heavy to mount per assertion). */
const page = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");

describe("inventory page (OB-11)", () => {
  it("F115: the tab strip never scrolls sideways into a stray vertical control", () => {
    expect(page).toMatch(/<Tabs\.List className="[^"]*overflow-y-hidden/);
  });

  it("F092: the search box hides the browser's own clear X (ours is the only one)", () => {
    expect(page).toMatch(/\[&::-webkit-search-cancel-button\]:appearance-none/);
  });

  it("F097: the Out of Stock KPI no longer says 'or negative'", () => {
    expect(page).not.toMatch(/none on hand \(or negative\)/);
  });

  it("F096: the Stock Value KPI always explains itself", () => {
    expect(page).toMatch(/Stock value at cost/);
  });

  it("F100 and F030: Clear filters and the Inactive chip are on the stock toolbar", () => {
    const chips = fs.readFileSync(path.join(__dirname, "_components/StockFilterChips.tsx"), "utf8");
    expect(chips).toMatch(/<ClearFiltersButton/);
    expect(page).toMatch(/<StockFilterChips/);
    expect(page).toMatch(/showInactive=\{showInactive\}/);
  });
});
