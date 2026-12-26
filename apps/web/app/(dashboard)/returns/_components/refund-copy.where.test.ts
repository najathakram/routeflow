import { creditResultLine } from "./refund-copy";

/** W-3140: the result names the invoice the credit landed on, when the saved memo says. */
const memo = (uses?: unknown[]) =>
  ({ amount: 20, amountUsed: 20, status: "APPLIED", uses }) as unknown as Parameters<
    typeof creditResultLine
  >[1];
const use = (invoiceNumber: string, status = "LIVE") => ({ invoiceNumber, status });

it("names the invoices the credit is on, and says invoices when the memo doesn't say", () => {
  expect(creditResultLine("$20.00", memo([use("INV-1")]))).toBe("$20.00 came off INV-1.");
  expect(
    creditResultLine("$20.00", memo([use("INV-1"), use("INV-2"), use("INV-9", "UNDONE")])),
  ).toBe("$20.00 came off INV-1, INV-2.");
  expect(creditResultLine("$20.00", memo())).toBe("$20.00 came off invoices.");
});
