import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { INVOICE_CC_MAX } from "@routeflow/types";
import { apiClient } from "../api-client";

/** IF-8b: the business's CC list on invoice emails, as the api returns it on `GET /settings`. */
export interface InvoiceCcSettings {
  recipients: string[];
  automaticSends: boolean;
}

/** What `GET /settings` says, with a missing or malformed value read as "no list, automatic off". */
export function readInvoiceCc(
  s: { invoiceCcRecipients?: unknown; invoiceCcAutomaticSends?: unknown } | undefined,
): InvoiceCcSettings {
  const list = Array.isArray(s?.invoiceCcRecipients)
    ? (s!.invoiceCcRecipients as unknown[]).filter((a): a is string => typeof a === "string")
    : [];
  return {
    recipients: list.slice(0, INVOICE_CC_MAX),
    automaticSends: s?.invoiceCcAutomaticSends === true,
  };
}

/**
 * IF-8b: the CC list, read from the shared `GET /settings` entry (key ["settings"], the one the start mode uses).
 * A failed read is tried twice more (a blip clears itself); if it still fails, `data` is undefined and `isError` is true,
 * and a send waits (never goes with a list staff did not see) until Try again, or a retry, reads it (R-1766, R-2042).
 */
export function useInvoiceCc(opts?: { enabled?: boolean }) {
  return useQuery({
    enabled: opts?.enabled ?? true,
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: 2,
    retryDelay: (attempt) => 500 * (attempt + 1),
    select: readInvoiceCc,
  });
}

/** IF-8b: a tenant admin's save, PATCH /settings; the answer is the whole settings object. */
export function useSaveInvoiceCc() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { recipients: string[]; automaticSends: boolean }) =>
      apiClient
        .patch("/settings", {
          invoiceCcRecipients: v.recipients,
          invoiceCcAutomaticSends: v.automaticSends,
        })
        .then((r) => r.data),
    onSuccess: (data) => qc.setQueryData(["settings"], data),
  });
}
