import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type { AnyPaymentMethod } from "../payment-methods";
import { isDuplicatePaymentRef } from "@/lib/duplicate-payment-ref";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";
import { roundMoney } from "@routeflow/pricing";

export interface Transaction {
  id: string;
  orderId: string;
  /** The invoice's own number (this "transaction" is an Invoice row). */
  invoiceNumber?: string;
  customerId: string;
  customer?: { id: string; businessName: string; contactName?: string };
  order?: { id: string; orderNumber: string };
  status: "UNPAID" | "PARTIAL" | "PAID";
  totalOwed: number;
  totalPaid: number;
  /** Credit-note and advance applications: `totalPaid` is cash only (B421). */
  creditApplied?: number;
  advanceApplied?: number;
  dueDate?: string;
  paidAt?: string;
  createdAt: string;
  payments?: Payment[];
}

/** What is still owed, the invoice page's figure: total less cash, credit and advance, never below 0. */
export function owedOn(tx: Transaction): number {
  const settled = tx.totalPaid + (tx.creditApplied ?? 0) + (tx.advanceApplied ?? 0);
  return Math.max(0, roundMoney(tx.totalOwed - settled));
}

export interface Payment {
  id: string;
  amount: number;
  method: AnyPaymentMethod;
  reference?: string;
  notes?: string;
  createdAt: string;
}

export interface BookkeepingSummary {
  totalRevenue: number;
  outstandingReceivables: number;
  paymentsThisWeek: number;
  overdueCount: number;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

export function useBookkeepingSummary() {
  return useQuery<BookkeepingSummary>({
    queryKey: ["bookkeeping", "summary"],
    queryFn: () => apiClient.get("/bookkeeping/summary").then((r) => r.data),
  });
}

export function useTransactions(params?: {
  status?: string;
  customerId?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
}) {
  return useQuery<PaginatedResponse<Transaction>>({
    queryKey: ["bookkeeping", "transactions", params],
    queryFn: () => apiClient.get("/bookkeeping/transactions", { params }).then((r) => r.data),
  });
}

/**
 * Record a payment against a bookkeeping transaction. A caller that toasts the failure itself (the Ledger report)
 * passes `localErrorToast`; the invoice page keeps the global toast as its only one.
 */
export function useRecordPayment(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<
    Transaction,
    Error,
    {
      id: string;
      amount: number;
      method: string;
      reference?: string;
      notes?: string;
      /** Row 498: the staff "Record anyway" resend of a payment refused 409 DUPLICATE_PAYMENT_REF. */
      recordAnyway?: boolean;
    }
  >({
    mutationFn: ({ id, ...data }) =>
      apiClient.post(`/bookkeeping/transactions/${id}/payments`, data).then((r) => r.data),
    // Row 498: both callers answer a duplicate-reference refusal themselves (a "Record anyway" toast), so the global
    // toast stays quiet for it, besides whatever the caller already asked to handle locally.
    meta: {
      localErrorToast: (err: unknown) => {
        const own = options?.localErrorToast;
        return isDuplicatePaymentRef(err) || (typeof own === "function" ? own(err) : own === true);
      },
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["bookkeeping"] });
    },
  });
}
