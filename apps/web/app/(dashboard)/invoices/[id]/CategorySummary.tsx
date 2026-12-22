import { useQuery } from "@tanstack/react-query";
import { ProductTotals, type ProductTotalsLine } from "@/components/ProductTotals";
import { apiClient } from "@/lib/api-client";
import { fmt } from "@/lib/formatting";
import { invoiceCategorySummary } from "@/lib/invoice-line-sections";

/**
 * What sits between the invoice lines and the totals: W-2719's per-product counts, then W-1367 PR-2's
 * per-category totals (nothing unless `invoiceCategorySummary` has rows).
 */
export function CategorySummary({
  invoice,
}: {
  invoice: {
    items?: Array<Parameters<typeof invoiceCategorySummary>[0][number] & ProductTotalsLine>;
    lineGrouping?: string | null;
    subtotal?: unknown;
    showCategorySummary?: boolean;
    showProductTotals?: boolean;
  } | null;
}) {
  // W-1367 PR-3: the tenant's live `showCategorySummary` switch (off by default) gates the block.
  const rows = invoice?.showCategorySummary
    ? invoiceCategorySummary(invoice.items ?? [], invoice.lineGrouping, invoice.subtotal)
    : null;
  return (
    <>
      {/* W-2719: the "invoices" place; an API that doesn't say is the default, on */}
      {invoice?.showProductTotals !== false && <ProductTotals lines={invoice?.items ?? []} />}
      {rows && (
        <div className="mt-4 flex justify-end" data-testid="category-summary">
          <div className="w-full max-w-xs text-sm">
            <p className="mb-1 font-medium">Summary by category</p>
            {rows.map((row) => (
              <div key={row.title} className="flex justify-between py-0.5">
                <span className="text-muted-foreground">{row.title}</span>
                <span className="tabular-nums">{fmt(row.total)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/**
 * W-1485 PR-4 (R10): staff only. While "Group lines by category" is on, an invoice created before it was turned on
 * (lineGrouping null) says why it is not grouped. Nothing is read for a grouped invoice or a non-staff viewer, and a
 * failed read shows nothing (the note is a courtesy, never a gate). Own read, not useInvoiceSettings: the page's tests
 * mock that module, and only staff may read /settings/invoice.
 */
export function UngroupedInvoiceNote({
  staff,
  lineGrouping,
}: {
  staff: boolean;
  lineGrouping?: string | null;
}) {
  const { data } = useQuery<{ showCategorySections?: boolean }>({
    enabled: staff && !lineGrouping,
    queryKey: ["invoice-settings"],
    queryFn: () => apiClient.get("/settings/invoice").then((r) => r.data),
  });
  if (!staff || lineGrouping || data?.showCategorySections !== true) return null;
  return (
    <p data-testid="ungrouped-invoice-note" className="text-sm text-navy/70">
      The lines on this invoice aren&apos;t grouped by category. The grouping setting applies only
      to new invoices, not to earlier or imported ones.
    </p>
  );
}
