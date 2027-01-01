"use client";

import * as React from "react";
import { roundMoney } from "@routeflow/pricing";
import { useQueryClient } from "@tanstack/react-query";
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
import { tenantDateOf, useTenantTimeZone } from "@/lib/tenant-timezone";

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

type Extra = { paidAt: string; supplierId: string };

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

type Read = ReturnType<typeof useBillPaymentImpact>;
const isGone = (read: Read) =>
  (read.error as { response?: { status?: number } } | null)?.response?.status === 404;

function PaymentGone({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  React.useEffect(() => void qc.invalidateQueries({ queryKey: ["vendor-bills"] }), [qc]);
  return (
    <Modal
      open
      onClose={onClose}
      title="Payment removed"
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <p className="text-sm text-navy/70">
        This payment was removed from the bill, so there is nothing to change here. Close this
        window to see the bill as it is now.
      </p>
    </Modal>
  );
}

/** W-3629: a payment typed wrong is corrected or removed here. Mounted only while it is open. */
export function SupplierPaymentEdit(props: Props) {
  const returnFocus = useReturnFocus();
  const now = useBillPaymentImpact(props.billId, props.payment.id);
  if (isGone(now)) return <PaymentGone onClose={props.onClose} />;
  if (now.data) return <EditForm {...props} read={now} now={now.data} returnFocus={returnFocus} />;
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
  read,
  now,
  returnFocus,
}: Props & { read: Read; now: BillPaymentImpact; returnFocus: (e: Event) => void }) {
  const { toast } = useToast();
  const zone = useTenantTimeZone();
  const id = React.useId();
  const correct = useCorrectVendorBillPayment();
  const { data: suppliers } = useSuppliers();
  // An untouched field shows what is stored now. A typed one stays and is always sent: after a lost answer the page's
  // figure can be old, so "the same as stored" can't be told here. The server writes nothing when nothing changed.
  const [typed, setTyped] = React.useState<Partial<SupplierPaymentForm & Extra>>({});
  const form = {
    amount: roundMoney(now.total).toFixed(2),
    method: now.payment.method as SelectablePaymentMethod,
    paidAt: tenantDateOf(now.payment.paidAt ?? payment.createdAt, zone),
    reference: now.payment.reference ?? "",
    notes: now.payment.notes ?? "",
    supplierId: "",
    ...typed,
  };
  const set = (part: typeof typed) => setTyped((t) => ({ ...t, ...part }));
  const [amountError, setAmountError] = React.useState("");
  const [error, setError] = React.useState("");
  const [removing, setRemoving] = React.useState(false);

  const amount = roundMoney(Number(form.amount));
  const ask = typed.amount !== undefined && amount > 0 ? amount : undefined;
  const asked = useDebounce(ask);
  const impact = useBillPaymentImpact(billId, payment.id, asked);
  const removal = useBillPaymentImpact(billId, payment.id, 0, removing);
  const reads = [read, impact];
  const failed = reads.some((r) => r.isError);
  const known = impact.data && !failed && amount > 0 && asked === ask ? impact.data : null;

  // An equal answer keeps its object, so another object is another payment or bill than the person saw.
  const [opened] = React.useState(now);
  const [moved, setMoved] = React.useState(false);
  const changed = moved || now !== opened;
  const [checking, setChecking] = React.useState(false);
  const press = React.useRef(0);
  const stop = () => {
    press.current += 1;
    setChecking(false);
  };
  React.useEffect(() => () => void (press.current += 1), []);

  /** Reads again first: what is saved is what the window says. Closing the window before the answer stops the save. */
  const save = async (body: Parameters<typeof correct.mutate>[0]["body"]) => {
    const mine = (press.current += 1);
    const shown = body ? reads : [read, removal];
    setChecking(true);
    const fresh = await Promise.all(shown.map((r) => r.refetch({ cancelRefetch: false })));
    if (press.current !== mine) return;
    setChecking(false);
    if (fresh.some((r) => !r.isSuccess)) return;
    if (fresh.some((r, i) => r.data !== shown[i]?.data)) return setMoved(true);
    correct.mutate(
      { billId, paymentId: payment.id, body },
      {
        onSuccess: () => {
          toast({ title: body ? "Payment saved" : "Payment removed", variant: "success" });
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
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setAmountError(amount > 0 ? "" : "Enter an amount greater than 0.");
    if (!(amount > 0)) return;
    if (!form.paidAt) return setError("Enter the payment date.");
    if (known?.needsSupplier && !form.supplierId) return setError("Choose the supplier.");
    if (Object.keys(typed).length) void save(ask ? { ...typed, amount: ask } : typed);
    else onClose();
  };

  if ([...reads, removal].some(isGone)) return <PaymentGone onClose={onClose} />;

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
            loading={correct.isPending || (checking && !removing)}
            disabled={amount > 0 && !known}
          >
            Save
          </Button>
        </div>
      }
    >
      <form id={FORM} onSubmit={submit} noValidate className="space-y-4">
        <SupplierPaymentFields form={form} onChange={set} amountError={amountError} hideAmount>
          <ImpactLines reads={reads} known={known} changed={changed} />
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
          reads={[read, removal]}
          changed={changed}
          checking={checking}
          isPending={correct.isPending}
          onClose={() => {
            stop();
            setRemoving(false);
          }}
          onConfirm={() => void save(null)}
        />
      )}
    </Modal>
  );
}

/** What the bill will owe, what stays as credit, and which bills owe again because they were paid with it. `known`: the answer for what is typed. */
function ImpactLines({
  reads,
  known,
  changed,
}: {
  reads: Read[];
  known?: BillPaymentImpact | null;
  changed: boolean;
}) {
  const { shown } = useCostDisplay();
  return (
    <div aria-live="polite" className="mt-1.5 space-y-1 text-sm text-navy/70">
      {changed && (
        <p className="font-medium text-navy">
          This payment or its bill changed while this window was open. The window now shows the
          latest, so check it before you go on.
        </p>
      )}
      {shown && typeof known?.owes === "number" && <p>This bill will owe {fmt(known.owes)}.</p>}
      {known && known.creditLeft > 0 && (
        <p>{shown ? fmt(known.creditLeft) : "Part of it"} stays as credit with the supplier.</p>
      )}
      {known?.backOn.map((on, i) => (
        <p key={i}>
          {shown ? `${fmt(on.amount)} of this payment's credit` : "This payment's credit"} paid bill{" "}
          {on.billNumber}. That bill will owe it again.
        </p>
      ))}
      {reads.some((r) => r.isError) && (
        <p>
          Couldn&apos;t check what this changes.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => reads.forEach((r) => void r.refetch({ cancelRefetch: false }))}
          >
            Retry
          </button>
        </p>
      )}
    </div>
  );
}

function RemoveConfirm({
  reads,
  changed,
  checking,
  isPending,
  onClose,
  onConfirm,
}: {
  reads: [Read, Read];
  changed: boolean;
  checking: boolean;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const returnFocus = useReturnFocus();
  const known = reads.some((r) => r.isError) ? null : reads[1].data;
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
          <Button
            variant="danger"
            onClick={onConfirm}
            loading={isPending || checking}
            disabled={!known}
          >
            Remove
          </Button>
        </>
      }
    >
      <ImpactLines reads={reads} known={known} changed={changed} />
    </Modal>
  );
}
