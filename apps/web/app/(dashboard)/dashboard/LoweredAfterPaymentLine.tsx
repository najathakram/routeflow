import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import type { LoweredAfterPayment } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { formatMoney } from "@/lib/format";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { useTenantFeatures } from "@/lib/tenant-features";
import { PanelLoadError } from "./_widgets/shared";

/** W-2590: today's invoices lowered after payment, for the admin of an invoice-led business. Nothing at 0. */
export function LoweredAfterPaymentLine() {
  const [open, setOpen] = React.useState(false);
  const { user } = useAuth();
  const invoiceLed = useTenantFeatures().data?.modes?.invoice_led === "on";
  const { data, isError, isFetching, refetch } = useQuery<LoweredAfterPayment>({
    queryKey: ["tenant", getTenantCookie(), "lowered-after-payment"],
    queryFn: () => apiClient.get("/invoices/lowered-after-payment").then((r) => r.data),
    enabled: invoiceLed && user?.role === "TENANT_ADMIN",
  });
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
          Invoices lowered after payment: {data.count}, {formatMoney(data.total)} in total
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
              <p>
                {formatMoney(i.lowered)} lower: {formatMoney(i.totalBefore)} to{" "}
                {formatMoney(i.totalAfter)}, by {i.by.join(", ")}
              </p>
              {i.paidBack > 0 && <p>{formatMoney(i.paidBack)} paid back to the customer</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
