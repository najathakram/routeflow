"use client";

import * as React from "react";
import Link from "next/link";
import { Cost, useCostDisplay } from "@/components/cost/CostDisplay";
import { ScrollShadow, Skeleton, cn } from "@routeflow/ui/web";
import type { ProductInsightSaleLine as SaleLine } from "@routeflow/types";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { formatQtySplit, showOriginalPrice } from "@routeflow/pricing";
import { SortableTh } from "@/components/SortableTh";
import { useSortableData } from "@/lib/use-sortable-data";
import { useProductInsights, useProductSalesLines } from "@/lib/api/product-insights";
import {
  formatDay,
  localToday,
  presetFrom,
  type PeriodMonths,
} from "@/components/insights/insights-format";
import { SalesPeriodRow } from "./SalesPeriodRow";

/**
 * PR-B — "who bought this, when, at what price". Own file (DemandCard /
 * CostHistoryCard pattern) since it owns sort state + a full table and
 * page.tsx is already ~2.7k lines.
 *
 * W-1498: reads the insights window (summary: `useProductInsights`) and its paged lines
 * (`useProductSalesLines`), with a period row, returned per line, and margin only when the server
 * sent the keys (it omits them for a viewer who may not see cost). Every figure is the server's.
 */

const SALE_COMPARATORS: Partial<Record<string, (a: SaleLine, b: SaleLine) => number>> = {
  date: (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
  customer: (a, b) => a.customerName.localeCompare(b.customerName),
  qty: (a, b) => a.qty - b.qty,
  unitPrice: (a, b) => a.unitPrice - b.unitPrice,
  lineTotal: (a, b) => a.lineTotal - b.lineTotal,
};

const TH = "px-1 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-navy/70";

/** 0.52 -> "52%" (one decimal under 10%); null -> a dash. */
function marginPct(f: number | null): string {
  if (f == null) return "—";
  const pct = f * 100;
  return `${Math.abs(pct) < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

function SummaryChip({
  label,
  value,
  hint,
}: {
  label: string;
  value: React.ReactNode;
  hint?: string;
}) {
  return (
    <div
      className="rounded-lg border border-surface-border bg-surface-raised px-3 py-2"
      title={hint}
    >
      <p className="text-[10px] font-medium uppercase tracking-wide text-navy/60">
        {label}
        {hint && (
          <span aria-hidden className="ml-1 cursor-help text-navy/40">
            ⓘ
          </span>
        )}
      </p>
      <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-navy">{value}</p>
    </div>
  );
}

export function SalesHistoryCard({
  productId,
  hideCreateOrder,
  compactEmpty,
}: {
  productId: string;
  hideCreateOrder?: boolean;
  /**
   * K11-25, families only: the card is the page's ONE empty state, so it says what is true of a family (its
   * variants' sales live on their own pages) in a shorter box.
   */
  compactEmpty?: boolean;
}) {
  // Draft = what the inputs show; applied = what the reads use (a From after To never reaches them).
  const [draft, setDraft] = React.useState({ from: "", to: "" });
  const [applied, setApplied] = React.useState({ from: "", to: "" });
  const [preset, setPreset] = React.useState<PeriodMonths | null>(null);
  const invalid = !!draft.from && !!draft.to && draft.from > draft.to;
  const params = React.useMemo(
    () => ({ from: applied.from || undefined, to: applied.to || undefined }),
    [applied],
  );
  const setRange = (next: { from: string; to: string }, p: PeriodMonths | null) => {
    setDraft(next);
    setPreset(p);
    if (!(next.from && next.to && next.from > next.to)) setApplied(next);
  };

  const insights = useProductInsights(productId, params);
  const salesLines = useProductSalesLines(productId, params);
  const isLoading = insights.isLoading || salesLines.isLoading;
  const isError = insights.isError || salesLines.isError;
  const data = insights.data;
  const lines = React.useMemo(
    () => salesLines.data?.pages.flatMap((p) => p.lines) ?? [],
    [salesLines.data],
  );
  const hasMargin = lines.some((l) => "margin" in l);
  const { shown: costShown } = useCostDisplay();

  const { sorted, sortKey, sortDir, requestSort } = useSortableData<SaleLine>(lines, {
    defaultKey: "date",
    defaultDir: "desc",
    comparators: SALE_COMPARATORS,
  });

  const neverSold = !!data && data.totals.firstSaleAt == null;
  const noneInWindow = !!data && !neverSold && !!salesLines.data && lines.length === 0;

  // #h-sales: the inventory "Sales history" link lands here; scroll the heading in once, after the card settles.
  const headingRef = React.useRef<HTMLHeadingElement>(null);
  const scrolled = React.useRef(false);
  const settled = !isLoading;
  React.useEffect(() => {
    if (!settled || scrolled.current || window.location.hash !== "#h-sales") return;
    scrolled.current = true;
    headingRef.current?.scrollIntoView({ block: "start" });
  }, [settled]);

  const t = data?.totals;

  return (
    <div className="overflow-hidden rounded-lg border border-surface-border bg-white shadow-card">
      <div className="border-b border-surface-border px-5 py-3.5">
        <h3
          id="h-sales"
          ref={headingRef}
          className="text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70"
        >
          Sales
        </h3>
      </div>
      <div className="p-5">
        <SalesPeriodRow
          preset={preset}
          from={draft.from}
          to={draft.to}
          window={data?.window}
          invalid={invalid}
          onPreset={(m) => setRange({ from: presetFrom(localToday(), m), to: localToday() }, m)}
          onFrom={(day) => setRange({ ...draft, from: day }, null)}
          onTo={(day) => setRange({ ...draft, to: day }, null)}
        />
        {isLoading ? (
          <Skeleton shape="block" height={160} />
        ) : isError ? (
          <div className="flex h-[120px] flex-col items-center justify-center gap-2">
            <p className="text-sm text-navy/70">Couldn&apos;t load sales history.</p>
            <button
              type="button"
              onClick={() => {
                void insights.refetch();
                void salesLines.refetch();
              }}
              className="text-xs font-medium text-brand-600 hover:text-brand-700"
            >
              Try again
            </button>
          </div>
        ) : neverSold ? (
          <div
            className={cn(
              "flex flex-col items-center justify-center gap-2 text-center",
              compactEmpty ? "h-[88px]" : "h-[120px]",
            )}
          >
            <p className="text-sm font-medium text-navy">Never sold</p>
            <p className="text-xs text-navy/70">
              {compactEmpty
                ? "A family isn't sold itself. Each variant's sales are on its own page."
                : "This product hasn't appeared on an invoice yet."}
            </p>
            {hideCreateOrder !== true && (
              <Link
                href="/orders?action=new"
                className="text-xs font-medium text-brand-600 hover:text-brand-700"
              >
                Create an order with this product →
              </Link>
            )}
          </div>
        ) : noneInWindow && data ? (
          <div className="flex h-[120px] flex-col items-center justify-center gap-1 text-center">
            <p className="text-sm font-medium text-navy">No sales in this period.</p>
            <p className="text-xs text-navy/70">
              {formatDay(data.window.from)} – {formatDay(data.window.to)}
            </p>
          </div>
        ) : (
          data &&
          t && (
            <>
              {/* Summary chips: the whole window (not just the loaded page), computed by the server. */}
              <div
                className={`mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 ${t.margin ? "xl:grid-cols-8" : "xl:grid-cols-7"}`}
              >
                <SummaryChip label="Buyers" value={t.buyers.toLocaleString("en-US")} />
                <SummaryChip label="Sold" value={t.invoicedQtyPieces.toLocaleString("en-US")} />
                <SummaryChip label="Returned" value={t.returnedQtyPieces.toLocaleString("en-US")} />
                <SummaryChip label="Net qty" value={t.netQtyPieces.toLocaleString("en-US")} />
                <SummaryChip label="Net sales" value={fmt(t.lineNet)} />
                <SummaryChip
                  label="Discounts"
                  value={fmt(t.discountGiven ?? 0)}
                  hint="Off list price on the lines sold in this period: customer prices, promotions, price changes, line discounts and free items. Counted before returns. Discounts on a whole invoice are not split by product."
                />
                <SummaryChip
                  label="Avg / piece"
                  value={data.price.avgPerPiece != null ? fmt(data.price.avgPerPiece) : "—"}
                  hint="Revenue-weighted per piece: total sales ÷ total pieces, not a plain average of the unit prices below."
                />
                {t.margin && (
                  <SummaryChip
                    label="Margin"
                    value={<Cost>{fmt(t.margin.margin)}</Cost>}
                    hint={`${costShown ? `${marginPct(t.margin.marginFraction)} on` : "On"} costed lines, before returns and credits; ${t.margin.uncostedLines} ${
                      t.margin.uncostedLines === 1 ? "line" : "lines"
                    } without a cost`}
                  />
                )}
              </div>

              <ScrollShadow
                className="rounded-lg border border-surface-border"
                scrollerClassName="rounded-[11px]"
                scrollLabel="Sales lines"
              >
                <table className="w-full text-sm">
                  <thead className="border-b border-surface-border bg-surface-raised">
                    <tr>
                      <SortableTh
                        name="date"
                        current={sortKey}
                        dir={sortDir}
                        onSort={requestSort}
                        className={TH}
                      >
                        Date
                      </SortableTh>
                      <SortableTh
                        name="customer"
                        current={sortKey}
                        dir={sortDir}
                        onSort={requestSort}
                        className={TH}
                      >
                        Customer
                      </SortableTh>
                      <SortableTh
                        name="qty"
                        align="right"
                        current={sortKey}
                        dir={sortDir}
                        onSort={requestSort}
                        className={TH}
                      >
                        Qty
                      </SortableTh>
                      <SortableTh
                        name="unitPrice"
                        align="right"
                        current={sortKey}
                        dir={sortDir}
                        onSort={requestSort}
                        className={TH}
                      >
                        Unit Price
                      </SortableTh>
                      <SortableTh
                        name="lineTotal"
                        align="right"
                        current={sortKey}
                        dir={sortDir}
                        onSort={requestSort}
                        className={TH}
                      >
                        Line Total
                      </SortableTh>
                      <th className={cn(TH, "text-right")}>Discount</th>
                      {hasMargin && <th className={cn(TH, "text-right")}>Margin</th>}
                      <th className={cn(TH, "text-right")}>Returned</th>
                      <th className={cn(TH, "pl-4 text-left")}>Order&nbsp;#</th>
                      <th className={cn(TH, "text-left")}>Invoice&nbsp;#</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border bg-white">
                    {sorted.map((l, i) => (
                      <tr key={l.lineId ?? `${l.invoiceId}-${i}`}>
                        <td className="whitespace-nowrap px-1 py-2 text-navy/70">
                          {fmtCalendarDate(l.date)}
                        </td>
                        <td className="px-1 py-2">
                          <Link
                            href={`/customers/${l.customerId}`}
                            title={l.customerName}
                            className="block max-w-[10rem] [overflow-wrap:anywhere] text-navy hover:underline"
                          >
                            {l.customerName}
                          </Link>
                        </td>
                        <td className="px-1 py-2 text-right font-mono tabular-nums text-navy/70">
                          {formatQtySplit({ qty: l.qty, boxes: l.boxes, pieces: l.pieces })
                            .split(" + ")
                            .map((part, k) => (
                              <React.Fragment key={k}>
                                {k > 0 && "\u00a0+ "}
                                <span className="whitespace-nowrap">{part}</span>
                              </React.Fragment>
                            ))}
                        </td>
                        <td className="px-1 py-2 text-right">
                          {l.originalPrice != null && showOriginalPrice(l, false) ? (
                            <span className="flex flex-col items-end">
                              <span className="strike text-xs text-ink-500">
                                <span className="sr-only">List price </span>
                                {fmt(l.originalPrice)}
                              </span>
                              <span className="money">
                                <span className="sr-only">, now </span>
                                {fmt(l.unitPrice)}
                              </span>
                            </span>
                          ) : (
                            <span className="money">{fmt(l.unitPrice)}</span>
                          )}
                        </td>
                        <td className="money px-1 py-2 text-right text-ink-900">
                          {fmt(l.lineTotal)}
                        </td>
                        <td className="money px-1 py-2 text-right text-navy/70">
                          {l.discount > 0 ? fmt(l.discount) : "—"}
                        </td>
                        {hasMargin && (
                          <td className="money px-1 py-2 text-right text-ink-900">
                            {l.margin != null ? <Cost>{fmt(l.margin)}</Cost> : "—"}
                          </td>
                        )}
                        <td className="px-1 py-2 text-right font-mono tabular-nums text-navy/70">
                          {l.returnedQty > 0 ? l.returnedQty.toLocaleString("en-US") : "—"}
                        </td>
                        <td className="py-2 pl-4 pr-1">
                          {l.orderId ? (
                            <Link
                              href={`/orders/${l.orderId}`}
                              className="whitespace-nowrap font-mono text-xs font-medium text-brand-600 hover:underline"
                            >
                              {l.orderNumber ?? "View"}
                            </Link>
                          ) : (
                            <span className="text-navy/30" title="Invoiced directly, no order">
                              —
                            </span>
                          )}
                        </td>
                        <td className="px-1 py-2">
                          <Link
                            href={`/invoices/${l.invoiceId}`}
                            className="whitespace-nowrap font-mono text-xs font-medium text-brand-600 hover:underline"
                          >
                            {l.invoiceNumber}
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollShadow>
              {salesLines.hasNextPage && (
                <div className="mt-3 flex justify-center">
                  <button
                    type="button"
                    disabled={salesLines.isFetchingNextPage}
                    onClick={() => void salesLines.fetchNextPage()}
                    className="text-xs font-medium text-brand-600 hover:text-brand-700 disabled:opacity-50"
                  >
                    Load more
                  </button>
                </div>
              )}
            </>
          )
        )}
      </div>
    </div>
  );
}
