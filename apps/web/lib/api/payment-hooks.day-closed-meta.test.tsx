import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { isDayClosedRefusal } from "@/lib/day-closed-copy";
import { handleMutationError } from "@/lib/mutation-error-toast";
import {
  useRecordInvoicePayment,
  useRecordPaymentStandalone,
  useSetCheckStatus,
  useUpdateInvoicePayment,
  useVoidPayment,
} from "./invoices";
import { useApprovePaymentRequest, useRejectPaymentRequest } from "./payment-requests";
import { useRecordPayment } from "./bookkeeping";

/**
 * Row 348 (and 353 below): the payment hooks behind the closed-day surfaces keep the app-wide error toast QUIET for a closed-day
 * refusal (`meta.localErrorToast`), because every one of those pages toasts it itself. Both day-closed codes answer
 * true, any other 409 answers false (it still reaches the global toast, in fixed copy).
 */
jest.mock("@/lib/api-client", () => {
  const ok = jest.fn().mockResolvedValue({ data: {} });
  return { __esModule: true, apiClient: { get: ok, post: ok, patch: ok, delete: ok, put: ok } };
});

const refusal = (status: number, code?: string) =>
  Object.assign(new Error("Request failed"), { response: { status, data: { code } } });

const duplicateRefusal = Object.assign(new Error("Request failed"), {
  response: {
    status: 409,
    data: {
      code: API_ERROR_CODES.DUPLICATE_PAYMENT_REF,
      existingPayment: { id: "p1", paidAt: "2026-10-01T00:00:00.000Z", amount: 1, invoiceId: "i" },
    },
  },
});

type Predicate = (error: unknown) => boolean;

/** Run `make()` once and return the `meta` the mutation registered in the cache. */
async function metaOf(make: () => { mutate: (v: any, o?: any) => void }) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: qc }, children);
  const { result } = renderHook(make, { wrapper });
  await act(async () => {
    result.current.mutate(
      { id: "x", invoiceId: "i", paymentId: "p" },
      { onError: () => undefined },
    );
  });
  return qc.getMutationCache().getAll()[0]?.meta as { localErrorToast?: Predicate } | undefined;
}

const HOOKS: Array<[string, () => { mutate: (v: any, o?: any) => void }]> = [
  ["useVoidPayment", () => useVoidPayment()],
  [
    "useRecordPayment({ localErrorToast })",
    () => useRecordPayment({ localErrorToast: isDayClosedRefusal }),
  ],
  // already carried the meta before this row; pinned with the rest so the set stays whole
  ["useRecordInvoicePayment", () => useRecordInvoicePayment()],
  // useDeleteInvoicePayment owns EVERY refusal (R-1311 ruling (a): localErrorToast is `true`, not this
  // predicate); its closed-day case is pinned in delete-invoice-payment.one-toast.test.ts.
  ["useSetCheckStatus", () => useSetCheckStatus()],
];

describe("payment hooks: meta.localErrorToast answers a closed-day refusal (row 348)", () => {
  it.each(HOOKS)("%s", async (_name, make) => {
    const predicate = (await metaOf(make))?.localErrorToast;
    expect(typeof predicate).toBe("function");
    expect(predicate!(refusal(409, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED))).toBe(true);
    expect(predicate!(refusal(409, API_ERROR_CODES.DAY_CLOSED_FOR_PAYMENT_DATE))).toBe(true);
    // any other failure is not the page's to own here: it reaches the global toast
    expect(predicate!(refusal(409, API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED))).toBe(false);
    expect(predicate!(refusal(409))).toBe(false);
    expect(predicate!(refusal(500, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED))).toBe(false);
    expect(predicate!(new Error("network"))).toBe(false);
  });

  it("the global handler stays quiet for the predicate's refusals and toasts any other", async () => {
    const meta = await metaOf(() => useVoidPayment());
    const toast = jest.fn();
    const router = { push: jest.fn() };
    handleMutationError(
      refusal(409, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED),
      { meta },
      toast,
      router,
    );
    expect(toast).not.toHaveBeenCalled();
    handleMutationError(refusal(500), { meta }, toast, router);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("the bookkeeping invoice page's useRecordPayment() owns ONLY the duplicate-reference refusal (row 498): everything else, a closed day included, reaches the global toast", async () => {
    const predicate = (await metaOf(() => useRecordPayment()))?.localErrorToast;
    expect(typeof predicate).toBe("function");
    expect(predicate!(duplicateRefusal)).toBe(true);
    expect(predicate!(refusal(409, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED))).toBe(false);
    expect(predicate!(refusal(409))).toBe(false);
    expect(predicate!(new Error("network"))).toBe(false);
  });

  // W-1933: the invoice page toasts EVERY failure of the payment edit / Void PATCH itself, so this hook owns them all.
  it("useUpdateInvoicePayment owns every failure (the page toasts each one in fixed copy, W-1933)", async () => {
    const predicate = (await metaOf(() => useUpdateInvoicePayment()))?.localErrorToast;
    expect(typeof predicate).toBe("function");
    const owns = predicate!;
    expect(owns(refusal(409, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED))).toBe(true);
    expect(owns(refusal(409, API_ERROR_CODES.DAY_CLOSED_FOR_PAYMENT_DATE))).toBe(true);
    expect(owns(duplicateRefusal)).toBe(true);
    expect(owns(refusal(409, API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED))).toBe(true);
    expect(owns(refusal(409))).toBe(true);
    expect(owns(refusal(500, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED))).toBe(true);
    expect(owns(new Error("network"))).toBe(true);
  });

  it.each(
    HOOKS.filter(([name]) => /Record/.test(name)).concat([
      ["useUpdateInvoicePayment", () => useUpdateInvoicePayment()],
    ]),
  )(
    "%s also answers a 409 DUPLICATE_PAYMENT_REF itself (row 498, W-718 for the edit: the 'Record anyway' toast)",
    async (_name, make) => {
      const predicate = (await metaOf(make))?.localErrorToast;
      expect(predicate!(duplicateRefusal)).toBe(true);
    },
  );

  // Rows 348 / 353 (PK-9): these pages render EVERY failure in their own toast, so the global one is quiet for all.
  it.each([
    ["useRecordPaymentStandalone", () => useRecordPaymentStandalone()],
    ["useApprovePaymentRequest", () => useApprovePaymentRequest()],
    ["useRejectPaymentRequest", () => useRejectPaymentRequest()],
  ] as Array<[string, () => { mutate: (v: any, o?: any) => void }]>)(
    "%s owns every failure (localErrorToast: true)",
    async (_name, make) => {
      expect((await metaOf(make))?.localErrorToast).toBe(true);
    },
  );
});
