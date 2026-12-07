/** W-1474 R4w PR-1: the stored-method rule for an edit list lives in the shared file. */
import { paymentMethodChoices, resolvePaymentMethods } from "./payment-methods";

describe("paymentMethodChoices", () => {
  const resolved = resolvePaymentMethods({ paymentMethods: ["CASH", "CHECK"] });

  it("is the enabled set when nothing is stored (new payment)", () => {
    expect(paymentMethodChoices(resolved)).toEqual(["CASH", "CHECK", "OTHER"]);
  });

  it("keeps a stored method the business switched off, in display order", () => {
    expect(paymentMethodChoices(resolved, "ZELLE")).toEqual(["CASH", "CHECK", "ZELLE", "OTHER"]);
  });

  it("never offers a system method, even when stored", () => {
    expect(paymentMethodChoices(resolved, "ADVANCE")).toEqual(["CASH", "CHECK", "OTHER"]);
  });
});

import { checkBodyFields } from "@routeflow/types";

describe("checkBodyFields", () => {
  it("sends no check details for another method", () => {
    expect(checkBodyFields("CASH", { checkNumber: "1" }, "R-9")).toEqual({ reference: "R-9" });
  });
  it("drops the reference when the check number is given (it is the reference)", () => {
    expect(
      checkBodyFields(
        "CHECK",
        { checkNumber: " 1042 ", bankName: "", checkDate: "2026-12-20" },
        "R-9",
      ),
    ).toEqual({ reference: undefined, checkNumber: "1042", checkDate: "2026-12-20" });
  });
  it("keeps the typed reference when there is no check number", () => {
    expect(checkBodyFields("CHECK", { bankName: "First Bank" }, "R-9")).toEqual({
      reference: "R-9",
      bankName: "First Bank",
    });
  });
});
