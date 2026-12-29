import { useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { mintSaleKey } from "@routeflow/types/sale-attempt";
import { apiClient } from "../api-client";
import { isDayClosedRefusal } from "../day-closed-copy";
import { isCreateReturnRefusal } from "../return-error-text";
import { invalidateInvoiceMoney } from "./invoices";
import type {
  CreateReturnItemDto,
  CreateReturnLineItemDto,
  FiledPeriod,
  InlineRefundTender,
  ReturnKind,
  RefundCreditApplied,
  UnbilledReturnItem,
} from "@routeflow/types";
export type {
  CreateReturnItemDto,
  CreateReturnLineItemDto,
  UnbilledReturnItem,
} from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ReturnStatus =
  | "PENDING"
  | "APPROVED"
  | "REJECTED"
  | "IN_TRANSIT"
  | "RECEIVED"
  | "REFUNDED"
  | "CANCELLED"
  | "PROCESSED";

export type ReturnReason =
  "DAMAGED" | "WRONG_ITEM" | "EXCESS_ORDER" | "CUSTOMER_REFUSED" | "QUALITY_ISSUE";

export interface ReturnItem {
  id: string;
  productId: string;
  product?: { id: string; name: string; unit?: string };
  orderedQty: number;
  unitPrice?: number | null;
  qty: number;
  /**
   * SA-1042 B9b: the order line this item names (a snapshot of the line, never the live product), or null for a pooled item.
   * `qty` is then in that line's own unit, pieces for a modern line.
   */
  line?: {
    unitLabel: string | null;
    unitsPerBox: number | null;
    boxes: number | null;
    pieces: number | null;
    qty: number;
  } | null;
  condition?: string;
  notes?: string;
  restock?: boolean;
}

export interface ReturnLog {
  id: string;
  status: ReturnStatus;
  notes?: string;
  createdAt: string;
}

export type RefundMethod = "CREDIT_NOTE" | "EXTERNAL_REFUND";

export interface Return {
  id: string;
  returnNumber: string;
  /** #2406: STANDARD (post-delivery RMA) or INLINE (captured during order edit/create). */
  kind: ReturnKind;
  customerId: string;
  customer?: { id: string; businessName: string; contactName?: string; isWalkIn?: boolean | null };
  orderId: string;
  order?: { id: string; orderNumber: string; counterSale?: boolean | null };
  status: ReturnStatus;
  reason: ReturnReason;
  notes?: string;
  items: ReturnItem[];
  logs?: ReturnLog[];
  createdAt: string;
  updatedAt: string;
  /** SA-1060 PR-1: why an INLINE return is waiting for staff (see INLINE_HOLD_REASONS in @routeflow/types); null/absent when it is not held. */
  holdReason?: string | null;
  /** The credit held back until approval. A Prisma Decimal: JSON carries it as a string; show it, never compute with it. */
  heldAmount?: number | string | null;
  /** Populated once a CREDIT_NOTE refund has minted store credit for this return. */
  creditNoteId?: string;
  creditNote?: { id: string; creditNoteNumber: string; amount: number; status: string };
  refundAmount?: number | null;
  refundMethod?: RefundMethod | null;
  /** The tender an EXTERNAL_REFUND was paid out in (SA-740r2, `Return.refundTender`); null when none was recorded. */
  refundTender?: "CASH" | "CARD" | "CHECK" | null;
  refundedAt?: string | null;
  /** Row 257: the user who made the refund (the stored refund actor), staff reads only; null when unknown or removed. */
  refundedBy?: string | null;
  /**
   * Server-computed Σ qty × (subtotal/qty) across the return's items — the same
   * box-price-safe figure processRefund would mint/record. Always present so the
   * resolve modal can show the amount before the operator commits to a method.
   */
  /** #2406: null on an INLINE row — its money is `refundAmount`, resolved at capture, never
   *  re-priced (see `refundEstimateReason` below). */
  refundEstimate?: number | null;
  /**
   * Why `refundEstimate` is 0 when the basis is not creditable (nothing billed,
   * no headroom left on the order's invoices). `null` on a genuine $0, so a
   * refusal is distinguishable from a real zero. Mirrors the api's
   * `refundEstimateReason` on both GET /returns and GET /returns/:id.
   */
  refundEstimateReason?: string | null;
  /** W-3198, staff, a RECEIVED return: what it gives back now, and the cash its sale has left. */
  refundable?: number;
  cashLeft?: number;
  /** W-3198: the cash paid out of its credit memo in the same press; absent when the refund was not that. */
  cashPaid?: number;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useReturns(
  params?: {
    status?: string;
    reason?: string;
    search?: string;
    page?: number;
    limit?: number;
    /** #2406: scope to one order's returns — backs the order-detail "Returns on this order"
     *  panel (OrderReturnsPanel). The API's GET /returns already supports this filter. */
    orderId?: string;
    /** #2406: STANDARD (default, unchanged) | INLINE | ALL. The order-detail panel passes
     *  "ALL" so a captured INLINE return (every return that flow records) shows up. */
    kind?: "STANDARD" | "INLINE" | "ALL";
    /** SA-1060 PR-1: comma list of INLINE_HOLD_REASONS; the held-returns filter ("Waiting for approval"). */
    holdReason?: string;
    /** W-2479: scope to one customer's returns (the customer page's Returns tab). GET /returns already filters on it. */
    customerId?: string;
  },
  options?: { enabled?: boolean },
) {
  return useQuery<PaginatedResponse<Return>>({
    queryKey: ["returns", params],
    queryFn: () => apiClient.get("/returns", { params }).then((r) => r.data),
    ...options,
  });
}

export function useReturn(id: string) {
  return useQuery<Return>({
    queryKey: ["returns", id],
    queryFn: () => apiClient.get(`/returns/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export interface CreateReturnDto {
  customerId: string;
  orderId: string;
  reason: ReturnReason;
  notes?: string;
  /** A pooled item (`qty`), or a line item naming its order line (B9c: the form sends line items only). */
  items: (CreateReturnItemDto | CreateReturnLineItemDto)[];
}

/** `formOpen`: each opening of the form is a new return, so a key left by a lost answer ends with its window. */
export function useCreateReturn(formOpen = true) {
  const qc = useQueryClient();
  // W-3465: the server answers a known key with its saved return, whatever the body: changed contents take a new key.
  const sent = useRef<{ body: string; key: string } | null>(null);
  useEffect(() => {
    if (formOpen) sent.current = null;
  }, [formOpen]);
  return useMutation<Return, Error, CreateReturnDto>({
    mutationFn: async (dto) => {
      const body = JSON.stringify(dto);
      if (sent.current?.body !== body) sent.current = { body, key: mintSaleKey() };
      const res = await apiClient.post("/returns", dto, {
        headers: { "Idempotency-Key": sent.current.key },
      });
      sent.current = null;
      return res.data;
    },
    meta: { localErrorToast: isCreateReturnRefusal }, // the form toasts these itself, and only it has the sentence
    // after a lost answer too: the list then shows a return that was saved
    onSettled: () => void qc.invalidateQueries({ queryKey: ["returns"] }),
  });
}

export function useApproveReturn() {
  const qc = useQueryClient();
  return useMutation<Return, Error, string>({
    mutationFn: (id) => apiClient.post(`/returns/${id}/approve`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["returns"] });
      qc.invalidateQueries({ queryKey: ["returns", id] });
    },
  });
}

export function useRejectReturn() {
  const qc = useQueryClient();
  return useMutation<Return, Error, string>({
    mutationFn: (id) => apiClient.post(`/returns/${id}/reject`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["returns"] });
      qc.invalidateQueries({ queryKey: ["returns", id] });
    },
  });
}

export function useMarkReturnInTransit() {
  const qc = useQueryClient();
  return useMutation<Return, Error, string>({
    mutationFn: (id) => apiClient.post(`/returns/${id}/in-transit`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["returns"] });
      qc.invalidateQueries({ queryKey: ["returns", id] });
    },
  });
}

export interface MarkReceivedDto {
  id: string;
  /**
   * false = "we are not keeping these goods": the server skips restocking entirely
   * and persists restock=false on every item, so a later cancel stays symmetric.
   * Omitted/true keeps the per-item flags chosen when the return was created.
   */
  restock?: boolean;
}

export function useMarkReturnReceived() {
  const qc = useQueryClient();
  return useMutation<Return, Error, MarkReceivedDto>({
    mutationFn: ({ id, ...data }) =>
      apiClient.post(`/returns/${id}/receive`, data).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["returns"] });
      qc.invalidateQueries({ queryKey: ["returns", id] });
      // #1528 (B86): the server restocks / un-stocks here — refresh the stock views too.
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
}

export interface ProcessRefundDto {
  id: string;
  /** CREDIT_NOTE (default) mints store credit; EXTERNAL_REFUND records nothing minted. */
  method?: RefundMethod;
  /** SA-740r2: how a recorded refund (EXTERNAL_REFUND) was paid out. Optional; never sent with store credit (the server 400s). */
  tender?: InlineRefundTender;
  /** W-3198: the amount the window showed (EXTERNAL_REFUND only). */
  amountShown?: number;
  /** The cash it offered when less was left than `amountShown`; the rest becomes store credit. */
  cashShown?: number;
}

/** SA-1553 r1: `creditApplied` is what a store-credit refund applied to its own source invoice (null when nothing was). */
export type ProcessRefundResult = Return & {
  unbilledItems?: UnbilledReturnItem[];
  creditApplied?: RefundCreditApplied | null;
};

export function useProcessRefund() {
  const qc = useQueryClient();
  return useMutation<ProcessRefundResult, Error, ProcessRefundDto>({
    mutationFn: ({ id, ...data }) =>
      apiClient.post(`/returns/${id}/refund`, data).then((r) => r.data),
    // a refusal can mean another refund took the cash: read what is left again
    onError: (_err, { id }) => qc.invalidateQueries({ queryKey: ["returns", id] }),
    // SA-750r3: the return page answers a closed-day refusal with its own fixed copy (refundErrorMessage): no second toast.
    meta: { localErrorToast: isDayClosedRefusal },
    onSuccess: (res, { id }) => {
      qc.invalidateQueries({ queryKey: ["returns"] });
      qc.invalidateQueries({ queryKey: ["returns", id] });
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      // W-1575 C: the credit was applied to the return's own invoice, so its balance (and the order badge) changed (B76).
      if (res?.creditApplied) invalidateInvoiceMoney(qc);
    },
  });
}

export function useCancelReturn() {
  const qc = useQueryClient();
  // SA-839 §3: `amendedPeriod` = the filed month the undo corrected (null when none).
  return useMutation<Return & { amendedPeriod?: FiledPeriod | null }, Error, string>({
    mutationFn: (id) => apiClient.post(`/returns/${id}/cancel`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["returns"] });
      qc.invalidateQueries({ queryKey: ["returns", id] });
      // #1528 (B86): the server restocks / un-stocks here — refresh the stock views too.
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
}
