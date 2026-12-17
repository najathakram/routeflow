import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { STATEMENT_GROUPING_VALUES } from "@routeflow/types";
import type { PoliciesResponse, StatementGrouping } from "@routeflow/types";
import { usePolicies } from "./customer-oversell";

/**
 * The tenant-wide `invoicing.statementGrouping` policy: how customer statements group invoices.
 * Reads the TENANT row out of GET /policies (OPERATOR); writes PUT /policies/:key (the server holds
 * the permission, reason required). The server default is `status`, so no stored row reads as that.
 * The offered values are the registry's own, narrowed to the ones this screen has words for.
 */
export const STATEMENT_GROUPING_POLICY_KEY = "invoicing.statementGrouping";
export const STATEMENT_GROUPING_REASON = "Changed in Settings";

export interface StatementGroupingView {
  /** The values the policy allows, in registry order. */
  options: StatementGrouping[];
  /** The tenant's value; a stored value that is not offered reads as the default, `status`. */
  current: StatementGrouping;
}

/** Pure: the tenant's grouping and the values on offer. `null` while there is nothing to read. */
export function statementGroupingView(
  res: PoliciesResponse | undefined,
): StatementGroupingView | null {
  const entry = res?.policies?.find((p) => p.key === STATEMENT_GROUPING_POLICY_KEY);
  if (!entry || typeof entry.default !== "string") return null;
  const allowed = (entry.schema as { enum?: unknown } | undefined)?.enum;
  // Only values this screen has words for: a raw key never reaches the screen.
  const known = (v: unknown): v is StatementGrouping =>
    (STATEMENT_GROUPING_VALUES as readonly unknown[]).includes(v);
  const options = Array.isArray(allowed) ? allowed.filter(known) : [];
  const row = entry.active.find((r) => r.scopeType === "TENANT");
  const value = row ? row.value : entry.default;
  return { options, current: known(value) && options.includes(value) ? value : "status" };
}

export function useStatementGrouping() {
  const q = usePolicies();
  return { ...q, view: statementGroupingView(q.data) };
}

export function useSetStatementGrouping() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, StatementGrouping>({
    mutationFn: (value) =>
      apiClient.put(`/policies/${STATEMENT_GROUPING_POLICY_KEY}`, {
        scopeType: "TENANT",
        value,
        reason: STATEMENT_GROUPING_REASON,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["policies"] }),
  });
}
