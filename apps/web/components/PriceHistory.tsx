"use client";

import * as React from "react";
import { Eye, EyeOff, History, X } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { AnchoredPopover } from "@/components/AnchoredPopover";
import {
  useAutoFetchSlot,
  usePrefetchPriceHistory,
  usePriceHistory,
  type PriceHistoryResponse,
  type PriceHistoryRow,
  type PriceHistorySummary,
  type PriceSummaryEntry,
} from "@/lib/api/price-history";
import { fmt } from "@/lib/formatting";
import { useIsoDayLabel } from "@/lib/day-label";
import { countNoun } from "@/lib/plural";
import { PriceHistoryChart } from "@/components/price-history/PriceHistoryChart";
import {
  buildChartModel,
  monthLabel,
  NOTE_COPY,
  NOTE_IDS,
  type ComparisonState,
  type LineId,
} from "@/components/price-history/chart-model";

const MASK = "••••";

/** "case" and "box" name the same selling unit; everything else compares case-insensitively. */
function normUnit(u: string | null | undefined): string {
  const v = (u ?? "").trim().toLowerCase();
  return v === "box" || v === "cases" || v === "boxes" ? "case" : v;
}
export const sameUnit = (a: string | null | undefined, b: string | null | undefined) =>
  normUnit(a) === normUnit(b);

/**
 * May this history row's price be written onto a line? Fails CLOSED: the unit must match AND, when
 * both sides know a pack size, so must the pack (a 12-pack "case" price is wrong by 2x on a line
 * that is a 24-pack case after a repack). A line with no unit hint can only use a price when the
 * history spans a single unit. W-986: a row whose sale pack is UNKNOWN (`salePack` null) is never
 * usable, on either path; an older server that sends no `salePack` is read as `unitsPerBox ?? 1`,
 * as the chart reads it.
 */
export function canUseHistoryPrice(
  row: Pick<PriceHistoryRow, "unitLabel" | "unitsPerBox"> & { salePack?: number | null },
  unitHint: string | null | undefined,
  packHint: number | null | undefined,
  unitCount: number,
): boolean {
  const rowPack = row.salePack === undefined ? (row.unitsPerBox ?? 1) : row.salePack;
  if (rowPack == null) return false;
  if (!unitHint) {
    // No unit hint: a single-unit history is the only usable one, and it must ALSO be the same
    // pack (a line with no pack is one piece); a pack > 1 on only one side fails closed.
    if (unitCount > 1) return false;
    return rowPack === (packHint ?? 1);
  }
  if (!sameUnit(row.unitLabel, unitHint)) return false;
  return packHint == null || rowPack === packHint;
}

/**
 * The unit and pack a line asks history for. A boxed line's price is the CASE price, so its hint is "case"
 * at its pack; a level line names its own unit; no unit and no pack gives null hints (a one-unit history only).
 */
export function lineHistoryHints(line: {
  unitLabel?: string | null;
  unitsPerBox?: number | null;
  unit?: string | null;
}): { unitHint: string | null; packHint: number | null } {
  return {
    unitHint:
      line.unitLabel ?? (line.unitsPerBox && line.unitsPerBox > 1 ? "case" : (line.unit ?? null)),
    packHint: line.unitsPerBox ?? null,
  };
}

const PRICE_TYPE_TAG: Record<string, string> = {
  SPECIAL: "Special",
  DISCOUNTED: "Discount",
  MANUAL: "Override",
};

function Skeleton() {
  return (
    <div role="status" aria-label="Loading price history" className="space-y-2 animate-pulse">
      <div className="h-3 w-40 rounded bg-sunken" />
      <div className="h-9 w-full rounded bg-sunken" />
      <div className="h-3 w-full rounded bg-sunken" />
      <div className="h-3 w-5/6 rounded bg-sunken" />
      <div className="h-3 w-4/6 rounded bg-sunken" />
    </div>
  );
}

/** Close at every width (44px under sm); AnchoredPopover has no close of its own. Behaves as Escape. */
function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="Close price history"
      onClick={onClose}
      className="absolute -right-2 -top-2 inline-flex min-h-11 min-w-11 items-center justify-center rounded text-navy/60 hover:bg-sunken hover:text-navy sm:-right-1 sm:-top-1 sm:min-h-6 sm:min-w-6"
    >
      <X className="h-4 w-4" aria-hidden />
    </button>
  );
}

function Stat({
  label,
  value,
  onUse,
}: {
  label: string;
  value: string;
  /** SA-1066 F08: set when a usable row carries this figure; the figure then does what that row's Use does. */
  onUse?: () => void;
}) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] uppercase tracking-wide text-navy/50">{label}</div>
      {onUse ? (
        <button
          type="button"
          aria-label={`Use the ${label.toLowerCase()} price (${value})`}
          onClick={onUse}
          className="flex min-h-11 items-start font-mono text-xs text-brand-600 underline sm:min-h-0"
        >
          {value}
        </button>
      ) : (
        <div className="font-mono text-xs text-navy">{value}</div>
      )}
    </div>
  );
}

function PanelBody({
  data,
  chartRows,
  productName,
  customerName,
  unitHint,
  packHint,
  compare,
  comparing,
  compareError,
  comparisonState,
  onCompareChange,
  onCompareRetry,
  onUse,
  onClose,
  keyRef,
}: {
  data: PriceHistoryResponse;
  /** This customer's rows for the chart: the compare query's (up to 100), once ready; the table keeps `data.rows` (25). */
  chartRows?: PriceHistoryRow[];
  productName: string;
  customerName?: string | null;
  unitHint?: string | null;
  packHint?: number | null;
  /** "All customers" is selected; the Panel owns it (it adds `?compare=all` to the request). */
  compare: boolean;
  /** The comparison request is still in flight. */
  comparing: boolean;
  /** The comparison request failed: shown inline on the toggle, the rows stay. */
  compareError: boolean;
  /** The chart's view of the same request: loading means no data yet (a background refetch never flickers the chips). */
  comparisonState: ComparisonState;
  onCompareChange: (on: boolean) => void;
  onCompareRetry: () => void;
  onUse: (price: number) => void;
  /** The header's close button: it behaves as Escape (focus returns to the trigger). */
  onClose: () => void;
  /** The panel's key handler, handed up so the popover SHELL (where focus really lands) can call it: a key pressed on a parent never reaches a child's handler. */
  keyRef: React.MutableRefObject<((e: React.KeyboardEvent) => void) | null>;
}) {
  const fmtDate = useIsoDayLabel();
  const [showCost, setShowCost] = React.useState(false);
  // -1 = nothing chosen. A scanner's keyboard ends in Enter and cannot press arrows, so Enter alone must never commit a row.
  const [active, setActive] = React.useState(-1);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  // Focus the body only once the (visible) popover shell exists; AnchoredPopover also focuses it.
  React.useEffect(() => bodyRef.current?.focus({ preventScroll: true }), []);
  const units = React.useMemo(() => {
    const seen: string[] = [];
    for (const u of [
      ...data.summaries.map((s) => s.unitLabel),
      ...data.rows.map((r) => r.unitLabel),
    ])
      if (!seen.some((s) => sameUnit(s, u))) seen.push(u);
    // Never sold to this customer: the average's own unit is the only one there is to chart.
    if (seen.length === 0 && data.aggregate) seen.push(data.aggregate.unitLabel);
    else if (seen.length === 0 && data.comparison?.[0]) seen.push(data.comparison[0].unitLabel);
    return seen;
  }, [data]);
  const [picked, setPicked] = React.useState<string | null>(null);
  const unit =
    picked ?? units.find((u) => (unitHint ? sameUnit(u, unitHint) : false)) ?? units[0] ?? null;

  const rows: PriceHistoryRow[] = React.useMemo(
    () =>
      data.rows
        .filter((r) => sameUnit(r.unitLabel, unit))
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    [data.rows, unit],
  );
  const plotRows = React.useMemo(
    () => (chartRows ?? data.rows).filter((r) => sameUnit(r.unitLabel, unit)),
    [chartRows, data.rows, unit],
  );
  const summary: PriceHistorySummary | undefined = data.summaries.find((s) =>
    sameUnit(s.unitLabel, unit),
  );
  // The legend toggles: all start on, live in the open popover, and survive a unit-tab change (SA-954 D6).
  const [lines, setLines] = React.useState<Record<LineId, boolean>>({
    own: true,
    like: true,
    conv: true,
  });
  const model = React.useMemo(
    () =>
      buildChartModel({
        unit,
        rows: plotRows,
        comparison: data.comparison,
        comparisonState,
        panelOpen: compare,
      }),
    [unit, plotRows, data.comparison, comparisonState, compare],
  );
  const money = (n: number | null | undefined) => (n == null ? "—" : fmt(n));
  const costCell = (n: number | null) => (showCost ? money(n) : MASK);
  const canUse = (r: PriceHistoryRow) => canUseHistoryPrice(r, unitHint, packHint, units.length);
  // F08: a summary figure is usable only when a row carries that price and the line can use that row (same gate as its Use).
  const summaryUse = (price: number | null | undefined) =>
    price != null && rows.some((r) => r.unitPrice === price && canUse(r))
      ? () => onUse(price)
      : undefined;
  const marginCell = (r: PriceHistoryRow) =>
    !showCost
      ? MASK
      : r.avgCostAtSale == null || r.unitPrice <= 0
        ? "—"
        : `${Math.round(((r.unitPrice - r.avgCostAtSale) / r.unitPrice) * 100)}%`;
  const refs = data.references;
  const agg = data.aggregate && sameUnit(data.aggregate.unitLabel, unit) ? data.aggregate : null;
  const neverSold = rows.length === 0;
  // A different unit is a different list: the old index points at some other row.
  React.useEffect(() => setActive(-1), [unit]);
  // SA-1067 A-4: the arrow keys' preventDefault stops the shell's native scroll, so the highlight keeps its row on screen. Read
  // from tbody: the unit tabs carry aria-selected too. `nearest` leaves a row already in view alone.
  React.useEffect(() => {
    if (active < 0) return;
    bodyRef.current
      ?.querySelector<HTMLElement>('tbody tr[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (rows.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) =>
        i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1))),
      );
    } else if (e.key === "Enter" && active >= 0 && !(e.target as HTMLElement).closest("button")) {
      const r = rows[Math.min(active, rows.length - 1)];
      if (r && canUse(r)) {
        e.preventDefault();
        onUse(r.unitPrice);
      }
    }
  };

  React.useEffect(() => {
    keyRef.current = onKeyDown;
    return () => {
      keyRef.current = null;
    };
  });

  return (
    <div ref={bodyRef} tabIndex={-1} className="space-y-2 text-xs outline-none">
      <div className="relative pr-11 sm:pr-7">
        <CloseButton onClose={onClose} />
        <p className="text-sm font-semibold text-navy">
          Price history · {data.productName || productName}
        </p>
        <p className="text-[11px] text-navy/70">Customer: {data.customerName || customerName}</p>
        {refs &&
          (refs.listPrice != null || refs.tierPrice != null || refs.changeSinceLast != null) && (
            <p className="mt-0.5 text-[11px] text-navy/70">
              {refs.listPrice != null && <>List {fmt(refs.listPrice)}</>}
              {refs.tierPrice != null && <> · Their tier price {fmt(refs.tierPrice)}</>}
              {refs.changeSinceLast != null && (
                <>
                  {" · "}
                  <ChangeSinceLast value={refs.changeSinceLast} />
                </>
              )}
            </p>
          )}
      </div>

      {units.length > 1 && (
        <div role="tablist" aria-label="Unit" className="flex gap-1">
          {units.map((u) => (
            <button
              key={u}
              type="button"
              role="tab"
              aria-selected={sameUnit(u, unit)}
              onClick={() => setPicked(u)}
              className={cn(
                "rounded-full px-2 py-0.5 text-[11px] ring-1",
                sameUnit(u, unit)
                  ? "bg-brand-50 text-brand-700 ring-brand-200"
                  : "text-navy/70 ring-surface-border hover:text-navy",
              )}
            >
              {u}
            </button>
          ))}
        </div>
      )}

      {neverSold && (
        <p id={NOTE_IDS.neverSold} role="status" className="text-[11px] font-medium text-navy">
          {NOTE_COPY.neverSold}
        </p>
      )}

      <PriceHistoryChart
        model={model}
        on={lines}
        onToggle={(id) => setLines((l) => ({ ...l, [id]: !l[id] }))}
        onRetry={onCompareRetry}
        neverSold={neverSold}
      />

      <div className="flex items-center gap-1" role="group" aria-label="Compare">
        <span aria-hidden className="text-[11px] text-navy/70">
          Compare:
        </span>
        {(["This customer", "All customers"] as const).map((label) => (
          <button
            key={label}
            type="button"
            aria-pressed={(label === "All customers") === compare}
            onClick={() => onCompareChange(label === "All customers")}
            className={cn(
              "rounded-full px-2 py-0.5 text-[11px] ring-1",
              (label === "All customers") === compare
                ? "bg-brand-50 text-brand-700 ring-brand-200"
                : "text-navy/70 ring-surface-border hover:text-navy",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      {compare && (
        <div data-testid="compare-panel" className="rounded border border-surface-border p-2">
          {agg ? (
            <>
              <div className="flex gap-4">
                <Stat label="Low" value={money(agg.low)} />
                <Stat label="Typical" value={money(agg.median)} />
                <Stat label="High" value={money(agg.high)} />
              </div>
              <p className="mt-1 text-[10px] text-navy/50">
                {countNoun(agg.customers, "other customer")}
                {agg.newestMonth && `, 6 months to ${monthLabel(agg.newestMonth)}`}. Names are never
                shown.
              </p>
            </>
          ) : compareError ? (
            <p id={NOTE_IDS.compareMessage} role="alert" className="text-[11px] text-navy/70">
              Couldn&apos;t load the comparison.{" "}
              <button
                type="button"
                onClick={onCompareRetry}
                className="font-medium text-brand-600 underline"
              >
                Retry
              </button>
            </p>
          ) : comparing ? (
            <p id={NOTE_IDS.compareMessage} className="text-[11px] text-navy/70">
              Loading comparison…
            </p>
          ) : (
            <p className="text-[11px] text-navy/70">No comparison available for this unit.</p>
          )}
        </div>
      )}

      {!neverSold && (
        <div className="flex flex-wrap items-start gap-x-4 gap-y-1 border-y border-surface-border py-1.5">
          <Stat label="Last" value={money(summary?.last)} onUse={summaryUse(summary?.last)} />
          <Stat label="Low" value={money(summary?.low)} onUse={summaryUse(summary?.low)} />
          <Stat label="High" value={money(summary?.high)} />
          <Stat label="Qty invoiced" value={String(summary?.qtySold ?? 0)} />
          {data.costVisible && (
            <Stat label="Avg cost now" value={costCell(summary?.currentAvgCost ?? null)} />
          )}
          {data.costVisible && (
            <button
              type="button"
              onClick={() => setShowCost((v) => !v)}
              aria-pressed={showCost}
              className="ml-auto flex items-center gap-1 self-end text-[11px] text-navy/70 hover:text-navy"
            >
              {showCost ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {showCost ? "Hide cost" : "Show cost"}
            </button>
          )}
        </div>
      )}

      {!neverSold && (
        <table className="w-full text-left">
          <thead className="hidden sm:table-header-group">
            <tr className="text-[10px] uppercase tracking-wide text-navy/50">
              <th className="whitespace-nowrap py-1 font-medium">Date</th>
              <th className="whitespace-nowrap py-1 font-medium">Price</th>
              {data.costVisible && (
                <th className="hidden whitespace-nowrap py-1 font-medium sm:table-cell">
                  Avg cost
                </th>
              )}
              {data.costVisible && (
                <th className="hidden whitespace-nowrap py-1 font-medium sm:table-cell">Margin</th>
              )}
              <th className="whitespace-nowrap py-1 pl-2 font-medium">Qty</th>
              <th className="py-1 font-medium">Invoice / Order</th>
              <th className="py-1" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={`${r.orderId}-${r.invoiceId ?? "o"}-${i}`}
                aria-selected={i === active}
                className={cn(
                  "grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-surface-border py-1 sm:table-row sm:py-0",
                  i === active ? "bg-brand-50/60" : "hover:bg-brand-50/30",
                )}
              >
                <td className="col-start-1 row-start-1 whitespace-nowrap py-1 pr-0 text-navy/70 sm:pr-2">
                  {fmtDate(r.date)}
                </td>
                <td className="col-start-2 row-span-2 row-start-1 py-1 pr-0 font-mono text-navy sm:pr-2">
                  {fmt(r.unitPrice)}
                  {r.priceType && PRICE_TYPE_TAG[r.priceType] && (
                    <span className="block w-fit rounded bg-sunken px-1 text-[11px] uppercase text-navy/70">
                      {PRICE_TYPE_TAG[r.priceType]}
                    </span>
                  )}
                </td>
                {data.costVisible && (
                  <td className="hidden py-1 pr-2 font-mono text-navy/70 sm:table-cell">
                    {costCell(r.avgCostAtSale)}
                  </td>
                )}
                {data.costVisible && (
                  <td className="hidden py-1 pr-2 font-mono text-navy/70 sm:table-cell">
                    {marginCell(r)}
                  </td>
                )}
                <td className="col-start-1 row-start-2 max-w-[5rem] break-words py-1 pl-0 pr-0 text-navy/70 sm:pl-2 sm:pr-2">
                  {r.qty} {r.unitLabel}
                </td>
                <td
                  className="col-start-3 row-span-2 row-start-1 min-w-0 max-w-[7rem] py-1 pr-0 text-navy/70 sm:pr-2"
                  title={
                    r.source === "INVOICE"
                      ? (r.invoiceNumber ?? r.orderNumber)
                      : `${r.orderNumber} (not invoiced yet)`
                  }
                >
                  {/* the number truncates; the note never does (SA-1066 F4) */}
                  <span className="block truncate">
                    {r.source === "INVOICE" ? (r.invoiceNumber ?? r.orderNumber) : r.orderNumber}
                  </span>
                  {r.source !== "INVOICE" && (
                    // SA-1071 P3: where the number came from, not the price: plain muted text, so the price-type pill is the row's only pill
                    <span className="block w-fit whitespace-nowrap text-[11px] text-navy/70">
                      not invoiced yet
                    </span>
                  )}
                </td>
                <td className="col-start-4 row-span-2 row-start-1 ml-auto shrink-0 py-1 text-right">
                  <button
                    type="button"
                    disabled={!canUse(r)}
                    title={canUse(r) ? undefined : "A different unit than this line"}
                    aria-label={`Use this price (${fmt(r.unitPrice)})`}
                    onClick={() => onUse(r.unitPrice)}
                    className="min-h-[44px] min-w-[44px] whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium text-brand-600 ring-1 ring-brand-200 hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-0 sm:min-w-0"
                  >
                    <span className="sm:hidden">Use</span>
                    <span className="hidden sm:inline">Use this price</span>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * The customer's last price against the one before it (the server's `changeSinceLast`), named as such: it is not today's
 * price. Tests the raw value, never the rounded text: exactly 0 is "Same"; a non-zero change that rounds to 0 is "under 1%",
 * because "Same" would be false (and this never prints "-0%").
 */
function ChangeSinceLast({ value }: { value: number }) {
  if (value === 0) return <span className="text-navy/70">Same as the order before</span>;
  const word = value > 0 ? "Up" : "Down";
  const pct = Math.round(Math.abs(value) * 100);
  return (
    <span className={value > 0 ? "text-emerald-700" : "text-amber-700"}>
      {pct === 0 ? `${word} under 1%` : `${word} ${pct}%`} from the order before
    </span>
  );
}

type CloseReason = "use" | "escape" | "outside";

function Panel({
  customerId,
  customerName,
  productId,
  productName,
  unitHint,
  packHint,
  anchor,
  onClose,
  onUsePrice,
  excludeOrderId,
  excludeInvoiceId,
  leaving,
}: {
  customerId: string;
  customerName?: string | null;
  productId: string;
  productName: string;
  unitHint?: string | null;
  packHint?: number | null;
  anchor: HTMLElement;
  onClose: (reason: CloseReason) => void;
  onUsePrice: (price: number) => void;
  excludeOrderId?: string | null;
  excludeInvoiceId?: string | null;
  /** W-1870 PR-10: fading out before it unmounts. */
  leaving?: boolean;
}) {
  const [compare, setCompare] = React.useState(false);
  // SA-1067 P4: AnchoredPopover focuses its own shell once placed, so Down and Enter arrive there, not on the panel body.
  const keyRef = React.useRef<((e: React.KeyboardEvent) => void) | null>(null);
  // Two requests, so a failed or slow comparison never takes the customer's own rows away: the base
  // history is always shown; `?compare=all` is a separate query that only adds the aggregate (and its
  // average line, which the chart always draws). Both leave the order being edited out of the history
  // (hunt2 F6).
  const q = usePriceHistory(
    customerId,
    productId,
    true,
    25,
    excludeOrderId,
    false,
    excludeInvoiceId,
  );
  // The compare query also carries this customer's rows up to the API's cap (100) for the chart's own line (W-1058 H-2.7).
  const cmp = usePriceHistory(
    customerId,
    productId,
    true,
    100,
    excludeOrderId,
    true,
    excludeInvoiceId,
  );
  const shown = q.data
    ? { ...q.data, aggregate: cmp.data?.aggregate ?? null, comparison: cmp.data?.comparison }
    : undefined;
  const comparisonState: ComparisonState = cmp.isLoading
    ? "loading"
    : cmp.isError && !cmp.data
      ? "error"
      : "ready";
  return (
    <AnchoredPopover
      anchor={anchor}
      onClose={(r) => onClose(r ?? "escape")}
      label="Price history"
      leaving={leaving}
      width={520}
      onKeyDown={(e) => keyRef.current?.(e)}
    >
      {q.isLoading ? (
        <Skeleton />
      ) : q.isError || !shown ? (
        <div role="alert" className="relative space-y-2 pr-11 text-xs text-navy sm:pr-7">
          <CloseButton onClose={() => onClose("escape")} />
          <p className="text-sm font-semibold">Price history · {productName}</p>
          <p>Couldn&apos;t load price history.</p>
          <button
            type="button"
            onClick={() => void q.refetch()}
            className="min-h-11 rounded px-2 py-1 text-[11px] font-medium text-brand-600 ring-1 ring-brand-200 hover:bg-brand-50 sm:min-h-0"
          >
            Retry
          </button>
        </div>
      ) : shown.rows.length === 0 && cmp.isLoading ? (
        <Skeleton />
      ) : (
        <PanelBody
          data={shown}
          chartRows={cmp.data?.rows}
          productName={productName}
          customerName={customerName}
          unitHint={unitHint}
          packHint={packHint}
          compare={compare}
          comparing={cmp.isFetching}
          compareError={cmp.isError}
          comparisonState={comparisonState}
          onCompareChange={setCompare}
          onCompareRetry={() => void cmp.refetch()}
          onUse={(price) => {
            onUsePrice(price);
            onClose("use");
          }}
          onClose={() => onClose("escape")}
          keyRef={keyRef}
        />
      )}
    </AnchoredPopover>
  );
}

/**
 * The small clock icon beside a line's price input: opens a non-modal popover of what this customer
 * has paid for this product. Disabled until a customer and a product are chosen. Opening / closing
 * never touches the price; "Use this price" hands the number to `onUsePrice`, which MUST be the
 * line's existing price-change path (special-price reason and margin-floor rules still apply).
 * On "Use this price" focus moves to the price input beside the button;
 * on Esc it returns to the trigger; an outside click moves no focus.
 */
export function PriceHistoryButton({
  customerId,
  customerName,
  productId,
  productName,
  unitHint,
  packHint,
  onUsePrice,
  focusSelector,
  scopeSelector,
  className,
  excludeOrderId,
  excludeInvoiceId,
  label,
  ariaLabel,
  title,
  labelClassName,
}: {
  customerId?: string | null;
  customerName?: string | null;
  productId?: string | null;
  productName: string;
  /** A visible word beside the clock (SA-1066 F07). Part of the same button; the accessible name stays "Price history". */
  label?: React.ReactNode;
  /** W-1870 PR-9: a name that contains the visible label (WCAG 2.5.3); default "Price history". */
  ariaLabel?: string;
  /** W-1870 PR-10: the hover/long-press text when the label ellipsizes; default "Price history (Alt+H)". */
  title?: string;
  /** W-1870 PR-9: the label's own classes (default: the 11px quiet label). */
  labelClassName?: string;
  /** The unit being entered (case / piece / ...), so history and "Use" never cross units. */
  unitHint?: string | null;
  /** The line's pack size (units per box), so a price from a different pack is never offered. */
  packHint?: number | null;
  onUsePrice: (price: number) => void;
  /** The price input to refocus on close (searched within the row / container); defaults to the first input beside the button. */
  focusSelector?: string;
  /** W-1870: the container Alt+H listens on and the refocus searches, when it is not the button's own parent (the Rate cell). */
  scopeSelector?: string;
  className?: string;
  /** The order being edited (order-edit screen): its own price is not history (hunt2 F6). */
  excludeOrderId?: string | null;
  /** W-1870: the invoice being edited; the server leaves out that invoice and its order. */
  excludeInvoiceId?: string | null;
}) {
  const [anchor, setAnchor] = React.useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = React.useState(false);
  const [leaving, setLeaving] = React.useState(false);
  const ready = !!customerId && !!productId;
  const slot = useAutoFetchSlot(customerId, productId);
  usePrefetchPriceHistory(customerId, productId, 25, slot, excludeOrderId, excludeInvoiceId);

  // Alt+H from the price field (or anywhere on the line) opens the panel.
  React.useEffect(() => {
    if (!anchor || !ready) return;
    const scope =
      (scopeSelector
        ? anchor.closest(scopeSelector)
        : focusSelector
          ? anchor.closest("li")
          : anchor.parentElement) ?? anchor.parentElement;
    if (!scope) return;
    const onKey = (e: Event) => {
      const k = e as KeyboardEvent;
      if (
        k.altKey &&
        !k.ctrlKey &&
        !k.metaKey &&
        (k.code === "KeyH" || k.key.toLowerCase() === "h")
      ) {
        k.preventDefault();
        setOpen(true);
      }
    };
    scope.addEventListener("keydown", onKey);
    return () => scope.removeEventListener("keydown", onKey);
  }, [anchor, ready, focusSelector, scopeSelector]);

  const close = React.useCallback(
    (reason: CloseReason) => {
      if (leaving) return;
      // The house exit: accelerate, 150 ms; with reduced motion (or no matchMedia) it unmounts at once.
      const calm = window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches === true;
      if (calm) {
        setLeaving(true);
        setTimeout(() => {
          setOpen(false);
          setLeaving(false);
        }, 150);
      } else setOpen(false);
      // An outside click leaves focus wherever the user put it (APG): never refocus the trigger.
      if (reason === "outside") return;
      // Deferred a tick: "Use this price" has just changed the line's price, and the price input keeps
      // the draft it had when it GAINED focus — focusing it before that render shows the stale price.
      setTimeout(() => {
        // Only "Use this price" moves on to the price field; Esc returns to the trigger.
        if (reason !== "use") return anchor?.focus();
        const scope = scopeSelector
          ? anchor?.closest(scopeSelector)
          : focusSelector
            ? anchor?.closest("li")
            : anchor?.parentElement;
        const input = scope?.querySelector<HTMLElement>(focusSelector ?? "input");
        (input ?? anchor)?.focus();
      }, 0);
    },
    [anchor, focusSelector, scopeSelector, leaving],
  );

  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        disabled={!ready}
        aria-label={ariaLabel ?? "Price history"}
        aria-haspopup="dialog"
        aria-keyshortcuts="Alt+H"
        aria-expanded={open}
        title={ready ? (title ?? "Price history (Alt+H)") : "Choose a customer and a product first"}
        onClick={() => setOpen((v) => !v)}
        // The host form (order builder) swallows every Enter; handle Enter/Space here and stop them so
        // the trigger opens by keyboard. Space's click fires on keyup in some browsers: swallow that too.
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) setOpen((v) => !v);
        }}
        onKeyUp={(e) => {
          if (e.key === " ") e.preventDefault();
        }}
        className={cn(
          "inline-flex h-6 min-h-11 w-6 min-w-11 shrink-0 items-center justify-center rounded text-navy/60 hover:bg-sunken hover:text-navy disabled:cursor-not-allowed disabled:opacity-40 lg:min-h-0 lg:min-w-0",
          label && "w-auto gap-1 px-1",
          className,
        )}
      >
        <History className="h-3.5 w-3.5" aria-hidden />
        {label && (
          <span className={labelClassName ?? "text-[11px] font-medium text-navy/70"}>{label}</span>
        )}
      </button>
      {open && ready && anchor && (
        <Panel
          customerId={customerId!}
          customerName={customerName}
          productId={productId!}
          productName={productName}
          unitHint={unitHint}
          packHint={packHint}
          anchor={anchor}
          onClose={close}
          leaving={leaving}
          onUsePrice={onUsePrice}
          excludeOrderId={excludeOrderId}
          excludeInvoiceId={excludeInvoiceId}
        />
      )}
    </>
  );
}

/**
 * The summary rows a line may offer, newest first (the chips' and the one-chip label's shared rule). Each row carries its OWN
 * sale pack, so `canUseHistoryPrice` judges a chip exactly as it judges the same sale in the popover; never borrow the entry's pack.
 */
export function usableChipRows(
  entry: PriceSummaryEntry | null | undefined,
  unitHint: string | null | undefined,
  packHint: number | null | undefined,
  fmtDate: (d: string) => string,
) {
  const all = entry?.last3 ?? [];
  const unitCount = new Set(all.map((r) => normUnit(r.unitLabel))).size;
  return (
    all
      .filter((r) => canUseHistoryPrice(r, unitHint, packHint, unitCount))
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      // W-1870: two sales at one price, unit and pack on one day are one chip (the newest stays)
      .filter(
        (r, i, list) =>
          list.findIndex(
            (o) =>
              o.unitPrice === r.unitPrice &&
              normUnit(o.unitLabel) === normUnit(r.unitLabel) &&
              o.salePack === r.salePack &&
              fmtDate(o.date) === fmtDate(r.date),
          ) === i,
      )
  );
}

/**
 * The customer's last 3 sold prices for the line's unit as small tap-to-use chips ("$18.75 · Sep 26").
 * Pure view over one entry of the order screen's single batched `usePriceSummary` request (no fetch of
 * its own, so no per-line budget). Renders nothing with no entry / no history; a tap is "Use this price"
 * (the line's existing price path). Unit and pack rules are `canUseHistoryPrice`'s, unchanged.
 */
export function PriceChips({
  entry,
  unitHint,
  packHint,
  onUsePrice,
  showUnit,
  labelNewest,
}: {
  entry?: PriceSummaryEntry | null;
  unitHint?: string | null;
  packHint?: number | null;
  onUsePrice: (price: number) => void;
  /** Name each chip's unit ("$18.75 / case · Sep 26"); off on the order screen, which words it elsewhere. */
  showUnit?: boolean;
  /** W-1870 V5: the newest chip says what it is ("Last: $18.75 / case · Sep 26"). Off elsewhere. */
  labelNewest?: boolean;
}) {
  const fmtDate = useIsoDayLabel();
  // Each row carries its OWN sale pack (`salePack`: 1 piece, > 1 pack, null unknown), so `canUseHistoryPrice`
  // judges a chip exactly as it judges the same sale in the popover. Never borrow the entry's pack:
  // the server groups by label and pack, and two pack sizes can share a label ("Box").
  const rows = usableChipRows(entry, unitHint, packHint, fmtDate).slice(0, 3);
  if (rows.length === 0) return null;
  return (
    <span
      className={cn("flex flex-wrap items-center gap-1", labelNewest && "min-w-0 max-w-full")}
      aria-label="Recent prices"
    >
      {rows.map((r, i) => (
        <button
          key={`${r.date}-${i}`}
          type="button"
          aria-label={`Use last price ${fmt(r.unitPrice)} from ${fmtDate(r.date)}${showUnit ? ` (${r.unitLabel.toLowerCase()})` : ""}`}
          onClick={() => onUsePrice(r.unitPrice)}
          // W-1870 F09: on the invoice lines the chips are click/tap shortcuts; the History popover (Alt+H) lists the same prices for keys
          tabIndex={labelNewest ? -1 : undefined}
          className={cn(
            "min-h-11 bg-sunken px-1.5 py-0.5 text-[10px] text-navy/70 ring-1 ring-surface-border hover:bg-brand-50 hover:text-brand-700 sm:min-h-0",
            // W-1870: a chip in a narrow price cell wraps inside the cell (the date stays whole), never into the next column
            labelNewest ? "max-w-full rounded-xl text-left" : "rounded-full",
          )}
        >
          {labelNewest && i === 0 && "Last: "}
          {fmt(r.unitPrice)}
          {showUnit && ` / ${r.unitLabel.toLowerCase()}`}{" "}
          <span className={labelNewest ? "whitespace-nowrap" : undefined}>· {fmtDate(r.date)}</span>
        </button>
      ))}
    </span>
  );
}
