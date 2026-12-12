import type { PaymentCheckFields, SelectablePaymentMethod } from "@/lib/payment-methods";

// The payment form's value, shared by the Record payment and Edit payment dialogs.
export interface PaymentFormState {
  method: SelectablePaymentMethod;
  amount: string;
  /** YYYY-MM-DD. */
  paidAt: string;
  /** YYYY-MM-DD, empty when unknown. Never capped — a post-dated check settles in the future. */
  settledAt: string;
  reference: string;
  notes: string;
  /** W-1474 R4w: a CHECK's number, bank and date. */
  check?: PaymentCheckFields;
}

export const BANK_DATE_LABEL = "Money received in bank";
export const BANK_DATE_HELP =
  "When the funds actually landed in your account — e.g. a post-dated check's clearing date. Leave blank if unknown.";
