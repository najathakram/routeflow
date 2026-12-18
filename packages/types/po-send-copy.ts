import { API_ERROR_CODES } from "./api/error-codes";

/**
 * W-1477 S3b (SA-C): the words for sending a purchase order to its supplier, shared by web
 * (`purchase-orders/[id]/po-detail-logic.ts`) and mobile (`lib/po-list-logic.ts`) so the two cannot drift. Pure.
 *
 * "Send to supplier" emails the PO with its PDF attached and marks it sent only when the email is delivered;
 * "Mark as sent" only marks it (the PO went out some other way).
 */
export const PO_SEND_WORDS = {
  send: "Send to supplier",
  markSent: "Mark as sent",
  markSentNote: "Mark as sent records it only. No email goes out.",
  downloadPdf: "Download PDF",
  sharePdf: "Share PDF",
  emailTo: "Email to",
  notesOnPdf: "Notes print on the PDF.",
  noEmail: "Add an email for this supplier to send the PO.",
  confirmTitle: "Send to supplier?",
  sent: (poNumber: string, to: string) => `Sent ${poNumber} to ${to}.`,
  sendFailed: (poNumber: string) => `Couldn't send ${poNumber}. Try again.`,
  markedSent: (poNumber: string) => `${poNumber} marked as sent.`,
  markFailed: (poNumber: string) => `Couldn't mark ${poNumber} as sent. Try again.`,
  pdfFailed: (poNumber: string) => `Couldn't open the PDF for ${poNumber}. Try again.`,
  sentStatusPending: (poNumber: string) =>
    `Sent ${poNumber}, but its status didn't update. Refresh to see it.`,
} as const;

/** The address a send goes to by default: the supplier's email, trimmed; null when there is none. */
export function poSendTo(po: { supplier?: { email?: string | null } | null }): string | null {
  const email = po.supplier?.email?.trim();
  return email ? email : null;
}

/** The confirm before a send: names the PO and the address, and says the notes print on the PDF when it has notes. */
export function poSendConfirm(
  po: { poNumber: string; notes?: string | null },
  to: string,
): { title: string; message: string } {
  const base = `Email ${po.poNumber} to ${to}.`;
  return {
    title: PO_SEND_WORDS.confirmTitle,
    message: po.notes?.trim() ? `${base} ${PO_SEND_WORDS.notesOnPdf}` : base,
  };
}

/**
 * R-610: what a failed Send to supplier tells the user, the same on web and mobile. A refusal carries the API's own
 * reason under the failure line; an email that was delivered but whose status did not move (PO_SENT_STATUS_PENDING)
 * says it was sent, never "Couldn't send", because a retry would only flip it.
 */
export function poSendFailure(
  poNumber: string,
  e: unknown,
): { title: string; reason?: string; sent?: true } {
  const data = (e as { response?: { data?: { code?: unknown; message?: unknown } } } | null)
    ?.response?.data;
  if (data?.code === API_ERROR_CODES.PO_SENT_STATUS_PENDING)
    return { title: PO_SEND_WORDS.sentStatusPending(poNumber), sent: true };
  const m = data?.message;
  const reason = typeof m === "string" && m.trim() ? m : undefined;
  return reason
    ? { title: PO_SEND_WORDS.sendFailed(poNumber), reason }
    : { title: PO_SEND_WORDS.sendFailed(poNumber) };
}
