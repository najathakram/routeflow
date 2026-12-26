import type { InvoicePayment } from "@/lib/api/invoices";

// ─── Credit-note relation on a payment row ─────────────────────────────────────
// WP2 (invoices.service.ts findOne) includes `creditNote: {id, creditNoteNumber,
// reason, ...}` on CREDIT_NOTE payments. The shared `InvoicePayment` type
// (lib/api/invoices.ts) isn't part of this package's file set, so read it via a
// local, narrowly-typed cast rather than widening that shared interface here.
interface PaymentCreditNoteInfo {
  id: string;
  creditNoteNumber: string;
  reason?: string | null;
}

export function creditNoteOf(pmt: InvoicePayment): PaymentCreditNoteInfo | null {
  const withCn = pmt as unknown as { creditNote?: PaymentCreditNoteInfo | null };
  return withCn.creditNote ?? null;
}
