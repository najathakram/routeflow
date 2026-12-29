import { apiClient } from "@/lib/api-client";
import { HELD_NOTES_KEY } from "@/lib/invoice-draft-storage";

/**
 * W-3530: a private note typed on New invoice, kept in this tab until the invoice's own page has saved it. The sale
 * itself never waits for the note and never fails because of it. Text typed in the note's own box is kept here too.
 */
type HeldNote = { note: string; saved: string }; // `saved`: what this tab last saved there; a save replaces only that
function all(): Record<string, HeldNote | undefined> {
  try {
    return JSON.parse(sessionStorage.getItem(HELD_NOTES_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function keep(invoiceId: string, held?: HeldNote): void {
  try {
    sessionStorage.setItem(HELD_NOTES_KEY, JSON.stringify({ ...all(), [invoiceId]: held }));
  } catch {
    /* storage unavailable: the save still goes out */
  }
}

const sends = new Map<string, Promise<unknown>>(); // each invoice's saves go one after the other
export const noteSends = (invoiceId: string) => sends.get(invoiceId) ?? Promise.resolve();

/** Keeps the note and saves it: true when saved, false when not (it stays kept), undefined when nothing was to do. */
export function holdInvoiceNote(invoiceId: string, typed: string): Promise<boolean | undefined> {
  const note = typed.trim();
  const before = all()[invoiceId] ?? { note: "", saved: "" };
  if (note === before.note && note === before.saved) return Promise.resolve(undefined);
  keep(invoiceId, { ...before, note });
  const send = noteSends(invoiceId).then(async () => {
    const now = all()[invoiceId] ?? { ...before, note };
    if (now.note !== note || now.saved === note) return undefined; // a newer text has its own turn, or it is saved
    try {
      await apiClient.patch(`/invoices/${invoiceId}/note`, { note, expected: now.saved || null });
    } catch {
      return false;
    }
    const later = all()[invoiceId];
    if (later) keep(invoiceId, { ...later, saved: note }); // none: signed out meanwhile
    return true;
  });
  sends.set(invoiceId, send);
  return send;
}

/** The note that still has to be saved. */
export function heldInvoiceNote(invoiceId: string): HeldNote | null {
  const held = all()[invoiceId];
  return held && held.note !== held.saved ? held : null;
}

/** Typed on the invoice or in the list, and nobody pressed Save yet. */
export const keepTypedNote = (invoiceId: string, note: string, saved: string) =>
  keep(invoiceId, note.trim() === saved.trim() ? undefined : { note, saved });

export const dropInvoiceNote = (invoiceId: string) => keep(invoiceId);
