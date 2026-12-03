import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { resolveInvoiceStartMode, type InvoiceStartMode } from "@routeflow/types";
import { apiClient } from "../api-client";

/**
 * IF-1b: how /invoices/new starts for this business, read from the shared `GET /settings` entry (key ["settings"]).
 * `retry: false`: a failed read leaves `data` undefined, and the page keeps the chooser.
 */
export function useInvoiceStartMode() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    select: (s: { invoiceStartMode?: unknown } | undefined) =>
      resolveInvoiceStartMode(s?.invoiceStartMode),
  });
}

/** IF-1b: a tenant admin's save, PATCH /settings `invoiceStartMode`; the answer is the whole settings object. */
export function useSaveInvoiceStartMode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (mode: InvoiceStartMode) =>
      apiClient.patch("/settings", { invoiceStartMode: mode }).then((r) => r.data),
    onSuccess: (data) => qc.setQueryData(["settings"], data),
  });
}
