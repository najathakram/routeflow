import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type { PoliciesResponse } from "@routeflow/types";
import { usePolicies } from "./customer-oversell";

/**
 * The tenant-wide `orders.packingSlipAllPaths` policy: which orders get a packing slip. Reads the
 * TENANT row out of GET /policies (OPERATOR); writes PUT /policies/:key (TENANT_ADMIN, reason
 * required). The server default is `all_paths`, so no stored row reads as "every order".
 */
export const PACKING_SLIP_POLICY_KEY = "orders.packingSlipAllPaths";
export type PackingSlipMode = "all_paths" | "ship_only";
export const PACKING_SLIP_REASON = "Changed in Settings";

/** Pure: the tenant's mode. Only the exact value "ship_only" narrows; anything else is the default, every order. */
export function packingSlipMode(res: PoliciesResponse | undefined): PackingSlipMode | null {
  const entry = res?.policies?.find((p) => p.key === PACKING_SLIP_POLICY_KEY);
  if (!entry) return null;
  const row = entry.active.find((r) => r.scopeType === "TENANT");
  const value = row ? row.value : entry.default;
  return value === "ship_only" ? "ship_only" : "all_paths";
}

export function usePackingSlipMode() {
  const q = usePolicies();
  return { ...q, mode: packingSlipMode(q.data) };
}

export function useSetPackingSlipMode() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, PackingSlipMode>({
    mutationFn: (mode) =>
      apiClient.put(`/policies/${PACKING_SLIP_POLICY_KEY}`, {
        scopeType: "TENANT",
        value: mode,
        reason: PACKING_SLIP_REASON,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["policies"] }),
  });
}
