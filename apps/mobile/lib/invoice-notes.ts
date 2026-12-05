/**
 * C-5 (invoice parity gap audit): the customer notes on a new invoice, as web's New-invoice page
 * (`apps/web/app/(dashboard)/invoices/new/page.tsx`) does them.
 *   - The field seeds ONCE from the business default (`GET /settings` `invoiceNotes`), and only while
 *     it is still empty, so it never overwrites what the operator typed.
 *   - A failed settings fetch seeds nothing and does NOT use up the one seed: mobile's
 *     `useBusinessSettings` turns a failed fetch into `{}`, where web's query simply stays empty, so
 *     the seed waits for a response that carries the `invoiceNotes` key (the server always sends it).
 *   - Both the standalone create (`POST /invoices`) and the sale (`POST /orders/sell`) send the trimmed
 *     notes. A field nobody touched sends no key, and the server applies its own default (the business
 *     notes; on a sale, then "Order #N"). A field that held text and was cleared sends "" (B1579).
 *   - No length cap on the field, as on web: the invoice-level `CreateInvoiceDto.notes` has no
 *     MaxLength (the 2000 cap in that file is the per-line item note), and the sale's allows 5000.
 */
import { clearableTextField } from "@routeflow/types/api/invoice-text-field";

/** The value to seed into the notes field, or null when nothing should be seeded. */
export function seededInvoiceNotes(
  current: string,
  businessDefault: string | null | undefined,
): string | null {
  if (current !== "" || !businessDefault) return null;
  return businessDefault;
}

/**
 * One run of the screen's seed effect. `latch` says whether the one-time seed is now used up: only
 * when the settings really arrived (a response with the `invoiceNotes` key), never on a failed fetch.
 * `seed` is the value to put in the field, or null to leave it.
 */
export function invoiceNotesSeedStep(
  current: string,
  settings: { invoiceNotes?: string | null } | null | undefined,
): { latch: boolean; seed: string | null } {
  if (!settings || !("invoiceNotes" in settings)) return { latch: false, seed: null };
  return { latch: true, seed: seededInvoiceNotes(current, settings.invoiceNotes) };
}

/**
 * The screen's seed effect, whole: runs on every settings change, seeds at most once. `latched` is
 * the screen's ref; it is set only when the settings really arrived.
 */
export function runInvoiceNotesSeed(
  latched: { current: boolean },
  current: string,
  settings: { invoiceNotes?: string | null } | null | undefined,
  setNotes: (v: string) => void,
): void {
  if (latched.current) return;
  const step = invoiceNotesSeedStep(current, settings);
  if (!step.latch) return;
  latched.current = true;
  if (step.seed != null) setNotes(step.seed);
}

/**
 * B1579 (R-1691): has this field ever held text? True once it is seeded from the business default or typed into non-blank;
 * clearing it later does not undo that. The screen keeps it in a ref and passes it to `invoiceNotesField`.
 */
export function heldNotesText(held: boolean, next: string): boolean {
  return held || next.trim() !== "";
}

/**
 * The notes the create sends, through the shared wire helper web uses (`clearableTextField`): the trimmed text; `""` when the
 * field is blank but held text (the operator cleared what was seeded or typed, so the server stores no note instead of
 * printing the default they deleted); no key when nobody touched it (the server applies its default).
 */
export function invoiceNotesField(notes: string, heldText: boolean): { notes?: string } {
  const wire = clearableTextField(notes, heldText);
  return wire === undefined ? {} : { notes: wire };
}
