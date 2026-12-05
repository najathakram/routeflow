import { readFileSync } from "fs";
import { join } from "path";

/**
 * B1659 C1b (lens-1456, U-4): the sheet's `outOfStep` flag is the ONE out-of-step predicate, read through D's one-order
 * reader, the same as the office badge. It is not A's narrow remainder-only send rule, which says "in step" for a
 * hand-added product line that has no remainder and so left the sheet at "already matches" while the edit was refused.
 */
describe("update-from-order.ts reads its outOfStep flag through findOutOfStepOrders (B1659 U-4)", () => {
  const src = readFileSync(join(__dirname, "update-from-order.ts"), "utf8");

  it("calls findOutOfStepOrders with the invoice's own tenantId and the order id", () => {
    expect(src).toMatch(
      /findOutOfStepOrders\(\s*tx,\s*invoice\.tenantId,\s*\{\s*orderId\s*\}\s*\)/,
    );
  });

  it("does not import isOrderInStep (PR-F swaps it in later, one line)", () => {
    expect(src).not.toMatch(/\bisOrderInStep\b/);
  });
});
