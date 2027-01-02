"use client";

import * as React from "react";
import { Card, useToast } from "@routeflow/ui/web";
import type { InvoiceStartMode } from "@routeflow/types";
import { useInvoiceStartMode, useSaveInvoiceStartMode } from "@/lib/api/invoice-start-mode";

const OPTIONS: { value: InvoiceStartMode; label: string; desc: string }[] = [
  {
    value: "chooser",
    label: "Ask each time",
    desc: "You choose each time: Bill an order, New invoice, or Fee or correction.",
  },
  {
    value: "sale",
    label: "Start with a sale",
    desc: "Opens straight on the New invoice form. The other choices are one tap away.",
  },
  {
    value: "invoices_only",
    label: "Invoices only",
    desc: "You work with invoices only. Orders and dispatch are hidden. Nothing is deleted. Open orders stay under Sales, in Past orders.",
  },
];

/**
 * IF-1b: how a new invoice starts for everyone in the business (Settings > Invoicing). A tenant admin's choice, saved
 * on change through PATCH /settings `invoiceStartMode` (SystemConfig `invoices.startMode`, audited like every
 * SystemConfig key). The settings page shows this card to account admins only.
 */
export function InvoiceStartModeCard() {
  const { toast } = useToast();
  const mode = useInvoiceStartMode();
  const save = useSaveInvoiceStartMode();
  const value = save.isPending ? save.variables : (mode.data ?? "chooser");

  return (
    <Card id="invoice-start-mode" title="New invoices">
      <fieldset className="space-y-2" disabled={mode.isLoading || save.isPending}>
        <legend className="mb-1 text-sm text-navy/70">What New invoice opens on</legend>
        {OPTIONS.map((o) => (
          <label
            key={o.value}
            className="flex cursor-pointer items-start gap-3 rounded-lg border border-surface-border p-3"
          >
            <input
              type="radio"
              name="invoice-start-mode"
              value={o.value}
              checked={value === o.value}
              onChange={() =>
                save.mutate(o.value, {
                  onSuccess: () =>
                    toast({ variant: "success", title: "New invoice setting saved" }),
                  onError: () =>
                    toast({ variant: "error", title: "Couldn't save the New invoice setting" }),
                })
              }
              className="mt-1 h-4 w-4"
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-navy">{o.label}</span>
              <span className="block text-xs text-navy/70">{o.desc}</span>
            </span>
          </label>
        ))}
      </fieldset>
    </Card>
  );
}
