"use client";

import * as React from "react";
import { CreditCard } from "lucide-react";
import { Card, useToast } from "@routeflow/ui/web";
import { isOpenInvoiceStatus } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { checkFieldsOf } from "@/components/PaymentMethodPicker";
import {
  useInvoice,
  useRecordInvoicePayment,
  useRecordPaymentStandalone,
  useUploadPaymentImage,
  type Invoice,
  type InvoicePayment,
} from "@/lib/api/invoices";
import { useAuth } from "@/lib/auth-context";
import { dayClosedCopy } from "@/lib/day-closed-copy";
import { useDuplicatePaymentWarning } from "@/lib/duplicate-payment-ref";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { paymentMethodLabel } from "@/lib/payment-methods";
import {
  PAYMENT_PHOTO_LATER_COPY,
  PAYMENT_STATUS_COPY,
  finishFoundPayment,
  forgetPaymentProof,
  paymentKeyRefusalCopy,
  paymentKeyScope,
  rememberPaymentProof,
  usePaymentSubmitKey,
} from "@/lib/payment-submit-key";
import { WriteButton } from "@/lib/read-only-gate";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { usePaymentStatusCheck } from "@/lib/use-payment-status-check";
import { RecordPaymentModal } from "../../invoices/[id]/_components/RecordPaymentModal";
import type { PaymentFormState } from "../../invoices/[id]/_components/payment-form";

const PHOTO_FAILED = {
  title: "Payment saved, image upload failed",
  description: "Ask your admin to add it to the payment.",
  variant: "error",
} as const;

/**
 * "Record payment" for a person with "Invoices and payments": the invoice page's own form. More than is owed goes, on
 * the second button, as ONE payment that pays this invoice in full and keeps the rest as the customer's credit.
 */
export function useInvoicePaymentForm(invoice: Invoice) {
  const { mayRecordPayments } = useStaffAccess();
  const { user } = useAuth();
  const { toast } = useToast();
  const [open, setOpen] = React.useState(false);
  const record = useRecordInvoicePayment();
  const recordWithRest = useRecordPaymentStandalone();
  const upload = useUploadPaymentImage();
  const { refetch } = useInvoice(invoice.id);
  const scope = paymentKeyScope.invoice(invoice.id);
  const submitKey = usePaymentSubmitKey(open, scope);
  const duplicate = useDuplicatePaymentWarning(open ? invoice.customerId : undefined);
  const statusCheck = usePaymentStatusCheck(
    submitKey,
    async (found) => {
      const photo = await finishFoundPayment<File>(scope, found, (paymentId, file) =>
        upload.mutateAsync({ paymentId, file }),
      );
      setOpen(false);
      toast(
        photo === "later"
          ? { title: PAYMENT_PHOTO_LATER_COPY, variant: "info" }
          : { title: PAYMENT_STATUS_COPY.recorded, variant: "success" },
      );
      if (photo === "failed") toast(PHOTO_FAILED);
    },
    open,
  );
  const busy = React.useRef(false); // a second click before the first one settles is dropped

  const owed = Number(invoice.balanceDue ?? 0);
  const save = async (
    form: PaymentFormState,
    file: File | null,
    keepRest: boolean,
    recordAnyway?: true,
  ) => {
    if (busy.current || submitKey.hasUnknown()) return;
    busy.current = true;
    duplicate.drop();
    rememberPaymentProof(scope, file); // so a status check that finds the payment can attach it
    const paid = roundMoney(parseFloat(form.amount));
    const common = {
      method: form.method,
      paidAt: form.paidAt || undefined,
      settledAt: form.settledAt || undefined,
      ...checkFieldsOf(form.check),
      reference: form.method === "CHECK" ? undefined : form.reference.trim() || undefined,
      notes: form.notes.trim() || undefined,
      submitKey,
      ...(recordAnyway && { recordAnyway }),
    };
    try {
      let paymentId: string | undefined;
      let description = `Payment of ${fmt(paid)} recorded.`;
      if (keepRest) {
        const saved = await recordWithRest.mutateAsync({
          ...common,
          customerId: invoice.customerId,
          totalAmount: paid,
          allocations: [{ invoiceId: invoice.id, amount: owed, seenBalance: owed }],
          scopeInvoiceIds: [invoice.id],
        });
        paymentId = saved.payments[0]?.id;
        description = STAFF_ACCESS_COPY.kept(fmt(paid), fmt(Number(saved.excess)));
      } else {
        const saved = await record.mutateAsync({ ...common, id: invoice.id, amount: paid });
        paymentId = saved.createdPaymentId;
      }
      forgetPaymentProof(scope);
      setOpen(false);
      toast({ title: "Payment recorded", description, variant: "success" });
      if (file && paymentId)
        upload.mutate({ paymentId, file }, { onError: () => toast(PHOTO_FAILED) });
    } catch (err) {
      if (duplicate.warn(err, user?.role, () => void save(form, file, keepRest, true))) return;
      if (submitKey.hasUnknown()) return; // the form's status panel says it may be recorded
      const res = (err as { response?: { status?: number; data?: { message?: unknown } } })
        .response;
      if (res?.status === 409) void refetch(); // what is owed moved: read it again, and keep what was typed
      const said = res?.status === 400 ? res.data?.message : null; // "more than is owed", in the server's words
      ownedErrorToast(toast, err, () => ({
        title: "Failed to record payment",
        description:
          paymentKeyRefusalCopy(err) ??
          dayClosedCopy(err) ??
          (typeof said === "string" ? said : genericToastCopy(err)),
        variant: "error",
      }));
    } finally {
      busy.current = false;
    }
  };

  if (!mayRecordPayments) return { button: null, dialog: null };
  return {
    button:
      isOpenInvoiceStatus(invoice.status) && owed > 0 ? (
        <WriteButton
          size="sm"
          leftIcon={<CreditCard className="h-3.5 w-3.5" />}
          onClick={() => setOpen(true)}
        >
          Record payment
        </WriteButton>
      ) : null,
    dialog: (
      <RecordPaymentModal
        isOpen={open}
        onClose={() => setOpen(false)}
        customerId={invoice.customerId}
        balanceDue={owed}
        isPending={record.isPending || recordWithRest.isPending}
        statusCheck={statusCheck}
        onRecord={(form, file) => void save(form, file, false)}
        // the shared walk-in row keeps no credit
        onKeepAsCredit={
          invoice.customer?.isWalkIn || owed <= 0
            ? undefined
            : (form, file) => void save(form, file, true)
        }
        staysOpen
      />
    ),
  };
}

/** The payments on this invoice, to read: a mistake is corrected by the admin. */
export function InvoicePayments({ payments }: { payments: InvoicePayment[] | undefined }) {
  if (!payments?.length) return null;
  return (
    <Card title="Payments">
      <ul className="divide-y divide-surface-border text-sm">
        {payments.map((p) => (
          <li key={p.id} className="flex items-start justify-between gap-4 py-3">
            <span className="min-w-0 break-words text-navy">
              {fmtCalendarDate(p.paidAt ?? p.createdAt)} · {paymentMethodLabel(p.method)}
              {[p.reference, (p as { checkNumber?: string | null }).checkNumber]
                .filter(Boolean)
                .map((ref) => ` · ${ref}`)}
              {p.status === "VOID" && " · Void"}
              {p.status === "DRAFT" && " · Not confirmed"}
            </span>
            <span className={p.status === "VOID" ? "money line-through" : "money text-navy"}>
              {fmt(Number(p.amount))}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-sm text-navy/70">{STAFF_ACCESS_COPY.wrongAmount}</p>
    </Card>
  );
}
