// ─── B1660 PR-3b: the credit memo doors (products) ─────────────────────────────────────────────
//
// Same quote -> capture shape as lib/api/inline-returns.ts, on the ungated memo routes PR-3a adds:
// POST /credit-memos/quote and POST /credit-memos (the capture body; the server forces STORE_CREDIT).
// The quote is shown exactly as sent: no money math here or in the form.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { isSpentKey, targetKeys } from "../create-key";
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

/**
 * POST /credit-memos. The `returnKey` is filled here (W-3715): one per customer and sale, held until the outcome is known,
 * so closing and opening the form again cannot save the same memo twice, and a wanted second memo gets a new one.
 */
export function useCreateCreditMemo() {
  const qc = useQueryClient();
  return useMutation<InlineReturnRecord, Error, CaptureInlineReturnRequest>({
    mutationFn: async (dto) => {
      const keys = targetKeys(`product-memo:${dto.customerId}:${dto.sourceOrderId ?? ""}`);
      const returnKey = keys.keyFor(JSON.stringify(dto));
      try {
        const res = await apiClient.post("/credit-memos", { ...dto, returnKey });
        keys.settle(returnKey, { ok: true });
        return res.data;
      } catch (error) {
        keys.settle(returnKey, isSpentKey(error) ? { ok: true } : { ok: false, error });
        throw error;
      }
    },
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
