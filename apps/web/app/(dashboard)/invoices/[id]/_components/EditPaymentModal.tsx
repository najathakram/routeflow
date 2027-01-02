"use client";

import * as React from "react";
import { Eye, Paperclip, Trash2, Upload } from "lucide-react";
import { editPaymentCap, mayHold, roundMoney } from "@routeflow/pricing";
import { Button, Modal, cn, useToast } from "@routeflow/ui/web";
import {
  useDeletePaymentImage,
  useGetPaymentImageUrl,
  useUploadPaymentImage,
  type InvoicePayment,
} from "@/lib/api/invoices";
import { fmt } from "@/lib/formatting";
import { paymentSourceLabel } from "@/lib/payment-methods";
import { PaymentMethodPicker } from "@/components/PaymentMethodPicker";
import {
  tenantDateOf,
  tenantTodayIso,
  useResyncOnZone,
  useTenantTimeZone,
} from "@/lib/tenant-timezone";
import { BANK_DATE_HELP, BANK_DATE_LABEL, type PaymentFormState } from "./payment-form";

// ─── Edit payment modal ───────────────────────────────────────────────────────

export function EditPaymentModal({
  isOpen,
  onClose,
  onSave,
  payment,
  money,
  isPending,
  notice,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** W-3635: only the fields this person changed; the rest stays as stored, also where a colleague changed it. */
  onSave: (data: Partial<PaymentFormState>) => void;
  payment: InvoicePayment | null;
  /** The invoice's total, the discounts its lines keep and its payments: judged as the server does (`mayHold`). */
  money: { total: number; kept: number; payments: readonly InvoicePayment[] };
  isPending: boolean;
  /** W-3140: said before anything is saved: the payment below may be old. */
  notice?: React.ReactNode;
}) {
  const { toast } = useToast();
  const zone = useTenantTimeZone(); // SA-943: the edit box shows the stored instant's TENANT-local day
  const [form, setForm] = React.useState<PaymentFormState>({
    method: "ACH",
    amount: "",
    paidAt: tenantTodayIso(zone),
    settledAt: "",
    reference: "",
    notes: "",
  });
  // The edit box shows the stored instants in the zone that arrives after the modal opened.
  useResyncOnZone(
    zone,
    (z) => (payment ? tenantDateOf(payment.paidAt ?? payment.createdAt, z) : tenantTodayIso(z)),
    form.paidAt,
    (paidAt) => setForm((f) => ({ ...f, paidAt })),
  );
  useResyncOnZone(
    zone,
    (z) => tenantDateOf(payment?.settledAt, z),
    form.settledAt,
    (settledAt) => setForm((f) => ({ ...f, settledAt })),
  );
  const [amountError, setAmountError] = React.useState("");
  const imageFileInputRef = React.useRef<HTMLInputElement>(null);
  const uploadPaymentImage = useUploadPaymentImage();
  const deletePaymentImage = useDeletePaymentImage();
  const getPaymentImageUrl = useGetPaymentImageUrl();

  const stored = (p: InvoicePayment): PaymentFormState => ({
    method: p.method as PaymentFormState["method"],
    amount: roundMoney(Number(p.amount)).toFixed(2),
    paidAt: tenantDateOf(p.paidAt ?? p.createdAt, zone),
    settledAt: tenantDateOf(p.settledAt, zone),
    reference: p.reference ?? "",
    notes: p.notes ?? "",
  });
  const seen = React.useRef<{ id: string; form: PaymentFormState } | null>(null);
  React.useEffect(() => {
    if (!isOpen || !payment) {
      seen.current = null;
      return;
    }
    const next = stored(payment);
    const was = seen.current?.id === payment.id ? seen.current.form : null;
    seen.current = { id: payment.id, form: next };
    // W-3140: the payment changed under the open form: only the fields nobody touched follow it
    const typed = ([k, v]: [string, unknown]) => v !== was?.[k as keyof PaymentFormState];
    setForm((f) =>
      was ? { ...next, ...Object.fromEntries(Object.entries(f).filter(typed)) } : next,
    );
    if (!was) setAmountError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SA-943: the zone arriving mid-open must not wipe what was typed
  }, [isOpen, payment]);

  function handleViewImage() {
    if (!payment) return;
    getPaymentImageUrl.mutate(payment.id, {
      onSuccess: (res) => window.open(res.url, "_blank", "noopener,noreferrer"),
      onError: () => toast({ title: "Failed to load image", variant: "error" }),
    });
  }

  function handleReplaceImage(newFile: File) {
    if (!payment) return;
    uploadPaymentImage.mutate(
      { paymentId: payment.id, file: newFile },
      {
        onSuccess: () => toast({ title: "Image updated", variant: "success" }),
        onError: () => toast({ title: "Failed to upload image", variant: "error" }),
      },
    );
  }

  function handleRemoveImage() {
    if (!payment) return;
    deletePaymentImage.mutate(payment.id, {
      onSuccess: () => toast({ title: "Image removed", variant: "success" }),
      onError: () => toast({ title: "Failed to remove image", variant: "error" }),
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const amt = parseFloat(form.amount);
    if (!form.amount || isNaN(amt) || amt <= 0) {
      setAmountError("Enter an amount greater than 0.");
      return;
    }
    const others = money.payments.filter((p) => p.id !== payment?.id);
    const to = payment?.status ?? "PAID";
    if (!mayHold({ ...money, others, amount: amt, to, stored: payment })) {
      const most = editPaymentCap(money.total, others, to);
      setAmountError(`Amount cannot exceed remaining balance of ${fmt(most)}.`);
      return;
    }
    setAmountError("");
    const was = payment && stored(payment);
    const typed = ([k, v]: [string, unknown]) => v !== was?.[k as keyof PaymentFormState];
    onSave(Object.fromEntries(Object.entries(form).filter(typed)));
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Edit payment"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button type="submit" form="edit-payment-form" loading={isPending}>
            Save Changes
          </Button>
        </>
      }
    >
      <form id="edit-payment-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        {notice}
        {/* W-3635: a later refund or dispute finds the payment by these two, so they are never typed or sent */}
        {payment?.paidOnline ? (
          <div className="text-sm text-navy">
            <p className="font-medium">{paymentSourceLabel(payment.method, true)}</p>
            {payment.reference && (
              <p className="break-all text-navy/60">Reference {payment.reference}</p>
            )}
            <p className="mt-1 text-xs text-navy/60">
              The method and reference can&apos;t be changed, so a later refund or dispute still
              finds this payment.
            </p>
          </div>
        ) : (
          <PaymentMethodPicker
            method={form.method}
            onMethodChange={(method) => setForm((f) => ({ ...f, method }))}
            storedMethod={payment?.method}
          />
        )}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Amount ($)</label>
          <input
            type="number"
            step="0.01"
            min="0.01"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              amountError ? "border-danger" : "border-surface-border",
            )}
          />
          {amountError && <p className="mt-1 text-xs text-danger">{amountError}</p>}
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Payment date</label>
          <input
            type="date"
            value={form.paidAt}
            onChange={(e) => setForm((f) => ({ ...f, paidAt: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <label className="mb-1.5 mt-3 block text-sm font-medium text-navy/60">
            {BANK_DATE_LABEL} (optional)
          </label>
          <input
            type="date"
            value={form.settledAt}
            onChange={(e) => setForm((f) => ({ ...f, settledAt: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <p className="mt-1 text-xs text-navy/50">{BANK_DATE_HELP}</p>
        </div>
        {!payment?.paidOnline && (
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">
              Reference # (optional)
            </label>
            <input
              type="text"
              value={form.reference}
              onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))}
              className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>
        )}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Notes (optional)</label>
          <textarea
            rows={2}
            value={form.notes}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
      </form>

      {/* Receipt image — View / Replace / Remove act immediately (the payment
          already exists), independent of the Save Changes button above. */}
      <div className="mt-4 space-y-2 border-t border-surface-border pt-4">
        <label className="block text-sm font-medium text-navy/80">Receipt image</label>
        <input
          ref={imageFileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const newFile = e.target.files?.[0];
            e.target.value = "";
            if (newFile) handleReplaceImage(newFile);
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          {payment?.imageKey ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Eye className="h-3.5 w-3.5" />}
                onClick={handleViewImage}
                loading={getPaymentImageUrl.isPending}
              >
                View
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Upload className="h-3.5 w-3.5" />}
                onClick={() => imageFileInputRef.current?.click()}
                loading={uploadPaymentImage.isPending}
              >
                Replace
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                onClick={handleRemoveImage}
                loading={deletePaymentImage.isPending}
                className="text-danger"
              >
                Remove
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              leftIcon={<Paperclip className="h-3.5 w-3.5" />}
              onClick={() => imageFileInputRef.current?.click()}
              loading={uploadPaymentImage.isPending}
            >
              Attach image
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
