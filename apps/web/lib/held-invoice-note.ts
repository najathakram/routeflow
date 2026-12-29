import { apiClient } from "@/lib/api-client";
import { SUPPORT_NOTES_KEY } from "@/lib/impersonation";
import { HELD_NOTES_KEY, impersonating } from "@/lib/invoice-draft-storage";

/**
 * W-3530: a private note typed on New invoice, kept in this tab until the invoice's own page has saved it. The sale
 * itself never waits for the note and never fails because of it. Text typed in the note's own box is kept here too.
 */
type HeldNote = { note: string; saved: string }; // `saved`: what this tab last saved there; a save replaces only that
const tabKey = () => (impersonating() ? SUPPORT_NOTES_KEY : HELD_NOTES_KEY);
function all(): Record<string, HeldNote | undefined> {
  try {
    return JSON.parse(sessionStorage.getItem(tabKey()) ?? "{}");
  } catch {
    return {};
  }
}

function keep(invoiceId: string, held?: HeldNote): void {
  try {
    sessionStorage.setItem(tabKey(), JSON.stringify({ ...all(), [invoiceId]: held }));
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

/** The invoice has these words: a save whose answer was lost did land. */
export function dropLandedNote(invoiceId: string, latest: string): void {
  if (heldInvoiceNote(invoiceId)?.note.trim() === latest) dropInvoiceNote(invoiceId);
}
