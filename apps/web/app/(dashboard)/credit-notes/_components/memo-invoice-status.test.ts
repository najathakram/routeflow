import { INVOICE_STATUS_VALUES } from "@routeflow/types";
import { invoiceTakesCredit, useOnOffered } from "./memo-invoice-status";

// The rule, pinned status by status (B1660 R-1610): only the open statuses and PAID take credit.
const EXPECTED: Record<(typeof INVOICE_STATUS_VALUES)[number], boolean> = {
  DRAFT: false,
  SENT: true,
  VIEWED: true,
  PARTIAL: true,
  PAID: true,
  OVERDUE: true,
  VOID: false,
  WRITTEN_OFF: false,
};

describe("invoiceTakesCredit", () => {
  it.each(INVOICE_STATUS_VALUES)("%s", (status) => {
    expect(invoiceTakesCredit(status)).toBe(EXPECTED[status]);
  });

  it("a status it has not heard of is not offered", () => {
    expect(invoiceTakesCredit("SOMETHING_NEW")).toBe(false);
  });
});

// R-1619: the next step ("Use on INV-n") is offered only where the apply dialog and the server take the invoice.
const USE_ON: Record<(typeof INVOICE_STATUS_VALUES)[number], boolean> = {
  DRAFT: false,
  SENT: true,
  VIEWED: true,
  PARTIAL: true,
  PAID: false,
  OVERDUE: true,
  VOID: false,
  WRITTEN_OFF: false,
};

describe("useOnOffered (R-1619)", () => {
  it.each(INVOICE_STATUS_VALUES)("%s", (status) => {
    expect(useOnOffered(status)).toBe(USE_ON[status]);
  });

  it("no status known: not offered, it promises nothing", () => {
    expect(useOnOffered(undefined)).toBe(false);
  });
});
