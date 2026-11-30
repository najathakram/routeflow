/**
 * W-1467 (R5): the operator customer screen's Due soon caption and Terms row text. The figures themselves are the
 * server's; these two helpers only word them.
 */
import { dueSoonCaption, termsText } from "../lib/customer-money";

describe("customer money wording (T9)", () => {
  it("dueSoonCaption counts invoices, and is empty when there is nothing to say", () => {
    expect(dueSoonCaption({ count: 1 })).toBe("1 invoice");
    expect(dueSoonCaption({ count: 3 })).toBe("3 invoices");
    expect(dueSoonCaption({ count: 0 })).toBe("");
    expect(dueSoonCaption(undefined)).toBe("");
    expect(dueSoonCaption(null)).toBe("");
  });

  it("termsText is the customer's own terms, else the business default", () => {
    expect(termsText({ defaultPaymentTerms: "Net 15" })).toBe("Net 15");
    expect(termsText({ defaultPaymentTerms: "  Net 15 " })).toBe("Net 15");
    expect(termsText({ defaultPaymentTerms: null })).toBe("Business default");
    expect(termsText({ defaultPaymentTerms: "  " })).toBe("Business default");
    expect(termsText({})).toBe("Business default");
  });
});
