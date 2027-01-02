import { Badge, cn } from "@routeflow/ui/web";
import { lowStockThreshold } from "@routeflow/types";
import { formatQty } from "@/lib/format";
import { STOCK_BADGE, stockState } from "@/lib/stock-status";

export type ProductStatus = "IN_STOCK" | "LOW" | "OUT_OF_STOCK" | "INACTIVE";
export type ProductStockFilter = "" | "IN_STOCK" | "LOW" | "OUT_OF_STOCK" | "INACTIVE";

/** An inactive product is its own status — never folded into "Out of Stock" (WS7). */
export function getProductStatus(p: {
  isActive: boolean;
  currentStock: number;
  reorderPoint?: number | null;
}): ProductStatus {
  if (!p.isActive) return "INACTIVE";
  // OB-9 (W-1882): the one rule (`stockState`), the same one the inventory table and cards read.
  const state = stockState(p);
  return state === "out" ? "OUT_OF_STOCK" : state === "low" ? "LOW" : "IN_STOCK";
}

/** The detail page's badge status: the same threshold as the list, plus the FAMILY exception (no stock badge). */
export function getDetailStockStatus(
  currentStock: number,
  isActive: boolean,
  kind?: string,
  reorderPoint?: number | null,
): "IN_STOCK" | "LOW" | "OUT_OF_STOCK" {
  if (kind === "FAMILY") return "IN_STOCK"; // a non-stocked container: no stock badge
  if (!isActive) return "OUT_OF_STOCK";
  if (currentStock <= 0) return "OUT_OF_STOCK";
  if (currentStock <= lowStockThreshold(reorderPoint)) return "LOW";
  return "IN_STOCK";
}

/** The dashboard's low-stock link (`/products?lowStock=true`) opens the page on the Low Stock chip. */
export function initialStockFilter(lowStockParam: string | null | undefined): ProductStockFilter {
  return lowStockParam === "true" ? "LOW" : "";
}

/** The navy status chip: the products list and the inventory Stock tab (OB-11) share this look. */
export const STATUS_CHIP_CLASS = cn(
  "inline-flex h-7 items-center max-md:min-h-11 gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors",
  "border-surface-border bg-white text-navy hover:bg-surface-raised",
  "data-[state=on]:border-navy data-[state=on]:bg-navy data-[state=on]:text-white data-[state=on]:hover:bg-navy",
);

export const STOCK_FILTER_CHIPS: ReadonlyArray<{ value: ProductStockFilter; label: string }> = [
  { value: "", label: "Active" },
  { value: "IN_STOCK", label: STOCK_BADGE.ok.label },
  { value: "LOW", label: STOCK_BADGE.low.label },
  { value: "OUT_OF_STOCK", label: STOCK_BADGE.out.label },
  { value: "INACTIVE", label: "Inactive" },
];

/**
 * The list/export query params for a filter chip. "Inactive" is `isActive=false` with no stockStatus
 * (the server's IN_STOCK/LOW filters force isActive=true, so combining would return nothing). The
 * server's OUT_OF_STOCK filter is `isActive=false OR currentStock<=0`, so that chip pins
 * `isActive=true` or inactive products would leak in and wear the Inactive badge. OB-9 F030: the default
 * (first) chip is "Active" and pins `isActive=true`, so inactive products only show behind the Inactive chip.
 */
export function stockFilterParams(filter: ProductStockFilter): {
  stockStatus?: "IN_STOCK" | "LOW" | "OUT_OF_STOCK";
  isActive?: boolean;
} {
  if (filter === "INACTIVE") return { isActive: false };
  if (filter === "OUT_OF_STOCK") return { stockStatus: "OUT_OF_STOCK", isActive: true };
  if (filter) return { stockStatus: filter };
  return { isActive: true };
}

/** The category filter's "No category" choice: none of its own and none from its main product. */
export const NO_CATEGORY = "__none__";

/** The list/export query params for the category filter. */
export const categoryFilterParams = (value: string) =>
  value === NO_CATEGORY ? { uncategorized: true } : { category: value || undefined };

/**
 * The count line the product header and stock card show ("4 in stock"). owner ruling 2026-12-08: Switch to red,
 * overturns Row 330b: the LIST badge now reads "Out of stock" in red (ProductStatusBadge); this line keeps the real
 * count. A negative count never reads "-2 in stock": it clamps to 0 and says how many were sold past it.
 */
export function stockCountLabel(currentStock: number | null | undefined): string {
  const n = Number(currentStock ?? 0);
  if (Number.isFinite(n) && n < 0) return `0 in stock · ${formatQty(-n)} oversold`;
  return `${formatQty(n)} in stock`;
}

export function ProductStatusBadge({
  status,
  currentStock,
}: {
  status: ProductStatus;
  currentStock?: number | null;
}) {
  if (status === "INACTIVE") return <Badge variant="neutral" label="Inactive" />;
  if (status === "OUT_OF_STOCK") {
    // owner ruling 2026-12-08: Switch to red, overturns Row 330b. A negative count keeps "· N oversold".
    const n = Number(currentStock ?? 0);
    const label =
      Number.isFinite(n) && n < 0
        ? `${STOCK_BADGE.out.label} · ${formatQty(-n)} oversold`
        : STOCK_BADGE.out.label;
    return (
      <Badge
        variant={STOCK_BADGE.out.variant}
        label={label}
        title={label}
        className="h-auto min-h-[21px] max-w-full whitespace-normal py-0.5 leading-tight"
      />
    );
  }
  if (status === "LOW")
    return <Badge variant={STOCK_BADGE.low.variant} label={STOCK_BADGE.low.label} />;
  return <Badge variant={STOCK_BADGE.ok.variant} label={STOCK_BADGE.ok.label} />;
}
