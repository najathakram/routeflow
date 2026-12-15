import * as React from "react";
import Link from "next/link";
import { ArrowRight, CheckCircle2, ExternalLink } from "lucide-react";
import { Badge, cn } from "@routeflow/ui/web";
import type { Invoice } from "@/lib/api/invoices";
import { invoiceStatusTone } from "@routeflow/types";
import {
  INVOICE_STATUS_BADGE_VARIANT,
  InvoiceStatusBadge,
  invoiceTwoFactInput,
} from "@/lib/invoice-status-display";
import { useTenantToday } from "@/lib/tenant-timezone";
import { OVERDUE_PANEL_MIN_H, PanelLoadError } from "./shared";
import type { DashboardWidgetCtx } from "./ctx";

// ─── Overdue Invoices Panel ───────────────────────────────────────────────────

export function OverdueInvoicesPanel({
  invoices,
  totalCount,
  isLoading,
  failed = false,
  onRetry,
}: {
  invoices: Invoice[];
  totalCount: number;
  isLoading: boolean;
  /** The request failed and there is no earlier good answer to show. */
  failed?: boolean;
  onRetry?: () => void;
}) {
  // BF-5: count on the business's own calendar day (same helper as the invoices list); no day until the zone is known.
  const tenantDay = useTenantToday();
  if (isLoading) {
    return (
      <div
        key="skeleton"
        data-testid="list-skeleton"
        className={cn(
          "overflow-hidden rounded-lg border border-surface-border bg-white shadow-card",
          OVERDUE_PANEL_MIN_H,
        )}
      >
        <div className="border-b border-surface-border px-5 py-3.5">
          <div className="h-4 w-32 animate-pulse rounded bg-navy/10" />
        </div>
        <div className="p-5">
          <div className="h-12 animate-pulse rounded bg-navy/10" />
        </div>
      </div>
    );
  }

  return (
    <div
      key="loaded"
      className={cn(
        "overflow-hidden rounded-lg border border-surface-border bg-white shadow-card",
        OVERDUE_PANEL_MIN_H,
      )}
    >
      <div className="flex items-center justify-between border-b border-surface-border px-5 py-3.5">
        <div className="flex items-center gap-2">
          <h3 className="text-base font-semibold text-navy">Overdue invoices</h3>
          {totalCount > 0 && (
            <Badge
              variant={INVOICE_STATUS_BADGE_VARIANT[invoiceStatusTone("OVERDUE")]}
              label={`${totalCount}`}
            />
          )}
        </div>
        <Link
          href="/invoices?status=OVERDUE"
          className="flex items-center gap-1 text-xs font-medium text-brand-500 hover:underline"
        >
          View all <ArrowRight className="h-3 w-3" />
        </Link>
      </div>

      {failed ? (
        <PanelLoadError
          message="Couldn't load overdue invoices"
          onRetry={onRetry ?? (() => undefined)}
        />
      ) : invoices.length === 0 ? (
        <div className="flex items-center gap-3 px-5 py-5">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
          <div>
            <p className="text-sm font-semibold text-success">No overdue invoices</p>
            <p className="mt-0.5 text-xs text-success/70">All invoices are up to date.</p>
          </div>
        </div>
      ) : (
        <ul className="divide-y divide-surface-border">
          {invoices.map((inv) => {
            const balance = Number(inv.balanceDue ?? inv.total ?? 0);
            return (
              <li key={inv.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3">
                <div className="min-w-[10rem] flex-1">
                  <p className="truncate text-sm font-semibold text-navy">
                    {inv.customer?.businessName ?? "Unknown"}
                  </p>
                  <p className="mono mt-0.5 text-xs text-navy/70">#{inv.invoiceNumber}</p>
                </div>
                <InvoiceStatusBadge
                  status={inv.status}
                  staff
                  twoFact={invoiceTwoFactInput(inv, tenantDay)}
                />
                <span className="money text-sm text-navy">
                  $
                  {(Number.isFinite(balance) ? balance : 0).toLocaleString("en-US", {
                    minimumFractionDigits: 2,
                  })}
                </span>
                <Link
                  href={`/invoices/${inv.id}`}
                  className="flex items-center gap-0.5 text-xs font-medium text-brand-500 hover:underline"
                >
                  View <ExternalLink className="h-2.5 w-2.5" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function OverdueInvoicesSlot({ ctx }: { ctx: DashboardWidgetCtx }) {
  return (
    <OverdueInvoicesPanel
      invoices={ctx.overdueInvoices}
      totalCount={ctx.overdueCount ?? 0}
      isLoading={ctx.overdueLoading}
      failed={ctx.overdueFailed}
      onRetry={ctx.onRetryOverdue}
    />
  );
}
