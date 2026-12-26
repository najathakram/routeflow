import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { getTenantCookie } from "../tenant-cookie";
import {
  resolvePaymentMethods,
  type ResolvedPaymentMethods,
  type SelectablePaymentMethod,
} from "../payment-methods";

export const PAYMENT_METHODS_QUERY_KEY = "payment-methods";

/**
 * W-1474 R4w: the business's payment-method list and default (GET /invoices/payments/methods, advisory). The reply is
 * run through the shared `resolvePaymentMethods` (the one rule), so while it loads, if it fails, or if it is the wrong
 * shape, a form offers all six methods and no default, exactly as before.
 */
export function usePaymentMethods(): ResolvedPaymentMethods & { ready: boolean } {
  const { data, isSuccess } = useQuery<{ methods?: unknown; defaultMethod?: unknown }>({
    queryKey: ["tenant", getTenantCookie(), PAYMENT_METHODS_QUERY_KEY],
    queryFn: () => apiClient.get("/invoices/payments/methods").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
  });
  const resolved = resolvePaymentMethods({
    paymentMethods: Array.isArray(data?.methods) ? data.methods.map(String) : null,
    defaultPaymentMethod: typeof data?.defaultMethod === "string" ? data.defaultMethod : null,
  });
  return { ...resolved, ready: isSuccess };
}

/**
 * W-2957: how this customer last paid, when the business still offers it; null while it loads, if it fails, or for a
 * customer who never paid. Asked once per open form (never on a window focus: it must not move a form being filled).
 */
export function useLastPaymentMethod(customerId?: string): SelectablePaymentMethod | null {
  const { data } = useQuery<{ methods?: unknown; lastMethod?: unknown }>({
    queryKey: ["tenant", getTenantCookie(), PAYMENT_METHODS_QUERY_KEY, customerId],
    queryFn: () =>
      apiClient.get("/invoices/payments/methods", { params: { customerId } }).then((r) => r.data),
    enabled: !!customerId,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const offered = Array.isArray(data?.methods) ? data.methods.map(String) : null;
  return (
    resolvePaymentMethods({ paymentMethods: offered }).methods.find(
      (m) => m === data?.lastMethod,
    ) ?? null
  );
}
