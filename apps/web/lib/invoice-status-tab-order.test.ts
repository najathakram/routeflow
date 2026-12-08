import { INVOICE_STATUS_VALUES } from "@routeflow/types";
import { INVOICE_STATUS_TAB_ORDER } from "./invoice-status-display";

/** W-1470 PR2: the invoice list's status tabs keep master's order (lead ruling), and every status has a tab. */
describe("INVOICE_STATUS_TAB_ORDER", () => {
  it("is master's exact tab order, written out literally", () => {
    expect(INVOICE_STATUS_TAB_ORDER).toEqual([
      "DRAFT",
      "SENT",
      "VIEWED",
      "PARTIAL",
      "OVERDUE",
      "PAID",
      "VOID",
      "WRITTEN_OFF",
    ]);
  });

  it("covers every INVOICE_STATUS_VALUES member once: no extras, no duplicates", () => {
    expect(new Set(INVOICE_STATUS_TAB_ORDER).size).toBe(INVOICE_STATUS_TAB_ORDER.length);
    expect([...INVOICE_STATUS_TAB_ORDER].sort()).toEqual([...INVOICE_STATUS_VALUES].sort());
  });
});
