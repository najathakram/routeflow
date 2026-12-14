import * as React from "react";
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

/** What the Money tab's Refund does (the sheet is mounted at page level, outside the tabs) (R-3328 / R-3329): one advance and no open credit memo opens the sheet at once. */
export function useMoneyTabRefund(a: {
  may: boolean;
  advances: readonly AdvancePaymentHistoryRow[] | undefined;
  noteCredit: number;
  openSheet: (row: AdvancePaymentHistoryRow) => void;
  toBilling: () => void;
}) {
  const open = (a.advances ?? []).filter((x) => x.available !== false && Number(x.balance) > 0);
  const direct = open.length === 1 && a.noteCredit <= 0 ? open[0] : null;
  return {
    label: direct ? "Refund" : "Refund a credit\u2026",
    // Memos are refunded from each memo's page; the button is only for advances.
    onClick:
      !a.may || open.length === 0
        ? undefined
        : () => {
            if (direct) return a.openSheet(direct);
            a.toBilling();
            // the Billing tab mounts on the next commit: land on the list the person chooses from
            setTimeout(() => {
              const h = [...document.querySelectorAll("h1,h2,h3,h4")].find(
                (e) => e.textContent?.trim() === "Advance payments",
              ) as HTMLElement | undefined;
              h?.setAttribute("tabindex", "-1");
              h?.focus();
            }, 0);
          },
    memoNote: a.may && a.noteCredit > 0,
  };
}

/** The refund sheet's open row, and focus back on the button that opened it when it closes (Escape and Cancel included). */
export function useRefundSheetState() {
  const [row, setRow] = React.useState<AdvancePaymentHistoryRow | null>(null);
  const opener = React.useRef<Element | null>(null);
  const open = React.useCallback((r: AdvancePaymentHistoryRow) => {
    opener.current = document.activeElement;
    setRow(r);
  }, []);
  const close = React.useCallback(() => {
    setRow(null);
    setTimeout(() => (opener.current as HTMLElement | null)?.focus?.(), 0);
  }, []);
  return [row, open, close] as const;
}
