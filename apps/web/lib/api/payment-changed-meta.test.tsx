import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { paymentChangedCopy } from "@/lib/payment-changed-copy";
import { useRecordInvoicePayment, useUpdateInvoicePayment } from "./invoices";

/**
 * W-1930: the payment edit/Void PATCH owns INVOICE_CHANGED_CONCURRENTLY (its page toasts the payment sentence), so the
 * app-wide handler stays quiet for it. The record-payment POST has no local handler for that code: it still toasts.
 */
jest.mock("@/lib/api-client", () => {
  const ok = jest.fn().mockResolvedValue({ data: {} });
  return { __esModule: true, apiClient: { get: ok, post: ok, patch: ok, delete: ok, put: ok } };
});

const changed = (status = 409) =>
  Object.assign(new Error("Request failed"), {
    response: { status, data: { code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY } },
  });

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
  return qc.getMutationCache().getAll()[0]?.meta;
}

describe("payment changed refusal: who toasts (W-1930)", () => {
  it("the payment edit/Void PATCH owns it: the global toast stays quiet", async () => {
    const meta = await metaOf(() => useUpdateInvoicePayment());
    const toast = jest.fn();
    handleMutationError(changed(), { meta }, toast, { push: jest.fn() });
    expect(toast).not.toHaveBeenCalled();
  });

  it("the record-payment POST is unchanged: the global toast still fires for it", async () => {
    const meta = await metaOf(() => useRecordInvoicePayment());
    const toast = jest.fn();
    handleMutationError(changed(), { meta }, toast, { push: jest.fn() });
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("the sentence needs the 409 as well as the code", () => {
    expect(paymentChangedCopy(changed(409))).not.toBeNull();
    expect(paymentChangedCopy(changed(500))).toBeNull();
  });
});
