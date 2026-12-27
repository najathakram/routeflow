import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { isSpentKey, targetKeys, postWithKey } from "../create-key";
import { outcomeUnknown } from "../credit-note-error-copy";
import { genericToastCopy } from "../generic-toast-copy";
import { roundMoney } from "@routeflow/pricing";
import type { SelectablePaymentMethod } from "../payment-methods";
import type { VendorBillStatus } from "./vendor-bills";
import type {
  RecordSupplierPaymentDto,
  RecordSupplierPaymentResult,
  SupplierStatement,
} from "@routeflow/types";
// X1: the payment DTO below is re-exported bare — its `TMethod` stays
// generic in `packages/types/api/finance.ts` on purpose. Do NOT bind that
// parameter with a same-named local alias in this file (the T1 sweep's "no
// local re-declaration in lib/api" guards — the shared-dto inventory spec and
// the shared-dto-rewrite codemod's `--check` — read this file's raw text and
// can't tell a narrowing alias apart from a forked duplicate). Bind the
// narrow union at each USE site instead: see `useRecordSupplierPayment`
// below and `RecordSupplierPaymentModal.tsx`, both of which apply the
// `SelectablePaymentMethod` type argument where they type the payload.
export type {
  RecordSupplierPaymentDto,
  RecordSupplierPaymentResult,
  SupplierAllocationLine,
  SupplierStatement,
  SupplierStatementRow,
  SupplierStatementRowType,
} from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────
// PR-E WP4 — the AP mirror of `useRecordPaymentStandalone`/`StandalonePaymentDto`
// (lib/api/invoices.ts). Routes/shapes below are reconciled against WP2's
// actual controller/service (apps/api/src/vendor-bills/{vendor-bills.controller,
// vendor-bills.service}.ts): `POST /vendor-bills/payments/record` and
// `GET /vendor-bills/suppliers/:supplierId/statement` (both registered
// ahead of the `:id` routes in that controller).

/** Selectable "how was it paid" options — mirrors the AR modal's method
 *  select. CREDIT_NOTE/ADVANCE are payment EFFECTS (auto-apply of on-account
 *  credit), never an operator-chosen input. */
export type SupplierPaymentMethod = SelectablePaymentMethod;

export interface SupplierBillPaymentResult {
  id: string;
  vendorBillId: string;
  amount: number;
  method: string;
  reference?: string | null;
  notes?: string | null;
  paidAt?: string;
  paymentGroupId?: string | null;
}

/**
 * Record one lump-sum supplier payment across N bills — the AP mirror of
 * `useRecordPaymentStandalone`. A remainder beyond what's allocated becomes
 * on-account SupplierCredit server-side; it is never rejected here.
 */
export function useRecordSupplierPayment() {
  const qc = useQueryClient();
  return useMutation<
    RecordSupplierPaymentResult & { replayed?: true },
    Error,
    // X1: bind TMethod to web's enterable subset at the use site.
    RecordSupplierPaymentDto<SelectablePaymentMethod>
  >({
    mutationFn: (dto) =>
      postWithKey<RecordSupplierPaymentResult & { replayed?: true }>(
        "/vendor-bills/payments/record",
        dto,
        targetKeys(`supplier:${dto.supplierId}`),
      ),
    meta: { localErrorToast: true }, // the window toasts it
    // W-3005: also after a failure, so a lost answer re-reads what was saved.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["suppliers"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["finance-dashboard"] });
    },
  });
}

/** W-3005: for a `replayed` answer: the server had this payment already. */
export const alreadySaved = (amount: string) => ({
  title: "This payment is already saved",
  description: `Your tries count as one payment of ${amount}.`,
});

/** W-3005: a lost answer may have saved the payment; only an answered refusal says it failed. */
export const paymentFailureToast = (err: unknown, check: string, billNumber?: string) => {
  if (outcomeUnknown(err))
    return {
      title: "We don't know if this payment was saved",
      description: check,
      variant: "error" as const,
    };
  const saved = isSpentKey(err);
  return {
    title: `${saved ? "Payment already saved" : "Failed to record payment"}${billNumber ? ` on ${billNumber}` : ""}`,
    description: genericToastCopy(err),
    variant: saved ? ("warning" as const) : ("error" as const),
  };
};

// ─── Supplier statement (running balance) ──────────────────────────────────────
// Matches VendorBillsService.getSupplierStatement's actual return shape
// (reconciled against the WP2 implementation): a `timeline` array (NOT
// `rows`), each entry carrying `description` (NOT `label`) and a signed
// `amount` — a BILL increases what's owed (+), a PAYMENT/CREDIT decreases it
// (-) — with `balance` the running total after that entry. A SupplierCredit's
// draw-down against a bill is folded into that bill's own totalPaid and
// deliberately excluded from the timeline as its own row (it isn't new
// money), so PAYMENT rows here are real cash movements only.

export function useSupplierStatement(supplierId: string) {
  return useQuery<SupplierStatement>({
    queryKey: ["suppliers", supplierId, "statement"],
    queryFn: () =>
      apiClient.get(`/vendor-bills/suppliers/${supplierId}/statement`).then((r) => r.data),
    enabled: !!supplierId,
  });
}

// ─── Shared allocation sum block ───────────────────────────────────────────────
// W-1503 A5b: the pre-fill waterfall that lived here (a mirror of mobile's) is gone; every web dialog plans
// through `@routeflow/pricing` planAllocation. What stays is the sum of HAND-EDITED rows, shared by
// RecordSupplierPaymentModal and the finance payments page. Money discipline: every amount is roundMoney'd;
// the house epsilon is 0.001.

/**
 * Totals for HAND-EDITED allocation rows (null = blank input). `overAllocated`
 * means the operator typed more than they paid/received — must block submit,
 * never silently truncate.
 */
export function allocationTotals(
  totalAmount: number,
  rows: Array<{ amount: number | null }>,
): { allocated: number; excess: number; overAllocated: boolean } {
  const allocated = roundMoney(rows.reduce((s, r) => s + (r.amount ?? 0), 0));
  const total = roundMoney(totalAmount);
  return {
    allocated,
    excess: roundMoney(Math.max(0, total - allocated)),
    overAllocated: allocated > total + 0.001,
  };
}
