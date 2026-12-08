"use client";

import * as React from "react";
import { MarginHint } from "@/components/MarginHint";
import { PriceChips, PriceHistoryButton, lineHistoryHints } from "@/components/PriceHistory";
import { usePriceSummary, type PriceSummaryResponse } from "@/lib/api/price-history";

/**
 * I-214 RF-INV-01 / W-1870: the shared price aids of an invoice line (new today, the edit page next), under Rate. A pure view over the
 * form's ONE batched `price-summary` request plus the shared popover button (which keeps its own
 * auto-fetch budget). A history price is written only by `onUsePrice` on a tap, which the page wires to
 * the same typed-price path as typing; nothing here ever writes a price on its own.
 *
 * Renders a fragment: the button's parent must be the Rate cell itself, because the popover scopes
 * Alt+H and the focus return to that element (PriceHistoryButton).
 */

/** The one batched summary request for every product line of the form (re-keyed per customer). */
export function useInvoiceLineSummary(
  customerId: string | null | undefined,
  items: readonly { productId?: string | null }[],
) {
  return usePriceSummary(
    customerId,
    items.map((i) => i.productId),
  );
}

export interface InvoiceHistoryLine {
  key: string;
  productId?: string | null;
  description: string;
  unitLabel?: string | null;
  unitsPerBox?: number | null;
  unit?: string | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A server `lastDay` ("YYYY-MM-DD", the tenant-zone day) as "Sep 26"; a year other than this one adds it ("Dec 31, 2025").
 * Built from the parts, never through `new Date(string)`, so no time zone can move the day. Anything else is null.
 */
export function formatLastDay(
  day: string | null | undefined,
  now: Date = new Date(),
): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const date = Number(m[3]);
  if (month < 1 || month > 12 || date < 1 || date > 31) return null;
  const base = `${MONTHS[month - 1]} ${date}`;
  return year === now.getFullYear() ? base : `${base}, ${year}`;
}

/** The query state the page hands in (one batched read for every line; `usePriceSummary`'s result fits). */
export interface InvoiceSummaryState {
  data?: PriceSummaryResponse;
  isSuccess: boolean;
  isPlaceholderData: boolean;
  isError?: boolean;
  refetch?: () => unknown;
}

/** A line the price came from the customer's last sale (W-1870): what the source line says and what "Back to" restores. */
export interface InvoiceStartedLine {
  /** The remembered row's tenant-zone day, when the server gave one. */
  lastDay: string | null;
  /** The price the line would have had without the start. */
  tierPrice: number;
  /** The pack word the price is per ("case"), as the line shows its unit. */
  packWord: string | null;
}

export function InvoiceLineAids({
  item,
  customer,
  summary,
  locked,
  onUsePrice,
  started,
  onBackToTier,
  excludeInvoiceId,
}: {
  item: InvoiceHistoryLine;
  customer: { id: string; businessName: string } | null;
  summary: InvoiceSummaryState;
  locked: boolean;
  onUsePrice: (key: string, price: number) => void;
  started?: InvoiceStartedLine | null;
  /** The typed-price path of the page: "Back to $tier" is a price change like any other. */
  onBackToTier?: (key: string, price: number) => void;
  /** The invoice being edited (the edit page): history leaves out that invoice and its order. */
  excludeInvoiceId?: string | null;
}) {
  if (!customer || !item.productId || locked) return null;
  const hints = lineHistoryHints(item);
  const entry = summary.data?.[item.productId];
  // Only a settled answer for THIS customer may say "none": never while loading, after a failed read,
  // or on the previous query's placeholder.
  const settled = summary.isSuccess && !summary.isPlaceholderData;
  const failed = !!summary.isError && !summary.isSuccess;
  const loading = !settled && !failed;
  const none = settled && !(entry?.last3?.length ?? 0);
  const day = started ? formatLastDay(started.lastDay) : null;
  return (
    <>
      {started && (
        <span data-testid="price-source" className="mt-0.5 block text-[11px] text-navy/70">
          Last price{day ? ` · ${day}` : ""}
          {started.packWord ? ` · per ${started.packWord}` : ""}{" "}
          <s className="text-navy/50">${started.tierPrice.toFixed(2)}</s>{" "}
          <button
            type="button"
            onClick={() => onBackToTier?.(item.key, started.tierPrice)}
            className="min-h-11 rounded px-1 text-brand-700 underline underline-offset-2 sm:min-h-0"
          >
            Back to ${started.tierPrice.toFixed(2)}
          </button>
        </span>
      )}
      <PriceHistoryButton
        customerId={customer.id}
        customerName={customer.businessName}
        productId={item.productId}
        productName={item.description}
        unitHint={hints.unitHint}
        packHint={hints.packHint}
        onUsePrice={(price) => onUsePrice(item.key, price)}
        label="History"
        excludeInvoiceId={excludeInvoiceId}
      />
      <PriceChips
        entry={entry}
        unitHint={hints.unitHint}
        packHint={hints.packHint}
        onUsePrice={(price) => onUsePrice(item.key, price)}
        showUnit
        labelNewest
      />
      {none && (
        <span className="block text-[11px] text-navy/70">No previous sales to this customer</span>
      )}
      {loading && (
        <span role="status" className="block text-[11px] text-navy/50">
          Checking past prices…
        </span>
      )}
      {failed && (
        <span className="block text-[11px] text-danger">
          Couldn&apos;t load past prices.{" "}
          <button
            type="button"
            onClick={() => void summary.refetch?.()}
            className="min-h-11 rounded px-1 underline underline-offset-2 sm:min-h-0"
          >
            Try again
          </button>
        </span>
      )}
    </>
  );
}

/**
 * The live cost and margin under a line's price (the negotiation floor). `onDemand` puts the cost text behind the eye
 * (W-1870: "if they want to check"); the below-floor warning and its actions always show, the floor being a selling price.
 */
export function InvoiceLineCost({
  item,
  floor,
  acked,
  onSetToFloor,
  onSellAnyway,
  onDemand,
}: {
  item: {
    key: string;
    productId?: string | null;
    unitPrice: number;
    avgCost?: number | null;
    unitsPerBox?: number | null;
  };
  floor: number;
  acked: boolean;
  onSetToFloor: (key: string, price: number) => void;
  onSellAnyway: (key: string) => void;
  onDemand?: boolean;
}) {
  const [shown, setShown] = React.useState(false);
  if (!item.productId) return null;
  return (
    <div className="mt-0.5 max-md:[&_button]:min-h-11">
      <MarginHint
        unitPrice={item.unitPrice}
        unitCost={item.avgCost}
        unitsPerBox={item.unitsPerBox}
        productId={item.productId}
        floor={floor}
        acked={acked}
        onSetToFloor={(fp) => onSetToFloor(item.key, fp)}
        onSellAnyway={() => onSellAnyway(item.key)}
        {...(onDemand ? { concealed: !shown, onToggleConcealed: () => setShown((v) => !v) } : {})}
      />
    </div>
  );
}
