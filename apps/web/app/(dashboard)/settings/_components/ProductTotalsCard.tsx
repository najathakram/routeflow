"use client";

import * as React from "react";
import { Card, useToast } from "@routeflow/ui/web";
import { DEFAULT_PRODUCT_TOTALS_PLACES, type ProductTotalsPlace } from "@routeflow/pricing";
import { useInvoiceSettings, useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { ownedErrorToast } from "@/lib/read-only-refusal";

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
 * PATCH /settings/invoice, which takes the change from Finance.
 */
export function ProductTotalsCard() {
  const { toast } = useToast();
  const settings = useInvoiceSettings();
  const update = useUpdateInvoiceSettings();
  const saved = (update.isPending ? update.variables : settings.data)?.productTotalsPlaces;
  const places = (saved ?? DEFAULT_PRODUCT_TOTALS_PLACES) as ProductTotalsPlace[];
  // an unread setting is not the default: ticking then would overwrite the saved list
  const locked = !settings.data || update.isPending;

  const tick = (place: ProductTotalsPlace, on: boolean) =>
    update.mutate(
      { productTotalsPlaces: on ? [...places, place] : places.filter((p) => p !== place) },
      {
        onSuccess: () => toast({ variant: "success", title: "Total by product saved" }),
        onError: (err) =>
          ownedErrorToast(toast, err, () => ({
            variant: "error",
            title: "Couldn't save Total by product",
          })),
      },
    );

  const box = ([place, label]: [ProductTotalsPlace, string]) => (
    <label key={place} className="flex min-h-[44px] items-center gap-3 text-sm text-navy">
      <input
        type="checkbox"
        checked={places.includes(place)}
        disabled={locked}
        onChange={(e) => tick(place, e.target.checked)}
        className="h-4 w-4 rounded border-surface-border"
      />
      {label}
    </label>
  );

  return (
    <Card id="product-totals" title="Total by product">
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
    </Card>
  );
}
