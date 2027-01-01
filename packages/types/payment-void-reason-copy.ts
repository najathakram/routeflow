/**
 * W-1503 K2w: the words of the "why is this payment being voided" choice, shown only on a payment whose receipt kept
 * credit (`PaymentVoidImpact.reasonRequired`). One entry per value of `PAYMENT_VOID_CLIENT_REASON_VALUES`, so a third
 * reason is one row here (the compiler names the missing one). Pure: no React, no network.
 */
import type { PaidBackCredit, PaymentVoidClientReason } from "./api/payment-void-impact";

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

/** W-3415, before a bounce or a void: what happens to credit already paid back. `amount` is formatted by the caller. */
export const paidBackCreditCopy = (amount: string, billable: boolean | undefined) =>
  billable === false
    ? `${amount} of this credit was already paid back. This customer can't be billed, so no invoice is made for it.`
    : `${amount} of this credit was already paid back to the customer. They will owe it again, on a new invoice.`;

/** W-3415, after it: where that money is now. */
export const paidBackDoneCopy = (amount: string, invoice: PaidBackCredit["invoice"]) =>
  invoice
    ? `${amount} that was paid back is owed again on ${invoice.invoiceNumber}.`
    : `${amount} that was paid back is not billed: this customer can't be billed.`;

/** W-3415: what the message after a void or a returned check adds. Undefined: nothing. `fmt` is the caller's money format. */
export const undoDoneCopy = (
  fmt: (amount: number) => string,
  paidBack?: PaidBackCredit,
  feeInvoice?: { invoiceNumber: string },
) =>
  [
    paidBack && paidBackDoneCopy(fmt(paidBack.amount), paidBack.invoice),
    feeInvoice && `The fee is on ${feeInvoice.invoiceNumber}.`,
  ]
    .filter(Boolean)
    .join(" ") || undefined;

/** W-3415: this invoice bills credit that was paid out (the mark's shape is `PAID_BACK_CHARGE_PREFIX` in the API). */
export const billsPaidOutCredit = (invoice: { feeForPaymentId?: string | null } | undefined) =>
  !!invoice?.feeForPaymentId?.startsWith("paid-back:");

/** W-3415, on a payment still to clear that is over such an invoice (it clears into credit, never "void it"). */
export const PAID_OUT_SPARE_COPY =
  "This is more than the invoice needs. When it clears, the extra becomes customer credit.";
/** W-3415, while editing such an invoice, and after a save that added something. */
export const PAID_OUT_GOODS_COPY =
  "This invoice bills credit that was paid out. What you add goes on its own invoice, so your sales stay right.";
export const paidOutGoodsDoneCopy = (invoiceNumber: string, amount: string) =>
  `${invoiceNumber} for ${amount} was created for what you added.`;
