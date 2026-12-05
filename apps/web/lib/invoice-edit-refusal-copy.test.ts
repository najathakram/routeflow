import { INVOICE_EDIT_BLOCK_REASONS } from "@routeflow/types";
import { INVOICE_EDIT_REFUSAL_COPY, invoiceEditRefusalCopy } from "./invoice-edit-refusal-copy";

describe("invoice edit refusal copy (IF-2.13)", () => {
  it("every InvoiceEditBlockReason has copy", () => {
    for (const r of INVOICE_EDIT_BLOCK_REASONS) {
      expect(INVOICE_EDIT_REFUSAL_COPY[r]).toMatch(/\S/);
    }
    expect(Object.keys(INVOICE_EDIT_REFUSAL_COPY).sort()).toEqual(
      [...INVOICE_EDIT_BLOCK_REASONS].sort(),
    );
  });
  it("an unknown reason gets the safe sentence", () => {
    expect(invoiceEditRefusalCopy("SOMETHING_NEW")).toBe(
      "This invoice can't be changed right now.",
    );
  });
});
