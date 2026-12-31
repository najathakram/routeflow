"use client";

import * as React from "react";
import { roundMoney } from "@routeflow/pricing";
import { Button, Modal, cn, useToast } from "@routeflow/ui/web";
import { CostField, useCostDisplay } from "@/components/cost/CostDisplay";
import { SupplierSelect } from "@/components/SupplierSelect";
import { useSuppliers } from "@/lib/api/inventory";
import {
  useBillPaymentImpact,
  useCorrectVendorBillPayment,
  type BillPaymentImpact,
  type VendorBillPayment,
} from "@/lib/api/vendor-bills";
import { fmt } from "@/lib/formatting";
import { codedToastCopy, genericToastCopy } from "@/lib/generic-toast-copy";
import { useDebounce } from "@/lib/hooks/useDebounce";
import {
  PAYMENT_METHOD_LABELS,
  SELECTABLE_PAYMENT_METHODS,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { tenantDateOf, useResyncOnZone, useTenantTimeZone } from "@/lib/tenant-timezone";

type Props = { billId: string; payment: VendorBillPayment; onClose: () => void };

const fieldCls =
  "w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";
const labelCls = "mb-1.5 block text-sm font-medium text-navy";
const FORM = "supplier-payment-edit";

export interface SupplierPaymentForm {
  method: SelectablePaymentMethod;
  amount: string;
  reference: string;
  notes: string;
}

/** What is typed about a payment to a supplier: the bill page's Record window and the Edit window. */
export function SupplierPaymentFields({
  form,
  onChange,
  amountError,
  hideAmount,
  children,
}: {
  form: SupplierPaymentForm;
  onChange: (part: Partial<SupplierPaymentForm>) => void;
  amountError?: string;
  /** The amount was already recorded, so it follows the page's eye. */
  hideAmount?: boolean;
  /** Shown under the amount. */
  children?: React.ReactNode;
}) {
  const id = React.useId();
  const amount = (
    <input
      id={`${id}-amount`}
      type="number"
      step="0.01"
      min="0.01"
      placeholder="0.00"
      value={form.amount}
      onChange={(e) => onChange({ amount: e.target.value })}
      className={cn(fieldCls, "h-10", amountError && "border-danger")}
    />
  );
  return (
    <>
      <div>
        <label htmlFor={`${id}-method`} className={labelCls}>
          Payment method
        </label>
        <select
          id={`${id}-method`}
          value={form.method}
          onChange={(e) => onChange({ method: e.target.value as SelectablePaymentMethod })}
          className={cn(fieldCls, "h-10")}
        >
          {SELECTABLE_PAYMENT_METHODS.map((m) => (
            <option key={m} value={m}>
              {PAYMENT_METHOD_LABELS[m]}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={`${id}-amount`} className={labelCls}>
          Amount ($)
        </label>
        {hideAmount ? (
          <CostField value={form.amount} label="Amount">
            {amount}
          </CostField>
        ) : (
          amount
        )}
        {amountError && (
          <p role="alert" className="mt-1 text-xs text-danger">
            {amountError}
          </p>
        )}
      </div>
      {children}
      <div>
        <label htmlFor={`${id}-reference`} className={labelCls}>
          Reference # <span className="font-normal text-navy/70">(optional)</span>
        </label>
        <input
          id={`${id}-reference`}
          type="text"
          placeholder="Check number, ACH ID…"
          value={form.reference}
          onChange={(e) => onChange({ reference: e.target.value })}
          className={cn(fieldCls, "h-10")}
        />
      </div>
      <div>
        <label htmlFor={`${id}-notes`} className={labelCls}>
          Notes <span className="font-normal text-navy/70">(optional)</span>
        </label>
        <textarea
          id={`${id}-notes`}
          rows={2}
          placeholder="Additional payment notes…"
          value={form.notes}
          onChange={(e) => onChange({ notes: e.target.value })}
          className={cn(fieldCls, "resize-none py-2")}
        />
      </div>
    </>
  );
}

/** Closing a window gives the focus back to the button that opened it. */
function useReturnFocus() {
  const [from] = React.useState(() => document.activeElement as HTMLElement | null);
  return (e: Event) => {
    e.preventDefault();
    from?.focus();
  };
}

/** W-3629: a payment typed wrong is corrected or removed here. Mounted only while it is open. */
export function SupplierPaymentEdit(props: Props) {
  const returnFocus = useReturnFocus();
  const now = useBillPaymentImpact(props.billId, props.payment.id);
  if (now.data) return <EditForm {...props} now={now.data} returnFocus={returnFocus} />;
  return (
    <Modal open onClose={props.onClose} title="Edit payment">
      {now.isError ? (
        <div role="alert" className="flex items-center justify-between gap-3 text-sm text-navy/70">
          <p>Couldn&apos;t load this payment.</p>
          <Button size="sm" variant="secondary" onClick={() => void now.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <p className="text-sm text-navy/70">Loading payment…</p>
      )}
    </Modal>
  );
}

function EditForm({
  billId,
  payment,
  onClose,
  now,
  returnFocus,
}: Props & { now: BillPaymentImpact; returnFocus: (e: Event) => void }) {
  const { toast } = useToast();
  const zone = useTenantTimeZone();
  const id = React.useId();
  const correct = useCorrectVendorBillPayment();
  const { data: suppliers } = useSuppliers();
  const storedDay = tenantDateOf(payment.paidAt ?? payment.createdAt, zone);
  // The window reads the payment again after a failed save or a lost connection; what was typed is compared with this.
  const [opened] = React.useState(now.total);
  const [form, setForm] = React.useState({
    amount: roundMoney(now.total).toFixed(2),
    method: payment.method as SelectablePaymentMethod,
    paidAt: storedDay,
    reference: payment.reference ?? "",
    notes: payment.notes ?? "",
    supplierId: "",
  });
  const set = (part: Partial<typeof form>) => setForm((f) => ({ ...f, ...part }));
  useResyncOnZone(
    zone,
    (z) => tenantDateOf(payment.paidAt ?? payment.createdAt, z),
    form.paidAt,
    (paidAt) => set({ paidAt }),
  );
  const [amountError, setAmountError] = React.useState("");
  const [error, setError] = React.useState("");
  const [removing, setRemoving] = React.useState(false);

  const amount = roundMoney(Number(form.amount));
  const typed = amount > 0 && amount !== opened ? amount : undefined;
  const asked = useDebounce(typed);
  const impact = useBillPaymentImpact(billId, payment.id, asked);
  const known = impact.data && amount > 0 && asked === typed ? impact.data : null;

  const save = (body: Parameters<typeof correct.mutate>[0]["body"]) =>
    correct.mutate(
      { billId, paymentId: payment.id, body },
      {
        onSuccess: () => {
          toast({ title: body ? "Payment changed" : "Payment removed", variant: "success" });
          onClose();
        },
        onError: (err) => {
          setRemoving(false);
          ownedErrorToast(toast, err, () => ({
            title: body ? "Payment not changed" : "Payment not removed",
            description: codedToastCopy(err) ?? genericToastCopy(err),
            variant: "error",
          }));
        },
      },
    );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setAmountError(amount > 0 ? "" : "Enter an amount greater than 0.");
    if (!(amount > 0)) return;
    if (!form.paidAt) return setError("Enter the payment date.");
    if (known?.needsSupplier && !form.supplierId) return setError("Choose the supplier.");
    // Only what was changed is sent, so a field someone else just corrected is not put back.
    const body = {
      ...(typed && { amount: typed }),
      ...(form.method !== payment.method && { method: form.method }),
      ...(form.paidAt !== storedDay && { paidAt: form.paidAt }),
      ...(form.reference !== (payment.reference ?? "") && { reference: form.reference }),
      ...(form.notes !== (payment.notes ?? "") && { notes: form.notes }),
      ...(known?.needsSupplier && { supplierId: form.supplierId }),
    };
    if (Object.keys(body).length) save(body);
    else onClose();
  };

  return (
    <Modal
      open
      onClose={onClose}
      onCloseAutoFocus={returnFocus}
      title="Edit payment"
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          <Button
            variant="ghost"
            className="mr-auto text-danger"
            onClick={() => setRemoving(true)}
            disabled={correct.isPending}
          >
            Remove
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={correct.isPending}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={FORM}
            loading={correct.isPending}
            disabled={amount > 0 && !known}
          >
            Save
          </Button>
        </div>
      }
    >
      <form id={FORM} onSubmit={submit} noValidate className="space-y-4">
        <SupplierPaymentFields form={form} onChange={set} amountError={amountError} hideAmount>
          <ImpactLines read={impact} known={known} />
          {known?.needsSupplier && (
            <div>
              <label htmlFor={`${id}-supplier`} className={labelCls}>
                Supplier that holds the credit
              </label>
              <SupplierSelect
                id={`${id}-supplier`}
                value={form.supplierId}
                onChange={(supplierId) => set({ supplierId })}
                suppliers={suppliers ?? []}
              />
            </div>
          )}
          <div>
            <label htmlFor={`${id}-date`} className={labelCls}>
              Payment date
            </label>
            <input
              id={`${id}-date`}
              type="date"
              value={form.paidAt}
              onChange={(e) => set({ paidAt: e.target.value })}
              className={`${fieldCls} h-10`}
            />
          </div>
        </SupplierPaymentFields>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </form>
      {removing && (
        <RemoveConfirm
          billId={billId}
          paymentId={payment.id}
          isPending={correct.isPending}
          onClose={() => setRemoving(false)}
          onConfirm={() => save(null)}
        />
      )}
    </Modal>
  );
}

/** What the bill will owe, what stays as credit, and which bills owe again because they were paid with it. `known`: the answer for what is typed. */
function ImpactLines({
  read,
  known = read.data,
}: {
  read: ReturnType<typeof useBillPaymentImpact>;
  known?: BillPaymentImpact | null;
}) {
  const { shown } = useCostDisplay();
  return (
    <div aria-live="polite" className="mt-1.5 space-y-1 text-sm text-navy/70">
      {shown && typeof known?.owes === "number" && <p>This bill will owe {fmt(known.owes)}.</p>}
      {known && known.toCredit > 0 && (
        <p>{shown ? fmt(known.toCredit) : "Part of it"} stays as credit with the supplier.</p>
      )}
      {known?.backOn.map((on, i) => (
        <p key={i}>
          {shown ? `${fmt(on.amount)} of this payment's credit` : "This payment's credit"} paid bill{" "}
          {on.billNumber}. That bill will owe it again.
        </p>
      ))}
      {read.isError && (
        <p>
          Couldn&apos;t check what this changes.{" "}
          <button type="button" className="underline" onClick={() => void read.refetch()}>
            Retry
          </button>
        </p>
      )}
    </div>
  );
}

function RemoveConfirm({
  billId,
  paymentId,
  isPending,
  onClose,
  onConfirm,
}: {
  billId: string;
  paymentId: string;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const returnFocus = useReturnFocus();
  const impact = useBillPaymentImpact(billId, paymentId, 0);
  return (
    <Modal
      open
      onClose={onClose}
      onCloseAutoFocus={returnFocus}
      title="Remove this payment?"
      description="It comes off the bill as if it was never recorded. If the supplier has the money, move it to supplier credit instead."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={isPending} disabled={!impact.data}>
            Remove
          </Button>
        </>
      }
    >
      <ImpactLines read={impact} />
    </Modal>
  );
}
