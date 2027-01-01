import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { auditHistoryKey } from "./audit";
import { invalidateInvoiceMoney } from "./invoices";
import type { SelectablePaymentMethod } from "../payment-methods";
import type {
  AdvanceUnavailableReason,
  CustomerComment,
  CustomerDocument,
  InvoiceUnitDefault,
  PaidBackCredit,
  PaymentVoidImpact,
  RefundHistoryLine,
  CreditUseLine,
  StatementDueSoon,
} from "@routeflow/types";
import { fetchPdfBlob } from "../fetch-pdf-blob";
import { sendWithPaymentKey, type PaymentKeyHolder } from "../payment-submit-key";
export type { CustomerComment, CustomerDocument } from "@routeflow/types";

export interface Customer {
  id: string;
  /** SA-655: the tenant's system walk-in customer (counter sales): never deactivated, deleted or merged. */
  isWalkIn?: boolean | null;
  businessName: string;
  /** W-3827: the short number ("1001"), without "#"; null when the customer has none. */
  customerNumber?: string | null;
  /** The ID the customer had in the system it was imported from. */
  zohoContactId?: string | null;
  contactName: string;
  phone?: string;
  notes?: string;
  fulfillPath: string;
  deliveryWindowStart?: string;
  deliveryWindowEnd?: string;
  email?: string;
  mobile?: string;
  customerType?: string;
  displayName?: string;
  salutation?: string;
  firstName?: string;
  lastName?: string;
  taxId?: string | null;
  /** The last 4 characters of the tax ID on file (SA-1084): the server never sends the whole value. */
  taxIdLast4?: string | null;
  isTaxExempt?: boolean;
  taxExemptDocumentKeys?: string[];
  /** `null` clears the limit (update only); `0` is a real $0 limit; omitted leaves it alone (B1018). */
  creditLimit?: number | null;
  currency?: string;
  pricingTier?: number;
  openBalance?: number;
  unusedCredits?: number;
  /**
   * Per-customer "this customer is always Net 60" override — a preset
   * or custom term as Settings → Invoicing's tenant default ("Due on Receipt", a
   * preset "Net N", or a custom "Net N" of 1-365 days; see `@routeflow/types/payment-terms`),
   * or "" to fall back to the tenant default. Wins over the tenant default in `resolveDefaultTerms()`.
   */
  defaultPaymentTerms?: string;
  /**
   * Per-customer default deposit percent ("50% upfront, remainder on the terms
   * above") — auto-applied (depositDueDate = issue date) to every invoice
   * GENERATED for this customer from an order; a manual invoice's explicit
   * depositPercent still wins. `null`/undefined = no deposit default. Prisma
   * Decimal serializes as a string on the wire.
   */
  defaultDepositPercent?: number | string | null;
  /** SA-827: how this customer's invoices list mixed boxes; LEGACY = follow product/business setting. */
  invoiceUnitDefault?: InvoiceUnitDefault;
  createdAt: string;
  updatedAt: string;
}

export interface ContactPerson {
  id: string;
  customerId: string;
  salutation?: string;
  firstName: string;
  lastName?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  isPrimary: boolean;
  createdAt: string;
}

export interface CustomerTag {
  id: string;
  name: string;
  color: string;
  createdAt: string;
}

export interface IncomeChartData {
  month: string;
  income: number;
  expenses: number;
}

export function useCustomers(
  params?: {
    search?: string;
    /** W-1934: the whole business name (trim, case-fold), looked up on the server. */
    exactName?: string;
    status?: string;
    page?: number;
    limit?: number;
    tag?: string;
    customerType?: string;
    sortBy?: string;
    sortDir?: string;
    /** "1" = only customers holding a license for a regulated category. */
    regulated?: string;
    /** "1" = only customers with no stop on a currently SCHEDULED route. */
    unassigned?: string;
    /** "1" = only soft-deleted (removed) customers — an explicit trash view. */
    removed?: string;
  },
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["customers", params],
    queryFn: () => apiClient.get("/customers", { params }).then((r) => r.data),
    ...options,
  });
}

/**
 * The customer's detail, read once and imperatively (SA-1084 A-2): the list row carries no tax ID, so a form opened
 * from the list reads this first. The only read that carries the last 4 of a stored tax ID.
 */
export function fetchCustomer(id: string) {
  return apiClient.get(`/customers/${id}`).then((r) => r.data);
}

export function useCustomer(id: string) {
  return useQuery({
    queryKey: ["customers", id],
    queryFn: () => apiClient.get(`/customers/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

/**
 * `localErrorToast`: the caller renders its own error UI (the customer form's banner), so the
 * app-wide generic error toast must not show the same failure a second time.
 */
export function useCreateCustomer(options?: { localErrorToast?: boolean }) {
  const qc = useQueryClient();
  return useMutation({
    meta: options?.localErrorToast ? { localErrorToast: true } : undefined,
    mutationFn: (data: Record<string, unknown>) =>
      apiClient.post("/customers", data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers"] }),
  });
}

export function useUpdateCustomer(options?: { localErrorToast?: boolean }) {
  const qc = useQueryClient();
  return useMutation({
    meta: options?.localErrorToast ? { localErrorToast: true } : undefined,
    mutationFn: ({ id, ...data }: { id: string; [k: string]: unknown }) =>
      apiClient.patch(`/customers/${id}`, data).then((r) => r.data),
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: auditHistoryKey("Customer", vars.id) }); // W-3030
      qc.invalidateQueries({ queryKey: ["customers", vars.id] });
      qc.invalidateQueries({ queryKey: ["customers"] });
      invalidateInvoiceMoney(qc); // W-3745: open invoices and orders show the customer's name and address
    },
  });
}

export function useUpdateCustomerStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      apiClient.patch(`/customers/${id}/status`, { status }).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customers", vars.id] });
      qc.invalidateQueries({ queryKey: ["customers"] });
    },
  });
}

/**
 * `GET /customers/:id/orders` response. The server returns at most 50 rows —
 * a DISPLAY budget — alongside an honest `meta.total` counted over the
 * customer's WHOLE order history, so every count the UI renders must read
 * `meta.total`; `data.length` silently stops at the cap. `meta` is optional
 * only so an older response shape degrades to 0 instead of throwing.
 */
export interface CustomerOrdersResponse<T = unknown> {
  data: T[];
  meta?: { total: number; page: number; limit: number; totalPages: number };
}

export function useCustomerOrders<T = unknown>(id: string) {
  return useQuery<CustomerOrdersResponse<T>>({
    queryKey: ["customers", id, "orders"],
    queryFn: () => apiClient.get(`/customers/${id}/orders`).then((r) => r.data),
    enabled: !!id,
  });
}

export function useCustomerRoutes(id: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["customers", id, "routes"],
    queryFn: () => apiClient.get(`/customers/${id}/routes`).then((r) => r.data),
    enabled: !!id && (options?.enabled ?? true),
  });
}

export function useAddCustomerAddress(options?: { localErrorToast?: boolean }) {
  const qc = useQueryClient();
  return useMutation({
    meta: options?.localErrorToast ? { localErrorToast: true } : undefined,
    mutationFn: ({ id, ...data }: { id: string; [k: string]: unknown }) =>
      apiClient.post(`/customers/${id}/addresses`, data).then((r) => r.data),
    onSuccess: (_d, vars) => qc.invalidateQueries({ queryKey: ["customers", vars.id] }),
  });
}

export function useUpdateCustomerAddress(options?: { localErrorToast?: boolean }) {
  const qc = useQueryClient();
  return useMutation({
    meta: options?.localErrorToast ? { localErrorToast: true } : undefined,
    mutationFn: ({
      id,
      addrId,
      ...data
    }: {
      id: string;
      addrId: string;
      label?: string;
      line1?: string;
      line2?: string;
      city?: string;
      state?: string;
      zip?: string;
      isDefault?: boolean;
      /** BILLING | SHIPPING | DELIVERY — matches the API's UpdateAddressDto. */
      addressType?: string;
    }) => apiClient.patch(`/customers/${id}/addresses/${addrId}`, data).then((r) => r.data),
    onSuccess: (_d, vars) => qc.invalidateQueries({ queryKey: ["customers", vars.id] }),
  });
}

/**
 * Delete a customer address. The server 409s (ConflictException) when a
 * RouteStop or RouteRunStop still references it — surface that message via
 * toast, don't swallow it. Deleting the primary promotes the oldest
 * remaining address to primary server-side.
 */
export function useDeleteCustomerAddress() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, addrId }: { id: string; addrId: string }) =>
      apiClient.delete(`/customers/${id}/addresses/${addrId}`).then((r) => r.data),
    onSuccess: (_d, vars) => qc.invalidateQueries({ queryKey: ["customers", vars.id] }),
  });
}

// ─── Statement ────────────────────────────────────────────────────────────────

/**
 * What the server ACTUALLY sends (getStatementForOperator): UPPERCASE types
 * and `runningBalance`. The old lowercase `type` + `balance` contract never
 * matched a single row — every row badge-rendered as "Payment" with a $NaN
 * balance and the summary tiles computed $0.00.
 *
 * `runningBalance` is NOT a cumulative total: per row it's the invoice's
 * remaining owed (negative), a credit note's unused remainder, or an
 * advance's wallet balance. Payments are folded into invoices, never rows.
 */
export interface StatementTransaction {
  id: string;
  date: string;
  type: "INVOICE" | "CREDIT_NOTE" | "ADVANCE_PAYMENT";
  description: string;
  amount: number;
  runningBalance: number;
  status?: string;
  expiresAt?: string | null;
  /** Staff statement, invoice rows: the Open balance counts this invoice (absent from an older API). */
  inOpenBalance?: boolean;
}

export interface CustomerStatement {
  outstandingAmount: number;
  overdueAmount: number;
  availableCredit: number;
  /** Operator statement only: the credit the send-time sweep would apply (SA-998); 0 when auto-apply is off */
  autoApplyCredit?: number;
  advanceBalance: number;
  pendingOrdersAmount?: number;
  /** Operator statement only (absent on the buyer portal): the exposure the hard
   *  credit limit is checked against — issued open-invoice balances, drafts backed by
   *  an open/delivered order, and the unbilled value of open orders. Same derivation
   *  the credit block uses (D6 / B462). */
  creditExposure?: number;
  /** Operator statement only: unissued DRAFT invoice balances with NO open or
   *  delivered order behind them (standalone, cancelled/draft order, quote) —
   *  shown beside, never inside, `creditExposure`. */
  pendingExposure?: number;
  /** SA-1026, operator statement only (absent on the buyer portal): how many of the customer's invoices read To collect and
   *  their summed balance due. The server derives both; never computed here. */
  toCollect?: { count: number; balance: number };
  /** The server's total of credit notes + advances (SA-1214). */
  creditTotal?: number;
  /** W-1473 PR-A, operator statement only: `availableCredit` (notes) split into credit from returns and every other
   *  note (adjustments), summed by the server, never here. */
  noteReturnCredit?: number;
  noteOtherAdjustments?: number;
  /** W-1473 C5, operator statement only: `advanceBalance` split by origin, summed by the server, never here.
   *  Kept from overpayments (advances from a payment's excess) and paid in advance (all other advances). */
  advancesFromOverpayment?: number;
  advancesPrepaid?: number;
  /** W-1473 C5 (ruling B), operator statement only: reversed advances whose source check bounced. Not credit: never
   *  part of creditTotal. */
  frozenByBouncedCheck?: number;
  /** W-1467, operator statement only: invoices falling due soon; absent on the buyer portal and on an older API. */
  dueSoon?: StatementDueSoon;
  /** Lifetime billed total, summed by the DATABASE over the whole history —
   *  never a reduce over the capped `transactions` ledger below. */
  lifetimeInvoiced: number;
  /** Lifetime money received (CONFIRMED payments only), summed by the
   *  DATABASE over the whole history. */
  lifetimeReceived: number;
  transactionsTruncated: boolean;
  transactions: StatementTransaction[];
}

export function useCustomerStatement(id: string) {
  return useQuery<CustomerStatement>({
    queryKey: ["customers", id, "statement"],
    queryFn: () => apiClient.get(`/customers/${id}/statement`).then((r) => r.data),
    enabled: !!id,
  });
}

// ─── Monthly statement PDF (B1005) ─────────────────────────────────────────────

/** The months (YYYY-MM, newest first) the server can build a statement PDF for. */
export function useCustomerStatementMonths(id: string) {
  return useQuery<{ months: string[] }>({
    queryKey: ["customers", id, "statement-months"],
    queryFn: () => apiClient.get(`/customers/${id}/statements`).then((r) => r.data),
    enabled: !!id,
    staleTime: 5 * 60 * 1000,
  });
}

const STATEMENT_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The server's statement PDF for one month: the tenant's own letterhead and the real opening balance come from the server,
 * never from this page. Returns the presigned URL and its bytes (fetched with the right transport by `fetchPdfBlob`).
 */
export async function fetchCustomerStatementPdf(
  id: string,
  month: string,
): Promise<{ url: string; blob: Blob }> {
  if (!STATEMENT_MONTH.test(month)) throw new Error("Invalid statement month");
  const { url } = await apiClient
    .get<{ url: string }>(`/customers/${id}/statements/${month}`)
    .then((r) => r.data);
  const blob = await fetchPdfBlob(url, apiClient);
  return { url, blob };
}

// ─── Advance payments ─────────────────────────────────────────────────────────

export interface AdvancePayment {
  id: string;
  customerId: string;
  amount: number;
  balance: number;
  method: SelectablePaymentMethod;
  reference?: string;
  notes?: string;
  createdAt: string;
  /** The invoice payment this credit was made from; null for money received as an advance. */
  sourcePaymentId?: string | null;
}

export function useCustomerAdvancePayments(customerId: string) {
  return useQuery<AdvancePayment[]>({
    queryKey: ["customers", customerId, "advance-payments"],
    queryFn: () => apiClient.get(`/customers/${customerId}/advance-payments`).then((r) => r.data),
    enabled: !!customerId,
  });
}

/**
 * B1397: the history route returns every advance; `available` is false unless its source payment (if any) is PAID.
 * `unavailableReason` (SA-C 7316766137): `pending` can still clear, `void` never will; null when available.
 */
export interface AdvancePaymentHistoryRow extends AdvancePayment {
  available: boolean;
  unavailableReason: AdvanceUnavailableReason | null;
  /** W-2128: this advance is the excess of a settled card request (api join, online-payment-kind.ts). */
  paidOnline?: boolean;
  /** SA-1552 PR5: one line per refund of this advance, newest first */
  refunds?: RefundHistoryLine[];
  /** W-1473 U1: where this advance went, newest first (absent from an older api); `usesMore` counts the earlier ones left out */
  uses?: CreditUseLine[];
  usesMore?: number;
  /** W-1649: a check kept whole as credit that staff marked bounced (its credit is removed). */
  checkBounced?: boolean;
  /** W-1649: a kept-whole check that is still live: "Mark check bounced" is offered. */
  bounceable?: boolean;
}

/** W-1649: what marking a kept-whole check bounced would reopen (read when the dialog opens). */
export function useAdvanceBounceImpact(customerId: string, advanceId: string, enabled: boolean) {
  return useQuery<PaymentVoidImpact>({
    queryKey: ["customers", customerId, "advance-payments", advanceId, "bounce-impact"],
    queryFn: () =>
      apiClient
        .get(`/customers/${customerId}/advance-payments/${advanceId}/bounce-impact`)
        .then((r) => r.data),
    enabled: enabled && !!customerId && !!advanceId,
    staleTime: 0,
    gcTime: 0, // a reopened dialog reads again
    retry: false,
  });
}

/** W-1649: mark a kept-whole check bounced. The invoices it paid reopen, so every money read reloads. */
export function useBounceAdvance(customerId: string) {
  const qc = useQueryClient();
  return useMutation<
    {
      voidedUseIds: string[];
      skippedUseIds: string[];
      reopenedInvoiceCount: number;
      paidBack?: PaidBackCredit;
    },
    Error,
    { advanceId: string }
  >({
    meta: { localErrorToast: true }, // the dialog owns its error sentence
    mutationFn: ({ advanceId }) =>
      apiClient
        .post(`/customers/${customerId}/advance-payments/${advanceId}/bounce`)
        .then((r) => r.data),
    onSettled: () => {
      // Not the open dialog's own impact read: re-reading it after the bounce answers 409 (already bounced).
      qc.invalidateQueries({
        queryKey: ["customers", customerId],
        predicate: (q) => q.queryKey[q.queryKey.length - 1] !== "bounce-impact",
      });
      qc.invalidateQueries({ queryKey: ["invoices"] });
    },
  });
}

export function useCustomerAdvanceHistory(customerId: string) {
  return useQuery<AdvancePaymentHistoryRow[]>({
    queryKey: ["customers", customerId, "advance-payments", "history"],
    queryFn: () =>
      apiClient.get(`/customers/${customerId}/advance-payments/history`).then((r) => r.data),
    enabled: !!customerId,
  });
}

export function useCreateAdvancePayment() {
  const qc = useQueryClient();
  return useMutation<
    AdvancePayment,
    Error,
    {
      customerId: string;
      amount: number;
      method: SelectablePaymentMethod;
      reference?: string;
      notes?: string;
      /** SA-824: the dialog's Idempotency-Key holder (never sent in the body). */
      submitKey?: PaymentKeyHolder;
    }
  >({
    mutationFn: ({ customerId, submitKey, ...data }) =>
      sendWithPaymentKey(submitKey, data, (config) =>
        apiClient
          .post(`/customers/${customerId}/advance-payments`, data, ...config)
          .then((r) => r.data),
      ),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "advance-payments"] });
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "statement"] });
    },
  });
}

// ─── Customer Special Prices ──────────────────────────────────────────────────

export interface CustomerPrice {
  id: string;
  customerId: string;
  productId: string;
  /**
   * A row may now be tier-only, MSRP-only, or both — null means "no tier
   * override" (the customer's default tier applies), not "Tier 0". Every
   * existing reader already falls back with `?? defaultTier`.
   */
  pricingTier: number | null;
  /** Per-customer MSRP override, per PIECE. null = no override (product default applies).
   *  Prisma Decimal serializes as a string on the wire. */
  msrp?: number | string | null;
  notes?: string;
  product?: {
    id: string;
    name: string;
    sku?: string;
    unit: string;
    pricePerUnit: number | string;
    priceTier2?: number | string;
    priceTier3?: number | string;
    priceTier4?: number | string;
    priceTier5?: number | string;
    averageCost?: number | string | null;
    unitsPerBox?: number | null;
    msrp?: number | string | null;
  };
}

/** Shared with Sell again, which re-reads them before it adds anything. */
export const customerPricesOptions = (customerId: string | undefined) => ({
  queryKey: ["customer-prices", customerId],
  queryFn: () => apiClient.get(`/customers/${customerId}/prices`).then((r) => r.data),
});

export function useCustomerPrices(customerId: string | undefined) {
  return useQuery({ ...customerPricesOptions(customerId), enabled: !!customerId });
}

export function useUpsertCustomerPrice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      customerId,
      ...data
    }: {
      customerId: string;
      productId: string;
      /** Explicit null clears the tier override. Omit the key (don't pass undefined
       *  through) rather than sending it when the caller never touched this field. */
      pricingTier?: number | null;
      /** Explicit null clears the MSRP override. Omit the key entirely (never send
       *  `msrp: undefined`/null) for a tenant without the MSRP addon — the server
       *  403s on any *present* msrp key when flag.msrp is off. */
      msrp?: number | null;
      notes?: string;
    }) => apiClient.post(`/customers/${customerId}/prices`, data).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customer-prices", vars.customerId] });
    },
  });
}

export function useDeleteCustomerPrice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ customerId, priceId }: { customerId: string; priceId: string }) =>
      apiClient.delete(`/customers/${customerId}/prices/${priceId}`).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customer-prices", vars.customerId] });
    },
  });
}

/**
 * Delete a customer. Accepts either a bare id (hard-delete attempt — 409s if the
 * customer has financial records) or `{ id, force }` to take the soft-delete
 * branch server-side (mirrors {@link useSoftDeleteCustomer}, which always forces).
 */
export function useDeleteCustomer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: string | { id: string; force?: boolean }) => {
      const id = typeof args === "string" ? args : args.id;
      const force = typeof args === "string" ? undefined : args.force;
      return apiClient
        .delete(`/customers/${id}`, force ? { params: { force: "true" } } : undefined)
        .then((r) => r.data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["customers"] });
    },
  });
}

/**
 * Soft-delete a customer (force=true → sets deletedAt, deactivates the user,
 * preserves all financial records). Restorable via {@link useRestoreCustomer} —
 * this is the delete half of the 8-second Undo pattern.
 */
export function useSoftDeleteCustomer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.delete(`/customers/${id}`, { params: { force: "true" } }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers"] }),
  });
}

/**
 * Restore a soft-deleted customer (the Undo of {@link useSoftDeleteCustomer}).
 * Pass the user's pre-delete `status` so the undo restores exactly (a SUSPENDED
 * customer comes back SUSPENDED, not ACTIVE).
 */
export function useRestoreCustomer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status?: string }) =>
      apiClient.post(`/customers/${id}/restore`, { status }).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customers"] });
      qc.invalidateQueries({ queryKey: ["customers", vars.id] });
    },
  });
}

export function useCustomerDocuments(customerId: string) {
  return useQuery<CustomerDocument[]>({
    queryKey: ["customers", customerId, "documents"],
    queryFn: () => apiClient.get(`/customers/${customerId}/documents`).then((r) => r.data),
    enabled: !!customerId,
  });
}

export function useUploadCustomerDocuments(customerId: string) {
  const qc = useQueryClient();
  return useMutation<{ uploaded: CustomerDocument[] }, Error, { files: File[]; docType: string }>({
    mutationFn: ({ files, docType }) => {
      const form = new FormData();
      files.forEach((f) => form.append("files", f));
      form.append("docType", docType);
      return apiClient.post(`/customers/${customerId}/documents`, form).then((r) => r.data);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers", customerId, "documents"] }),
  });
}

export function useDeleteCustomerDocument(customerId: string) {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (docId) =>
      apiClient.delete(`/customers/${customerId}/documents/${docId}`).then(() => undefined),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers", customerId, "documents"] }),
  });
}

export function useBatchDeleteCustomers() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) =>
      apiClient
        .post("/customers/batch-delete", { ids })
        .then((r) => r.data as { deleted: number; failed: { id: string; reason: string }[] }),
    // W-2984: the page explains a 409 itself. Anything else keeps the app-wide message and its advice.
    meta: {
      localErrorToast: (e: unknown) =>
        (e as { response?: { status?: number } })?.response?.status === 409,
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["customers"] });
    },
  });
}

// ─── Tags ────────────────────────────────────────────────────────────────────

export function useCustomerTags() {
  return useQuery<CustomerTag[]>({
    queryKey: ["customer-tags"],
    queryFn: () => apiClient.get("/customers/tags").then((r) => r.data),
  });
}

export function useCreateCustomerTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { name: string; color?: string }) =>
      apiClient.post("/customers/tags", data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customer-tags"] }),
  });
}

export function useDeleteCustomerTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tagId: string) => apiClient.delete(`/customers/tags/${tagId}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customer-tags"] }),
  });
}

export function useAssignCustomerTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ customerId, tagId }: { customerId: string; tagId: string }) =>
      apiClient.post(`/customers/${customerId}/tags`, { tagId }).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId] });
      qc.invalidateQueries({ queryKey: ["customers"] });
    },
  });
}

export function useRemoveCustomerTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ customerId, tagId }: { customerId: string; tagId: string }) =>
      apiClient.delete(`/customers/${customerId}/tags/${tagId}`).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId] });
      qc.invalidateQueries({ queryKey: ["customers"] });
    },
  });
}

// ─── Contact Persons ─────────────────────────────────────────────────────────

export function useContactPersons(customerId: string) {
  return useQuery<ContactPerson[]>({
    queryKey: ["customers", customerId, "contacts"],
    queryFn: () => apiClient.get(`/customers/${customerId}/contacts`).then((r) => r.data),
    enabled: !!customerId,
  });
}

export function useAddContactPerson() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      customerId,
      ...data
    }: {
      customerId: string;
      firstName: string;
      lastName?: string;
      email?: string;
      phone?: string;
      mobile?: string;
      salutation?: string;
      isPrimary?: boolean;
    }) => apiClient.post(`/customers/${customerId}/contacts`, data).then((r) => r.data),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "contacts"] }),
  });
}

export function useUpdateContactPerson() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      customerId,
      contactId,
      ...data
    }: {
      customerId: string;
      contactId: string;
      [k: string]: unknown;
    }) =>
      apiClient.patch(`/customers/${customerId}/contacts/${contactId}`, data).then((r) => r.data),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "contacts"] }),
  });
}

export function useDeleteContactPerson() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ customerId, contactId }: { customerId: string; contactId: string }) =>
      apiClient.delete(`/customers/${customerId}/contacts/${contactId}`).then((r) => r.data),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "contacts"] }),
  });
}

// ─── Comments ────────────────────────────────────────────────────────────────

export function useCustomerComments(customerId: string) {
  return useQuery<CustomerComment[]>({
    queryKey: ["customers", customerId, "comments"],
    queryFn: () => apiClient.get(`/customers/${customerId}/comments`).then((r) => r.data),
    enabled: !!customerId,
  });
}

export function useAddCustomerComment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ customerId, content }: { customerId: string; content: string }) =>
      apiClient.post(`/customers/${customerId}/comments`, { content }).then((r) => r.data),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "comments"] }),
  });
}

export function useDeleteCustomerComment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ customerId, commentId }: { customerId: string; commentId: string }) =>
      apiClient.delete(`/customers/${customerId}/comments/${commentId}`).then((r) => r.data),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: ["customers", vars.customerId, "comments"] }),
  });
}

// ─── Income Chart ────────────────────────────────────────────────────────────

export function useCustomerIncomeChart(customerId: string) {
  return useQuery<IncomeChartData[]>({
    queryKey: ["customers", customerId, "income-chart"],
    queryFn: () => apiClient.get(`/customers/${customerId}/income-chart`).then((r) => r.data),
    enabled: !!customerId,
  });
}

// ─── Export ──────────────────────────────────────────────────────────────────

export function useExportCustomers() {
  return useMutation({
    mutationFn: async (params?: Record<string, string | undefined>) => {
      const res = await apiClient.get("/customers/export", { params, responseType: "blob" });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = "customers.csv";
      a.click();
      URL.revokeObjectURL(url);
    },
  });
}

// ─── Merge ───────────────────────────────────────────────────────────────────

export function useMergeCustomers() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ primaryId, secondaryId }: { primaryId: string; secondaryId: string }) =>
      apiClient.post("/customers/merge", { primaryId, secondaryId }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["customers"] }),
  });
}

// ─── Buyer Portal Management ──────────────────────────────────────────────────

export interface PortalStatus {
  status: "NOT_INVITED" | "INVITED" | "ACTIVE" | "PENDING_SELLER_APPROVAL" | "DISCONNECTED";
  inviteMethod?: string;
  inviteExpiresAt?: string | null;
  linkedAt?: string | null;
  disconnectedAt?: string | null;
  disconnectedBy?: string | null;
  buyerAccount?: { id: string; email: string; name: string } | null;
}

export function usePortalStatus(customerId: string) {
  return useQuery<PortalStatus>({
    queryKey: ["customers", customerId, "portal-status"],
    queryFn: () => apiClient.get(`/customers/${customerId}/portal-status`).then((r) => r.data),
    enabled: !!customerId,
  });
}

export function useSendPortalInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      method,
      overrideEmail,
    }: {
      id: string;
      method: "EMAIL" | "SMS";
      overrideEmail?: string;
    }) =>
      apiClient
        .post(`/customers/${id}/portal-invite`, { method, overrideEmail })
        .then((r) => r.data),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: ["customers", vars.id, "portal-status"] }),
  });
}

export function useResendPortalInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post(`/customers/${id}/portal-resend`).then((r) => r.data),
    onSuccess: (_d, id) => qc.invalidateQueries({ queryKey: ["customers", id, "portal-status"] }),
  });
}

export function useDisconnectPortal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post(`/customers/${id}/portal-disconnect`).then((r) => r.data),
    onSuccess: (_d, id) => qc.invalidateQueries({ queryKey: ["customers", id, "portal-status"] }),
  });
}

// Pending buyer-connect approvals (the query + approve/decline mutations) live in
// lib/api/portal-approvals.ts — one definition, one declared row shape, one cache key.

// ── Tax-exempt document hooks ─────────────────────────────────────────────────

export interface TaxDocument {
  key: string;
  url: string;
}

export function useCustomerTaxDocuments(customerId: string) {
  return useQuery<TaxDocument[]>({
    queryKey: ["customers", customerId, "tax-documents"],
    queryFn: () => apiClient.get(`/customers/${customerId}/tax-documents`).then((r) => r.data),
    enabled: !!customerId,
  });
}

export function useUploadCustomerTaxDocuments(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (files: File[]): Promise<{ uploaded: TaxDocument[] }> => {
      const form = new FormData();
      files.forEach((f) => form.append("files", f));
      return apiClient.post(`/customers/${customerId}/tax-documents`, form).then((r) => r.data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["customers", customerId, "tax-documents"] });
      qc.invalidateQueries({ queryKey: ["customers", customerId] });
    },
  });
}

export function useDeleteCustomerTaxDocument(customerId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: string): Promise<void> =>
      apiClient
        .delete(`/customers/${customerId}/tax-documents`, { data: { key } })
        .then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["customers", customerId, "tax-documents"] });
      qc.invalidateQueries({ queryKey: ["customers", customerId] });
    },
  });
}
