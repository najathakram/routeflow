"use client";

import * as React from "react";
import { amountOverPriceText, resolveAmountOff, roundMoney } from "@routeflow/pricing";
import { cn } from "@routeflow/ui/web";
import { MarginHint } from "@/components/MarginHint";
import { MoneyInput } from "@/components/MoneyInput";
import { PriceHistoryButton } from "@/components/PriceHistory";
import { PriceReason } from "@/components/PriceReason";
import { farFromListText } from "@/lib/far-from-list";
import { priceFieldLabel } from "@/lib/product-unit-label";
import { EDIT_CONTROL_H } from "./edit-line-controls";

// ─── Per-line price / discount editor ────────────────────────────
// Single source of truth is the line's `unitPrice`. The "$ off / unit" field is a
// lens over `basePrice - unitPrice`; both inputs resolve to one net unit price,
// which is what the server stores (net unitPrice + originalPrice strikethrough).
export function PriceEditRow({
  basePrice,
  listReference,
  unitPrice,
  overrideReason,
  showReason,
  ownPrice,
  onPriceChange,
  onAmountOffRefused,
  refusedOff,
  onReasonChange,
  unitCost,
  unitsPerBox,
  floor,
  history,
  unitWord,
}: {
  basePrice: number;
  /** B1423: what the far-from-list note compares with, the catalog list price in the line's sold unit. `basePrice` is
   *  NOT that (it is the customer's tier price on a line added here). Null or absent: no note. */
  listReference?: number | null;
  unitPrice: number;
  overrideReason?: string;
  /** W-2854: this line carries a staff price or a stored reason, so it offers one. */
  showReason?: boolean;
  /** SA-1069 U-2, REQUIRED so the compiler finds every site: the word this price is quoted per ("Case"). */
  unitWord: string;
  /** The customer's own price the line started at, where `basePrice` is list: an emptied price box goes back to it. */
  ownPrice?: number;
  /** `done`: set by a press (the history, the floor), so there is no box to leave. */
  onPriceChange: (netPrice: number, done?: boolean) => void;
  /** W-1764, REQUIRED so there is no fallback that writes a price: the typed amount off was above the price. The
   *  caller puts the line back to its pre-edit price and keeps the figure as `refusedOff`. */
  onAmountOffRefused: (typedOff: number) => void;
  /** W-1764: the refused amount off, kept in the field with the sentence under it until a price write ends it. */
  refusedOff?: number;
  onReasonChange: (reason: string) => void;
  unitCost?: number | null;
  unitsPerBox?: number | null;
  floor?: number;
  /** Customer price-history popover for this line (omitted when there is no customer/product). */
  history?: {
    customerId?: string | null;
    customerName?: string | null;
    productId?: string | null;
    productName: string;
    unitHint?: string | null;
    packHint?: number | null;
    /** The order being edited: its own lines are not shown as history (hunt2 F6). */
    excludeOrderId?: string | null;
  };
}) {
  // "Sell anyway" acknowledges a below-floor price for this session; the override
  // is logged via overrideReason so reports can isolate below-floor sales.
  const [floorAcked, setFloorAcked] = React.useState(false);
  // Cost eye — cost/margin hidden by default; per-row reveal, never persisted.
  const [costRevealed, setCostRevealed] = React.useState(false);

  // Price ↔ $-off lens on MoneyInput: each field keeps its own draft while
  // focused (typing is never reformatted — the old toFixed(2) echo effect here
  // was the "type 2.50, get 2.05" bug); the unfocused sibling re-syncs from
  // the parent's unitPrice.
  const offValue = unitPrice < basePrice ? roundMoney(basePrice - unitPrice) : null;

  const commitPrice = (v: number | null, done?: boolean) => {
    if (v == null) {
      onPriceChange(ownPrice ?? basePrice); // empty → clear override
      return;
    }
    onPriceChange(roundMoney(Math.max(0, v)), done);
  };

  const commitOff = (v: number | null) => {
    if (v == null || v <= 0) {
      onPriceChange(basePrice); // no discount → back to list price
      return;
    }
    const r = resolveAmountOff(v, basePrice);
    if (r.ok) onPriceChange(r.unitPrice);
    else onAmountOffRefused(v);
  };
  const refusal = refusedOff != null ? resolveAmountOff(refusedOff, basePrice) : null;
  const refusalText =
    refusal && !refusal.ok && refusal.refused === "AMOUNT_OVER_PRICE"
      ? amountOverPriceText(refusal.max)
      : null;
  const refusalId = React.useId();
  /** A box's name for a screen reader: every line has the same two. */
  const named = (box: string) => [box, history?.productName].filter(Boolean).join(", ");

  const overridden = Math.abs(unitPrice - basePrice) > 0.0001;
  const isUpsell = unitPrice > basePrice + 0.0001;
  // F14: under half or over twice the list price is far more often a slip (3.00 typed into a $6.99 line) than a deal.
  // Display only - nothing blocks.
  const farFromList = farFromListText(unitPrice, listReference ?? 0);

  return (
    // r4 Q29: the 44px indent (the product-name column) is sm and up; on a phone every row of the card starts at one edge.
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs sm:ml-11">
      <label className="flex items-center gap-1.5 text-navy/70">
        <span>{priceFieldLabel(unitWord)}</span>
        <span
          className={cn(
            EDIT_CONTROL_H,
            "flex items-center rounded border border-surface-border bg-white px-1.5 focus-within:ring-1 focus-within:ring-brand-500",
          )}
        >
          <span className="text-navy/40">$</span>
          <MoneyInput
            value={unitPrice}
            onChange={(v) => commitPrice(v)}
            aria-label={named(priceFieldLabel(unitWord))}
            className="h-full w-16 rounded-none border-0 bg-transparent px-0 py-0 text-right text-sm focus:ring-0"
          />
        </span>
        {/* "Use this price" is the SAME path as typing: commitPrice -> onPriceChange (the reason
            and margin-floor rules key off the price that results). */}
        {history && <PriceHistoryButton {...history} onUsePrice={(p) => commitPrice(p, true)} />}
      </label>
      {farFromList && (
        <span data-testid="price-far-from-list" className="text-amber-700">
          {farFromList}
        </span>
      )}
      <label className="flex items-center gap-1.5 text-navy/70">
        <span>$ off / unit</span>
        <span
          className={cn(
            EDIT_CONTROL_H,
            "flex items-center rounded border border-surface-border bg-white px-1.5 focus-within:ring-1 focus-within:ring-brand-500",
          )}
        >
          <span className="text-navy/40">−$</span>
          <MoneyInput
            value={refusedOff ?? offValue}
            onChange={commitOff}
            aria-label={named("$ off / unit")}
            placeholder="0.00"
            aria-invalid={refusalText ? true : undefined}
            aria-describedby={refusalText ? refusalId : undefined}
            className="h-full w-14 rounded-none border-0 bg-transparent px-0 py-0 text-right text-sm placeholder:text-navy/40 focus:ring-0"
          />
        </span>
      </label>
      {refusalText ? (
        <span id={refusalId} role="alert" className="basis-full text-danger">
          {refusalText}
        </span>
      ) : null}
      {overridden &&
        (isUpsell ? (
          // Upsell: green "+$X" instead of a struck-through "was" (which would
          // read as a discount). The base is hidden from the customer server-side.
          <span className="font-medium text-emerald-700">
            Upsell +${(unitPrice - basePrice).toFixed(2)}
          </span>
        ) : (
          <span className="text-ink-500">
            was <span className="strike">${basePrice.toFixed(2)}</span>
          </span>
        ))}
      {showReason && (
        <PriceReason
          value={overrideReason}
          onChange={onReasonChange}
          productName={history?.productName}
        />
      )}
      {/* Live cost & margin — the negotiation floor (pos-cost-roles-spec §1) */}
      {floor != null && (
        <div className="basis-full">
          <MarginHint
            unitPrice={unitPrice}
            unitCost={unitCost}
            unitsPerBox={unitsPerBox}
            floor={floor}
            acked={floorAcked}
            onSetToFloor={(floorPrice) => onPriceChange(floorPrice, true)}
            onSellAnyway={() => {
              setFloorAcked(true);
              if (!overrideReason) onReasonChange("Below margin floor - approved");
            }}
            concealed={!costRevealed}
            onToggleConcealed={() => setCostRevealed((v) => !v)}
          />
        </div>
      )}
    </div>
  );
}
