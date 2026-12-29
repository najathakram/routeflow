import type { ToastData } from "@routeflow/ui/web";
import { checkFieldsOf } from "@/components/PaymentMethodPicker";
import type { PaymentCheckFields, SelectablePaymentMethod } from "@/lib/payment-methods";
import { PAYMENT_PHOTO_LATER_COPY, finishFoundPayment } from "@/lib/payment-submit-key";
import { PAYMENT_STATUS_COPY } from "@routeflow/types/payment-submit-key";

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

/** The form as the API reads it, without the amount: an empty field is left out. */
export const paymentFieldsOf = (form: PaymentFormState) => ({
  method: form.method,
  paidAt: form.paidAt || undefined,
  settledAt: form.settledAt || undefined,
  ...checkFieldsOf(form.check),
  reference: form.method === "CHECK" ? undefined : form.reference.trim() || undefined,
  notes: form.notes.trim() || undefined,
});

type NewToast = Omit<ToastData, "id">;

/** "Check payment status" found the payment: its photo goes along, the form closes, and the outcome is said. */
export async function closeOnFoundPayment(
  scope: string,
  found: unknown,
  form: {
    upload: (paymentId: string, file: File) => Promise<unknown>;
    close: () => void;
    toast: (toast: NewToast) => void;
    photoFailed: NewToast;
  },
) {
  const photo = await finishFoundPayment<File>(scope, found, form.upload);
  form.close();
  form.toast(
    photo === "later"
      ? { title: PAYMENT_PHOTO_LATER_COPY, variant: "info" }
      : { title: PAYMENT_STATUS_COPY.recorded, variant: "success" },
  );
  if (photo === "failed") form.toast(form.photoFailed);
}

export const BANK_DATE_LABEL = "Money received in bank";
export const BANK_DATE_HELP =
  "When the funds actually landed in your account — e.g. a post-dated check's clearing date. Leave blank if unknown.";
