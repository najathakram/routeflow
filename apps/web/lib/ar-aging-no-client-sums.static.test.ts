import { readFileSync } from "fs";
import { join } from "path";

/**
 * W-1503 R2w client pin (SA-1551): the receivables reports on the finance reports page print the SERVER's figures
 * (the one reader, summed in cents in @routeflow/pricing). No `.reduce(` over balances may come back in these three
 * components or in the aging row helpers. Other reports on the page are not receivables and are not pinned here.
 */
const page = readFileSync(
  join(__dirname, "..", "app", "(dashboard)", "finance", "reports", "page.tsx"),
  "utf8",
);
const rows = readFileSync(join(__dirname, "ar-aging-rows.ts"), "utf8");

function body(name: string): string {
  const start = page.indexOf(`function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const next = page.indexOf("\nfunction ", start + 1);
  return page.slice(start, next === -1 ? undefined : next);
}

describe("receivables reports sum nothing in the browser (W-1503 R2w)", () => {
  it.each(["ArAgingReport", "CustomerBalanceReport", "ArAgingDetailsReport"])(
    "%s has no reduce",
    (name) => {
      expect(body(name)).not.toMatch(/\.reduce\(/);
    },
  );

  it("ar-aging-rows.ts has no reduce and no `+=`", () => {
    expect(rows).not.toMatch(/\.reduce\(/);
    expect(rows).not.toMatch(/\+=/);
  });

  it("the Summary's day ladder is the server's: no local bucket key template", () => {
    expect(body("ArAgingReport")).not.toMatch(/days\$\{/);
  });
});
