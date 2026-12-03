import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { AccountStatement } from "@routeflow/types";
import { apiClient } from "../api-client";
import type { Read } from "../order-account-strip";

/** Paused offline = failed, never a spinner. */
export function readOf<T, U>(q: UseQueryResult<T>, pick: (d: T) => U): Read<U> {
  if (q.isSuccess) return { state: "ready", data: pick(q.data) };
  if (q.isError || q.fetchStatus === "paused") return { state: "failed" };
  return { state: "loading" };
}

/**
 * B1587: the strip reads ONE statement, `GET /customers/:id/account-statement` (SA-1078), the same read the web strip
 * uses. Its open balance, open invoices (uncapped, oldest first, a delivered unsent draft included, with the server's
 * own days late) are one snapshot, so the figure and the rows cannot disagree.
 */
export function useOrderAccountStrip(customerId: string | null) {
  const id = customerId ?? "";
  const statement = useQuery<AccountStatement>({
    queryKey: ["customers", id, "statement", "account"],
    queryFn: () => apiClient.get(`/customers/${id}/account-statement`).then((r) => r.data),
    enabled: !!id,
  });
  return {
    account: readOf(statement, (s) => ({ openBalance: s.openBalance, rows: s.openInvoices })),
    retry: () => {
      void statement.refetch();
    },
  };
}
