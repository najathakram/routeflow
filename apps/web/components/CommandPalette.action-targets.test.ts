import { existsSync, readFileSync } from "fs";
import { join } from "path";

/**
 * B1019 class pin: every quick action with `opensCreate` goes to `<href>?action=new`
 * (quickActionHref in nav-index.ts, which the command palette and every other surface use).
 * A page that never reads the `action` search param silently ignores it and just lists
 * records, so each such page file must read it. Add the page-side handling (see
 * products/page.tsx) when adding a new `opensCreate: true` action.
 */
const dashboard = join(__dirname, "..", "app", "(dashboard)");
const navIndexSrc = readFileSync(join(dashboard, "_components", "nav-index.ts"), "utf8");

function bases(): string[] {
  const found = new Set<string>();
  for (const m of navIndexSrc.matchAll(/href:\s*"(\/[^"]*)",\s*opensCreate:\s*true/g))
    found.add(m[1]);
  return [...found].sort();
}

const pageFile = (base: string) => join(dashboard, base, "page.tsx");

describe("CommandPalette create targets (B1019)", () => {
  it("finds the create bases it is meant to pin", () => {
    expect(bases()).toEqual(expect.arrayContaining(["/customers", "/orders", "/products"]));
  });

  it.each(bases())("the page for %s reads the `action` search param", (base) => {
    const file = pageFile(base);
    expect(existsSync(file)).toBe(true);
    const src = readFileSync(file, "utf8");
    const reads = /get\(\s*["']action["']\s*\)/.test(src);
    if (!reads) {
      throw new Error(
        `Quick action opens ${base}?action=new but ${base}/page.tsx never reads the "action" ` +
          `search param, so the create entry only lists records and never opens the create UI.`,
      );
    }
  });
});
