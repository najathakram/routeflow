import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";

export type ImportFileStatus =
  "QUEUED" | "PROCESSING" | "CLEAN" | "NEEDS_REVIEW" | "DUPLICATE" | "FAILED" | "POSTED";
export type ImportBatchStatus = "PROCESSING" | "READY" | "POSTED" | "PARTIALLY_POSTED";

export interface ImportBatch {
  id: string;
  status: ImportBatchStatus;
  totalFiles: number;
  cleanCount: number;
  reviewCount: number;
  dupeCount: number;
  postedCount: number;
  meteredScans: number;
  createdAt: string;
  postedAt: string | null;
}

/** One line item as extracted by the AI scan, echoed back inside extractedPayload. */
export interface ImportScanLine {
  extractedName?: string;
  sku?: string | null;
  /** Units per box/case/pack, ONLY when the line explicitly shows one (else null). */
  packSize?: number | null;
  qty?: number;
  unitCost?: number;
  lineTotal?: number | null;
  matchedProductId?: string | null;
  matchedProductName?: string | null;
  confidence?: "high" | "medium" | "low" | "none";
  /** Up to 5 "did you mean" suggestions when the line has no confident match. */
  candidates?: { productId: string; name: string; sku: string | null; score: number }[];
  /** True once the operator has explicitly mapped or dismissed this line. */
  reviewed?: boolean;
}

export interface ImportExtractedPayload {
  supplier?: string | null;
  invoiceNumber?: string | null;
  invoiceDate?: string | null;
  total?: number | null;
  items?: ImportScanLine[];
}

export interface ImportQueueItem {
  id: string;
  batchId: string;
  filename: string | null;
  status: ImportFileStatus;
  supplierName: string | null;
  /** Resolved Supplier id, once the extracted name was matched (or the operator picked one). */
  supplierMatchId: string | null;
  invoiceNumber: string | null;
  total: string | null;
  unmatchedLines: number;
  duplicateOfInvoiceId: string | null;
  /** The bill a held row points at, and whether a person may say it is not that one. */
  duplicateBillNumber?: string;
  canDismiss?: boolean;
  errorMessage: string | null;
  createdAt: string;
  extractedPayload: ImportExtractedPayload | null;
  /** Lines with no product match that the operator hasn't looked at yet — blocks resolving. */
  unreviewedLines: number;
  /** A supplier name was detected but never linked to a Supplier record — also blocks resolving. */
  supplierUnresolved: boolean;
}

export interface BatchDetail {
  batch: ImportBatch;
  items: ImportQueueItem[];
}

const KEY = ["import", "batch"] as const;

export function useBatches() {
  return useQuery<ImportBatch[]>({
    queryKey: [...KEY, "list"],
    queryFn: () => apiClient.get("/import/batch").then((r) => r.data),
  });
}

export function useBatch(id: string | undefined) {
  return useQuery<BatchDetail>({
    queryKey: [...KEY, id],
    queryFn: () => apiClient.get(`/import/batch/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

export function useCreateBatch() {
  return useMutation<ImportBatch, Error, void>({
    mutationFn: () => apiClient.post("/import/batch", {}).then((r) => r.data),
  });
}

export function useScanFile() {
  const qc = useQueryClient();
  return useMutation<ImportQueueItem, Error, { batchId: string; file: File }>({
    mutationFn: ({ batchId, file }) => {
      const form = new FormData();
      form.append("files", file);
      return apiClient
        .post(`/import/batch/${batchId}/scan`, form, {
          headers: { "Content-Type": "multipart/form-data" },
          timeout: 120_000,
        })
        .then((r) => r.data);
    },
    onSuccess: (_d, { batchId }) => qc.invalidateQueries({ queryKey: [...KEY, batchId] }),
  });
}

export function useResolveItem(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<ImportQueueItem, Error, { batchId: string; itemId: string }>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ itemId }) =>
      apiClient.post(`/import/batch/items/${itemId}/resolve`).then((r) => r.data),
    onSuccess: (_d, { batchId }) => qc.invalidateQueries({ queryKey: [...KEY, batchId] }),
  });
}

export interface UpdateBatchItemLinePatch {
  index: number;
  productId?: string;
  keepCustom?: boolean;
}

/** Review UI: remap lines to products, keep some as custom, and/or link a supplier. */
export function useUpdateBatchItem(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<
    ImportQueueItem,
    Error,
    { batchId: string; itemId: string; supplierId?: string; lines?: UpdateBatchItemLinePatch[] }
  >({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ itemId, supplierId, lines }) =>
      apiClient.patch(`/import/batch/items/${itemId}`, { supplierId, lines }).then((r) => r.data),
    onSuccess: (_d, { batchId }) => qc.invalidateQueries({ queryKey: [...KEY, batchId] }),
  });
}

export function usePostBatch() {
  const qc = useQueryClient();
  // `adopted` = a create-time 409 matched an existing bill by number and the
  // item was linked to it instead of double-created; `duplicates` = items
  // pushed back to DUPLICATE. Both were returned by the server all along —
  // dropping them made an all-adopted run report "Posted 0 bills".
  return useMutation<
    {
      posted: number;
      adopted: number;
      duplicates: number;
      /** CLEAN items that still held an unconfirmed product guess and went back to review. */
      backToReview: number;
      /** Items that stay CLEAN with the reason on them. */
      failed?: number;
      batchStatus: string;
    },
    Error,
    { id: string }
  >({
    mutationFn: ({ id }) => apiClient.post(`/import/batch/${id}/post`).then((r) => r.data),
    // The page says why itself.
    meta: { localErrorToast: true },
    // Also after a refusal: its reason is on the row by then.
    onSettled: (_d, _e, { id }) => {
      qc.invalidateQueries({ queryKey: [...KEY, id] });
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
    },
  });
}

/** The post-result toast. Reads well when nothing posted (every item went back to review). */
export function postBatchToast(r: {
  posted: number;
  adopted: number;
  duplicates: number;
  backToReview: number;
  failed?: number;
}) {
  const failed = r.failed ?? 0;
  // A retry that adopts an unfinished bill receives it, so stock moves there too.
  const parts = [
    r.posted > 0 || r.adopted > 0 ? "Stock and costs updated" : "",
    r.backToReview > 0 ? `${r.backToReview} sent back to review (product not confirmed)` : "",
    r.adopted > 0 ? `${r.adopted} linked to existing bills` : "",
    r.duplicates > 0 ? `${r.duplicates} held as duplicates` : "",
    failed > 0
      ? `${failed} couldn't be posted (the reason is on ${failed === 1 ? "its" : "each"} row)`
      : "",
  ].filter(Boolean);
  return {
    title: r.posted > 0 ? `Posted ${r.posted} bill${r.posted === 1 ? "" : "s"}` : "No bills posted",
    description: parts.join(" \u00b7 "),
    // A refused bill, or nothing went through and something was held back: not a success.
    variant: (failed > 0 || (r.posted === 0 && r.adopted === 0 && r.backToReview > 0)
      ? "warning"
      : "success") as "warning" | "success",
  };
}
