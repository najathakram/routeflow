import { fmt } from "@/lib/formatting";
import { invoiceCategorySummary } from "@/lib/invoice-line-sections";

/** W-1367 PR-2: per-category totals above the invoice totals; prints nothing unless `invoiceCategorySummary` has rows. */
export function CategorySummary({
  invoice,
}: {
  invoice: {
    items?: Parameters<typeof invoiceCategorySummary>[0];
    lineGrouping?: string | null;
    subtotal?: unknown;
    showCategorySummary?: boolean;
  } | null;
}) {
  // W-1367 PR-3: the tenant's live `showCategorySummary` switch (off by default) gates the block.
  const rows = invoice?.showCategorySummary
    ? invoiceCategorySummary(invoice.items ?? [], invoice.lineGrouping, invoice.subtotal)
    : null;
  if (!rows) return null;
  return (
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
  );
}
