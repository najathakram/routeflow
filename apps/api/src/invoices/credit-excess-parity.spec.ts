import { uncreditedExcess } from "@routeflow/pricing";
import { overpaidByOf } from "./invoice-status";

/** W-1884: with no own memos the credit headroom is exactly the house overpaid figure (one formula, two callers). */
describe("uncreditedExcess parity with overpaidByOf", () => {
  it.each([
    [100, 80],
    [100, 100],
    [99.999, 100],
    [100.004, 100],
    [0, 50],
    [250.55, 100.1],
  ])("cash %p, total %p", (cash, total) => {
    expect(
      uncreditedExcess({
        payments: [{ amount: cash, method: "CASH", status: "PAID" }],
        total,
        ownNotes: [],
      }),
    ).toBe(overpaidByOf(total, cash));
  });
});
