import { apiClient } from "@/lib/api-client";

/**
 * W-3530: a private note typed on New invoice, kept in this tab until the invoice's own page has saved it. The sale
 * itself never waits for the note and never fails because of it.
 */
const key = (invoiceId: string) => `rf.invoice-note.v1:${invoiceId}`;

export function holdInvoiceNote(invoiceId: string, note: string): void {
  if (!note.trim()) return;
  try {
    sessionStorage.setItem(key(invoiceId), note);
  } catch {
    /* storage unavailable: the save below still goes out */
  }
  // Also sent now: the person may start the next invoice before this one is on screen. Its page sends it again (the
  // same text twice is one save) and says so when it could not be saved.
  void Promise.resolve(
    apiClient.patch(`/invoices/${invoiceId}/note`, { note, expected: null }),
  ).then(
    () => dropInvoiceNote(invoiceId), // saved: held any longer, it could bring back a note someone removed since
    () => undefined,
  );
}

export function heldInvoiceNote(invoiceId: string): string {
  try {
    return sessionStorage.getItem(key(invoiceId)) ?? "";
  } catch {
    return "";
  }
}

export function dropInvoiceNote(invoiceId: string): void {
  try {
    sessionStorage.removeItem(key(invoiceId));
  } catch {
    /* storage unavailable: nothing was kept */
  }
}
