import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";

/**
 * R-1311 ruling (a): a refused staff void shows ONE toast, the page's own. The void hook marks EVERY refusal as handled
 * locally (meta.localErrorToast), so the global mutation handler does not add a second, generic toast.
 * Master: only a closed-day refusal is local, so any other refusal showed two toasts (the RED).
 */
jest.mock("@/lib/api-client", () => ({
  apiClient: { delete: jest.fn().mockRejectedValue({ response: { status: 400, data: {} } }) },
}));

/** Run the void once; answer whether the hook's meta keeps `err` local (true or a predicate that holds). */
async function keepsLocal(err: unknown) {
  const { useDeleteInvoicePayment } = await import("./invoices");
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: qc }, children);
  const { result } = renderHook(() => useDeleteInvoicePayment(), { wrapper });
  await act(async () => {
    result.current.mutate({ invoiceId: "inv-1", paymentId: "pay-1" }, { onError: () => undefined });
  });
  const meta = qc.getMutationCache().getAll()[0]?.meta as { localErrorToast?: unknown };
  const local = meta?.localErrorToast;
  return typeof local === "function" ? (local as (e: unknown) => boolean)(err) : local;
}

describe("useDeleteInvoicePayment: one toast on a refused void (R-1311)", () => {
  it("meta.localErrorToast holds for a refusal that is not a closed day", async () => {
    const err = { response: { status: 400, data: { code: "RUN_ADVANCE_ALREADY_APPLIED" } } };
    expect(await keepsLocal(err)).toBe(true);
  });

  // Row 348 (moved here from its case tables): the page toasts a closed-day refusal itself, so it stays local too.
  it.each(["COUNTER_SALE_DAY_CLOSED", "DAY_CLOSED_FOR_PAYMENT_DATE"])(
    "meta.localErrorToast holds for a closed-day refusal (%s)",
    async (code) => {
      expect(await keepsLocal({ response: { status: 409, data: { code } } })).toBe(true);
    },
  );
});
