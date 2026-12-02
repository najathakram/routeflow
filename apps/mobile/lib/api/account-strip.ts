import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { OPEN_INVOICE_STATUS_VALUES } from "@routeflow/types";
import { apiClient } from "../api-client";
import type { CustomerStatement } from "./customers";
import type { Read, StripInvoice } from "../order-account-strip";

type InvoicePage = { data?: StripInvoice[]; meta?: { total?: number } };

/** Paused offline = failed, never a spinner. */
export function readOf<T, U>(q: UseQueryResult<T>, pick: (d: T) => U): Read<U> {
  if (q.isSuccess) return { state: "ready", data: pick(q.data) };
  if (q.isError || q.fetchStatus === "paused") return { state: "failed" };
  return { state: "loading" };
}

const useInvoiceList = (key: string, id: string, params: Record<string, unknown>) =>
  useQuery<InvoicePage>({
    queryKey: ["invoices", "account-strip", key, id],
    queryFn: () =>
      apiClient
        .get("/invoices", {
          params: { customerId: id, page: 1, ...params },
          paramsSerializer: { indexes: null },
        })
        .then((r) => r.data),
    enabled: !!id,
  });

export function useOrderAccountStrip(customerId: string | null) {
  const id = customerId ?? "";
  const statement = useQuery<CustomerStatement>({
    queryKey: ["customers", id, "statement"],
    queryFn: () => apiClient.get(`/customers/${id}/statement`).then((r) => r.data),
    enabled: !!id,
  });
  const open = useInvoiceList("open", id, {
    statuses: [...OPEN_INVOICE_STATUS_VALUES],
    sortBy: "issueDate",
    sortOrder: "asc",
    limit: 100,
  });
  const overdue = useInvoiceList("overdue", id, {
    isOverdue: true,
    sortBy: "dueDate",
    sortOrder: "asc",
    limit: 1,
  });
  const settings = useQuery<{ timezone?: string | null }>({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    enabled: !!id,
  });
  return {
    owed: readOf(statement, (s) => s.outstandingAmount),
    open: readOf(open, (p) => ({
      rows: p.data ?? [],
      total: p.meta?.total ?? p.data?.length ?? 0,
    })),
    overdue: readOf(overdue, (p) => ({
      total: p.meta?.total ?? 0,
      oldestDueDate: p.data?.[0]?.dueDate ?? null,
    })),
    zone: settings.data?.timezone || null,
    retry: () => {
      void statement.refetch();
      void open.refetch();
      void overdue.refetch();
    },
  };
}
