import { useMutation, useQuery } from "@tanstack/react-query";
import type { InvoiceEditPreview, InvoiceRevisionEntry } from "@routeflow/types";
import { apiClient } from "../api-client";
import { isIssuedEditLocalRefusal } from "../issued-edit-local-refusal";
import type { CreateInvoiceDto, UpdateInvoiceItem } from "./invoices";

/**
 * IF-2.13: what an issued edit would change, from the server's planner; nothing is written. Fired by the Review step.
 * `local` says which failures the screen words itself (W-2582: a re-check words them all).
 */
export function useInvoiceEditPreview(local: (err: unknown) => boolean = isIssuedEditLocalRefusal) {
  return useMutation<
    InvoiceEditPreview,
    Error,
    { id: string } & Partial<Omit<CreateInvoiceDto, "items" | "dueDate">> & {
        dueDate?: string | null;
        items?: UpdateInvoiceItem[];
        /** W-2592: as on the save, for an undelivered order's draft. */
        expectedOrderRevisionNumber?: number;
      }
  >({
    // Offline, the default PAUSES the request and a sent sale's fields stay held with nothing said (as counter-sale.ts).
    networkMode: "always",
    meta: { localErrorToast: local },
    mutationFn: ({ id, ...dto }) =>
      apiClient.post(`/invoices/${id}/edit-preview`, dto).then((r) => r.data),
  });
}

/** IF-2.13: the invoice's revision history, read only when the panel opens. */
export function useInvoiceRevisions(id: string, enabled: boolean) {
  return useQuery<InvoiceRevisionEntry[]>({
    queryKey: ["invoices", id, "revisions"],
    queryFn: () => apiClient.get(`/invoices/${id}/revisions`).then((r) => r.data),
    enabled,
  });
}
