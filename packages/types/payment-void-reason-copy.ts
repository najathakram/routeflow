/**
 * W-1503 K2w: the words of the "why is this payment being voided" choice, shown only on a payment whose receipt kept
 * credit (`PaymentVoidImpact.reasonRequired`). One entry per value of `PAYMENT_VOID_CLIENT_REASON_VALUES`, so a third
 * reason is one row here (the compiler names the missing one). Pure: no React, no network.
 */
import type { PaymentVoidClientReason } from "./api/payment-void-impact";

/** Pre-selected: the plain case, so the dialog never opens with an invalid choice. */
export const PAYMENT_VOID_DEFAULT_REASON: PaymentVoidClientReason = "STAFF_VOID";

export const PAYMENT_VOID_REASON_COPY: Record<
  PaymentVoidClientReason,
  { label: string; hint: string }
> = {
  STAFF_VOID: {
    label: "The money never arrived",
    hint: "The credit it left is taken back, and invoices that used it reopen.",
  },
  MISAPPLIED: {
    label: "It went on the wrong invoice",
    hint: "The money did arrive, so the credit it left stays available. Record it again on the right invoice.",
  },
};

/** Under "wrong invoice" when the payment is a check that has not cleared (the server refuses it: the money may not arrive). */
export const PAYMENT_VOID_MISAPPLIED_UNCLEARED_COPY =
  "This check hasn't cleared yet. Mark it cleared first, or void it as never arrived.";

/** The void read failed: no void until it works, so the answer the server needs is never skipped. */
export const PAYMENT_VOID_IMPACT_FAILED_COPY =
  "We couldn't check whether this payment left credit. Try again before voiding it.";

/** The server said 409 VOID_REASON_REQUIRED after the dialog opened: the dialog stays open and now shows the choice. */
export const PAYMENT_VOID_NOW_NEEDS_REASON_COPY =
  "This payment now needs a reason. Pick one and void again.";

/** The sentence above the choice: what the void touches. `credit` is already formatted by the caller. */
export const paymentVoidReasonIntro = (credit: string) =>
  `This payment left ${credit} of credit. Say why you are voiding it.`;
