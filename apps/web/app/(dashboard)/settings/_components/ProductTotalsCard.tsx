"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { lineNameKey, type ProductLine, type ProductTotalsPlace } from "@routeflow/pricing";
import {
  useInvoiceSettings,
  useUpdateInvoiceSettings,
  type InvoiceSettingsUpdate,
} from "@/lib/api/invoices";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { genericToastCopy, LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { ProductLinesPicker } from "./ProductLinesPicker";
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

/** The sent lines that met products the card didn't show there: somebody saved the name meanwhile (W-2719). */
const metLines = (sent: ProductLine[] = [], ...lists: Array<ProductLine[] | undefined>) =>
  sent.flatMap(({ name, products }) => {
    const [shown, before, saved] = lists.map(
      (lines) => lines?.find((l) => lineNameKey(l.name) === lineNameKey(name))?.products ?? [],
    );
    const mine = products.filter((p) => saved.includes(p) && !before.includes(p));
    const isMet = saved.some((p) => !products.includes(p) && !shown.includes(p));
    return mine.length && isMet ? [{ name, products: mine }] : [];
  });

/** The last product line message. Kept outside the card: its Undo stays open after the page is left. */
let lastLines = "";

/**
 * W-2719: where "Total by product" shows (Settings > Invoicing). Saved on tick through
 * PATCH /settings/invoice, which takes the change from Finance. A tick sends its own place only, so two
 * people never undo each other (W-2799).
 */
export function ProductTotalsCard() {
  const { toast, dismiss } = useToast();
  const settings = useInvoiceSettings();
  const update = useUpdateInvoiceSettings({ localErrorToast: outcomeUnknown });
  const saving = update.isPending ? update.variables : undefined;
  const ticked = (place: ProductTotalsPlace) =>
    saving?.productTotalsOn === place ||
    (saving?.productTotalsOff !== place && !!settings.data?.productTotalsPlaces?.includes(place));

  const save = (
    change: InvoiceSettingsUpdate,
    what = "Total by product",
    done?: (before: ProductLine[]) => void,
    undo?: { title?: string; change: InvoiceSettingsUpdate },
  ) => {
    if (update.isPending) return;
    update.mutate(change, {
      onSuccess: ({ productLines }, _change, before) => {
        done?.(before ?? []);
        const shown = settings.data?.productLines;
        const met = metLines(change.productLinesOn, shown, before, productLines);
        const title = met.length
          ? `${met.map((l) => l.name).join(", ")} ${met.length > 1 ? "were already there: one total each" : "was already there: one total"} now`
          : undo?.title;
        const back = undo?.change ?? { productLinesOff: met.flatMap((l) => l.products) };
        const id = toast({
          variant: "success",
          title: title ?? `${what} saved`,
          ...(title && {
            duration: LONG_TOAST_MS,
            action: { label: "Undo", onClick: () => save(back, what, undefined, { change }) },
          }),
        });
        if (what !== "Product lines") return;
        dismiss(lastLines); // its Undo could join what this change took apart
        lastLines = id;
      },
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: `Couldn't save ${what}`,
          description: outcomeUnknown(err)
            ? what === "Product lines" // a refresh would lose the ticks and names
              ? "This may not have been saved. Your ticks and names are still here. Press Find product lines to see what was saved, then try again."
              : genericToastCopy(err)
            : undefined,
        })),
    });
  };

  const box = (label: string, on: boolean, tick: (on: boolean) => void, note?: string) => (
    <label key={label} className="flex min-h-[44px] items-center gap-3 text-sm text-navy">
      <input
        type="checkbox"
        checked={on}
        aria-disabled={update.isPending} // not `disabled`: that drops the keyboard focus
        onChange={(e) => !update.isPending && tick(e.target.checked)}
        className="h-4 w-4 shrink-0 rounded border-surface-border aria-disabled:opacity-60"
      />
      <span className="min-w-0 break-words">
        {label}
        {note && <span className="block text-xs text-navy/70"> {note}</span>}
      </span>
    </label>
  );
  const placeBox = ([place, label]: [ProductTotalsPlace, string]) =>
    box(label, ticked(place), (on) =>
      save(on ? { productTotalsOn: place } : { productTotalsOff: place }),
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
        {PLACES.map(placeBox)}
      </fieldset>
      <fieldset aria-describedby="product-totals-printed-note" className="mt-3">
        <legend className="text-sm font-medium text-navy">Printed</legend>
        <p id="product-totals-printed-note" className="text-xs text-navy/70">
          Your customers see these. Older invoice PDFs show the list too when downloaded, printed or
          sent again.
        </p>
        {PRINTED.map(placeBox)}
      </fieldset>
      <ProductLinesPicker
        picked={settings.data?.productLines ?? []}
        readPicked={settings.refetch}
        saving={saving}
        save={save}
        box={box}
      />
    </SettingsCardLoadState>
  );
}
