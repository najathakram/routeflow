import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FollowUpPage } from "@routeflow/types/api/follow-up";
import { apiClient } from "../api-client";

/** W-1490: the Follow up worklist (read only). Omit `limit` to get the tenant's daily batch. */
export function useFollowUpWorklist(
  params: { limit?: number; offset?: number; promised?: boolean; disputed?: boolean } = {},
  enabled = true,
) {
  return useQuery<FollowUpPage>({
    queryKey: [
      "collections",
      "follow-up",
      params.limit ?? null,
      params.offset ?? 0,
      params.promised ?? false,
      params.disputed ?? false,
    ],
    enabled,
    queryFn: () => apiClient.get("/collections/follow-up", { params }).then((r) => r.data),
  });
}

/** W-1983: record a promise to pay (replaces the live one), or clear it. Both refresh the worklist. */
export function useRecordPromise() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { invoiceId: string; amount: number; date: string }>({
    mutationFn: (body) => apiClient.post("/collections/promises", body).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

export function useClearPromise() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (invoiceId) =>
      apiClient.delete(`/collections/promises/${invoiceId}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

/** W-1984: open a dispute (a flag only) or resolve it. Both refresh the worklist. */
export function useOpenDispute() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { invoiceId: string; reason: string }>({
    mutationFn: (body) => apiClient.post("/collections/disputes", body).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

export function useResolveDispute() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { invoiceId: string; note: string }>({
    mutationFn: ({ invoiceId, note }) =>
      apiClient.post(`/collections/disputes/${invoiceId}/resolve`, { note }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}
