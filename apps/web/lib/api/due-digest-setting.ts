import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { DUE_ALERT_OFFSET_VALUES } from "@routeflow/types";
import type { DueAlertOffsets, PoliciesResponse } from "@routeflow/types";
import { usePolicies } from "./customer-oversell";

/**
 * W-2349. The tenant-wide `invoicing.dueAlertOffsets` policy: when staff get the daily email of invoices coming due
 * or late. Reads the TENANT row out of GET /policies; writes PUT /policies/:key. The server default is `off`, so no
 * stored row reads as that. Same shape as statement-grouping-setting.ts.
 */
export const DUE_DIGEST_POLICY_KEY = "invoicing.dueAlertOffsets";
export const DUE_DIGEST_REASON = "Changed in Settings";

/** Pure: the tenant's cadence. `null` while there is nothing to read; an unknown stored value reads as `off`. */
export function dueDigestCurrent(res: PoliciesResponse | undefined): DueAlertOffsets | null {
  const entry = res?.policies?.find((p) => p.key === DUE_DIGEST_POLICY_KEY);
  if (!entry) return null;
  const row = entry.active.find((r) => r.scopeType === "TENANT");
  const value = row ? row.value : entry.default;
  return (DUE_ALERT_OFFSET_VALUES as readonly unknown[]).includes(value)
    ? (value as DueAlertOffsets)
    : "off";
}

export function useDueDigestCadence() {
  const q = usePolicies();
  return { ...q, current: dueDigestCurrent(q.data) };
}

export function useSetDueDigestCadence() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, DueAlertOffsets>({
    mutationFn: (value) =>
      apiClient.put(`/policies/${DUE_DIGEST_POLICY_KEY}`, {
        scopeType: "TENANT",
        value,
        reason: DUE_DIGEST_REASON,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["policies"] }),
  });
}
