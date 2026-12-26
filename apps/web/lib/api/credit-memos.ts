// ─── B1660 PR-3b: the credit memo doors (products) ─────────────────────────────────────────────
//
// Same quote -> capture shape as lib/api/inline-returns.ts, on the ungated memo routes PR-3a adds:
// POST /credit-memos/quote and POST /credit-memos (the capture body; the server forces STORE_CREDIT).
// The quote is shown exactly as sent: no money math here or in the form.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { invalidateInvoiceMoney } from "./invoices";
import type {
  CaptureInlineReturnRequest,
  InlineReturnQuoteChunk,
  InlineReturnQuoteResponse,
  InlineReturnRecord,
  QuoteInlineReturnRequest,
} from "@routeflow/types";

// PR-3a put the memo fields (carryingOrderId, noProductsReason, leftToCredit, restockDefault, sourceInvoiceNumber) on the shared quote types.
export type CreditMemoQuote = InlineReturnQuoteResponse;
export type CreditMemoQuoteChunk = InlineReturnQuoteChunk;

/** POST /credit-memos/quote: read-only, customer-scoped. `reason` lets the server's restock default follow it. */
export function useCreditMemoQuote() {
  return useMutation<
    CreditMemoQuote,
    Error,
    QuoteInlineReturnRequest & { reason?: CaptureInlineReturnRequest["reason"] }
  >({
    mutationFn: (dto) => apiClient.post("/credit-memos/quote", dto).then((r) => r.data),
    // the form shows the one message for a failed quote; the global error toast would stack a second on top of it
    meta: { localErrorToast: true },
  });
}

/** POST /credit-memos. `returnKey` is minted once per attempt by the caller and kept across a retry. */
export function useCreateCreditMemo() {
  const qc = useQueryClient();
  return useMutation<InlineReturnRecord, Error, CaptureInlineReturnRequest>({
    mutationFn: (dto) => apiClient.post("/credit-memos", dto).then((r) => r.data),
    // the form shows every refusal inline in its own words; a global toast would repeat it
    meta: { localErrorToast: true },
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["orders", data.orderId] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["customers", data.customerId] });
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["returns"] });
      // a credit can change what an invoice page shows (its credited figure and balance): drop those caches too
      invalidateInvoiceMoney(qc);
    },
  });
}

/** W-3157: the piece count when everything quoted was never billed, else 0. */
export const unbilledPieces = (chunks: CreditMemoQuoteChunk[]) =>
  chunks.every((c) => c.neverBilled) ? chunks.reduce((n, c) => n + c.pieces, 0) : 0;
