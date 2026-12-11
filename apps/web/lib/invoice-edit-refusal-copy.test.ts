import { INVOICE_EDIT_BLOCK_REASONS } from "@routeflow/types";
import {
  INVOICE_EDIT_REFUSAL_COPY,
  INVOICE_LOCKED_BY_CREDIT,
  invoiceEditHint,
  invoiceEditRefusalCopy,
  invoiceLockedCopy,
  invoiceRefusalSentence,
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
    expect(invoiceRefusalSentence("CREDIT")).toBe(
      "A credit memo or return covers part of this invoice, so that part can't change.",
    );
    expect(invoiceLockedCopy("PAID")).toBe(INVOICE_EDIT_REFUSAL_COPY.PAID); // only CREDIT differs
  });

  it("W-1924: NOT_ADMIN names the admin's own refusal, or asks an admin only when one could edit", () => {
    expect(invoiceEditHint("NOT_ADMIN", "PAID", "PAID")).toBe(INVOICE_EDIT_REFUSAL_COPY.PAID);
    expect(invoiceEditHint("NOT_ADMIN", "PAID", "FILED")).toBe(INVOICE_EDIT_REFUSAL_COPY.FILED);
    expect(invoiceEditHint("NOT_ADMIN", "PAID", null)).toBe(
      "Only an admin can change an invoice that was already sent. Ask an admin to change it.",
    );
    expect(invoiceEditHint("NOT_ADMIN", "PAID")).toBe(INVOICE_EDIT_REFUSAL_COPY.NOT_ADMIN);
  });
});
