import { useQuery } from "@tanstack/react-query";
import type { FollowUpPage } from "@routeflow/types/api/follow-up";
import { apiClient } from "../api-client";

/** W-1490: the Follow up worklist (read only). Omit `limit` to get the tenant's daily batch. */
export function useFollowUpWorklist(
  params: { limit?: number; offset?: number } = {},
  enabled = true,
) {
  return useQuery<FollowUpPage>({
    queryKey: ["collections", "follow-up", params.limit ?? null, params.offset ?? 0],
    enabled,
    queryFn: () => apiClient.get("/collections/follow-up", { params }).then((r) => r.data),
  });
}
