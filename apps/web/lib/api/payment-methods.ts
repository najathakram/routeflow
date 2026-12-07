import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { getTenantCookie } from "../tenant-cookie";
import { resolvePaymentMethods, type ResolvedPaymentMethods } from "../payment-methods";

export const PAYMENT_METHODS_QUERY_KEY = "payment-methods";

/**
 * W-1474 R4w: the business's payment-method list and default (GET /invoices/payments/methods, advisory). The reply is
 * run through the shared `resolvePaymentMethods` (the one rule), so while it loads, if it fails, or if it is the wrong
 * shape, a form offers all six methods and no default, exactly as before.
 */
export function usePaymentMethods(): ResolvedPaymentMethods & { ready: boolean } {
  const { data, isFetched } = useQuery<{ methods?: unknown; defaultMethod?: unknown }>({
    queryKey: ["tenant", getTenantCookie(), PAYMENT_METHODS_QUERY_KEY],
    queryFn: () => apiClient.get("/invoices/payments/methods").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
  });
  const resolved = resolvePaymentMethods({
    paymentMethods: Array.isArray(data?.methods) ? data.methods.map(String) : null,
    defaultPaymentMethod: typeof data?.defaultMethod === "string" ? data.defaultMethod : null,
  });
  return { ...resolved, ready: isFetched };
}
