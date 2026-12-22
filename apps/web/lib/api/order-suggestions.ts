import { useQuery } from "@tanstack/react-query";
import type { OrderSuggestionsResponse } from "@routeflow/types";
import { apiClient } from "../api-client";

/**
 * "Usually buys" + "Order again" for the staff New Order modal: the customer's top products and last
 * five orders (product + qty + unit, never a price). Staff only; nothing fetches until a customer is
 * chosen. A failure just hides the suggestions bar — it never blocks entering an order.
 */
export function useOrderSuggestions(
  customerId: string | null | undefined,
  /** Sell again: also read this one sale of the customer (`order` in the answer). */
  orderId?: string | null,
) {
  const query = orderId ? `?orderId=${encodeURIComponent(orderId)}` : "";
  return useQuery<OrderSuggestionsResponse>({
    queryKey: ["customers", customerId, "order-suggestions", ...(orderId ? [orderId] : [])],
    queryFn: () =>
      apiClient.get(`/customers/${customerId}/order-suggestions${query}`).then((r) => r.data),
    enabled: !!customerId,
    // A named sale is re-read on every opening: its answer carries the prices the new lines start from.
    ...(orderId ? { staleTime: 0, refetchOnMount: "always" as const } : { staleTime: 30_000 }),
    retry: false,
  });
}
