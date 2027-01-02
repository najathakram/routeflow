import type {
  ApAgingReport,
  ArAgingColumnWire,
  ArAgingCustomerRowWire,
  ToCollectState,
} from "@routeflow/types";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { isSavedTry, newCreateKeys, postWithKey, type CreateKeys } from "../create-key";
import type { BackorderReport, ExpenseCategory } from "@routeflow/types";
export type { ExpenseCategory } from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FinanceDashboard {
  arAging: {
    total: number;
    /** The server's overdue total (every non-current bucket); the web never sums buckets itself. */
    overdue: number;
    /** The server's "more than 30 days late" total. */
    over30: number;
    current: number;
    days1_30: number;
    days31_60: number;
    days61_90: number;
    days90plus: number;
    /** Delivered orders not invoiced yet: its own line, not part of `total`. */
    deliveredNotInvoiced: number;
    topOwers: Array<{
      customerId: string;
      customerName: string;
      owed: number;
      overdue: number;
      deliveredNotInvoiced: number;
    }>;
    oldestOverdue: Array<{
      invoiceId: string;
      invoiceNumber: string;
      customerId: string;
      customerName: string;
      balance: number;
      dueDate: string | null;
      daysPastDue: number;
    }>;
  };
  monthlySales: {
    data: Array<{ month: string; sales: number; receipts: number; expenses: number }>;
    totalSales: number;
    totalReceipts: number;
    totalExpenses: number;
  };
  topExpenses: Array<{ name: string; amount: number }>;
  summaryTable: {
    today: { sales: number; receipts: number; due: number };
    thisWeek: { sales: number; receipts: number; due: number };
    thisMonth: { sales: number; receipts: number; due: number };
    thisQuarter: { sales: number; receipts: number; due: number };
    thisYear: { sales: number; receipts: number; due: number };
  };
}

export interface ArAgingBucket {
  id: string;
  invoiceNumber: string;
  customer: { id: string; businessName: string };
  total: number;
  balance: number;
  dueDate?: string;
  status: string;
  /** #1529 (SA-517 PR-A): the invoice's deposit — null when it has none. */
  depositAmount?: number | null;
  depositDueDate?: string | null;
  depositOverdue?: boolean;
  /** SA-1026: staff aging only; derived by the server. */
  toCollect?: ToCollectState;
}

export interface ExpenseLineItem {
  id: string;
  account: string;
  notes?: string;
  amount: number;
}

export interface MileageRate {
  id: string;
  startDate: string;
  ratePerUnit: number;
  unit: string;
  createdAt: string;
}

export interface Expense {
  id: string;
  date: string;
  category?: ExpenseCategory;
  supplier?: { id: string; name: string };
  customer?: { id: string; businessName: string };
  amount: number;
  description?: string;
  paymentMethod?: string;
  notes?: string;
  referenceNumber?: string;
  isItemized: boolean;
  isMileage: boolean;
  isBillable: boolean;
  employeeName?: string;
  mileageUnit?: string;
  distance?: number;
  mileageRateSnapshot?: number;
  lineItems?: ExpenseLineItem[];
  createdAt?: string;
  receiptKey?: string | null;
  receiptOriginalName?: string | null;
  receiptMimeType?: string | null;
  vendorBillId?: string | null;
  status?: "PENDING" | "RECEIVED" | "PAID" | "VOID";
  receivedAt?: string | null;
  paidAt?: string | null;
}

export interface CustomerBalance {
  customerId: string;
  businessName: string;
  contactName?: string;
  phone?: string;
  invoiceCount: number;
  balance: number;
  overdue: number;
}

// ─── Finance Dashboard ────────────────────────────────────────────────────────

/** The cache key of the finance dashboard read, shared with callers that reset it. */
export const FINANCE_DASHBOARD_KEY = ["finance-dashboard"] as const;

export function useFinanceDashboard(options?: { refetchInterval?: number; enabled?: boolean }) {
  return useQuery<FinanceDashboard>({
    queryKey: FINANCE_DASHBOARD_KEY,
    queryFn: () => apiClient.get("/bookkeeping/finance-dashboard").then((r) => r.data),
    staleTime: 60_000,
    ...options,
  });
}

// ─── AR Aging ─────────────────────────────────────────────────────────────────

export function useArAgingInvoices(intervalDays?: number) {
  return useQuery<{
    buckets: {
      current: ArAgingBucket[];
      days1_30: ArAgingBucket[];
      days31_60: ArAgingBucket[];
      days61_90: ArAgingBucket[];
      days90plus: ArAgingBucket[];
    };
    totals: {
      current: number;
      days1_30: number;
      days31_60: number;
      days61_90: number;
      days90plus: number;
      total: number;
    };
    /** #1529: overdue deposits, never a totals key (the buckets already hold those balances). */
    depositOverdue?: { count: number; outstanding: number };
    /** W-1503 R2w: the Summary's per-customer rows from the one reader (absent from an older server). */
    customerRows?: ArAgingCustomerRowWire[];
    /** W-1503 R2w: the Summary's columns, built by the server (absent from an older server). */
    columns?: ArAgingColumnWire[];
    intervalDays?: number;
    /** SA-1164: delivered, unsent drafts: their own line, never in a bucket or the total. */
    deliveredNotInvoiced?: number;
    deliveredInvoices?: unknown[];
    /** SA-1026 A-G11: per customer, how many invoices read To collect and their summed balance (absent from an older server). */
    toCollectByCustomer?: {
      customerId: string;
      businessName: string;
      count: number;
      balance: number;
    }[];
  }>({
    queryKey: ["reports", "ar-aging-invoices", intervalDays],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/ar-aging-invoices", {
          params: intervalDays ? { intervalDays } : undefined,
        })
        .then((r) => r.data),
  });
}

// ─── Sales Reports ────────────────────────────────────────────────────────────

export function useSalesByCustomer(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "sales-by-customer", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/sales-by-customer", { params: { from, to } })
        .then((r) => r.data),
  });
}

export function useSalesByItem(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "sales-by-item", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/sales-by-item", { params: { from, to } })
        .then((r) => r.data),
  });
}

// ─── Customer Balance ─────────────────────────────────────────────────────────

export function useCustomerBalanceSummary() {
  return useQuery<{
    data: CustomerBalance[];
    /** W-1503 R2w: the footer, summed by the server (absent from an older server). */
    totals?: { balance: number; overdue: number };
  }>({
    queryKey: ["reports", "customer-balance"],
    queryFn: () => apiClient.get("/bookkeeping/reports/customer-balance").then((r) => r.data),
  });
}

// ─── Invoice Reports ──────────────────────────────────────────────────────────

export function useInvoiceDetailsReport(
  from?: string,
  to?: string,
  status?: string,
  customerId?: string,
) {
  return useQuery({
    queryKey: ["reports", "invoice-details", from, to, status, customerId],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/invoice-details", { params: { from, to, status, customerId } })
        .then((r) => r.data),
  });
}

/** 662 S1: the Bad Debts report's period figures, as the API computes them (the web prints them, derives nothing). */
export interface BadDebtPeriodTotals {
  writtenOff: number;
  reinstated: number;
  net: number;
  preTax: number;
  salesTax: number;
}

export interface BadDebtsReportResponse {
  data: Array<{
    id: string;
    invoiceNumber: string;
    customer: { businessName: string };
    /** Null for a legacy write-off with no timestamp (the listing is unwindowed, so it still appears). */
    writtenOffAt: string | null;
    writeOffReason?: string | null;
    balance: number;
  }>;
  total: number;
  expense: number;
  periodTotals?: BadDebtPeriodTotals;
}

export function useBadDebtsReport() {
  return useQuery({
    queryKey: ["reports", "bad-debts"],
    queryFn: () =>
      apiClient.get<BadDebtsReportResponse>("/bookkeeping/reports/bad-debts").then((r) => r.data),
  });
}

/** W-1473 C7: credit customers hold (unapplied advances + open credit notes), a liability; current balances. */
export interface CustomerCreditHeldReport {
  asOf: string;
  rows: Array<{
    customerId: string;
    businessName: string;
    notes: number;
    advances: number;
    total: number;
  }>;
  totals: { notes: number; advances: number; total: number };
}

export function useCustomerCreditHeld() {
  return useQuery<CustomerCreditHeldReport>({
    queryKey: ["reports", "customer-credit-held"],
    queryFn: () => apiClient.get("/bookkeeping/reports/customer-credit-held").then((r) => r.data),
  });
}

export function useBackorderReport(params: {
  from?: string;
  to?: string;
  status?: "live" | "all";
}) {
  return useQuery<BackorderReport>({
    queryKey: ["reports", "backorder", params],
    queryFn: () => apiClient.get("/bookkeeping/reports/backorder", { params }).then((r) => r.data),
  });
}

export function useApAging() {
  return useQuery<ApAgingReport>({
    queryKey: ["reports", "ap-aging"],
    queryFn: () => apiClient.get("/bookkeeping/reports/ap-aging").then((r) => r.data),
  });
}

// ─── Payments Reports ─────────────────────────────────────────────────────────

export function usePaymentsReceivedReport(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "payments-received", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/payments-received", { params: { from, to } })
        .then((r) => r.data),
  });
}

export function useTimeToGetPaid(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "time-to-get-paid", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/time-to-get-paid", { params: { from, to } })
        .then((r) => r.data),
  });
}

// ─── Expense Reports ──────────────────────────────────────────────────────────

export function useExpenseDetailsReport(from?: string, to?: string, categoryId?: string) {
  return useQuery({
    queryKey: ["reports", "expense-details", from, to, categoryId],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/expense-details", { params: { from, to, categoryId } })
        .then((r) => r.data),
  });
}

export function useExpensesByCategoryReport(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "expenses-by-category", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/expenses-by-category", { params: { from, to } })
        .then((r) => r.data),
  });
}

// ─── Expenses CRUD ────────────────────────────────────────────────────────────

export function useExpenses(params?: {
  categoryId?: string;
  supplierId?: string;
  customerId?: string;
  from?: string;
  to?: string;
  type?: string;
  page?: number;
  limit?: number;
}) {
  return useQuery<{
    data: Expense[];
    meta: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
      totalAmount?: number;
    };
  }>({
    queryKey: ["expenses", params],
    queryFn: () => apiClient.get("/bookkeeping/expenses", { params }).then((r) => r.data),
  });
}

export function useExpenseCategories() {
  return useQuery<ExpenseCategory[]>({
    queryKey: ["expense-categories"],
    queryFn: () => apiClient.get("/bookkeeping/expense-categories").then((r) => r.data),
  });
}

export function useCreateExpenseCategory() {
  const qc = useQueryClient();
  return useMutation<ExpenseCategory, Error, { name: string; code: string }>({
    mutationFn: (dto) => apiClient.post("/bookkeeping/expense-categories", dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["expense-categories"] }),
  });
}

export function useMileageRates() {
  return useQuery<MileageRate[]>({
    queryKey: ["mileage-rates"],
    queryFn: () => apiClient.get("/bookkeeping/mileage-rates").then((r) => r.data),
  });
}

export function useCreateMileageRate() {
  const qc = useQueryClient();
  return useMutation<MileageRate, Error, { startDate: string; ratePerUnit: number; unit?: string }>(
    {
      mutationFn: (dto) => apiClient.post("/bookkeeping/mileage-rates", dto).then((r) => r.data),
      onSuccess: () => qc.invalidateQueries({ queryKey: ["mileage-rates"] }),
    },
  );
}

export function useDeleteMileageRate() {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) => apiClient.delete(`/bookkeeping/mileage-rates/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mileage-rates"] }),
  });
}

export interface CreateExpenseDto {
  categoryId?: string;
  supplierId?: string;
  customerId?: string;
  amount: number;
  date: string;
  description?: string;
  paymentMethod?: string;
  notes?: string;
  referenceNumber?: string;
  isItemized?: boolean;
  isMileage?: boolean;
  isBillable?: boolean;
  employeeName?: string;
  mileageUnit?: string;
  distance?: number;
  mileageRateSnapshot?: number;
  lineItems?: { account: string; notes?: string; amount: number }[];
}

export function useCreateExpense(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<Expense, Error, CreateExpenseDto & { keys: CreateKeys }>({
    mutationFn: ({ keys = newCreateKeys(), ...dto }) =>
      postWithKey("/bookkeeping/expenses", dto, keys),
    meta: { localErrorToast: options?.localErrorToast ?? isSavedTry },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["finance-dashboard"] });
    },
  });
}

export function useBulkCreateExpenses(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<
    {
      created: number;
      replayed?: number;
      errors: string[];
      failed?: { rowKey?: string; code?: string }[];
    },
    Error,
    (CreateExpenseDto & { id: string })[]
  >({
    // W-3715: the row's id is its one-time key, so a repeat saves only what is missing
    mutationFn: (rows) =>
      apiClient
        .post("/bookkeeping/expenses/bulk", {
          expenses: rows.map(({ id, ...dto }) => ({ ...dto, rowKey: id })),
        })
        .then((r) => r.data),
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["finance-dashboard"] });
    },
  });
}

export function useUpdateExpense() {
  const qc = useQueryClient();
  return useMutation<Expense, Error, { id: string } & Partial<CreateExpenseDto>>({
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/bookkeeping/expenses/${id}`, dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["expenses"] }),
  });
}

export function useDeleteExpense() {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: (id) => apiClient.post(`/bookkeeping/expenses/${id}/delete`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["finance-dashboard"] });
    },
  });
}

export type ExpenseStatus = "PENDING" | "RECEIVED" | "PAID" | "VOID";

export function useBatchUpdateExpenseStatus() {
  const qc = useQueryClient();
  return useMutation<
    { updated: number; failed: { id: string; reason: string }[] },
    Error,
    { ids: string[]; status: ExpenseStatus }
  >({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: (body) =>
      apiClient.post("/bookkeeping/expenses/batch-status", body).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["finance-dashboard"] });
    },
  });
}

export function useUploadExpenseReceipt() {
  const qc = useQueryClient();
  return useMutation<{ url: string }, Error, { id: string; file: File }>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: ({ id, file }) => {
      const form = new FormData();
      form.append("file", file);
      return apiClient
        .post(`/bookkeeping/expenses/${id}/receipt`, form, {
          headers: { "Content-Type": "multipart/form-data" },
        })
        .then((r) => r.data);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["expenses"] }),
  });
}

export function useDeleteExpenseReceipt() {
  const qc = useQueryClient();
  return useMutation<{ success: boolean }, Error, string>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: (id) => apiClient.delete(`/bookkeeping/expenses/${id}/receipt`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["expenses"] }),
  });
}

export function useGetExpenseReceiptUrl(options?: LocalErrorToastOption) {
  return useMutation<{ url: string }, Error, string>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: (id) => apiClient.get(`/bookkeeping/expenses/${id}/receipt`).then((r) => r.data),
  });
}

export function useExtractExpenseItems() {
  const qc = useQueryClient();
  return useMutation<Expense, Error, string>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: (id) =>
      apiClient.post(`/bookkeeping/expenses/${id}/extract-items`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["expenses"] }),
  });
}

// ─── P&L, Cash Flow ──────────────────────────────────────────────────────────

export function useProfitAndLoss(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "pl", from, to],
    queryFn: () =>
      apiClient.get("/bookkeeping/reports/pl", { params: { from, to } }).then((r) => r.data),
  });
}

export function useCashFlow(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "cashflow", from, to],
    queryFn: () =>
      apiClient.get("/bookkeeping/reports/cashflow", { params: { from, to } }).then((r) => r.data),
  });
}

// ─── New Reports (Zoho Parity) ──────────────────────────────────────────────

export function useSalesByDriver(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "sales-by-driver", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/sales-by-driver", { params: { from, to } })
        .then((r) => r.data),
  });
}

export function useArAgingDetails(from?: string, to?: string, customerId?: string) {
  return useQuery<{
    data: any[];
    /** W-1503 R2w: the footer, summed by the server (absent from an older server). */
    totals?: { amount: number; balance: number };
  }>({
    queryKey: ["reports", "ar-aging-details", from, to, customerId],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/ar-aging-details", { params: { from, to, customerId } })
        .then((r) => r.data),
  });
}

export function useEstimateDetails(from?: string, to?: string, status?: string) {
  return useQuery({
    queryKey: ["reports", "estimate-details", from, to, status],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/estimate-details", { params: { from, to, status } })
        .then((r) => r.data),
  });
}

export function useRefundHistory(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "refund-history", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/refund-history", { params: { from, to } })
        .then((r) => r.data),
  });
}

export function useReceivableSummary(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "receivable-summary", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/receivable-summary", { params: { from, to } })
        .then((r) => r.data),
  });
}

export function useExpensesByCustomer(from?: string, to?: string) {
  return useQuery({
    queryKey: ["reports", "expenses-by-customer", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/expenses-by-customer", { params: { from, to } })
        .then((r) => r.data),
  });
}
