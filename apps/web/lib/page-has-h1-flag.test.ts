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
    /setTitle\(customer\?\.businessName \?\? "Customer", \{\s*pageHasH1: !isLoading,?\s*\}\)/,
  ],
  [
    "drivers/[id]/page.tsx",
    /setTitle\(driver\?\.contactName \?\? "Driver", \{\s*pageHasH1: !driverLoading,?\s*\}\)/,
  ],
  ["routes/[id]/page.tsx", /setTitle\(name, \{\s*pageHasH1: !isLoading,?\s*\}\)/],
  [
    "routes/[id]/dispatch/page.tsx",
    /setTitle\(`Dispatch .{1,3} \$\{routeName\}`, \{\s*pageHasH1: !runLoading && !packingLoading,?\s*\}\)/,
  ],
  [
    "sales-agents/[id]/page.tsx",
    /setTitle\(agent\?\.name \?\? "Sales Agent", \{\s*pageHasH1: !addonsLoading && hasSalesAgents && !isLoading,?\s*\}\)/,
  ],
  [
    "settings/restrictions/rules/[id]/page.tsx",
    /setTitle\("Portal limits & rules", \{\s*pageHasH1: !first\.isLoading,?\s*\}\)/,
  ],
  [
    "settings/billing/page.tsx",
    /setTitle\("Plan & billing", \{\s*pageHasH1: !sub\.isLoading,?\s*\}\)/,
  ],
  [
    "returns/[id]/page.tsx",
    /setTitle\(ret\?\.returnNumber \?\? "Return", \{\s*pageHasH1: !isLoading,?\s*\}\)/,
  ],
  ["choose-plan/page.tsx", /setTitle\("Choose your plan", \{ pageHasH1: true \}\)/],
];

/** The rule: the flag is true only where a visible h1 renders, so every not-found or error branch renders its message as the h1. */
const NOT_FOUND_H1: Array<[string, RegExp]> = [
  ["customers/[id]/page.tsx", /<h1 [^>]*>Customer not found\.<\/h1>/],
  ["drivers/[id]/page.tsx", /<h1 [^>]*>Driver not found\.<\/h1>/],
  ["routes/[id]/page.tsx", /<h1 [^>]*>Route run not found\.<\/h1>/],
  ["routes/[id]/dispatch/page.tsx", /<h1 [^>]*>Route run not found\.<\/h1>/],
  ["sales-agents/[id]/page.tsx", /<h1 [^>]*>Sales agent not found\.<\/h1>/],
  ["returns/[id]/page.tsx", /<h1 [^>]*>Return not found\.<\/h1>/],
  ["settings/restrictions/rules/[id]/page.tsx", /<h1 [^>]*>\s*\{status === 404/],
  ["settings/billing/page.tsx", /<h1 [^>]*>\s*Could not load your billing details/],
];

describe("pageHasH1 flag on pages with their own h1 (OB-13)", () => {
  it.each(PAGES)("%s sets the flag only when its h1 renders", (file, pattern) => {
    const src = fs.readFileSync(path.join(DASH, file), "utf8");
    expect(src).toMatch(pattern);
  });

  it.each(NOT_FOUND_H1)("%s renders its not-found or error message as the h1", (file, pattern) => {
    const src = fs.readFileSync(path.join(DASH, file), "utf8");
    expect(src).toMatch(pattern);
  });
});
