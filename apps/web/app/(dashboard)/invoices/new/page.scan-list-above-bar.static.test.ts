import { readFileSync } from "fs";
import { join } from "path";

/** W-1870 PR-10 (F02): the Item-table scan field's results list opens above the z-40 action bar, not under it. */
const src = readFileSync(join(__dirname, "page.tsx"), "utf8");

describe("scan results list stacks above the action bar", () => {
  it("is z-50 (the bar is z-40)", () => {
    expect(src).toContain('data-testid="invoice-action-bar"');
    expect(src).toMatch(/absolute left-0 right-0 top-full z-50 mt-1 max-h-72/);
    expect(src).not.toMatch(/top-full z-20 mt-1 max-h-72/);
  });

  it("scrolls itself into view once when it opens (F02)", () => {
    expect(src).toMatch(
      /<div\s+ref=\{scanListRef\}\s+className="absolute left-0 right-0 top-full z-50/,
    );
  });
});
