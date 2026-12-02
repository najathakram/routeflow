import { readFileSync } from "fs";
import { join } from "path";
import { INVOICE_NOTES_MAX, invoiceNotesField, seededInvoiceNotes } from "../lib/invoice-notes";

/**
 * C-5 (invoice parity gap audit): the mobile New-invoice screen had no customer notes at all. Web
 * (`apps/web/app/(dashboard)/invoices/new/page.tsx`) seeds them once from the business default
 * (`GET /settings` `invoiceNotes`) and sends `notes: notes.trim() || undefined` on both the standalone
 * create (`POST /invoices`) and the sale (`POST /orders/sell`). Mobile now does the same.
 */
describe("C-5: customer notes on a new mobile invoice", () => {
  it("PIN-C5-seed: an empty field takes the business default once it arrives", () => {
    expect(seededInvoiceNotes("", "Thank you for your business.")).toBe(
      "Thank you for your business.",
    );
  });

  it("PIN-C5-seed-keeps-edits: a field the operator already typed in is never overwritten", () => {
    expect(seededInvoiceNotes("Leave at the back door", "Thank you for your business.")).toBeNull();
  });

  it("PIN-C5-seed-none: no business default, no seed", () => {
    expect(seededInvoiceNotes("", undefined)).toBeNull();
    expect(seededInvoiceNotes("", null)).toBeNull();
    expect(seededInvoiceNotes("", "")).toBeNull();
  });

  it("PIN-C5-wire: typed notes go out trimmed; blank notes send no key (the server keeps its default)", () => {
    expect(invoiceNotesField("  Leave at the back door \n")).toEqual({
      notes: "Leave at the back door",
    });
    expect(invoiceNotesField("   ")).toEqual({});
    expect(invoiceNotesField("")).toEqual({});
  });

  it("PIN-C5-cap: the field caps at the standalone create's limit (CreateInvoiceDto notes, 2000)", () => {
    expect(INVOICE_NOTES_MAX).toBe(2000);
  });

  it("PIN-C5-paths: both the sale and the standalone create carry the notes field", () => {
    const src = readFileSync(
      join(__dirname, "..", "app", "(operator)", "(tabs)", "invoices", "new.tsx"),
      "utf8",
    );
    expect(src.match(/\.\.\.invoiceNotesField\(notes\)/g) ?? []).toHaveLength(2);
    expect(src).toMatch(/maxLength=\{INVOICE_NOTES_MAX\}/);
  });
});
