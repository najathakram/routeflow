import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import type { LoweredAfterPayment } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatDayLabel } from "@/lib/day-label";
import { formatMoney } from "@/lib/format";
import { useInvoiceLedSwitch } from "@/lib/invoice-first-business";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { revisionAuthor } from "../invoices/[id]/_components/InvoiceRevisionHistory";
import { PanelLoadError } from "./_widgets/shared";

type Row = LoweredAfterPayment["invoices"][number];

function whatHappened(i: Row) {
  const by = i.by.map(revisionAuthor).join(", ");
  // `by` holds only who lowered it, so a raise back is never put to their name.
  if (i.lowered <= 0)
    return `Lowered, then raised back to ${formatMoney(i.totalAfter)}. Lowered by ${by}`;
  const from = i.fromPaid
    ? `below what was paid, now ${formatMoney(i.totalAfter)}`
    : `lower: ${formatMoney(i.totalBefore)} to ${formatMoney(i.totalAfter)}`;
  return `${formatMoney(i.lowered)} ${from}, by ${by}`;
}

/** W-2590: the last 7 days' invoices lowered after payment, for the admin of an invoice-led business. Nothing at 0. */
export function LoweredAfterPaymentLine() {
  const [open, setOpen] = React.useState(false);
  const { user } = useAuth();
  const isAdmin = user?.role === "TENANT_ADMIN";
  const invoiceLed = useInvoiceLedSwitch({ enabled: isAdmin });
  const { data, isError, isFetching, refetch } = useQuery<LoweredAfterPayment>({
    queryKey: ["tenant", getTenantCookie(), "lowered-after-payment"],
    queryFn: () => apiClient.get("/invoices/lowered-after-payment").then((r) => r.data),
    enabled: isAdmin && !!invoiceLed,
  });
  // The saved answer outlives the switch: check it again before showing anything.
  if (!isAdmin || !invoiceLed) return null;
  const box = "rounded-lg border border-surface-border bg-white text-sm text-navy";
  if (isError && !data)
    return (
      <div className={box}>
        <PanelLoadError
          message="Couldn't load invoices lowered after payment."
          onRetry={() => void refetch()}
          busy={isFetching}
        />
      </div>
    );
  if (!data?.count) return null;
  return (
    <div className={box}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-[44px] w-full items-center justify-between gap-3 px-4 py-2 text-left font-medium"
      >
        <span>
          Invoices lowered after payment in the last 7 days: {data.count}, {formatMoney(data.total)}{" "}
          in total
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0", open && "rotate-180")} aria-hidden />
      </button>
      {open && (
        <ul className="divide-y divide-surface-border border-t border-surface-border">
          {data.invoices.map((i) => (
            <li key={i.invoiceId} className="break-words px-4 py-2">
              <Link
                href={`/invoices/${i.invoiceId}`}
                className="inline-flex min-h-[44px] items-center font-medium text-brand-700 underline"
              >
                {i.invoiceNumber}
              </Link>
              <p className="text-navy/70">
                {[i.customerName, formatDayLabel(i.day)].filter(Boolean).join(" · ")}
              </p>
              <p>{whatHappened(i)}</p>
              {i.paidBack > 0 && <p>{formatMoney(i.paidBack)} paid back</p>}
              {i.reason && <p className="text-navy/70">Reason: {i.reason}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
