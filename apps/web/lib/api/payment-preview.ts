import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { API_ERROR_CODES, type PaymentPreview, type PaymentPreviewPlan } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

/** The body of POST /invoices/payments/preview (W-1503 A3). Reads only: no lock, no write, no key. */
export interface PaymentPreviewRequest {
  customerId: string;
  totalAmount: number;
  /** Amounts the person typed ("Set by you"); the planner keeps them as they are. */
  pinned: { invoiceId: string; amount: number }[];
  /** Spread the rest oldest first (default on). Off: what is not pinned stays as credit. */
  fillRest: boolean;
  /** The invoices the person picked; absent = every open invoice. */
  scopeInvoiceIds?: string[];
  /** W-2139: paid first; the rest goes to the oldest invoices. */
  firstInvoiceId?: string;
}

export const paymentPreviewKey = (req: PaymentPreviewRequest) =>
  ["invoices", "payments", "preview", req] as const;

/**
 * W-1503 A5 (= M1-11): the screen draws the server's plan and never orders or fills invoices itself. The last plan
 * stays on screen while the next one loads (`isPlaceholderData`), and a save waits for the plan of what is typed.
 */
export function usePaymentPreview(req: PaymentPreviewRequest, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: paymentPreviewKey(req),
    queryFn: () =>
      apiClient.post<PaymentPreview>("/invoices/payments/preview", req).then((r) => r.data),
    placeholderData: keepPreviousData,
    staleTime: 0,
    enabled: opts.enabled ?? true,
  });
}

const PLAN_CONFLICTS: readonly string[] = [
  API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED,
  API_ERROR_CODES.ALLOCATION_PLAN_CHANGED,
];

/** A staff save refused because balances or the open invoices moved since the preview (409, nothing written). */
export function isPlanConflict(err: unknown): boolean {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && PLAN_CONFLICTS.includes(String(res.data?.code));
}

/**
 * Redraw after a plan conflict, in place: the 409's fresh plan (same pins and scope, M1-10) becomes this request's
 * answer, so every typed value stays; a 409 without one (or with spreading off, which the server's plan assumes on)
 * reads the preview again.
 */
export function useRedrawFromConflict() {
  const qc = useQueryClient();
  return (req: PaymentPreviewRequest, err: unknown) => {
    const plan = (err as { response?: { data?: { plan?: PaymentPreview } } }).response?.data?.plan;
    if (plan && req.fillRest) qc.setQueryData(paymentPreviewKey(req), plan);
    else void qc.invalidateQueries({ queryKey: paymentPreviewKey(req) });
  };
}

/** What a save sends: each placed row with the balance the screen showed as `seenBalance`, pins marked `handSet`. */
export function allocationsOfPlan(plan: PaymentPreviewPlan) {
  return plan.rows
    .filter((r) => r.amount > 0)
    .map((r) => ({
      invoiceId: r.invoiceId,
      amount: r.amount,
      seenBalance: r.balanceBefore,
      ...(r.handSet ? { handSet: true } : {}),
    }));
}
