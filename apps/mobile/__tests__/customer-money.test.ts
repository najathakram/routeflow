/**
 * W-1467 (R5) and R-454: the operator customer screen's Due soon figure and caption, and the Terms row text. The
 * figures themselves are the server's; these helpers only word them.
 */
import { dueSoonAmount, dueSoonCaption, termsText } from "../lib/customer-money";

const fmt = (n: number) => `$${n.toFixed(2)}`;

describe("customer money wording (T9)", () => {
  it("dueSoonCaption counts invoices, and is empty when there is nothing to say", () => {
    expect(dueSoonCaption({ count: 1 })).toBe("1 invoice");
    expect(dueSoonCaption({ count: 3 })).toBe("3 invoices");
    expect(dueSoonCaption({ count: 0 })).toBe("");
    expect(dueSoonCaption(undefined)).toBe("");
    expect(dueSoonCaption(null)).toBe("");
  });

  it("dueSoonAmount is the server's balance, and a dash (never $0.00) when the figure is missing", () => {
    expect(dueSoonAmount({ balance: 125.5 }, fmt)).toBe("$125.50");
    expect(dueSoonAmount({ balance: 0 }, fmt)).toBe("$0.00");
    expect(dueSoonAmount(undefined, fmt)).toBe("—");
    expect(dueSoonAmount(null, fmt)).toBe("—");
  });

  it("termsText is the customer's own terms, whatever the business default", () => {
    expect(termsText({ defaultPaymentTerms: "Net 15" }, "Net 30")).toBe("Net 15");
    expect(termsText({ defaultPaymentTerms: "  Net 15 " }, undefined)).toBe("Net 15");
  });

  it("termsText falls back to the business default, marked as such, as web does", () => {
    expect(termsText({ defaultPaymentTerms: null }, "Net 30")).toBe("Net 30 (business default)");
    expect(termsText({ defaultPaymentTerms: "  " }, " Net 30 ")).toBe("Net 30 (business default)");
  });

  it("termsText says Not set when neither has terms, and a dash while the default is unknown", () => {
    expect(termsText({}, null)).toBe("Not set");
    expect(termsText({}, "")).toBe("Not set");
    expect(termsText({}, undefined)).toBe("—");
  });
});
