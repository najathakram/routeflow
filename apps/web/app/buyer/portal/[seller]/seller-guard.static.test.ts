import * as fs from "fs";
import * as path from "path";

/**
 * R11-7: seller pages no longer redirect on their own. The seller layout is the one place that
 * decides whether a page may render for the URL's seller, so the only page-level push to the
 * sellers list left is the "Switch seller" button's own handler in account/page.tsx.
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

const PUSH_TO_LIST = /router\.push\(\s*["']\/buyer\/portal["']\s*\)/g;

describe("seller pages do not redirect on their own (R11-7)", () => {
  const files = walk(__dirname);

  it("exist (the scan is not vacuous)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it("only account/page.tsx pushes to the sellers list, once, from the switch handler", () => {
    const hits: Array<{ file: string; count: number }> = [];
    for (const f of files) {
      const count = (fs.readFileSync(f, "utf8").match(PUSH_TO_LIST) ?? []).length;
      if (count > 0) hits.push({ file: path.relative(__dirname, f).replace(/\\/g, "/"), count });
    }
    expect(hits).toEqual([{ file: "account/page.tsx", count: 1 }]);
  });

  it("the account push sits inside handleSwitchSeller", () => {
    const text = fs.readFileSync(path.join(__dirname, "account", "page.tsx"), "utf8");
    expect(text).toMatch(/handleSwitchSeller = \(\) => \{[^}]*router\.push\("\/buyer\/portal"\)/);
  });

  it("only layout.tsx replaces to the sellers list, once, with the not-linked notice", () => {
    const REPLACE_TO_LIST = /router\.replace\(\s*[^)]*["'`]\/buyer\/portal(\?[^"'`]*)?["'`]/g;
    const hits: Array<{ file: string; count: number }> = [];
    for (const f of files) {
      const count = (fs.readFileSync(f, "utf8").match(REPLACE_TO_LIST) ?? []).length;
      if (count > 0) hits.push({ file: path.relative(__dirname, f).replace(/\\/g, "/"), count });
    }
    expect(hits).toEqual([{ file: "layout.tsx", count: 1 }]);
    const layout = fs.readFileSync(path.join(__dirname, "layout.tsx"), "utf8");
    expect(layout).toContain("/buyer/portal?notice=seller-not-linked");
  });

  it("has a layout that holds the one guard", () => {
    expect(fs.existsSync(path.join(__dirname, "layout.tsx"))).toBe(true);
  });
});
