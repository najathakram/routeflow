/**
 * @jest-environment node
 */
import fs from "fs";
import path from "path";

/**
 * OB-13 pin: a page that renders its own visible <h1> tells the top bar so (`pageHasH1`), and sets
 * the flag only while that h1 actually renders (never while loading or not found, or the page would
 * have no h1 at all). These pages are heavy to mount, so the pin reads the setTitle call itself.
 */
const DASH = path.join(__dirname, "..", "app", "(dashboard)");

const PAGES: Array<[string, RegExp]> = [
  [
    "customers/[id]/page.tsx",
    /setTitle\(customer\?\.businessName \?\? "Customer", \{\s*pageHasH1: !!customer,?\s*\}\)/,
  ],
  [
    "drivers/[id]/page.tsx",
    /setTitle\(driver\?\.contactName \?\? "Driver", \{\s*pageHasH1: !!driver,?\s*\}\)/,
  ],
  ["routes/[id]/page.tsx", /setTitle\(name, \{\s*pageHasH1: !!run && !isError,?\s*\}\)/],
  [
    "routes/[id]/dispatch/page.tsx",
    /setTitle\(`Dispatch — \$\{routeName\}`, \{\s*pageHasH1: !!run,?\s*\}\)/,
  ],
  [
    "sales-agents/[id]/page.tsx",
    /setTitle\(agent\?\.name \?\? "Sales Agent", \{\s*pageHasH1: !!agent,?\s*\}\)/,
  ],
  [
    "settings/restrictions/rules/[id]/page.tsx",
    /setTitle\("Portal limits & rules", \{\s*pageHasH1: !!rule && !first\.isError,?\s*\}\)/,
  ],
  [
    "settings/billing/page.tsx",
    /setTitle\("Plan & billing", \{\s*pageHasH1: !sub\.isLoading && !sub\.isError && !!sub\.data,?\s*\}\)/,
  ],
  [
    "returns/[id]/page.tsx",
    /setTitle\(ret\?\.returnNumber \?\? "Return", \{\s*pageHasH1: !!ret && !isError,?\s*\}\)/,
  ],
  ["choose-plan/page.tsx", /setTitle\("Choose your plan", \{ pageHasH1: true \}\)/],
];

describe("pageHasH1 flag on pages with their own h1 (OB-13)", () => {
  it.each(PAGES)("%s sets the flag only when its h1 renders", (file, pattern) => {
    const src = fs.readFileSync(path.join(DASH, file), "utf8");
    expect(src).toMatch(pattern);
  });
});
