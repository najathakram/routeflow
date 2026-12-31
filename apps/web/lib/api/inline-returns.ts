// ─── Returns Inside Order Creation — INLINE capture, office web (PR 1) ──────────
//
// Mirrors apps/web/lib/api/returns.ts's hook shapes (useCreateReturn etc.) — the STANDARD
// post-delivery RMA flow. This is the separate INLINE (order-entry-time) flow: quote →
// capture, no orderId on the quote (customer-scoped), returnKey required on capture. See
// .claude/code-map/api/returns-inline.md and local-assets/handoff/2026-09-22/
// SPEC-inline-returns-capture-web-PR1.md for the full contract.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { invalidateInvoiceMoney } from "./invoices";
import { patchOrderItems, type OrderItemsSave } from "./orders";
import type {
  CaptureInlineReturnRequest,
  InlineReturnQuoteResponse,
  InlineReturnRecord,
  InlineReturnRefundResponse,
  OlderInvoiceNow,
  QuoteInlineReturnRequest,
  RefundInlineReturnRequest,
  ReturnCashLeft,
} from "@routeflow/types";

export type {
  CaptureInlineReturnItem,
  CaptureInlineReturnRequest,
  InlineReturnQuoteBreakdown,
  InlineReturnQuoteChunk,
  InlineReturnQuoteResponse,
  InlineReturnRecord,
  InlineReturnRecordItem,
  InlineReturnStatus,
  QuoteInlineReturnItem,
  QuoteInlineReturnRequest,
  RefundInlineReturnRequest,
  InlineRefundTender,
  InlineReturnResolution,
} from "@routeflow/types";

// ─── Mutations ────────────────────────────────────────────────────────────────
//
// Both are mutations, not queries: the quote is a read with side-effect-free semantics on
// the server. The Returns section asks for it live (useLiveReturnQuote: 350 ms after the last
// change, one request at a time), so there is no "Get quote" button.

/** W-3747: with `edit` (the order page's save, not sent yet) the credit is asked of that save, which is then rolled back. */
export type InlineReturnAsk = QuoteInlineReturnRequest & { edit?: OrderItemsSave };

/**
 * POST /returns/inline/quote — read-only, customer-scoped (no orderId). Never writes a
 * Return row. Render its `chunks`/totals exactly as returned — no client-side money math
 * (SA-071b item 5's sibling rule for the quote side: the server is the only place that
 * prices anything).
 */
export function useInlineReturnQuote() {
  return useMutation<InlineReturnQuoteResponse, Error, InlineReturnAsk>({
    mutationFn: ({ edit, ...dto }) =>
      edit
        ? patchOrderItems({
            ...edit,
            ackSentRevert: true, // nothing is kept: the save itself still asks
            expectedRevisionNumber: undefined,
            inlineReturn: { items: dto.items, returnKey: "preview" },
            previewReturn: true,
          })
        : apiClient.post("/returns/inline/quote", dto).then((r) => r.data),
    // the dialog shows the one message for a failed quote; the global error toast would stack a second on top of it
    meta: { localErrorToast: true },
  });
}

/**
 * POST /returns/inline/capture. `returnKey` is REQUIRED on the DTO — the caller (the
 * capture dialog's pure state) mints one UUID per capture ATTEMPT and must keep it stable
 * across a retry of the SAME attempt; this hook does not mint or cache one itself.
 *
 * The response carries no `replayed` flag (SA-071a #2, corrected 2026-09-22: the service
 * never attaches one — `capture()` always returns a plain Return row). A retried submission
 * with the same `returnKey` therefore renders success identically to a fresh capture; there
 * is nothing to branch on here.
 */
export function useCaptureInlineReturn() {
  const qc = useQueryClient();
  return useMutation<InlineReturnRecord, Error, CaptureInlineReturnRequest>({
    mutationFn: (dto) => apiClient.post("/returns/inline/capture", dto).then((r) => r.data),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["orders", data.orderId] });
      invalidateInvoiceMoney(qc); // W-3140: invoices and orders, so an open invoice shows the new balance
      qc.invalidateQueries({ queryKey: ["customers", data.customerId] });
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["returns"] });
    },
  });
}

/** What an approve or reject changes: the returns lists, the order, the customer, and (an approve mints one) the credit notes. */
function refreshAfterHold(
  qc: ReturnType<typeof useQueryClient>,
  data: InlineReturnRecord,
  mintsCredit: boolean,
) {
  qc.invalidateQueries({ queryKey: ["returns"] });
  qc.invalidateQueries({ queryKey: ["orders"] });
  qc.invalidateQueries({ queryKey: ["customers", data.customerId] });
  if (!mintsCredit) return;
  qc.invalidateQueries({ queryKey: ["credit-notes"] });
  invalidateInvoiceMoney(qc); // W-3745: the credit comes off the order's invoice
}

/**
 * SA-1060 PR-1: POST /returns/inline/:id/approve — staff approve a held INLINE return (DRIVER_CAP or ALREADY_RETURNED). The server
 * credits the held amount, so the body carries no amount here; an ALREADY_RETURNED hold needs `reason` (400 coded otherwise).
 * No money math in the client.
 */
export function useApproveInlineReturn() {
  const qc = useQueryClient();
  return useMutation<InlineReturnRecord, Error, { id: string; reason?: string }>({
    mutationFn: ({ id, reason }) =>
      apiClient.post(`/returns/inline/${id}/approve`, reason ? { reason } : {}).then((r) => r.data),
    // the screen shows the server's own refusal sentence; the global toast would stack a generic one on top of it
    meta: { localErrorToast: true },
    onSuccess: (data) => refreshAfterHold(qc, data, true),
  });
}

/** SA-1060 PR-1: POST /returns/inline/:id/reject — staff decline a held INLINE return; no credit note is ever minted for it. */
export function useRejectInlineReturn() {
  const qc = useQueryClient();
  return useMutation<InlineReturnRecord, Error, { id: string }>({
    mutationFn: ({ id }) => apiClient.post(`/returns/inline/${id}/reject`, {}).then((r) => r.data),
    meta: { localErrorToast: true },
    onSuccess: (data) => refreshAfterHold(qc, data, false),
  });
}

/**
 * POS-4b: POST /returns/inline/:id/refund — pay a REFUND-resolution capture back (the standard
 * POST /returns/:id/refund refuses an inline return). Plain call (not a hook) so
 * the dialog can re-POST ONLY the refund on a retry; the capture's own cache invalidation already ran.
 * Errors: 409 REFUND_AMOUNT_CHANGED, RETURN_ALREADY_RESOLVED, REFUND_NEEDS_PAID_INVOICE,
 * RETURN_REFUNDED_CASH, RETURN_NOT_REFUNDABLE; 403. A network loss = retry the same POST (replay-safe).
 */
export function refundReturn(
  id: string,
  body: RefundInlineReturnRequest,
): Promise<InlineReturnRefundResponse> {
  return apiClient.post(`/returns/inline/${id}/refund`, body).then((r) => r.data);
}

/**
 * SA-727b: POST /returns/inline/:id/store-credit — a saved REFUND-intent return whose refund is still
 * pending is credited instead (mints the credit note). Replay-safe; 409 RETURN_ALREADY_RESOLVED when
 * the return was already refunded or credited.
 */
export function storeCreditInstead(id: string): Promise<InlineReturnRecord> {
  return apiClient.post(`/returns/inline/${id}/store-credit`, {}).then((r) => r.data);
}

/** The kinds the undo takes: INLINE (PR-1) and a STANDARD return refunded to credit (PR-2a/2b). */
export type UndoKind = "INLINE" | "STANDARD";

/** B1660: the undo's URL, built once: INLINE posts the EXISTING inline cancel, STANDARD its own route (PR-2a). */
export function undoReturnUrl(ret: { id: string; kind: UndoKind }): string {
  const id = encodeURIComponent(ret.id);
  return ret.kind === "STANDARD" ? `/returns/${id}/undo` : `/returns/inline/${id}/cancel`;
}

/** What `GET /returns/:id/undo-preview` says a STANDARD undo takes back (the same plan the undo writes; the web adds nothing). */
export interface StandardUndoPreview {
  returnId: string;
  creditNoteId: string;
  creditNoteNumber: string;
  creditRemoved: number;
  invoices: Array<{ invoiceId: string; invoiceNumber: string; amount: number }>;
  stock: Array<{ productId: string; quantity: number }>;
  cash?: ReturnCashLeft | null;
}

/** B1660 PR-2b: the STANDARD sheet's lines. A refusal arrives as a coded 409 (the sheet maps it to fixed copy). */
export function useUndoPreview(returnId: string, enabled: boolean) {
  return useQuery<StandardUndoPreview>({
    // its own key, not under ["returns", id]: the undo refetches that prefix and a re-read after the undo would only refuse
    queryKey: ["undo-preview", returnId],
    queryFn: () =>
      apiClient.get(`/returns/${encodeURIComponent(returnId)}/undo-preview`).then((r) => r.data),
    enabled: enabled && !!returnId,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    meta: { localErrorToast: true },
  });
}

/** W-3361: `cashInvoice` is the invoice that bills what was paid out of the return's credit. */
export interface UndoSaid {
  code?: unknown;
  cashInvoice?: {
    id: string;
    invoiceNumber: string;
    amount: number;
    /** The older invoice that paid it, and what that one owes now. */
    paidFrom?: OlderInvoiceNow;
  } | null;
}
type UndoneReturn = InlineReturnRecord & UndoSaid;

/** What the sheet showed, and the older invoice when the person chose it. */
export interface UndoRequest {
  expectedCash?: number;
  olderInvoiceId?: string;
  olderOwes?: number;
}

/** B1660 PR-1: undo a return; the server re-decides under its locks, a success refreshes all it touched. */
export function useUndoReturn() {
  const qc = useQueryClient();
  return useMutation<UndoneReturn, Error, { id: string; kind: UndoKind } & UndoRequest>({
    mutationFn: ({ id, kind, ...shown }) =>
      apiClient.post(undoReturnUrl({ id, kind }), shown).then((r) => r.data),
    // the sheet shows fixed copy by code; the global toast would stack a second message on top of it
    meta: { localErrorToast: true },
    // Smooth-it 3: the call's own onSuccess (close the sheet, toast) runs only after the refetches settle, so the toast
    // never sits over stale rows. A refetch that fails never fails the undo (invalidateQueries swallows it).
    onSuccess: async (_data, ret) => {
      await Promise.all(
        [
          ["returns"],
          ["returns", ret.id],
          ["credit-notes"],
          ["invoices"],
          ["customers"],
          ["orders"],
          ["products"],
          ["inventory"],
        ].map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
    },
  });
}
