/**
 * W-1467 (R5) and R-454: the operator customer screen's Due soon figure and caption, and the Terms row text. The
 * figures themselves are the server's; these helpers only word them.
 */
import {
  dueSoonAmount,
  dueSoonCaption,
  recentTransactions,
  statementFigure,
  statementHref,
  termsText,
  transactionHref,
} from "../lib/customer-money";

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

// W-1467 money totals, mirroring web CustomerMoneyOverview T9-T12: the figures and the ledger are the server's
// (`GET /customers/:id/statement`, newest first); these helpers only pick and word them.
const ledger = Array.from({ length: 7 }, (_, i) => ({
  id: i === 0 ? "inv-1" : `tx-${i}`,
  type: i === 0 ? "INVOICE" : "CREDIT_NOTE",
  description: `Row ${i}`,
  date: "2026-11-20T12:00:00.000Z",
  amount: 10 + i,
  runningBalance: 0,
}));

describe("customer money totals and recent transactions (W-1467)", () => {
  it("T9: statementFigure shows the server's lifetime totals as they are", () => {
    expect(statementFigure(5400, fmt)).toBe("$5400.00");
    expect(statementFigure(4200, fmt)).toBe("$4200.00");
    expect(statementFigure(0, fmt)).toBe("$0.00");
  });

  it("T10: recentTransactions is the server's 5 newest rows in its order; invoices open, other rows do not; View all opens the statement", () => {
    const rows = recentTransactions({ transactions: ledger })!;
    expect(rows.map((r) => r.description)).toEqual(["Row 0", "Row 1", "Row 2", "Row 3", "Row 4"]);
    expect(transactionHref(rows[0])).toBe("/(operator)/invoices/inv-1");
    expect(transactionHref(rows[1])).toBeNull();
    expect(statementHref("cust-1")).toBe("/(operator)/customers/cust-1/statement");
  });

  it("T11: an empty history is an empty list (No transactions yet), not a dash", () => {
    expect(recentTransactions({ transactions: [] })).toEqual([]);
  });

  it("T12: a statement that is loading or failed is a dash for the totals and no list (never $0.00)", () => {
    expect(statementFigure(undefined, fmt)).toBe("—");
    expect(statementFigure(null, fmt)).toBe("—");
    expect(recentTransactions(undefined)).toBeNull();
    expect(recentTransactions(null)).toBeNull();
  });
});
