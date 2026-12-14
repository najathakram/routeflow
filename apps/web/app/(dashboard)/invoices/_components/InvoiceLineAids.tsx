"use client";

import * as React from "react";
import { History } from "lucide-react";
import { formatDayLabel, useIsoDayLabel } from "@/lib/day-label";
import { MarginHint } from "@/components/MarginHint";
import { PriceHistoryButton, lineHistoryHints, usableChipRows } from "@/components/PriceHistory";
import { isAboveListLine } from "@routeflow/pricing";
import { avgCostText } from "@/components/CostPerBox";
import {
  useAutoFetchSlot,
  usePriceSummary,
  type PriceSummaryResponse,
} from "@/lib/api/price-history";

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

/** The server `lastDay` as "Sep 26" (the one shared day formatter, also used by the chips). */
export const formatLastDay = formatDayLabel;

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

/** The aid targets: 44px on a phone (W-1870 PR-9), the 1440 row keeps its compact height. */
const AID_TARGET = "min-h-11 max-md:min-w-11 lg:min-h-0";
const fmtMoney = (n: number) => "$" + n.toFixed(2);

export function InvoiceLineAids({
  item,
  customer,
  summary,
  locked,
  onUsePrice,
  started,
  onBackToTier,
  excludeInvoiceId,
  scopeSelector,
  avgCost,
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
  /** The Rate cell, when the aids sit in a row of their own beside it (New sale below md): Alt+H listens there. */
  scopeSelector?: string;
  /**
   * W-1887: the Avg. cost column is a 2xl-only column; below it the same figure shows here as a quiet line (md up; below md
   * the stacked card carries the field). Display only: the value and its format are the column's.
   */
  avgCost?: { value?: number | null; unitsPerBox?: number | null };
}) {
  // The Avg. cost line stands wherever the 2xl column would show its figure: with no customer yet, no product, or a
  // locked line the history aids are gone but the figure stays (it is not a history aid).
  const fmtDate = useIsoDayLabel();
  // The line's fetch slot is held for as long as the aids are live, so the chip going away (no past sales) never frees
  // its slot for a later line: the mount-time budget stays what it was (AUTO_FETCH_BUDGET).
  useAutoFetchSlot(locked ? null : customer?.id, item.productId);
  const avgLine = avgCost ? (
    <span
      data-testid="avg-cost-line"
      className="hidden text-[11px] text-navy/60 md:block 2xl:hidden"
    >
      Avg cost {avgCostText(avgCost.value, avgCost.unitsPerBox)}
    </span>
  ) : null;
  if (!customer || !item.productId || locked) return avgLine;
  const hints = lineHistoryHints(item);
  const entry = summary.data?.[item.productId];
  // Only a settled answer for THIS customer may say "none": never while loading, after a failed read,
  // or on the previous query's placeholder.
  const settled = summary.isSuccess && !summary.isPlaceholderData;
  const failed = !!summary.isError && !summary.isSuccess;
  const newest = usableChipRows(entry, hints.unitHint, hints.packHint, fmtDate)[0];
  const day = started ? formatLastDay(started.lastDay) : null;
  // Any past sale (even in another unit or pack) keeps the chip, so the history popover stays reachable
  const hasPast = (entry?.last3?.length ?? 0) > 0;
  const none = settled && !hasPast && !started;
  // W-1870 PR-9 (owner Q1): ONE chip in the price slot. Its states are its own text, never an extra line; using Last is
  // chip -> Use in the popover (2 taps). The chip's name contains its visible text (WCAG 2.5.3).
  const when = newest ? fmtDate(newest.date) : null;
  // the date is kept whole: the label wraps before it, never inside it
  const withDay = (head: string, d: string | null) =>
    d ? (
      <>
        {head} · <span className="whitespace-nowrap">{d}</span>
      </>
    ) : (
      head
    );
  const chipText = started
    ? withDay("Last price", day)
    : newest
      ? withDay(`Last ${fmtMoney(newest.unitPrice)}`, when)
      : "Past prices";
  const chipName = started
    ? `Price history: Last price${day ? `, ${day}` : ""}`
    : newest
      ? `Price history: Last ${fmtMoney(newest.unitPrice)}${when ? `, ${when}` : ""}`
      : "Price history: Past prices";
  return (
    <>
      {started && (
        <span data-testid="price-source" className="mt-0.5 block text-[11px] text-navy/70">
          <button
            type="button"
            onClick={() => onBackToTier?.(item.key, started.tierPrice)}
            className={`${AID_TARGET} rounded px-1 text-sm text-brand-700 underline underline-offset-2`}
          >
            Back to ${started.tierPrice.toFixed(2)}
          </button>
        </span>
      )}
      {failed ? (
        <button
          type="button"
          onClick={() => void summary.refetch?.()}
          className={`${AID_TARGET} inline-flex items-center rounded px-1 text-sm text-red-700 underline underline-offset-2`}
        >
          Couldn&apos;t load · Try again
        </button>
      ) : none ? (
        <span className="flex min-h-11 items-center text-[11px] text-navy/70 lg:min-h-0">
          No past sales
        </span>
      ) : !newest && !started && !hasPast ? (
        // Still checking: a label only. It mounts no history button, so it fetches nothing and holds no slot
        <button
          type="button"
          disabled
          aria-label="Price history: Checking prices"
          className={`${AID_TARGET} inline-flex h-auto w-auto items-center justify-start gap-1 rounded px-1 text-sm font-medium text-navy/60 disabled:cursor-not-allowed`}
        >
          <History className="h-3.5 w-3.5" aria-hidden />
          Checking prices…
        </button>
      ) : (
        <PriceHistoryButton
          customerId={customer.id}
          customerName={customer.businessName}
          productId={item.productId}
          productName={item.description}
          unitHint={hints.unitHint}
          packHint={hints.packHint}
          onUsePrice={(price) => onUsePrice(item.key, price)}
          label={chipText}
          ariaLabel={chipName}
          title={chipName}
          labelClassName="block min-w-0 whitespace-nowrap text-sm font-normal text-navy/70 max-md:truncate"
          className={`${AID_TARGET} h-auto w-auto min-w-0 max-w-full justify-start text-sm md:w-max md:max-w-none`}
          excludeInvoiceId={excludeInvoiceId}
          scopeSelector={scopeSelector}
        />
      )}
      {avgLine}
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
  costShown,
  cueSize,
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
  /**
   * W-1870 PR-9: the page's ONE "Show cost" toggle (New sale). Defined: cost follows it on every line and there is no
   * per-line eye; undefined (the Edit page, which has no toggle yet): `onDemand` keeps the eye.
   */
  costShown?: boolean;
  /** Forwarded to MarginHint: "body" makes the floor cues body-size (the New sale form only). */
  cueSize?: "body";
}) {
  const [shown, setShown] = React.useState(false);
  const wrapRef = React.useRef<HTMLDivElement>(null);
  // W-1870 PR-10 (F12): when the red cue first appears BECAUSE the product or price changed (a pick, an edit), it scrolls
  // itself clear of the sticky bar, once. A load, a restored draft or arriving cost data (also the Edit page) never moves
  // the page: there the product and price are unchanged since the first render.
  const cueUp = React.useRef(false);
  const lastLine = React.useRef<string | null>(null);
  React.useEffect(() => {
    const cue = wrapRef.current?.querySelector("[data-floor-cue]");
    const line = `${item.productId ?? ""}|${item.unitPrice}`;
    const changed = lastLine.current !== null && lastLine.current !== line;
    lastLine.current = line;
    if (cue && !cueUp.current && changed) wrapRef.current?.scrollIntoView?.({ block: "nearest" });
    cueUp.current = !!cue;
  });
  if (!item.productId) return null;
  // W-1870 PR-9: Set to floor swaps its own button for a note, so focus goes to the line's Rate input (never to body)
  const setToFloor = (fp: number) => {
    const scope = wrapRef.current?.closest("[data-rate-cell]") ?? wrapRef.current?.closest("li");
    onSetToFloor(item.key, fp);
    setTimeout(
      () => scope?.querySelector<HTMLElement>('input[aria-label="Unit price"]')?.focus(),
      0,
    );
  };
  return (
    <div
      ref={wrapRef}
      className="mt-0.5 scroll-mb-[var(--invoice-bar-h,5rem)] max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11"
    >
      <MarginHint
        unitPrice={item.unitPrice}
        unitCost={item.avgCost}
        unitsPerBox={item.unitsPerBox}
        productId={item.productId}
        floor={floor}
        acked={acked}
        onSetToFloor={setToFloor}
        onSellAnyway={() => onSellAnyway(item.key)}
        cueSize={cueSize}
        {...(costShown !== undefined
          ? { concealed: !costShown }
          : onDemand
            ? { concealed: !shown, onToggleConcealed: () => setShown((v) => !v) }
            : {})}
      />
    </div>
  );
}

/** The regular price, struck, under the Rate input of a line sold below it (a tier above its list strikes nothing). */
export function StruckRegularPrice({
  item,
}: {
  item: {
    unitPrice: number;
    regularPrice?: number;
    isSpecialPrice?: boolean;
  };
}) {
  if (!item.isSpecialPrice || item.regularPrice === undefined) return null;
  if (isAboveListLine({ unitPrice: item.unitPrice, originalPrice: item.regularPrice })) return null;
  return (
    <p className="text-xs line-through text-navy/70 mt-0.5">${item.regularPrice.toFixed(2)}</p>
  );
}

/** New sale: the reason a staff price off the customer's special price needs (the server requires it on a sale and on an invoice). */
export function SaleReasonInput({
  value,
  invalid,
  onChange,
}: {
  value?: string;
  invalid: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <input
      type="text"
      maxLength={200}
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value)}
      aria-label="Reason (required)"
      aria-invalid={invalid}
      placeholder="Reason (required)"
      className={`mt-1 h-8 w-full rounded border bg-white px-2 text-xs max-md:h-11 max-md:text-sm text-navy placeholder:text-navy/40 focus:outline-none focus:ring-1 focus:ring-brand-500 ${invalid ? "border-danger" : "border-surface-border"}`}
    />
  );
}
