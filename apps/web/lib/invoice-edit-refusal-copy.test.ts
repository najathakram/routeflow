import { INVOICE_EDIT_BLOCK_REASONS } from "@routeflow/types";
import {
  INVOICE_EDIT_REFUSAL_COPY,
  INVOICE_LOCKED_BY_CREDIT,
  invoiceEditHint,
  invoiceEditRefusalCopy,
  invoiceLockedCopy,
  reviewRefusal,
} from "./invoice-edit-refusal-copy";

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

  it("W-1722: CREDIT on a whole-invoice lock says the invoice, on a one-line refusal says that part", () => {
    expect(INVOICE_LOCKED_BY_CREDIT).toBe(
      "A credit memo or return covers this invoice, so it can't be changed.",
    );
    expect(invoiceLockedCopy("CREDIT")).toBe(INVOICE_LOCKED_BY_CREDIT);
    expect(invoiceEditHint("CREDIT", "PAID")).toBe(INVOICE_LOCKED_BY_CREDIT); // the saved page's disabled Edit
    expect(invoiceEditRefusalCopy("CREDIT")).toBe(
      "A credit memo or return covers part of this invoice, so it can go up, not down. To take more back, give a credit memo.",
    );
    expect(invoiceLockedCopy("PAID")).toBe(INVOICE_EDIT_REFUSAL_COPY.PAID); // only CREDIT differs
  });

  it("W-2602: the last line off a paid sale is named as that, not as a payment too big", () => {
    expect(reviewRefusal("ORDER_EDIT_EMPTIES_INVOICE", { paid: 10 })).toMatchObject({
      sentence: expect.stringMatching(/^This is the invoice's last line\. Give a credit memo/),
      door: "memo",
    });
  });
});
