"use client";

import * as React from "react";
import { Button, Input, Modal, useToast } from "@routeflow/ui/web";
import { addressLines, addressText } from "@routeflow/pricing";
import { useSaveInvoiceAddress, type Invoice } from "@/lib/api/invoices";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import { ownedErrorToast } from "@/lib/read-only-refusal";

type Props = { invoice: Invoice; kind: "billTo" | "shipTo" };
const NAMES = { billTo: "bill-to address", shipTo: "ship-to address" };
const BLANK = { line1: "", line2: "", city: "", state: "", zip: "" };
const OTHER = -1;
const NONE = -2;
const takesGoods = (a: { addressType?: string | null }) =>
  /^\s*(shipping|delivery)\s*$/i.test(a.addressType ?? "");

/** W-3703: one address of the invoice, and for whoever may edit it the button to change it, on any status. */
export function InvoiceAddress({
  mayEdit = true,
  title,
  ...props
}: Props & { mayEdit?: boolean; title?: string }) {
  const { invoice, kind } = props;
  const { readOnly } = useReadOnlyGate();
  const [open, setOpen] = React.useState(false);
  const button = React.useRef<HTMLButtonElement>(null);
  const editable = mayEdit && !!invoice.addressesEditable && !readOnly;
  const lines = addressLines(invoice[kind]);
  if (!lines.length && !editable) return null;
  const action = `${lines.length ? "Change" : "Add"} ${NAMES[kind]}`;
  return (
    <div className="mt-1 text-sm text-navy/70">
      {title && lines.length > 0 && <p className="eyebrow-label mb-1.5 mt-4">{title}</p>}
      {lines.map((line, i) => (
        <p key={i} className="break-words">
          {line}
        </p>
      ))}
      {editable && (
        <button
          ref={button}
          type="button"
          className="text-xs font-medium text-brand-700 underline max-sm:min-h-11 print:hidden"
          onClick={() => setOpen(true)}
        >
          {action}
        </button>
      )}
      {open && (
        <AddressDialog
          {...props}
          title={action}
          onClose={() => setOpen(false)}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            button.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function AddressDialog({
  invoice,
  kind,
  title,
  onClose,
  onCloseAutoFocus,
}: Props & { title: string; onClose: () => void; onCloseAutoFocus: (e: Event) => void }) {
  const { toast } = useToast();
  const save = useSaveInvoiceAddress();
  const shown = addressText(invoice[kind]);
  // two saved addresses that read the same are one choice; for a ship-to the shipping ones come first
  const saved = (invoice.customer?.addresses ?? [])
    .filter((a, i, all) => a.line1 && all.findIndex((b) => addressText(b) === addressText(a)) === i)
    .sort((a, b) => (kind === "shipTo" ? Number(takesGoods(b)) - Number(takesGoods(a)) : 0));
  const [pick, setPick] = React.useState(() =>
    shown ? saved.findIndex((a) => addressText(a) === shown) : Math.min(0, saved.length - 1),
  ); // none: OTHER
  const [typed, setTyped] = React.useState(() => ({
    ...BLANK,
    ...(pick === OTHER ? invoice[kind] : null),
  }));
  const field = (key: keyof typeof BLANK, label: string) => (
    <Input
      label={label}
      value={typed[key] ?? ""}
      onChange={(e) => setTyped((was) => ({ ...was, [key]: e.target.value }))}
      {...(key === "line1" ? { required: true, pattern: ".*\\S.*" } : {})}
    />
  );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const { line1, line2, city, state, zip } = saved[pick] ?? typed;
    const address = { line1, line2: line2 ?? "", city, state, zip };
    save.mutate(
      { id: invoice.id, [kind]: pick === NONE ? null : address },
      {
        onSuccess: onClose,
        onError: (err) =>
          ownedErrorToast(toast, err, () => ({
            title: "Address not changed",
            description: genericToastCopy(err, "Couldn't save the address. Try again."),
            variant: "error",
          })),
      },
    );
  };

  const removable = kind === "shipTo" && !!shown;
  const choice = (at: number, label: React.ReactNode) => (
    <label key={at} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-navy">
      <input type="radio" name="address" checked={pick === at} onChange={() => setPick(at)} />
      <span className="min-w-0 break-words">{label}</span>
    </label>
  );
  return (
    <Modal
      open
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      onInteractOutside={(e) => pick === OTHER && e.preventDefault()} // keeps what was typed
      title={title}
      description={`Changes invoice ${invoice.invoiceNumber} only. The customer's saved addresses stay as they are.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="invoice-address-form" loading={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form id="invoice-address-form" onSubmit={submit} className="space-y-3">
        {(saved.length > 0 || removable) && (
          <fieldset>
            <legend className="sr-only">Address</legend>
            {saved.map((a, i) =>
              choice(i, a.label ? `${a.label}: ${addressText(a)}` : addressText(a)),
            )}
            {choice(OTHER, "Another address")}
            {removable && choice(NONE, "No ship-to address")}
          </fieldset>
        )}
        {pick === OTHER && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {field("line1", "Street")}
            {field("line2", "Apartment, suite (optional)")}
            {field("city", "City")}
            {field("state", "State")}
            {field("zip", "ZIP code")}
          </div>
        )}
      </form>
    </Modal>
  );
}
