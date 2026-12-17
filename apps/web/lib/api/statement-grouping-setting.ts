import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type { PoliciesResponse } from "@routeflow/types";
import { usePolicies } from "./customer-oversell";

/**
 * The tenant-wide `invoicing.statementGrouping` policy: how customer statements group invoices.
 * Reads the TENANT row out of GET /policies (OPERATOR); writes PUT /policies/:key (the server holds
 * the permission, reason required). The server default is `status`, so no stored row reads as that.
 * The offered values come from the registry's own schema, so a new value needs no change here.
 */
export const STATEMENT_GROUPING_POLICY_KEY = "invoicing.statementGrouping";
export const STATEMENT_GROUPING_REASON = "Changed in Settings";

export interface StatementGroupingView {
  /** The values the policy allows, in registry order. */
  options: string[];
  /** The tenant's value; a stored value that is not offered reads as the default. */
  current: string;
}

/** Pure: the tenant's grouping and the values on offer. `null` while there is nothing to read. */
export function statementGroupingView(
  res: PoliciesResponse | undefined,
): StatementGroupingView | null {
  const entry = res?.policies?.find((p) => p.key === STATEMENT_GROUPING_POLICY_KEY);
  if (!entry || typeof entry.default !== "string") return null;
  const allowed = (entry.schema as { enum?: unknown } | undefined)?.enum;
  const options = Array.isArray(allowed)
    ? allowed.filter((v): v is string => typeof v === "string")
    : [entry.default];
  const row = entry.active.find((r) => r.scopeType === "TENANT");
  const value = row ? row.value : entry.default;
  return {
    options,
    current: typeof value === "string" && options.includes(value) ? value : entry.default,
  };
}

export function useStatementGrouping() {
  const q = usePolicies();
  return { ...q, view: statementGroupingView(q.data) };
}

export function useSetStatementGrouping() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (value) =>
      apiClient.put(`/policies/${STATEMENT_GROUPING_POLICY_KEY}`, {
        scopeType: "TENANT",
        value,
        reason: STATEMENT_GROUPING_REASON,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["policies"] }),
  });
}
