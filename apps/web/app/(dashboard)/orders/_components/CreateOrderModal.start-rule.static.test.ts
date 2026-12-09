import { readFileSync } from "fs";
import { join } from "path";

/**
 * W-1870 PR-2: source pin. Order create starts a line at the customer's remembered price through the ONE rule in
 * `@routeflow/pricing` (`lastGivenStart`) and keeps no inline copy of the decision. The behaviour is pinned in the
 * pricing package and the existing CreateOrderModal tests.
 */
const src = readFileSync(join(__dirname, "CreateOrderModal.tsx"), "utf8");

describe("CreateOrderModal start rule (W-1870)", () => {
  it("order create uses the one start rule", () => {
    expect(src).toMatch(/\blastGivenStart\(/);
    expect(src.match(/hasHistDiscount|hasHistUpsell/g) ?? []).toHaveLength(0);
  });

  it("order create passes no pack argument, so what it books does not change", () => {
    expect(src).not.toMatch(/invoiceLineStart/);
  });
});
