/**
 * W-1473 C5 (R-948) B3: the buyer's statement shape does not grow. The staff statement's two origin buckets
 * (`advancesFromOverpayment`, `advancesPrepaid`) are staff-only and are stripped here, where the buyer route reuses
 * the operator object.
 */
import { toBuyerStatement } from "./buyer-statement-view";

const operator = {
  outstandingAmount: 0,
  availableCredit: 50,
  advanceBalance: 130,
  advancesFromOverpayment: 100,
  advancesPrepaid: 30,
  creditTotal: 180,
  creditItems: [],
  creditItemsTruncated: false,
};

describe("toBuyerStatement", () => {
  it("B3: strips both origin buckets", () => {
    const view = toBuyerStatement(operator);
    expect(view).not.toHaveProperty("advancesFromOverpayment");
    expect(view).not.toHaveProperty("advancesPrepaid");
  });

  it("keeps the buyer total and list as before (SA-1214)", () => {
    const view = toBuyerStatement(operator);
    expect(view).toMatchObject({ availableCredit: 180, advanceBalance: 130, outstandingAmount: 0 });
    expect(view).not.toHaveProperty("creditTotal");
  });

  it("an operator object without the buckets (an older server) reads the same", () => {
    const { advancesFromOverpayment: _a, advancesPrepaid: _b, ...old } = operator;
    expect(toBuyerStatement(old)).toEqual(toBuyerStatement(operator));
  });
});
