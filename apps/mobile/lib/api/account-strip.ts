import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { OPEN_INVOICE_STATUS_VALUES } from "@routeflow/types";
import { apiClient } from "../api-client";
import type { CustomerStatement } from "./customers";
import type { Read } from "../order-account-strip";

/**
 * The reads behind the New order account strip (web twin: CustomerAccountStrip). Nothing is written. The owed amount is
 * the operator statement's own `outstandingAmount` (same key as the customer page, so one fetch); the open list and the
 * overdue count are `GET /invoices` as the server filters them.
 */
interface InvoiceRow {
  id: string;
  invoiceNumber: string;
  issueDate?: string | null;
  dueDate?: string | null;
  balanceDue?: number | null;
  createdAt?: string | null;
}
interface InvoicePage {
  data: InvoiceRow[];
  meta?: { total?: number };
}

const LIST_LIMIT = 100;

/** A read that cannot start (paused offline) is a failed read, never a spinner. */
export function readOf<T, U>(q: UseQueryResult<T>, pick: (d: T) => U): Read<U> {
  if (q.isSuccess) return { state: "ready", data: pick(q.data) };
  if (q.isError || q.fetchStatus === "paused") return { state: "failed" };
  return { state: "loading" };
}

const listInvoices = (params: Record<string, unknown>) =>
  apiClient
    .get<InvoicePage>("/invoices", { params, paramsSerializer: { indexes: null } })
    .then((r) => r.data);

export function useOrderAccountStrip(customerId: string | null) {
  const id = customerId ?? "";
  const on = !!id;
  const statement = useQuery<CustomerStatement>({
    queryKey: ["customers", id, "statement"],
    queryFn: () => apiClient.get(`/customers/${id}/statement`).then((r) => r.data),
    enabled: on,
  });
  const open = useQuery({
    queryKey: ["invoices", "account-strip", "open", id],
    queryFn: () =>
      listInvoices({
        customerId: id,
        statuses: [...OPEN_INVOICE_STATUS_VALUES],
        sortBy: "issueDate",
        sortOrder: "asc",
        page: 1,
        limit: LIST_LIMIT,
      }),
    enabled: on,
  });
  const overdue = useQuery({
    queryKey: ["invoices", "account-strip", "overdue", id],
    queryFn: () =>
      listInvoices({
        customerId: id,
        isOverdue: true,
        sortBy: "dueDate",
        sortOrder: "asc",
        page: 1,
        limit: 1,
      }),
    enabled: on,
  });
  const settings = useQuery<{ timezone?: string | null }>({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    enabled: on,
  });
  const zone = settings.data?.timezone || null;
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
    zone,
    retry: () => {
      void statement.refetch();
      void open.refetch();
      void overdue.refetch();
    },
  };
}
