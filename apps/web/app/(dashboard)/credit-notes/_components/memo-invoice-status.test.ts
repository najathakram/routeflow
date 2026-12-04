import { INVOICE_STATUS_VALUES } from "@routeflow/types";
import { invoiceTakesCredit } from "./memo-invoice-status";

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
