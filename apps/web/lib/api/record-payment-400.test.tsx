import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { handleMutationError } from "../mutation-error-toast";
import { useRecordInvoicePayment } from "./invoices";

jest.mock("../api-client", () => ({
  apiClient: { post: jest.fn().mockRejectedValue(new Error("x")) },
}));

/** W-2858: the invoice page says the server's 400 sentence itself, so the global toast stays quiet: one toast. */
describe("record payment on an invoice: a 400 toasts once", () => {
  it("leaves it to the page", async () => {
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useRecordInvoicePayment(), { wrapper });
    await act(async () => {
      result.current.mutate({ id: "i1", method: "CASH", amount: 1 } as never, {
        onError: () => undefined,
      });
    });
    const toast = jest.fn();
    handleMutationError(
      { response: { status: 400, data: { message: "Payments would exceed the total" } } },
      { meta: qc.getMutationCache().getAll()[0]?.meta },
      toast,
      { push: jest.fn() },
    );
    expect(toast).not.toHaveBeenCalled();
  });
});
