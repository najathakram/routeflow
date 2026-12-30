"use client";

import * as React from "react";
import { Paperclip, X } from "lucide-react";
import { Button, Modal, cn, TAP_TARGET } from "@routeflow/ui/web";
import { roundMoney } from "@routeflow/pricing";
import { PaymentMethodPicker } from "@/components/PaymentMethodPicker";
import { PaymentStatusCheck } from "@/components/PaymentStatusCheck";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";
import { fmt } from "@/lib/formatting";
import { tenantTodayIso, useResyncOnZone, useTenantTimeZone } from "@/lib/tenant-timezone";
import { type PaymentStatusCheck as PaymentStatusCheckState } from "@/lib/use-payment-status-check";
import { BANK_DATE_HELP, BANK_DATE_LABEL, type PaymentFormState } from "./payment-form";

// ─── Record payment modal ─────────────────────────────────────────────────────

export function RecordPaymentModal({
  isOpen,
  onClose,
  customerId,
  onRecord,
  balanceDue,
  isPending,
  statusCheck,
  prefill,
  onKeepAsCredit,
  notice,
  staysOpen = false,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** W-2957: the form opens on how this customer last paid. */
  customerId?: string;
  onRecord: (data: PaymentFormState, file: File | null) => void;
  balanceDue: number;
  isPending: boolean;
  /** SA-824: the unknown-outcome "Check payment status" state (Record is off while it is unknown). */
  statusCheck: PaymentStatusCheckState;
  /** W-1503 H-3w: "Record again" on a voided row opens the form filled from that row. */
  prefill?: Partial<PaymentFormState> | null;
  /** W-2858: record more than is owed on the customer form (rest kept as credit); absent where none can be kept. */
  onKeepAsCredit?: (form: PaymentFormState, file: File | null) => void;
  /** W-3140: said before anything is saved: the balance below may be old. */
  notice?: React.ReactNode;
  /** W-3531: `onKeepAsCredit` saves from here, so the form stays. */
  staysOpen?: boolean;
}) {
  const zone = useTenantTimeZone(); // SA-943: the business's today, not the UTC day
  // W-1870 r2: Escape / Cancel / X hand focus back to the opener (More actions when it is gone)
  const focusReturn = useFocusReturn(
    () =>
      document.querySelector<HTMLElement>(
        '[data-testid="invoice-action-bar"] [aria-label="More actions"]',
      ),
    { focusFirst: true },
  );
  // W-2858: handing over to the customer form, which takes the focus and returns it itself
  const handedOver = React.useRef(false);
  const [form, setForm] = React.useState<PaymentFormState>({
    method: "ACH",
    amount: "",
    paidAt: tenantTodayIso(zone),
    settledAt: "",
    reference: "",
    notes: "",
  });
  useResyncOnZone(zone, tenantTodayIso, form.paidAt, (paidAt) =>
    setForm((f) => ({ ...f, paidAt })),
  );
  const [amountError, setAmountError] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const owed = balanceDue > 0 ? roundMoney(balanceDue).toFixed(2) : "";
  const touched = React.useRef(false); // someone typed or chose something in this form
  React.useEffect(() => {
    if (isOpen) {
      touched.current = false;
      setForm({
        method: "ACH",
        amount: owed,
        paidAt: tenantTodayIso(zone),
        settledAt: "",
        reference: "",
        notes: "",
        ...prefill,
      });
      setAmountError("");
      setFile(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SA-943: the zone arriving mid-open must not wipe what was typed
  }, [isOpen, prefill]);
  // W-3745: the page can be read again under the open form: only in a form nobody touched the amount follows the balance
  React.useEffect(() => {
    if (!isOpen || prefill?.amount || touched.current) return;
    setForm((f) => ({ ...f, amount: owed }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the balance moves, not on each key
  }, [owed]);

  const overOwed = roundMoney(parseFloat(form.amount) || 0) > roundMoney(balanceDue);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (statusCheck.unknown) return; // SA-824: the status check comes before any new attempt
    const amt = parseFloat(form.amount);
    if (!form.amount || isNaN(amt) || amt <= 0) {
      setAmountError("Enter an amount greater than 0.");
      return;
    }
    setAmountError("");
    onRecord(form, file);
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Record payment"
      onOpenAutoFocus={focusReturn.onOpenAutoFocus}
      onCloseAutoFocus={(e) => {
        if (!handedOver.current) return focusReturn.onCloseAutoFocus(e);
        handedOver.current = false;
        e.preventDefault();
      }}
      description="Log a payment received for this invoice."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="invoice-payment-form"
            loading={isPending}
            disabled={statusCheck.unknown}
          >
            Record payment
          </Button>
        </>
      }
    >
      <form
        id="invoice-payment-form"
        onSubmit={handleSubmit}
        onChange={() => (touched.current = true)}
        noValidate
        className="space-y-4"
      >
        {notice}
        <PaymentStatusCheck status={statusCheck} />
        <PaymentMethodPicker
          method={form.method}
          onMethodChange={(method) => setForm((f) => ({ ...f, method }))}
          check={form.check ?? {}}
          onCheckChange={(check) => setForm((f) => ({ ...f, check }))}
          storedMethod={prefill?.method}
          applyDefault={!prefill?.method}
          customerId={customerId}
          settled={!!form.reference || isPending}
        />

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Amount Received ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0.01"
            placeholder="0.00"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              amountError ? "border-danger" : "border-surface-border",
            )}
          />
          {amountError && <p className="mt-1 text-xs text-danger">{amountError}</p>}
          {overOwed && (
            <div className="mt-2 space-y-2">
              <p className="text-sm text-navy">This is more than the {fmt(balanceDue)} owed.</p>
              {onKeepAsCredit && !statusCheck.unknown && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={isPending}
                  onClick={() => {
                    if (!staysOpen) {
                      handedOver.current = true;
                      onClose();
                    }
                    onKeepAsCredit(form, file);
                  }}
                >
                  Record it and keep the rest as credit
                </Button>
              )}
            </div>
          )}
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

        {form.method !== "CHECK" && (
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">
              Reference # (optional)
            </label>
            <input
              type="text"
              placeholder="ACH ID, transaction ID…"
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
            placeholder="Additional payment notes…"
            value={form.notes}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Attach image (optional)
          </label>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          {file ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2 text-sm text-navy">
              <span className="flex min-w-0 items-center gap-1.5">
                <Paperclip className="h-3.5 w-3.5 shrink-0 text-navy/70" />
                <span className="truncate">{file.name}</span>
              </span>
              <button
                type="button"
                onClick={() => setFile(null)}
                className={cn(
                  TAP_TARGET,
                  "shrink-0 text-navy/50 transition-colors hover:text-danger",
                )}
                title="Remove attachment"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-surface-border bg-white px-3 py-2 text-sm text-navy/70 transition-colors hover:bg-surface-raised"
            >
              <Paperclip className="h-3.5 w-3.5" />
              Attach receipt / check photo
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
