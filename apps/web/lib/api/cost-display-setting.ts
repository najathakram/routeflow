import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PoliciesResponse } from "@routeflow/types";
import { apiClient } from "../api-client";
import { usePolicies } from "./customer-oversell";

/**
 * The tenant policy `pricing.costDisplay` (W-2207 / W-3689): how a page with cost figures starts. Pages read it from
 * `GET /tenants/me/features` modes; this file is the Settings card's read and write.
 */
export const COST_DISPLAY_POLICY_KEY = "pricing.costDisplay";
export const COST_DISPLAY_REASON = "Changed in Settings";

/** The two choices offered. The server also holds "standard" (nothing chosen, the default) and "off" (no eye at all). */
export const COST_START_VALUES = ["hidden", "visible"] as const;
export type CostStart = (typeof COST_START_VALUES)[number];

/** Pure: the stored value, or the server's default. `null` while there is nothing to read. */
export function costDisplayValue(res: PoliciesResponse | undefined): string | null {
  const entry = res?.policies?.find((p) => p.key === COST_DISPLAY_POLICY_KEY);
  if (!entry) return null;
  const value = entry.active.find((r) => r.scopeType === "TENANT")?.value ?? entry.default;
  return typeof value === "string" ? value : null;
}

export function useCostDisplaySetting() {
  const q = usePolicies();
  return { ...q, value: costDisplayValue(q.data) };
}

export function useSetCostDisplay() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, CostStart>({
    mutationFn: (value) =>
      apiClient.put(`/policies/${COST_DISPLAY_POLICY_KEY}`, {
        scopeType: "TENANT",
        value,
        reason: COST_DISPLAY_REASON,
      }),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["policies"] }),
        // Every page reads the start from the features answer (["tenant", slug, "features"])
        qc.invalidateQueries({ queryKey: ["tenant"] }),
      ]),
  });
}
