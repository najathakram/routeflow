import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type {
  ProductInsightsResponse,
  ProductSalesHistory,
  ProductSalesPage,
} from "@routeflow/types";
export type { ProductSaleLine, ProductSalesHistory, ProductSalesSummary } from "@routeflow/types";

/** `limit` is clamped server-side to 1-500 (default 200) — see analytics.controller.ts. */
export function useProductSales(productId: string | null | undefined, limit?: number) {
  return useQuery<ProductSalesHistory>({
    queryKey: ["products", productId, "sales", limit],
    queryFn: () =>
      apiClient
        .get(`/analytics/product-sales/${productId}`, {
          params: limit != null ? { limit } : undefined,
        })
        .then((r) => r.data),
    enabled: !!productId,
    staleTime: 60_000,
  });
}

const clean = (p: Record<string, string | number | undefined>) =>
  Object.fromEntries(Object.entries(p).filter(([, v]) => v != null && v !== ""));

/**
 * W-1498: the product Sales card's two reads (web parity, `apps/web/lib/api/product-insights.ts`):
 * window totals/returns/margin and the first page of lines. Empty params = the server's default
 * window. Margin keys arrive only for a viewer who may see cost.
 */
export function useProductSalesWindow(
  productId: string | null | undefined,
  params: { from?: string; to?: string },
) {
  const insights = useQuery<ProductInsightsResponse>({
    queryKey: ["products", productId, "insights", params],
    queryFn: () =>
      apiClient
        .get(`/analytics/products/${productId}/insights`, { params: clean(params) })
        .then((r) => r.data),
    enabled: !!productId,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const lines = useQuery<ProductSalesPage>({
    queryKey: ["products", productId, "insights", "lines", params],
    queryFn: () =>
      apiClient
        .get(`/analytics/products/${productId}/sales`, { params: clean({ ...params, limit: 20 }) })
        .then((r) => r.data),
    enabled: !!productId,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  return { insights, lines };
}
