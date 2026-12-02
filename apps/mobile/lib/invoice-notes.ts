/**
 * C-5 (invoice parity gap audit): the customer notes on a new invoice, as web's New-invoice page
 * (`apps/web/app/(dashboard)/invoices/new/page.tsx`) does them.
 *   - The field seeds ONCE from the business default (`GET /settings` `invoiceNotes`), and only while
 *     it is still empty, so it never overwrites what the operator typed.
 *   - Both the standalone create (`POST /invoices`) and the sale (`POST /orders/sell`) send the trimmed
 *     notes. Blank notes send no key, and the server applies its own default (the business notes; on a
 *     sale, then "Order #N").
 */

/** `CreateInvoiceDto.notes` caps at 2000 (the sale's DTO allows 5000): the field caps at the lower one. */
export const INVOICE_NOTES_MAX = 2000;

/** The value to seed into the notes field, or null when nothing should be seeded. */
export function seededInvoiceNotes(
  current: string,
  businessDefault: string | null | undefined,
): string | null {
  if (current !== "" || !businessDefault) return null;
  return businessDefault;
}

/** The notes the create sends: trimmed, or no key at all when blank. */
export function invoiceNotesField(notes: string): { notes?: string } {
  const trimmed = notes.trim();
  return trimmed ? { notes: trimmed } : {};
}
