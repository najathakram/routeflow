import * as React from "react";
import Link from "next/link";
import { INVOICE_TEMPLATE_SECTIONS, templateLabel } from "@routeflow/types";
import { BRAND } from "@routeflow/types/brand";
import { Card, useToast } from "@routeflow/ui/web";
import type { InvoiceSettings } from "@/lib/api/invoices";
import { isReadOnlyRefusal } from "@/lib/read-only-refusal";
import { InvoiceLayoutPreview } from "./InvoiceLayoutPreview";

type LayoutKey =
  | "hideOriginalPrice"
  | "hideBarcodes"
  | "hidePerPiece"
  | "hideAmountPaid"
  | "hideBalanceDue"
  | "showAccountBalance";
type LayoutSettings = Pick<InvoiceSettings, LayoutKey | "accountBalanceMode">;

interface MutateOptions {
  onSuccess: () => void;
  onError: (err: unknown) => void;
}

interface Props {
  /** The stored values (undefined fields read as shown). */
  settings: LayoutSettings | undefined;
  /** The PATCH body in flight, so the preview shows a flip before the save returns. */
  pending: Partial<InvoiceSettings> | undefined;
  onToggle: (body: Partial<InvoiceSettings>, options: MutateOptions) => void;
  disabled: boolean;
}

/** A hide* key is on when absent (the box shows its inverse); the one show* key (SA-1197) is off when absent. */
const isShowKey = (key: LayoutKey) => key.startsWith("show");

/** The save toast's sentence per switch; the label and help come from the section list. */
const DONE: Record<LayoutKey, string> = {
  hideOriginalPrice: "Original price display updated successfully.",
  hideBarcodes: "Barcode display updated.",
  hidePerPiece: "Per piece column updated.",
  hideAmountPaid: "Amount paid display updated.",
  hideBalanceDue: "Balance due display updated.",
  showAccountBalance: "Open balance display updated.",
};

/** W-1486 PR-1: every locked, switch and link section, in the template list's order (pending and text rows wait). */
const SECTIONS = INVOICE_TEMPLATE_SECTIONS.filter(
  (s) => s.control.kind === "locked" || s.control.kind === "switch" || s.control.kind === "link",
);

const ROW_CLASS =
  "flex flex-wrap items-center gap-4 rounded-lg border border-surface-border bg-surface-raised p-4";

export function InvoiceLayoutCard({ settings, pending, onToggle, disabled }: Props) {
  const { toast } = useToast();

  const handleChange = (key: LayoutKey, doneDescription: string, checked: boolean) => {
    onToggle(
      { [key]: isShowKey(key) ? checked : !checked },
      {
        onSuccess: () =>
          toast({
            title: "Invoice settings saved",
            description: doneDescription,
            variant: "success",
          }),
        onError: (err) =>
          isReadOnlyRefusal(err) ||
          toast({
            title: "Failed to save",
            description: "Could not update invoice settings.",
            variant: "error",
          }),
      },
    );
  };

  const shown = { ...settings, ...pending };

  // IF-4b: the block's second form. Absent = owed; only an exact "account" reads checked.
  const handleModeChange = (checked: boolean) => {
    onToggle(
      { accountBalanceMode: checked ? "account" : "owed" },
      {
        onSuccess: () =>
          toast({
            title: "Invoice settings saved",
            description: "Open balance display updated.",
            variant: "success",
          }),
        onError: (err) =>
          isReadOnlyRefusal(err) ||
          toast({
            title: "Failed to save",
            description: "Could not update invoice settings.",
            variant: "error",
          }),
      },
    );
  };

  return (
    <Card title="Invoice layout">
      <div className="space-y-4">
        <p className="text-sm text-navy/70">
          Choose what prints on your invoices. The counter&apos;s Print invoice prints the PDF.
        </p>
        <div className="grid gap-5 md:grid-cols-2">
          <div className="space-y-4">
            {SECTIONS.map((sec) => {
              const c = sec.control;
              const label = templateLabel(sec.label, BRAND.name);
              const key = c.kind === "switch" ? (c.field as LayoutKey) : undefined;
              return (
                <div
                  key={sec.id}
                  data-testid="template-row"
                  data-section={sec.id}
                  className={ROW_CLASS}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-sm font-semibold text-navy">{label}</p>
                    {sec.help ? <p className="text-xs text-navy/70">{sec.help}</p> : null}
                    {c.kind === "locked" ? (
                      <p className="text-xs font-medium text-navy/60">Always printed</p>
                    ) : null}
                    {c.kind === "link" ? (
                      <Link href={c.href} className="text-xs font-medium text-brand underline">
                        {c.linkLabel}
                      </Link>
                    ) : null}
                  </div>
                  {c.kind === "locked" ? (
                    <input
                      type="checkbox"
                      aria-label={label}
                      checked
                      disabled
                      readOnly
                      className="h-4 w-4 shrink-0 rounded border-surface-border"
                    />
                  ) : key ? (
                    <label className="inline-flex shrink-0 cursor-pointer items-center">
                      <input
                        type="checkbox"
                        aria-label={label}
                        checked={isShowKey(key) ? !!shown?.[key] : !shown?.[key]}
                        onChange={(e) => handleChange(key, DONE[key], e.target.checked)}
                        disabled={disabled}
                        className="h-4 w-4 rounded border-surface-border"
                      />
                    </label>
                  ) : null}
                </div>
              );
            })}
            {shown.showAccountBalance ? (
              <div className="flex items-center gap-4 rounded-lg border border-surface-border bg-surface-raised p-4">
                <div className="flex-1 space-y-1">
                  <p className="text-sm font-semibold text-navy">
                    Show credit available and balance after credit
                  </p>
                  <p className="text-xs text-navy/70">
                    Adds the customer&apos;s credit and the balance after it, the same figures as
                    the account statement. The block then prints even when nothing else is owed.
                  </p>
                </div>
                <label className="inline-flex shrink-0 cursor-pointer items-center">
                  <input
                    type="checkbox"
                    aria-label="Show credit available and balance after credit"
                    checked={shown.accountBalanceMode === "account"}
                    onChange={(e) => handleModeChange(e.target.checked)}
                    disabled={disabled}
                    className="h-4 w-4 rounded border-surface-border"
                  />
                </label>
              </div>
            ) : null}
          </div>
          <InvoiceLayoutPreview layout={shown} />
        </div>
      </div>
    </Card>
  );
}
