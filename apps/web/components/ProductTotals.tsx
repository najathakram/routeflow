import { useQueries, useQuery } from "@tanstack/react-query";
import {
  DEFAULT_PRODUCT_TOTALS_PLACES,
  formatLineWord,
  summarizeByProduct,
  wrapBetween,
  type CountableLine,
  type ProductLine,
  type ProductTotalsPlace,
} from "@routeflow/pricing";
import { apiClient } from "@/lib/api-client";
import { useLineProducts } from "@/lib/api/products";
import { useOptionalAuth } from "@/lib/auth-context";
import { totalsProduct, type TotalsProduct } from "@/lib/totals-product";

export type ProductTotalsLine = Omit<CountableLine, "product"> & {
  productId?: string | null;
  product?: (CountableLine["product"] & TotalsProduct) | null;
};

/**
 * W-2719: every flavor of a product added up, under the lines, so a pile can be checked against the
 * invoice. A screen aid only: never printed (a browser print can reach the customer).
 */
export function ProductTotals({
  lines,
  picked,
  as: Heading = "h3",
  adding = false,
}: {
  lines: ReadonlyArray<ProductTotalsLine>;
  picked: ReadonlyArray<ProductLine>;
  as?: "h3" | "h4";
  /** A line is left out until its product is read: say so. */
  adding?: boolean;
}) {
  const rows = summarizeByProduct(
    lines,
    (line) => (line.productId || line.product ? (line.product ?? undefined) : null),
    picked,
  );
  if (!rows.length) return null;
  return (
    <section
      aria-labelledby="product-totals-heading"
      className="mt-4 border-t border-surface-border pt-4 text-sm text-navy print:hidden"
    >
      <Heading id="product-totals-heading" className="mb-1 font-medium">
        Total by product
      </Heading>
      <ul>
        {rows.map((row) => (
          <li key={row.key} className="flex justify-between gap-4 py-1">
            <span className="min-w-0 break-words text-navy/70">{row.name}</span>
            <span className="max-w-[65%] shrink-0 text-right tabular-nums">
              {wrapBetween(row.headline)}
              {row.detail && (
                <span className="block text-xs text-navy/70">{wrapBetween(row.detail)}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
      {rows.some((r) => r.unclear && r.headline === formatLineWord(r.lines)) && (
        <p className="py-1 text-xs text-navy/70">
          Where a product shows lines, its quantities can&apos;t be added up safely. Count them from
          the lines above.
        </p>
      )}
      {adding && (
        <p role="status" className="py-1 text-xs text-navy/70">
          Adding the new product…
        </p>
      )}
    </section>
  );
}

/**
 * W-2719: the confirmed product lines if this business shows the block in a place, else null. Nothing while
 * the settings load (no flash of a list it turned off); the default if they can't be read. Never for a customer.
 */
export function useProductTotalsPlace(place: ProductTotalsPlace): ProductLine[] | null {
  // GET /settings is staff-only: a CUSTOMER never asks (and a refused read would show the default)
  const isCustomer = useOptionalAuth()?.user?.role === "CUSTOMER";
  const { data, isError } = useQuery<{ productTotalsPlaces?: ProductTotalsPlace[] }>({
    enabled: !isCustomer,
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
  });
  const on =
    !isCustomer &&
    (!!data || isError) &&
    (data?.productTotalsPlaces ?? DEFAULT_PRODUCT_TOTALS_PLACES).includes(place);
  // the lines are a long list, so GET /settings, which every page loads, doesn't carry them
  const lines = useQuery<{ productLines?: ProductLine[] }>({
    enabled: on,
    queryKey: ["invoice-settings"],
    queryFn: () => apiClient.get("/settings/invoice").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
  });
  return on && (lines.data || lines.isError) ? (lines.data?.productLines ?? []) : null;
}

/** The block, only where the setting has this place on. */
export function PlaceTotals({
  place,
  ...block
}: { place: ProductTotalsPlace } & Omit<Parameters<typeof ProductTotals>[0], "picked">) {
  const picked = useProductTotalsPlace(place);
  return picked && <ProductTotals {...block} picked={picked} />;
}

/**
 * The counter's block. W-3561: the lines of a resumed parked sale hold no product (a parked sale has a size
 * limit), so those are read, all in one request. Until then, or if that fails, no list.
 */
export function CounterTotals({ lines }: { lines: ReadonlyArray<ProductTotalsLine> }) {
  const picked = useProductTotalsPlace("counter");
  const bare = lines.filter((l) => picked && !l.product).map((l) => l.productId ?? "");
  const read = new Map(useLineProducts(bare).data.map((p) => [p.id, p]));
  const whole = lines.map((l) => {
    const p = l.product ? undefined : read.get(l.productId);
    const words = { packLabel: p?.packLabel, baseLabel: p?.baseUnitLabel };
    return p ? { ...l, ...words, product: totalsProduct(p) } : l;
  });
  return picked && <ProductTotals lines={whole} picked={picked} />;
}

/** The line figures the two edit screens hold. */
export interface EditedLine {
  id?: string;
  productId?: string | null;
  systemKind?: string | null;
  qty: number;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  unitLabel?: string | null;
}

/** What the loaded document already knows about its rows. */
export interface StoredLine {
  id?: string;
  productId?: string | null;
  product?: unknown;
  qty?: unknown;
  boxes?: unknown;
  unitsPerBox?: unknown;
  unitLabel?: string | null;
  packLabel?: string | null;
  baseLabel?: string | null;
}

/**
 * The block for a form being edited (Edit invoice, editing an order). A product the document didn't
 * come with (just added by search, scan or create) is read by id; its line joins when it answers.
 */
export function EditedTotals({
  place,
  lines,
  stored,
}: {
  place: ProductTotalsPlace;
  lines: ReadonlyArray<EditedLine>;
  stored: ReadonlyArray<StoredLine>;
}) {
  const picked = useProductTotalsPlace(place);
  const known = new Map<string, unknown>(stored.map((s) => [s.productId ?? "", s.product]));
  const added = [...new Set(lines.map((l) => l.productId))].filter(
    (id): id is string => !!id && !totalsProduct(known.get(id)),
  );
  const read = useQueries({
    queries: added.map((id) => ({
      queryKey: ["products", id], // useProduct's own cache entry
      queryFn: () => apiClient.get(`/products/${id}`).then((r) => r.data),
      enabled: !!picked,
    })),
  });
  added.forEach((id, i) => known.set(id, read[i]?.data));
  // lines already counted stay while a new product loads; a read that failed still hides the list
  const loading = new Set(added.filter((_, i) => read[i]?.isLoading));
  if (!picked) return null;
  return (
    <ProductTotals
      as="h4"
      picked={picked}
      adding={loading.size > 0}
      lines={lines
        .filter((l) => !loading.has(l.productId ?? ""))
        .map((l) => {
          const row = stored.find((s) => s.id === l.id && s.productId === l.productId);
          return {
            ...l,
            packLabel: row?.packLabel,
            baseLabel: row?.baseLabel,
            product: l.productId ? totalsProduct(known.get(l.productId)) : undefined,
          };
        })}
    />
  );
}
