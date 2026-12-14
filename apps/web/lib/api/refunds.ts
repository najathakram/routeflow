import { useMutation, useQueryClient } from "@tanstack/react-query";
import { staffMay, type PaymentMethod, type SelectablePaymentMethod } from "@routeflow/types";
import { apiClient } from "../api-client";
import { useOptionalAuth } from "../auth-context";
import { useDeniedGroups } from "./my-permissions";
import type { AdvancePaymentHistoryRow } from "./customers";

/** SA-1552 PR3b: pay a customer's advance or credit memo out as money, at once (POST /refunds, no approval step). */
export interface PayOutBody {
  sourceKind: Extract<PaymentMethod, "ADVANCE" | "CREDIT_NOTE">;
  sourceId: string;
  customerId: string;
  amount: number;
  tender: SelectablePaymentMethod;
  reference?: string;
  note?: string;
}

export function usePayOutRefund() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { body: PayOutBody; idempotencyKey: string }>({
    // The sheet owns every error sentence (screen copy, never server text).
    meta: { localErrorToast: true },
    mutationFn: ({ body, idempotencyKey }) =>
      apiClient
        .post("/refunds", body, { headers: { "Idempotency-Key": idempotencyKey } })
        .then((r) => r.data),
    // Success or any refusal (a 409 means the numbers moved) leaves them stale: reload both lists.
    onSettled: (_d, _e, { body }) => {
      qc.invalidateQueries({ queryKey: ["customers", body.customerId] });
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
    },
  });
}

/** Display gate only (the server enforces): OPERATOR and TENANT_ADMIN, unless an admin switched Finance off for the operator. */
export function useMayRefundMoney(): boolean {
  const role = useOptionalAuth()?.user?.role;
  return staffMay(role, "REFUND_MONEY", useDeniedGroups());
}

/** The advance a Money-tab Refund can open the sheet on: the only one that is available with a balance, else null. */
export function soleRefundableAdvance(
  advances: readonly AdvancePaymentHistoryRow[] | undefined,
): AdvancePaymentHistoryRow | null {
  const open = (advances ?? []).filter((a) => a.available !== false && Number(a.balance) > 0);
  return open.length === 1 ? open[0] : null;
}
