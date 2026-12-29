import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { useStaffAccess } from "../staff-access";
import type { MarginConfig } from "@routeflow/types";
export type { MarginConfig } from "@routeflow/types";

export function useMarginConfig() {
  const { limited } = useStaffAccess(); // costs are closed to an invoicing access
  return useQuery<MarginConfig>({
    enabled: !limited,
    queryKey: ["margin-config"],
    queryFn: () => apiClient.get("/settings/margin").then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

export function useUpdateMarginConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (dto: Partial<MarginConfig>) =>
      apiClient.patch("/settings/margin", dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["margin-config"] }),
  });
}

/** Effective floor for a product category: per-category override, else the default. */
export function floorForCategory(cfg: MarginConfig | undefined, category?: string | null): number {
  if (!cfg) return 0.15;
  if (category && cfg.categoryFloors[category] != null) return cfg.categoryFloors[category];
  return cfg.defaultMarginFloor;
}
