"use client";

import * as React from "react";
import Link from "next/link";
import { cn } from "@routeflow/ui/web";
import type { PaymentReviewCategory, PaymentReviewRow } from "@routeflow/types/api/payment-review";
import { CustomerSearchPicker } from "../../../orders/_components/CustomerSearchPicker";
import { useCustomers } from "@/lib/api/customers";
import { usePaymentReview } from "@/lib/api/payment-review";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { usePageTitle } from "@/lib/page-title-context";
import { useIsoDate } from "@/lib/day-label";
import { useTenantTimeZone } from "@/lib/tenant-timezone";
import { fmt } from "@/lib/formatting";
import { paymentMethodLabel } from "@/lib/payment-methods";

/**
 * W-1491 P1b: "Review payments", read only. Five tabs over GET /payment-review (one category per call, paged, never
 * fetch-all); no OVERPAID tab, no counts, no checkboxes, no actions (the writers come in later PRs). The owed figure is
 * the server's `customerOwes`, shown as given.
 */
const PAGE = 25;

const TABS: Array<{ key: PaymentReviewCategory; label: string; checks: string }> = [
  {
    key: "UNAPPLIED",
    label: "Unused advances",
    checks: "money paid ahead by customers who still owe on an invoice",
  },
  {
    key: "POSSIBLE_DUPLICATE",
    label: "Maybe entered twice",
    checks: "payments that look entered twice: same customer, method, reference, amount and day",
  },
  {
    key: "STALE_DRAFT",
    label: "Unfinished drafts",
    checks: "payments saved as drafts more than 7 days ago and never finished",
  },
  {
    key: "UNCLEARED_CHEQUE",
    label: "Checks not cleared",
    checks: "checks dated 14 days ago or more that have not cleared",
  },
  {
    key: "DISPUTED",
    label: "Payments in question",
    checks: "payments someone has flagged as in question",
  },
];

function RowView({ row, repeated }: { row: PaymentReviewRow; repeated: boolean }) {
  const payDate = useIsoDate();
  const how = [row.method ? paymentMethodLabel(row.method) : null, row.reference]
    .filter(Boolean)
    .join(" ");
  return (
    <li className="flex flex-col gap-1 rounded-lg border border-surface-border bg-white p-3 text-sm text-navy md:flex-row md:items-center md:justify-between md:gap-4">
      <div className="min-w-0 md:flex-1">
        <div className="font-semibold">{row.customerName}</div>
        <div className="text-navy/70">
          {payDate(row.date)}
          {how ? ` · ${how}` : ""}
        </div>
        {row.reason && <div className="text-navy/70">{row.reason}</div>}
        {repeated && <div className="text-xs text-navy/70">Same payment, repeated</div>}
      </div>
      <div className="md:w-40">
        {row.invoiceId ? (
          <Link
            href={`/invoices/${row.invoiceId}`}
            className="inline-flex min-h-[44px] items-center text-brand-600 underline md:min-h-0"
          >
            {row.invoiceNumber ?? "Invoice"}
          </Link>
        ) : (
          <span className="text-navy/70">{row.kind === "ADVANCE" ? "Unused advance" : ""}</span>
        )}
      </div>
      <div className="md:w-40 md:text-right">
        <div className="font-semibold">{fmt(row.amount)}</div>
        <div className="text-xs text-navy/70">{`Owes ${fmt(row.customerOwes)}`}</div>
      </div>
    </li>
  );
}

export default function ReviewPaymentsPage() {
  useTenantTimeZone(); // loads the zone the row dates read
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle("Review payments"), [setTitle]);

  const [tab, setTab] = React.useState<PaymentReviewCategory>("UNAPPLIED");
  const [offset, setOffset] = React.useState(0);
  const [imported, setImported] = React.useState(false);
  const [customer, setCustomer] = React.useState<{ id: string; name: string } | null>(null);
  const [search, setSearch] = React.useState("");
  const [listOpen, setListOpen] = React.useState(true);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const debounced = useDebounce(search.trim(), 300);
  const found = useCustomers(
    { search: debounced || undefined, limit: 20 },
    { enabled: !!debounced },
  );

  const current = TABS.find((t) => t.key === tab) ?? TABS[0];
  const review = usePaymentReview(tab, {
    customerId: customer?.id,
    imported,
    limit: PAGE,
    offset,
  });
  const rows = review.data?.rows ?? [];
  const hasMore = review.data?.hasMore ?? false;
  const restart = () => setOffset(0);
  // A group shows only when two or more rows on screen share its key: a lone key (a weekly payment with the same
  // reference) is not a group, and a real group can span two pages, so the screen never claims the whole group.
  const keyCount = new Map<string, number>();
  for (const r of rows)
    if (r.groupKey) keyCount.set(r.groupKey, (keyCount.get(r.groupKey) ?? 0) + 1);

  return (
    <div className="space-y-4 p-3 sm:p-6">
      <div>
        <Link
          href="/finance/payments"
          className="inline-flex min-h-[44px] items-center text-sm text-brand-600 underline md:min-h-0"
        >
          Back to payments
        </Link>
        <h2 className="text-2xl font-bold text-navy">Review payments</h2>
        <p className="text-sm text-navy/70">
          Look over payments that may need a second look. Nothing here changes a payment.
        </p>
      </div>

      <div role="tablist" aria-label="Review payments" className="flex flex-wrap gap-2">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`review-tab-${t.key}`}
            aria-selected={tab === t.key}
            aria-controls="review-panel"
            onClick={() => {
              setTab(t.key);
              restart();
            }}
            className={cn(
              "min-h-[44px] rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
              tab === t.key
                ? "border-brand-500 bg-brand-500 text-white"
                : "border-surface-border bg-white text-navy hover:bg-surface-raised",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3 md:flex-row md:items-start">
        <div className="md:w-72">
          {customer ? (
            <div className="flex min-h-[44px] items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2 text-sm text-navy">
              <span className="min-w-0 truncate font-medium">{customer.name}</span>
              <button
                type="button"
                aria-label="Show all customers"
                onClick={() => {
                  setCustomer(null);
                  setSearch("");
                  setListOpen(true);
                  restart();
                }}
                className="min-h-[44px] shrink-0 px-2 text-xs font-medium text-brand-600 hover:underline"
              >
                All customers
              </button>
            </div>
          ) : (
            <CustomerSearchPicker
              inputRef={searchRef}
              value={search}
              onValueChange={setSearch}
              results={found.data?.data ?? []}
              searched={debounced.length > 0 && found.data !== undefined && !found.isFetching}
              listOpen={listOpen}
              onListOpenChange={setListOpen}
              onPick={(c: { id: string; businessName: string }) => {
                setCustomer({ id: c.id, name: c.businessName });
                setListOpen(false);
                restart();
              }}
            />
          )}
        </div>
        <button
          type="button"
          aria-pressed={imported}
          onClick={() => {
            setImported(!imported);
            restart();
          }}
          className={cn(
            "min-h-[44px] rounded-lg border px-3 text-sm font-medium",
            imported
              ? "border-brand-500 bg-brand-500 text-white"
              : "border-surface-border bg-white text-navy hover:bg-surface-raised",
          )}
        >
          From an import
        </button>
      </div>

      <div id="review-panel" role="tabpanel" aria-labelledby={`review-tab-${tab}`}>
        {review.isLoading ? (
          <p className="text-sm text-navy/70">Loading…</p>
        ) : review.isError ? (
          <p role="alert" className="text-sm text-danger">
            The list did not load. Reload the page to try again.
          </p>
        ) : rows.length === 0 ? (
          <p className="rounded border border-surface-border p-6 text-sm text-navy/70">
            {`Nothing here. This checks for ${current.checks}.`}
          </p>
        ) : (
          <ul className="space-y-3" aria-label={current.label}>
            {rows.map((r) => (
              <RowView
                key={`${r.kind}-${r.id}`}
                row={r}
                repeated={!!r.groupKey && (keyCount.get(r.groupKey) ?? 0) >= 2}
              />
            ))}
          </ul>
        )}
      </div>

      {(offset > 0 || hasMore) && (
        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE))}
            className="min-h-[44px] rounded-lg border border-surface-border px-4 text-sm text-navy disabled:opacity-50"
          >
            Previous
          </button>
          <button
            type="button"
            disabled={!hasMore}
            onClick={() => setOffset(offset + PAGE)}
            className="min-h-[44px] rounded-lg border border-surface-border px-4 text-sm text-navy disabled:opacity-50"
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}
