"use client";

import * as React from "react";
import { PriceChips, PriceHistoryButton, lineHistoryHints } from "@/components/PriceHistory";
import { usePriceSummary, type PriceSummaryResponse } from "@/lib/api/price-history";

/**
 * I-214 RF-INV-01: the customer's last prices on a new-invoice line, under Rate. A pure view over the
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

export function InvoiceLinePriceHistory({
  item,
  customer,
  summary,
  locked,
  onUsePrice,
}: {
  item: InvoiceHistoryLine;
  customer: { id: string; businessName: string } | null;
  summary: { data?: PriceSummaryResponse; isSuccess: boolean; isPlaceholderData: boolean };
  locked: boolean;
  onUsePrice: (key: string, price: number) => void;
}) {
  if (!customer || !item.productId || locked) return null;
  const hints = lineHistoryHints(item);
  const entry = summary.data?.[item.productId];
  // Only a settled answer for THIS customer may say "none": never while loading, after a failed read,
  // or on the previous query's placeholder.
  const none = summary.isSuccess && !summary.isPlaceholderData && !(entry?.last3?.length ?? 0);
  return (
    <>
      <PriceHistoryButton
        customerId={customer.id}
        customerName={customer.businessName}
        productId={item.productId}
        productName={item.description}
        unitHint={hints.unitHint}
        packHint={hints.packHint}
        onUsePrice={(price) => onUsePrice(item.key, price)}
        label="History"
      />
      <PriceChips
        entry={entry}
        unitHint={hints.unitHint}
        packHint={hints.packHint}
        onUsePrice={(price) => onUsePrice(item.key, price)}
        showUnit
      />
      {none && (
        <span className="block text-[11px] text-navy/70">No previous sales to this customer</span>
      )}
    </>
  );
}
