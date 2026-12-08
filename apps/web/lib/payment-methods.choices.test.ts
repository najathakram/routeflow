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

import { newPaymentMethod } from "@routeflow/types";

describe("newPaymentMethod", () => {
  it("is the default when there is one", () => {
    expect(
      newPaymentMethod(
        resolvePaymentMethods({ paymentMethods: ["CASH", "CHECK"], defaultPaymentMethod: "CHECK" }),
      ),
    ).toBe("CHECK");
  });
  it("is the first enabled method when there is no default, never a switched-off one", () => {
    expect(newPaymentMethod(resolvePaymentMethods({ paymentMethods: ["CHECK", "ZELLE"] }))).toBe(
      "CHECK",
    );
    expect(newPaymentMethod(resolvePaymentMethods({ paymentMethods: ["ZELLE"] }))).toBe("ZELLE");
  });
  it("keeps an enabled starting method when there is no default; moves a switched-off one", () => {
    const r = resolvePaymentMethods({ paymentMethods: ["CHECK", "ZELLE"] });
    expect(newPaymentMethod(r, "ZELLE")).toBe("ZELLE");
    expect(newPaymentMethod(r, "ACH")).toBe("CHECK");
  });
  it("the default wins over an enabled starting method", () => {
    const r = resolvePaymentMethods({
      paymentMethods: ["CASH", "CHECK"],
      defaultPaymentMethod: "CHECK",
    });
    expect(newPaymentMethod(r, "CASH")).toBe("CHECK");
  });
  it("is Cash for an unset list", () => {
    expect(newPaymentMethod(resolvePaymentMethods())).toBe("CASH");
  });
});
