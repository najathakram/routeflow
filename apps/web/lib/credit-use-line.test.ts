import type { CreditUseLine } from "@routeflow/types";
import { creditUseLineText, earlierUsesText, mayOpenInvoice } from "./credit-use-line";

const line = (o: Partial<CreditUseLine> = {}): CreditUseLine => ({
  id: "u1",
  invoiceId: "inv-42",
  invoiceNumber: "INV-0042",
  amount: 40,
  status: "LIVE",
  at: "2026-12-03T03:30:00.000Z", // the evening of Dec 2 in Chicago
  ...o,
});

describe("W-1473 U1: one line per use of a credit", () => {
  it("reads 'Used $40.00 on INV-0042 · Dec 2, 2026' in the business's zone; an UNDONE line ends ' · undone'", () => {
    expect(creditUseLineText(line(), "America/Chicago")).toBe(
      "Used $40.00 on INV-0042 \u00b7 Dec 2, 2026",
    );
    expect(creditUseLineText(line({ status: "UNDONE" }), "America/Chicago")).toBe(
      "Used $40.00 on INV-0042 \u00b7 Dec 2, 2026 \u00b7 undone",
    );
  });

  it("with no zone yet the day is left off; an invoice with no number reads 'an invoice'", () => {
    expect(creditUseLineText(line(), undefined)).toBe("Used $40.00 on INV-0042");
    expect(creditUseLineText(line({ invoiceNumber: null }), undefined)).toBe(
      "Used $40.00 on an invoice",
    );
  });

  it("'And N earlier uses' agrees in number", () => {
    expect(earlierUsesText(2)).toBe("And 2 earlier uses");
    expect(earlierUsesText(1)).toBe("And 1 earlier use");
  });

  it("the invoice link follows the API rule: FINANCE or ORDERS", () => {
    expect(mayOpenInvoice("TENANT_ADMIN", [])).toBe(true);
    expect(mayOpenInvoice("OPERATOR", ["FINANCE"])).toBe(true);
    expect(mayOpenInvoice("OPERATOR", ["FINANCE", "ORDERS"])).toBe(false);
    expect(mayOpenInvoice("DRIVER", [])).toBe(false);
  });
});
