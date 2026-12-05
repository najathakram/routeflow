import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { createAttemptKeyHolder, withAttemptKey } from "@routeflow/types/sale-attempt";
import { apiClient } from "../api-client";
import { keptDraftInvoiceId } from "../kept-draft-invoice";
import type { InvoicePdfVariant } from "../invoice-pdf-variant";
import type { OverrideStampView, PaymentMethod, RestrictionAck } from "@routeflow/types";
import { splitIdAck, type IdWithAck } from "../restriction-warning";
import { sendWithPaymentKey, type PaymentKeyHolder } from "../payment-submit-key";
import type {
  CreateInvoiceItem,
  CreatePartialInvoiceDto,
  LineComponentView,
  SendInvoiceEmailResult,
} from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────

export type InvoiceStatus =
  "DRAFT" | "SENT" | "VIEWED" | "PARTIAL" | "PAID" | "OVERDUE" | "VOID" | "WRITTEN_OFF";

/** Row 510: a STAFF read also carries the override stamp (and may carry the resolved name). */
export interface InvoiceItem extends Partial<OverrideStampView> {
  restrictionOverrideByName?: string | null;
  id: string;
  description: string;
  /** #2169: the system line kind ("NSF_FEE" for the bounce-fee line), null for a normal line. */
  systemKind?: string | null;
  /** W-1485: the product category name snapshotted onto the line; null/absent = no category. */
  productCategoryLabel?: string | null;
  productId?: string;
  qty: number;
  unitPrice: number;
  /** Catalog base for an override line; unitPrice > originalPrice = upsell. */
  originalPrice?: number | null;
  /** STANDARD | SPECIAL | DISCOUNTED | MANUAL | PROMO. */
  priceType?: string;
  subtotal: number;
  /**
   * Suggested retail price, per PIECE, snapshotted onto the line when it was
   * created — display-only, never re-read from the live product. Null/undefined
   * = nothing to show.
   */
  msrp?: number | null;
  /** #2717 M3: frozen sub-lines of a composed (mixed-pack) line; absent on a plain line. */
  components?: LineComponentView[];
}

// #2722: the shared enum directly (no alias chain through ../payment-methods).
export type { PaymentMethod } from "@routeflow/types";

export interface InvoicePayment {
  id: string;
  paymentNumber?: string;
  amount: number;
  method: PaymentMethod;
  reference?: string;
  notes?: string;
  status?: string;
  bankCharges?: number;
  paidAt: string;
  /** When the money actually landed in the bank. May be a future date. */
  settledAt?: string | null;
  createdAt: string;
  // Payment image (receipt / slip / check photo) — see lib/api/payments.ts AllPayment.
  imageKey?: string | null;
  imageOriginalName?: string | null;
  imageMimeType?: string | null;
}

export interface Invoice {
  id: string;
  invoiceNumber: string;
  status: InvoiceStatus;
  subtotal: number;
  taxAmount: number;
  discount: number;
  /** Optional flat shipping fee added after tax (never taxed). */
  shippingFee?: number | string;
  total: number;
  dueDate?: string;
  /**
   * Structured "Net 30"-style label, persisted alongside `dueDate` so the two
   * can never disagree. Undefined/null on historical invoices predating this
   * field — renders nothing.
   */
  paymentTermsLabel?: string | null;
  notes?: string;
  /** Carrier shipment tracking (when goods ship via a carrier, not our own route). */
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  shippedAt?: string | null;
  /** Set when the invoice was written off as bad debt (status WRITTEN_OFF). */
  writeOffReason?: string | null;
  writtenOffAt?: string | null;
  /** W-1485: "category" = print category headings over the stored line order; null/absent on every older invoice. */
  lineGrouping?: string | null;
  items?: InvoiceItem[];
  payments?: InvoicePayment[];
  createdAt: string;
  updatedAt: string;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useMyInvoices(params?: {
  status?: string;
  page?: number;
  /** When true, return ONLY invoices that have a tracking number (shipments list). */
  shipped?: boolean;
}) {
  return useQuery<PaginatedResponse<Invoice>>({
    queryKey: ["invoices", "mine", params],
    queryFn: () => apiClient.get("/invoices", { params }).then((r) => r.data),
    staleTime: 60_000,
  });
}

export function useMyInvoice(id: string) {
  return useQuery<Invoice>({
    queryKey: ["invoices", id],
    queryFn: () => apiClient.get(`/invoices/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export interface RecordPaymentDto {
  invoiceId: string;
  amount: number;
  method: PaymentMethod;
  reference?: string;
  notes?: string;
  bankCharges?: number;
  paidAt?: string;
  /** Bank landing date. May be in the future; omit when unknown. */
  settledAt?: string | null;
  /** SA-824: the screen's Idempotency-Key holder (never sent in the body). */
  submitKey?: PaymentKeyHolder;
  /** Row 498: the staff "Record anyway" resend of a payment refused 409 DUPLICATE_PAYMENT_REF. */
  recordAnyway?: boolean;
}

export function useRecordInvoicePayment() {
  const qc = useQueryClient();
  // Backend returns the updated Invoice (not InvoicePayment), plus the id of
  // the payment row it just created — needed to attach a receipt photo.
  return useMutation<Invoice & { createdPaymentId?: string }, Error, RecordPaymentDto>({
    mutationFn: ({ invoiceId, submitKey, ...body }) =>
      sendWithPaymentKey(submitKey, body, (config) =>
        apiClient.post(`/invoices/${invoiceId}/payments`, body, ...config).then((r) => r.data),
      ),
    onSuccess: (_, { invoiceId }) => {
      qc.invalidateQueries({ queryKey: ["invoices", invoiceId] });
      qc.invalidateQueries({ queryKey: ["invoices", "mine"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
    },
  });
}

export interface CreateInvoiceDto extends RestrictionAck {
  customerId: string;
  items: CreateInvoiceItem[];
  /** Business date of the invoice (YYYY-MM-DD); defaults to today server-side. */
  issueDate?: string;
  dueDate?: string;
  /** The long-form Terms & Conditions. Omit it to keep the business default (never a "Net 30" label). */
  terms?: string;
  /** C-9: the structured payment-term label ("Net 15"), as web sends it. */
  paymentTermsLabel?: string;
  notes?: string;
  /** Invoice-level $ discount — applied AFTER tax (never shrinks the tax base). */
  discount?: number;
  /** Flat shipping added after tax; never taxed, never part of subtotal. */
  shippingFee?: number;
  referenceNumber?: string;
  subject?: string;
  /** #1529: opt-in deposit schedule (a percent of the total due by its own date), as on web. */
  depositPercent?: number;
  depositDueDate?: string;
  /** Carrier shipment tracking recorded at creation time. */
  shippingCarrier?: string;
  shippingTrackingNumber?: string;
  send?: boolean;
}

export function useCreateInvoice() {
  const qc = useQueryClient();
  // IF-1a (mirrors web): one Idempotency-Key per create attempt, reused on a retry of it; the server replays.
  const [keys] = useState(createAttemptKeyHolder);
  return useMutation<Invoice, Error, CreateInvoiceDto>({
    mutationFn: (dto) =>
      withAttemptKey(keys, dto, (key) =>
        apiClient
          .post("/invoices", dto, { headers: { "Idempotency-Key": key } })
          .then((r) => r.data),
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
    },
    // Row 466: a send that failed after the draft committed still created an invoice.
    onError: (err) => {
      if (keptDraftInvoiceId(err)) {
        qc.invalidateQueries({ queryKey: ["invoices"] });
        qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      }
    },
  });
}

/** `/send-email` resolves to `SendInvoiceEmailResult`; the bodyless `/send`
 *  (mark-as-sent) resolves to the updated invoice. Narrow with `"warning" in res`. */
export type SendInvoiceResult = Invoice | SendInvoiceEmailResult;

export function useSendInvoice() {
  const qc = useQueryClient();
  return useMutation<
    SendInvoiceResult,
    Error,
    { id: string; email?: string; variant?: InvoicePdfVariant }
  >({
    // Two branches: send-email (attaches the PDF at the chosen stage) vs `/send`
    // mark-as-sent (no email). `variant` rides ONLY on the send-email body — the
    // mark-as-sent call must stay bodyless.
    mutationFn: ({ id, email, variant }) =>
      apiClient
        .post(
          email ? `/invoices/${id}/send-email` : `/invoices/${id}/send`,
          email ? { email, ...(variant ? { variant } : {}) } : {},
        )
        .then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
    },
  });
}

export function useVoidInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/invoices/${id}/void`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
      // Voiding releases OrderItem.invoicedQty on the source order so the
      // operator can re-split. The order detail's "Split into invoice…"
      // visibility depends on `qty - invoicedQty` per line — without these
      // invalidations it stayed hidden until manual refetch.
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
    },
  });
}

/**
 * Permanently delete an invoice. Server rejects if any payments are recorded
 * (operator must remove payments first or void). Typically used after voiding.
 */
/**
 * Write off an unpaid invoice as bad debt (`POST /invoices/:id/write-off`, body
 * `{ reason }`). Server allows only SENT | VIEWED | PARTIAL | OVERDUE → sets
 * status WRITTEN_OFF + writeOffReason/writtenOffAt. Not reversible.
 */
export function useWriteOffInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string; reason: string }>({
    mutationFn: ({ id, reason }) =>
      apiClient.post(`/invoices/${id}/write-off`, { reason }).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
    },
  });
}

export function useDeleteInvoice() {
  const qc = useQueryClient();
  return useMutation<{ id: string; message: string }, Error, string>({
    mutationFn: (id) => apiClient.delete(`/invoices/${id}`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
    },
  });
}

/**
 * PATCH /invoices/:id — the body is `Partial<CreateInvoiceDto>` server-side
 * (mirrors web's useUpdateInvoice). Sending `items` REPLACES every line
 * (delete-and-recreate, DRAFT-only) — so an items PATCH must round-trip
 * per-line `notes` or they are silently wiped. Money fields recompute
 * server-side with the same formula as create (lib/invoice-totals.ts).
 */
export function useUpdateInvoice() {
  const qc = useQueryClient();
  return useMutation<
    Invoice,
    Error,
    { id: string } & Partial<CreateInvoiceDto> & {
        /** H4: the invoice's updatedAt when the editor opened it; behind the server's it is 409 INVOICE_STALE. */
        expectedUpdatedAt?: string;
      }
  >({
    mutationFn: ({ id, ...body }) => apiClient.patch(`/invoices/${id}`, body).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      // An items edit on an order-linked invoice back-syncs the order's totals
      // (recomputeOrderFromInvoices) — refresh both order cache families too.
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
    },
  });
}

/**
 * POST /invoices/:id/send-reminder — re-emails the invoice PDF flagged as a
 * reminder. Status never changes, so (like web) there is nothing to invalidate.
 * Server rejects VOID/PAID and needs an email; pass the customer's email
 * explicitly (web does the same — the server also accepts an override address).
 */
export function useSendInvoiceReminder() {
  return useMutation<SendInvoiceEmailResult, Error, { id: string; email?: string }>({
    mutationFn: ({ id, email }) =>
      apiClient.post(`/invoices/${id}/send-reminder`, email ? { email } : {}).then((r) => r.data),
  });
}

/**
 * POST /invoices/:id/duplicate — server-side copy to a new DRAFT that preserves
 * stored line subtotals, boxes/pieces, per-line discount/taxRate and the
 * invoice's discount/shippingFee. Deliberately NOT a mirror of web, which
 * hand-rolls a lossy re-create (drops the split, so a boxed line re-prices as
 * pieces × box-price) — RF-011. Server rejects order-linked invoices.
 */
export function useDuplicateInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, IdWithAck>({
    mutationFn: (v) => {
      const { id, ack } = splitIdAck(v); // row 510: the copy is a new sale, re-judged
      return (
        ack
          ? apiClient.post(`/invoices/${id}/duplicate`, ack)
          : apiClient.post(`/invoices/${id}/duplicate`)
      ).then((r) => r.data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
    },
  });
}

/** POST /invoices/:id/reopen — PAID → DRAFT, clears paidAt. Payments STAY
 *  attached, so the reopened draft renders with its payment history. */
export function useReopenInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/invoices/${id}/reopen`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
    },
  });
}

/**
 * POST /invoices/:id/unvoid — VOID → DRAFT. Server re-claims the source
 * order's OrderItem.invoicedQty in the same transaction, so both order cache
 * families refresh too (exact inverse of useVoidInvoice's release).
 */
export function useUnvoidInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/invoices/${id}/unvoid`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
    },
  });
}

/** POST /invoices/:id/revert-to-draft — SENT/VIEWED/OVERDUE → DRAFT. Server
 *  blocks when ANY payment row exists (even voided ones): "Void it instead." */
export function useRevertInvoiceToDraft() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/invoices/${id}/revert-to-draft`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
    },
  });
}

/**
 * Record / update / clear the carrier shipment on any non-void invoice. Empty
 * strings clear the carrier + tracking number. Mirrors web's
 * `useUpdateInvoiceShipment`.
 */
export function useUpdateInvoiceShipment() {
  const qc = useQueryClient();
  return useMutation<
    Invoice,
    Error,
    { id: string; shippingCarrier?: string; shippingTrackingNumber?: string }
  >({
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/invoices/${id}/shipment`, dto).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
    },
  });
}

// ─── Split / partial invoice from order ───────────────────────────────────────

/**
 * Create one of N partial invoices from an order. Available to operator and driver
 * (driver uses it from the stop-completion flow). Each call increments
 * OrderItem.invoicedQty server-side so the order can't be over-invoiced.
 */
export function useCreatePartialInvoiceFromOrder() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, CreatePartialInvoiceDto>({
    mutationFn: ({ orderId, ...dto }) =>
      apiClient.post(`/invoices/from-order/${orderId}/partial`, dto).then((r) => r.data),
    onSuccess: (_, { orderId }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["orders", orderId] });
      // Mobile order detail uses `useAdminOrder` (key `['admin', 'orders', id]`)
      // and the orders list uses `useAdminOrders`. Without these invalidations
      // the operator would tap "Split into invoice…" again and see the same
      // remaining qty (cached invoicedQty), then the second invoice would 400
      // with "Requested qty exceeds remaining." Whole flow looked broken.
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders", orderId] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
    },
  });
}

/**
 * Create (or fetch, idempotently) the full invoice for a delivered order —
 * `POST /invoices/from-order/:orderId`. Returns `Invoice[]` because a regulated
 * order can split into multiple invoices (one per license category). Safe to call
 * after the DELIVERED transition even though the server also fire-and-forget
 * auto-creates the draft: the endpoint returns the existing invoice(s) rather
 * than duplicating, and calling it here is how the client gets the id(s)
 * synchronously (the changeStatus auto-create doesn't block the response).
 */
export function useCreateInvoiceFromOrder() {
  const qc = useQueryClient();
  return useMutation<Invoice[], Error, string>({
    mutationFn: (orderId) =>
      apiClient.post(`/invoices/from-order/${orderId}`).then((r) => {
        const d = r.data;
        return Array.isArray(d) ? d : [d];
      }),
    onSuccess: (_, orderId) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders", orderId] });
    },
  });
}

/** DRAFT (proforma, pre-delivery) vs FINAL (issued) invoice-PDF stage. */
// Canonical type + smart-default live in ../invoice-pdf-variant (triple mirror with
// apps/api + apps/web); re-exported here so existing importers keep their path.
export type { InvoicePdfVariant } from "../invoice-pdf-variant";
export type {
  CreateInvoiceItem,
  CreatePartialInvoiceDto,
  CreatePartialInvoiceItem,
  SendInvoiceEmailResult,
} from "@routeflow/types";

export function useInvoicePdf() {
  return useMutation<
    { url: string } | null,
    Error,
    string | { id: string; variant?: InvoicePdfVariant }
  >({
    mutationFn: async (arg) => {
      const { id, variant } = typeof arg === "string" ? { id: arg, variant: undefined } : arg;
      try {
        const r = await apiClient.get(`/invoices/${id}/pdf`, {
          params: variant ? { variant } : undefined,
        });
        return r.data ?? null;
      } catch (e: any) {
        if (e?.response?.status === 202) return null;
        throw e;
      }
    },
  });
}
