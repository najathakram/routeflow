"use client";

import * as React from "react";
import { daysBetween } from "@routeflow/pricing";
import type { ExpiringStockRow } from "@routeflow/types";
import { useExpiringStock } from "@/lib/api/inventory";
import { useProductsByIds } from "@/lib/api/products";
import { formatDayLabel } from "@/lib/day-label";
import { sayQty } from "./purchase-orders-shared";

const HINT_KEY = "rf.expiryHint.dismissed";

/** "Past date", "Today" or "In 5 days" for a calendar day against the tenant's today. */
function when(day: string, today: string): string {
  const n = daysBetween(today, day);
  return n < 0 ? "Past date" : n === 0 ? "Today" : `In ${n} day${n === 1 ? "" : "s"}`;
}

function Row({
  row,
  today,
  unitsPerBox,
}: {
  row: ExpiringStockRow;
  today: string;
  unitsPerBox: number;
}) {
  const q = (n: number) => sayQty(n, unitsPerBox);
  const day = (d: string) => formatDayLabel(d, new Date(`${today}T12:00:00`)) ?? d;
  return (
    <li className="space-y-1 p-3 text-sm" data-testid="expiring-row">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="min-w-0 break-words font-medium text-navy [overflow-wrap:anywhere]">
          {row.name}
        </span>
        <span className="text-xs text-navy/70">On hand {q(row.onHand)}</span>
      </div>
      <p className="text-navy">
        Up to {q(row.mayRemainUpTo)} may remain from {row.receiptsInWindow} dated{" "}
        {row.receiptsInWindow === 1 ? "receipt" : "receipts"}
      </p>
      {row.noDateAtLeast > 0 && (
        <p className="text-navy/70">
          At least {q(row.noDateAtLeast)} on hand have no date recorded
        </p>
      )}
      <p className="break-words text-navy/70 [overflow-wrap:anywhere]">
        {row.likelyIfOldestFirst > 0
          ? `If oldest sells first: about ${q(row.likelyIfOldestFirst)}, earliest ${day(row.likelyExpiry as string)}`
          : "If oldest sells first: none of it is left"}
      </p>
      <p className="text-xs text-navy/70">
        Earliest date {day(row.earliestExpiry)} ({when(row.earliestExpiry, today)})
        {row.pastDateReceipts > 0 ? ` (${row.pastDateReceipts} past date)` : ""}
      </p>
    </li>
  );
}

/** W-2481: dated stock that may be expiring. Limits and one labelled estimate: no sale picks a lot, so nothing here is a count. */
function ExpiringSoonPanelBody() {
  const { data } = useExpiringStock();
  // The pack comes from the catalog read the other screens use, so a boxed quantity prints as boxes and pieces.
  const { data: products } = useProductsByIds((data?.rows ?? []).map((r) => r.productId));
  const packOf = new Map(
    ((products ?? []) as any[]).map((p) => [p.id, Number(p.unitsPerBox ?? 0)]),
  );
  const [dismissed, setDismissed] = React.useState(() =>
    typeof window === "undefined" ? false : window.localStorage.getItem(HINT_KEY) === "1",
  );
  if (!data) return null;

  if (!data.hasDatedStock) {
    if (dismissed) return null;
    return (
      <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-surface-border bg-white p-3 text-sm text-navy">
        <span>Track expiry: add a date when you receive a purchase order.</span>
        <button
          type="button"
          className="min-h-[44px] text-brand-500 hover:underline"
          onClick={() => {
            window.localStorage.setItem(HINT_KEY, "1");
            setDismissed(true);
          }}
        >
          Dismiss
        </button>
      </div>
    );
  }

  return (
    <section
      aria-labelledby="expiring-h"
      className="mb-3 rounded-lg border border-surface-border bg-white"
    >
      <div className="border-b border-surface-border p-3">
        <h3 id="expiring-h" className="text-base font-semibold text-navy">
          Expiring soon
        </h3>
        <p className="text-xs text-navy/70">
          From the expiry dates typed at receiving. RouteFlow does not track which units were sold,
          so these are limits and estimates.
        </p>
      </div>
      {data.rows.length === 0 ? (
        <p className="p-3 text-sm text-navy/70">
          No dated receipt expires in the next {data.withinDays} days. Stock received without a date
          is not checked.
        </p>
      ) : (
        <ul className="divide-y divide-surface-border">
          {data.rows.map((r) => (
            <Row
              key={r.productId}
              row={r}
              today={data.todayDay}
              unitsPerBox={packOf.get(r.productId) ?? 0}
            />
          ))}
        </ul>
      )}
      {data.truncated && (
        <p className="border-t border-surface-border p-3 text-xs text-navy/70">
          More products have dated receipts than this list shows.
        </p>
      )}
    </section>
  );
}

/** An optional panel: if it cannot render, the stock page around it must still work. */
class PanelBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function ExpiringSoonPanel() {
  return (
    <PanelBoundary>
      <ExpiringSoonPanelBody />
    </PanelBoundary>
  );
}
