"use client";

import * as React from "react";
import { Button, Input, Select, Textarea, useToast } from "@routeflow/ui/web";
import {
  getDuplicateVendorBillError,
  useUpdateVendorBill,
  type DuplicateVendorBillInfo,
  type VendorBill,
} from "@/lib/api/vendor-bills";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { addDaysIso } from "@/lib/invoice-terms";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { BILL_TERMS_OPTIONS, getDaysForBillTerms } from "./bill-line";
import { DuplicateBillBanner } from "./DuplicateBillBanner";

export type BillDetails = Partial<
  Record<"supplierInvoiceNumber" | "termsLabel" | "dueDate" | "notes", string>
>;

/**
 * W-3628: what a received or paid bill still takes, edited in place. Sends only what the person changed.
 * `typed`: what they had already typed on the draft before it was received.
 */
export function BillDetailsForm(props: {
  bill: VendorBill;
  typed: BillDetails;
  onClose: () => void;
}) {
  const { bill, onClose } = props;
  const formBox = React.useRef<HTMLFormElement>(null);
  const updateBill = useUpdateVendorBill();
  const { toast } = useToast();
  // Kept from the moment it opened: a re-read of the bill must not count as the person's change.
  const [opened] = React.useState({
    supplierInvoiceNumber: bill.supplierInvoiceNumber ?? "",
    termsLabel: bill.termsLabel ?? "",
    dueDate: bill.dueDate?.slice(0, 10) ?? "",
    notes: bill.notes ?? "",
  });
  const [form, setForm] = React.useState({ ...opened, ...props.typed });
  const [duplicate, setDuplicate] = React.useState<DuplicateVendorBillInfo | null>(null);
  const set = (patch: BillDetails) => setForm((prev) => ({ ...prev, ...patch }));

  // Terms from a scan or an import may not be in the list: keep them choosable.
  const termsOptions = BILL_TERMS_OPTIONS.some((o) => o.value === opened.termsLabel)
    ? BILL_TERMS_OPTIONS
    : [...BILL_TERMS_OPTIONS, { value: opened.termsLabel, label: opened.termsLabel }];

  const pickTerms = (termsLabel: string) => {
    const days = getDaysForBillTerms(termsLabel);
    const billDate = (bill.billDate ?? bill.createdAt).slice(0, 10);
    set({ termsLabel, ...(days !== null && { dueDate: addDaysIso(billDate, days) }) });
  };

  const save = async (allowDuplicate = false) => {
    if (!formBox.current?.reportValidity()) return; // "Save anyway" too: a half-typed date reads as empty
    const changed: BillDetails = {};
    for (const key of Object.keys(opened) as (keyof typeof opened)[]) {
      if (form[key].trim() !== opened[key].trim()) changed[key] = form[key].trim();
    }
    if (Object.keys(changed).length === 0) return onClose();
    try {
      await updateBill.mutateAsync({
        id: bill.id,
        ...changed,
        ...(allowDuplicate ? { allowDuplicate: true } : {}),
      });
      onClose();
      toast({ title: "Bill updated", variant: "success" });
    } catch (err) {
      const dup = getDuplicateVendorBillError(err);
      if (dup) return setDuplicate(dup.duplicate);
      ownedErrorToast(toast, err, () => ({
        title: `Failed to update ${bill.billNumber}`,
        description: genericToastCopy(err),
        variant: "error",
      }));
    }
  };

  return (
    <form
      ref={formBox}
      className="mb-6 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {duplicate && (
        <DuplicateBillBanner
          duplicate={duplicate}
          disabled={updateBill.isPending}
          invoiceNumber={form.supplierInvoiceNumber}
          actionLabel="Save anyway"
          onCreateAnyway={() => void save(true)}
        />
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Input
          label="Supplier's invoice no."
          autoFocus
          className="h-11"
          value={form.supplierInvoiceNumber}
          onChange={(e) => {
            set({ supplierInvoiceNumber: e.target.value });
            setDuplicate(null);
          }}
        />
        <Select
          label="Terms"
          className="h-11"
          options={termsOptions}
          value={form.termsLabel}
          onChange={(e) => pickTerms(e.target.value)}
        />
        <Input
          label="Due date"
          type="date"
          className="h-11"
          value={form.dueDate}
          onChange={(e) => set({ dueDate: e.target.value })}
        />
      </div>
      <Textarea label="Notes" value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11" loading={updateBill.isPending}>
          Save
        </Button>
        <Button
          type="button"
          variant="secondary"
          className="min-h-11"
          disabled={updateBill.isPending}
          onClick={onClose}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
