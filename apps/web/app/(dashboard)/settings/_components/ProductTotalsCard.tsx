"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import type { ProductTotalsPlace } from "@routeflow/pricing";
import { useInvoiceSettings, useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/** Screens first; the paper ones reach the business's customers, so they sit apart. */
const PLACES: ReadonlyArray<[ProductTotalsPlace, string]> = [
  ["invoices", "Invoices"],
  ["orders", "Orders"],
  ["counter", "Counter"],
];
const PRINTED: ReadonlyArray<[ProductTotalsPlace, string]> = [
  ["invoicePdf", "Invoice (PDF)"],
  ["packingSlip", "Packing slip"],
  ["receipt", "Counter receipt"],
];

/**
 * W-2719: where "Total by product" shows (Settings > Invoicing). Saved on tick through
 * PATCH /settings/invoice, which takes the change from Finance. A tick sends its own place only, so two
 * people never undo each other (W-2799).
 */
export function ProductTotalsCard() {
  const { toast } = useToast();
  const settings = useInvoiceSettings();
  const update = useUpdateInvoiceSettings();
  const saving = update.isPending ? update.variables : undefined;
  const ticked = (place: ProductTotalsPlace) =>
    saving?.productTotalsOn === place ||
    (saving?.productTotalsOff !== place && !!settings.data?.productTotalsPlaces?.includes(place));

  const tick = (place: ProductTotalsPlace, on: boolean) => {
    if (update.isPending) return;
    update.mutate(on ? { productTotalsOn: place } : { productTotalsOff: place }, {
      onSuccess: () => toast({ variant: "success", title: "Total by product saved" }),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: "Couldn't save Total by product",
        })),
    });
  };

  const box = ([place, label]: [ProductTotalsPlace, string]) => (
    <label key={place} className="flex min-h-[44px] items-center gap-3 text-sm text-navy">
      <input
        type="checkbox"
        checked={ticked(place)}
        aria-disabled={update.isPending} // not `disabled`: that drops the keyboard focus
        onChange={(e) => tick(place, e.target.checked)}
        className="h-4 w-4 rounded border-surface-border aria-disabled:opacity-60"
      />
      {label}
    </label>
  );

  return (
    <SettingsCardLoadState
      id="product-totals"
      title="Total by product"
      // only a failed first read hides the boxes; a later one keeps what was read
      query={{ ...settings, isError: settings.isLoadingError }}
      ready={!!settings.data}
      failedText="Couldn't load the Total by product setting."
    >
      <p className="text-xs text-navy/70">Adds up every flavor of a product under the lines.</p>
      <fieldset>
        <legend className="mt-3 text-sm font-medium text-navy">Show it on</legend>
        {PLACES.map(box)}
      </fieldset>
      <fieldset aria-describedby="product-totals-printed-note" className="mt-3">
        <legend className="text-sm font-medium text-navy">Printed</legend>
        <p id="product-totals-printed-note" className="text-xs text-navy/70">
          Your customers see these. Older invoice PDFs show the list too when downloaded, printed or
          sent again.
        </p>
        {PRINTED.map(box)}
      </fieldset>
    </SettingsCardLoadState>
  );
}
