// ─── B1660 PR-3b: the credit memo doors (products) ─────────────────────────────────────────────
//
// Same quote -> capture shape as lib/api/inline-returns.ts, on the ungated memo routes PR-3a adds:
// POST /credit-memos/quote and POST /credit-memos (the capture body; the server forces STORE_CREDIT).
// The quote is shown exactly as sent: no money math here or in the form.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type {
  CaptureInlineReturnRequest,
  InlineReturnQuoteChunk,
  InlineReturnQuoteResponse,
  InlineReturnRecord,
  QuoteInlineReturnRequest,
} from "@routeflow/types";

// PR-3a: replace with @routeflow/types once fix/b1660-credit-memo-engine-door lands
export interface CreditMemoQuoteChunk extends InlineReturnQuoteChunk {
  sourceInvoiceNumber?: string | null;
  /** In pieces. 0 = already credited in full; null = no source line (never sold). */
  leftToCredit?: number | null;
  /** The server's default for "Back on the shelf". */
  restockDefault?: boolean;
}

// PR-3a: replace with @routeflow/types once fix/b1660-credit-memo-engine-door lands
export interface CreditMemoQuote extends Omit<InlineReturnQuoteResponse, "chunks"> {
  chunks: CreditMemoQuoteChunk[];
  /** null or absent = no products to credit: the form lands on "Just an amount". */
  carryingOrderId?: string | null;
  noProductsReason?: "NO_SALES" | "ORDERLESS_INVOICES" | null;
}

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
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["orders", data.orderId] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["customers", data.customerId] });
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["returns"] });
    },
  });
}
